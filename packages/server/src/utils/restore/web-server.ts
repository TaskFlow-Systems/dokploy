import { randomUUID } from "node:crypto";
import {
	lstat,
	mkdtemp,
	readdir,
	readFile,
	rename,
	rm,
	writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path, { join } from "node:path";
import { IS_CLOUD, paths } from "@dokploy/server/constants";
import { betterAuthSecret } from "@dokploy/server/lib/auth-secret";
import {
	ENCRYPTION_KEY_BACKUP_FILE,
	parseEncryptionKeys,
	resetRestoredKeysCache,
} from "@dokploy/server/lib/encryption";
import { encryptionSecret } from "@dokploy/server/lib/encryption-secret";
import type { Destination } from "@dokploy/server/services/destination";
import { reloginAllRegistries } from "@dokploy/server/services/registry";
import { decryptFileWithAge, isAgeBackupFile } from "../backups/age";
import {
	assertRcloneS3DestinationAllowed,
	buildRcloneS3Command,
	getRcloneS3Destination,
	getS3CredentialsOptions,
} from "../backups/utils";
import { execAsync } from "../process/execAsync";
import { formatRestoreError } from "./failure";
import { normalizeRestoreBackupFile, quoteRestoreShellArg } from "./safe-input";

const WEB_SERVER_ARCHIVE_ROOT = "filesystem";
const WEB_SERVER_DATABASE_FILES = new Set(["database.sql", "database.sql.gz"]);
const AUTH_SECRET_BACKUP_FILE = "auth-secret";
const ENCRYPTION_SECRET_BACKUP_FILE = "encryption-secret";
// Allowed in the archive root for panel moves; never copied into BASE_PATH
// because only filesystem/* is restored.
const WEB_SERVER_ROOT_SECRET_FILES = new Set([
	AUTH_SECRET_BACKUP_FILE,
	ENCRYPTION_SECRET_BACKUP_FILE,
]);

const escapeSqlLiteral = (value: string) => `'${value.replace(/'/g, "''")}'`;

const lstatIfExists = async (targetPath: string) => {
	try {
		return await lstat(targetPath);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") {
			return null;
		}
		throw error;
	}
};

const readRegularFileIfExists = async (
	targetPath: string,
): Promise<string | null> => {
	const stat = await lstatIfExists(targetPath);
	if (!stat?.isFile()) {
		return null;
	}
	return readFile(targetPath, "utf8");
};

const readEncryptionKeyFile = async (targetPath: string): Promise<string[]> => {
	const content = await readRegularFileIfExists(targetPath);
	return content === null ? [] : parseEncryptionKeys(content);
};

const writeMergedEncryptionKeys = async (basePath: string, keys: string[]) => {
	const targetKeyPath = join(basePath, ENCRYPTION_KEY_BACKUP_FILE);
	if (keys.length === 0) {
		if (await lstatIfExists(targetKeyPath)) {
			await rm(targetKeyPath, { force: true });
		}
		return;
	}

	const tmpKeyPath = join(
		basePath,
		`.${ENCRYPTION_KEY_BACKUP_FILE}.${randomUUID()}.tmp`,
	);
	try {
		await writeFile(tmpKeyPath, keys.join("\n"), {
			mode: 0o600,
			flag: "wx",
		});
		await rename(tmpKeyPath, targetKeyPath);
	} catch (error) {
		await rm(tmpKeyPath, { force: true }).catch(() => {});
		throw error;
	}
};

export const validateWebServerArchiveMemberPath = (memberPath: string) => {
	if (typeof memberPath !== "string") {
		throw new Error("Unsafe backup archive member");
	}

	if (
		!memberPath ||
		memberPath.includes("\0") ||
		/[\r\n\t]/.test(memberPath) ||
		memberPath.includes("\\") ||
		memberPath.startsWith("/") ||
		/^[A-Za-z]:[\\/]/.test(memberPath) ||
		memberPath.startsWith("//")
	) {
		throw new Error(`Unsafe backup archive member: ${memberPath}`);
	}

	const withoutTrailingSlash = memberPath.replace(/\/+$/, "");
	if (!withoutTrailingSlash) {
		throw new Error(`Unsafe backup archive member: ${memberPath}`);
	}

	const normalized = path.posix.normalize(withoutTrailingSlash);
	const segments = normalized.split("/");
	if (
		normalized !== withoutTrailingSlash ||
		normalized === "." ||
		normalized === ".." ||
		normalized.startsWith("../") ||
		segments.includes("..") ||
		segments.includes(".git")
	) {
		throw new Error(`Unsafe backup archive member: ${memberPath}`);
	}

	if (
		WEB_SERVER_DATABASE_FILES.has(normalized) ||
		WEB_SERVER_ROOT_SECRET_FILES.has(normalized)
	) {
		return;
	}

	if (
		normalized === WEB_SERVER_ARCHIVE_ROOT ||
		normalized.startsWith(`${WEB_SERVER_ARCHIVE_ROOT}/`)
	) {
		return;
	}

	throw new Error(`Unexpected backup archive member: ${memberPath}`);
};

export const validateWebServerArchiveMembers = (members: string[]) => {
	const archiveMembers = members.filter((member) => member.trim().length > 0);
	if (!archiveMembers.length) {
		throw new Error("Backup archive is empty");
	}

	for (const member of archiveMembers) {
		validateWebServerArchiveMemberPath(member);
	}
};

export const restoreWebServerBackup = async (
	destination: Destination,
	backupFile: string,
	emit: (log: string) => void,
	ageSecretKey?: string,
) => {
	if (IS_CLOUD) {
		return;
	}
	try {
		const { fileName, objectPath } = normalizeRestoreBackupFile(backupFile, [
			".zip",
			".zip.age",
		]);
		const encrypted = isAgeBackupFile(objectPath);
		if (encrypted && !ageSecretKey) {
			throw new Error(
				"Decryption key is required to restore an encrypted backup",
			);
		}
		const safeDestination = await assertRcloneS3DestinationAllowed(destination);
		const s3Options = await getS3CredentialsOptions(null, safeDestination);
		const backupPath = getRcloneS3Destination(safeDestination, objectPath);
		const { BASE_PATH } = paths();

		// Create a temporary directory outside of BASE_PATH
		const tempDir = await mkdtemp(join(tmpdir(), "dokploy-restore-"));
		const downloadedBackupPath = join(tempDir, fileName);
		const zipFileName = encrypted ? fileName.replace(/\.age$/, "") : fileName;
		const localBackupPath = join(tempDir, zipFileName);
		const databaseGzPath = join(tempDir, "database.sql.gz");
		const databaseSqlPath = join(tempDir, "database.sql");
		const filesystemDir = join(tempDir, "filesystem");
		const filesystemPath = join(tempDir, "filesystem/");
		const basePath = BASE_PATH.replace(/\/+$/, "");
		const basePathWithSlash = `${basePath}/`;
		let containerDumpTarget: { containerId: string; dumpPath: string } | null =
			null;

		try {
			emit("Starting restore...");
			emit(`Backup path: ${backupPath}`);
			emit(`Temp directory: ${tempDir}`);

			// Create temp directory
			emit("Creating temporary directory...");
			await execAsync(`mkdir -p ${quoteRestoreShellArg(tempDir)}`);

			// Download backup from S3
			emit("Downloading backup from S3...");
			await execAsync(
				buildRcloneS3Command(
					"copyto",
					safeDestination,
					[backupPath, downloadedBackupPath],
					s3Options,
				),
			);

			if (encrypted) {
				emit("Decrypting backup with age...");
				await decryptFileWithAge(
					downloadedBackupPath,
					localBackupPath,
					ageSecretKey!,
				);
				await rm(downloadedBackupPath, { force: true });
			}

			// List files before extraction
			emit("Listing files before extraction...");
			const { stdout: beforeFiles } = await execAsync(
				`ls -la ${quoteRestoreShellArg(tempDir)}`,
			);
			emit(`Files before extraction: ${beforeFiles}`);

			// Validate archive member names before unzip can write any path.
			emit("Validating backup archive...");
			const { stdout: archiveListing } = await execAsync(
				`unzip -Z1 ${quoteRestoreShellArg(localBackupPath)}`,
			);
			validateWebServerArchiveMembers(archiveListing.split(/\r?\n/));
			const { stdout: unsupportedArchiveMembers } = await execAsync(
				`unzip -Z -l ${quoteRestoreShellArg(localBackupPath)} | awk '$1 ~ /^[lbcps]/ { print; exit }'`,
			);
			if (unsupportedArchiveMembers.trim()) {
				throw new Error(
					"Backup archive contains unsupported filesystem entries",
				);
			}

			// Extract backup
			emit("Extracting backup...");
			await execAsync(
				`cd ${quoteRestoreShellArg(tempDir)} && unzip ${quoteRestoreShellArg(zipFileName)} > /dev/null 2>&1`,
			);

			const { stdout: unsupportedArchiveEntries } = await execAsync(
				`find ${quoteRestoreShellArg(filesystemPath)} \\( -type l -o -type b -o -type c -o -type p -o -type s \\) -print -quit 2>/dev/null || true`,
			);
			if (unsupportedArchiveEntries.trim()) {
				throw new Error(
					"Backup archive contains unsupported filesystem entries",
				);
			}

			const authSecretPath = join(tempDir, AUTH_SECRET_BACKUP_FILE);
			const encryptionSecretPath = join(tempDir, ENCRYPTION_SECRET_BACKUP_FILE);
			let backupAuthSecret: string | null = null;
			let backupEncryptionSecret: string | null = null;
			try {
				backupAuthSecret = await readRegularFileIfExists(authSecretPath);
				backupEncryptionSecret =
					await readRegularFileIfExists(encryptionSecretPath);
			} finally {
				// Remove raw root secrets right after reading so they never sit on disk during pg_restore.
				await Promise.all([
					rm(authSecretPath, { recursive: true, force: true }),
					rm(encryptionSecretPath, { recursive: true, force: true }),
				]);
			}

			if (
				backupAuthSecret !== null &&
				backupAuthSecret.trim() !== betterAuthSecret.trim()
			) {
				emit(
					"Warning: backup auth-secret does not match this panel's BETTER_AUTH_SECRET. Existing 2FA secrets and sessions will not work until BETTER_AUTH_SECRET is restored or 2FA is reset.",
				);
			}
			if (
				backupEncryptionSecret !== null &&
				backupEncryptionSecret.trim() !== (encryptionSecret?.trim() ?? "")
			) {
				emit(
					"Warning: backup encryption-secret does not match this panel's ENCRYPTION_KEY. Encrypted secrets will rely on encryption.key fallback until ENCRYPTION_KEY is restored or re-saved.",
				);
			}

			const gzStat = await lstatIfExists(databaseGzPath);
			if (gzStat) {
				if (!gzStat.isFile()) {
					throw new Error("Database backup file is not a regular file");
				}
				emit("Found compressed database file, decompressing...");
				await execAsync(
					`cd ${quoteRestoreShellArg(tempDir)} && gunzip ${quoteRestoreShellArg("database.sql.gz")}`,
				);
			}

			const sqlStat = await lstatIfExists(databaseSqlPath);
			if (!sqlStat) {
				throw new Error("Database file not found after extraction");
			}
			if (!sqlStat.isFile()) {
				throw new Error("Database file is not a regular file");
			}
			if (sqlStat.size === 0) {
				throw new Error("Database file is empty");
			}

			const fsStat = await lstatIfExists(filesystemDir);
			if (!fsStat) {
				throw new Error("Filesystem directory not found in backup archive");
			}
			if (!fsStat.isDirectory()) {
				throw new Error("Backup filesystem entry is not a directory");
			}
			const fsEntries = await readdir(filesystemDir);
			// Restore uses `cp -rp filesystem/*`, which skips dotfiles; require at least one matched entry.
			if (!fsEntries.some((entry) => !entry.startsWith("."))) {
				throw new Error("Backup filesystem directory is empty");
			}

			const { stdout: postgresContainer } = await execAsync(
				`docker ps --filter "name=dokploy-postgres" --filter "status=running" -q | head -n 1`,
			);

			const postgresContainerId = postgresContainer.trim();
			if (!postgresContainerId) {
				throw new Error("Dokploy Postgres container not found");
			}

			emit("Checking Postgres connection...");
			await execAsync(
				`docker exec ${quoteRestoreShellArg(postgresContainerId)} psql -U dokploy postgres -c "SELECT 1"`,
			);

			const containerDumpPath = `/tmp/dokploy-restore-${randomUUID()}.sql`;

			emit("Copying backup file into container...");
			containerDumpTarget = {
				containerId: postgresContainerId,
				dumpPath: containerDumpPath,
			};
			await execAsync(
				`docker cp ${quoteRestoreShellArg(databaseSqlPath)} ${quoteRestoreShellArg(`${postgresContainerId}:${containerDumpPath}`)}`,
			);

			// Read the entire dump stream so truncated archives fail before any data is wiped.
			emit("Validating database dump...");
			await execAsync(
				`docker exec ${quoteRestoreShellArg(postgresContainerId)} pg_restore -f /dev/null ${quoteRestoreShellArg(containerDumpPath)}`,
			);

			const existingHostKeys = await readEncryptionKeyFile(
				join(basePath, ENCRYPTION_KEY_BACKUP_FILE),
			);
			const archiveKeys = await readEncryptionKeyFile(
				join(filesystemDir, ENCRYPTION_KEY_BACKUP_FILE),
			);
			const mergedEncryptionKeys = [
				...new Set([...existingHostKeys, ...archiveKeys]),
			];

			emit("Restoring filesystem...");
			emit(`Copying from ${tempDir}/filesystem/* to ${BASE_PATH}/`);

			emit("Cleaning target directory...");
			await execAsync(`rm -rf ${quoteRestoreShellArg(basePathWithSlash)}*`);

			emit("Setting up target directory...");
			await execAsync(`mkdir -p ${quoteRestoreShellArg(basePath)}`);

			const saveEncryptionKeys = async () => {
				try {
					await writeMergedEncryptionKeys(basePath, mergedEncryptionKeys);
				} catch (error) {
					emit(
						`Warning: could not update encryption.key: ${formatRestoreError(error)}`,
					);
				}
			};
			// Before the copy too: if that fails, the current database stays, and it
			// may need the keys that were just wiped.
			await saveEncryptionKeys();

			emit("Copying files...");
			await execAsync(
				`cp -rp ${quoteRestoreShellArg(filesystemPath)}* ${quoteRestoreShellArg(basePathWithSlash)}`,
			);

			await saveEncryptionKeys();
			resetRestoredKeysCache();

			// Keep this host's serverIp across pg_restore so trustedOrigins still
			// accepts logins by IP on the destination host; host (domain) moves with DNS.
			let previousServerIp: string | null = null;
			try {
				const { stdout: currentIpStdout } = await execAsync(
					`docker exec ${quoteRestoreShellArg(postgresContainerId)} psql -U dokploy -d dokploy -t -A -v ON_ERROR_STOP=1 -c ${quoteRestoreShellArg('SELECT "serverIp" FROM "webServerSettings" ORDER BY "created_at" ASC LIMIT 1;')}`,
				);
				const trimmedIp = currentIpStdout.trim();
				if (trimmedIp && !/[\0\r\n]/.test(trimmedIp)) {
					previousServerIp = trimmedIp;
				}
			} catch (error) {
				emit(
					`Warning: could not read current server IP before restore: ${formatRestoreError(error)}`,
				);
			}

			emit("Starting database restore...");

			emit("Disconnecting all users from database...");
			await execAsync(
				`docker exec ${quoteRestoreShellArg(postgresContainerId)} psql -U dokploy postgres -c "SELECT pg_terminate_backend(pg_stat_activity.pid) FROM pg_stat_activity WHERE pg_stat_activity.datname = 'dokploy' AND pid <> pg_backend_pid();"`,
			);

			emit("Dropping existing database...");
			await execAsync(
				`docker exec ${quoteRestoreShellArg(postgresContainerId)} psql -U dokploy postgres -c "DROP DATABASE IF EXISTS dokploy;"`,
			);

			emit("Creating fresh database...");
			await execAsync(
				`docker exec ${quoteRestoreShellArg(postgresContainerId)} psql -U dokploy postgres -c "CREATE DATABASE dokploy;"`,
			);

			emit("Running database restore...");
			await execAsync(
				`docker exec ${quoteRestoreShellArg(postgresContainerId)} pg_restore -v -U dokploy -d dokploy ${quoteRestoreShellArg(containerDumpPath)}`,
			);

			if (previousServerIp) {
				try {
					const ipLiteral = escapeSqlLiteral(previousServerIp);
					const updateServerIpSql = `UPDATE "webServerSettings" SET "serverIp" = ${ipLiteral}, "updated_at" = NOW() WHERE "id" = (SELECT "id" FROM "webServerSettings" ORDER BY "created_at" ASC LIMIT 1) AND "serverIp" IS DISTINCT FROM ${ipLiteral} RETURNING "serverIp";`;
					const { stdout: updatedIpStdout } = await execAsync(
						`docker exec ${quoteRestoreShellArg(postgresContainerId)} psql -U dokploy -d dokploy -t -A -v ON_ERROR_STOP=1 -c ${quoteRestoreShellArg(updateServerIpSql)}`,
					);
					if (updatedIpStdout.trim()) {
						emit(
							`Preserved current server IP (${previousServerIp}) in restored settings`,
						);
					}
				} catch (error) {
					emit(
						`Warning: could not restore current server IP: ${formatRestoreError(error)}`,
					);
				}
			}

			// Docker credentials are not part of the backup, restore them from the DB
			emit("Re-authenticating registries...");
			try {
				await reloginAllRegistries(emit);
			} catch (error) {
				emit(
					`Warning: could not re-authenticate registries: ${
						error instanceof Error ? error.message : "unknown error"
					}`,
				);
			}

			emit("Restore completed successfully!");
		} finally {
			if (containerDumpTarget) {
				emit("Cleaning up container temp file...");
				try {
					await execAsync(
						`docker exec ${quoteRestoreShellArg(containerDumpTarget.containerId)} rm -f ${quoteRestoreShellArg(containerDumpTarget.dumpPath)}`,
					);
				} catch (cleanupError) {
					emit(
						`Warning: could not remove container temp file: ${formatRestoreError(cleanupError)}`,
					);
				}
			}
			emit("Cleaning up temporary files...");
			try {
				await rm(tempDir, { recursive: true, force: true });
			} catch (cleanupError) {
				emit(
					`Warning: could not clean up temporary files: ${formatRestoreError(cleanupError)}`,
				);
			}
		}
	} catch (error) {
		console.error(error);
		emit(`Error: ${formatRestoreError(error)}`);
		throw error;
	}
};
