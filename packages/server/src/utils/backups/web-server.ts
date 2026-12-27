import { randomUUID } from "node:crypto";
import { createWriteStream } from "node:fs";
import { mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { IS_CLOUD, paths } from "@dokploy/server/constants";
import { betterAuthSecret } from "@dokploy/server/lib/auth-secret";
import {
	ENCRYPTION_KEY_BACKUP_FILE,
	exportEncryptionKeys,
} from "@dokploy/server/lib/encryption";
import { encryptionSecret } from "@dokploy/server/lib/encryption-secret";
import type { BackupSchedule } from "@dokploy/server/services/backup";
import {
	createDeploymentBackup,
	updateDeploymentStatus,
} from "@dokploy/server/services/deployment";
import { findDestinationById } from "@dokploy/server/services/destination";
import { notifyInBackground } from "@dokploy/server/utils/notifications/background";
import { sendDokployBackupNotifications } from "../notifications/dokploy-backup";
import { execAsync } from "../process/execAsync";
import {
	AGE_FILE_EXTENSION,
	encryptFileWithAge,
	parseAgeRecipients,
} from "./age";
import { buildFilesystemCopyCommand } from "./filesystem-copy";
import { redactRcloneCredentials } from "./redact";
import {
	assertRcloneS3DestinationAllowed,
	buildRcloneS3Command,
	getBackupFileName,
	getRcloneS3Destination,
	getS3CredentialsOptions,
	normalizeS3Path,
} from "./utils";

const AUTH_SECRET_BACKUP_FILE = "auth-secret";
const ENCRYPTION_SECRET_BACKUP_FILE = "encryption-secret";

function formatBytes(bytes?: number) {
	if (bytes === undefined) return "Unknown size";
	if (bytes === 0) return "0 B";
	const sizes = ["B", "KB", "MB", "GB", "TB"];
	const i = Math.floor(Math.log(bytes) / Math.log(1024));
	const value = bytes / 1024 ** i;
	return `${value.toFixed(2)} ${sizes[i]} (${bytes} bytes)`;
}

export const runWebServerBackup = async (backup: BackupSchedule) => {
	if (IS_CLOUD) {
		return;
	}

	const deployment = await createDeploymentBackup({
		backupId: backup.backupId,
		title: "Web Server Backup",
		description: "Web Server Backup",
	});
	const writeStream = createWriteStream(deployment.logPath, { flags: "a" });
	let computedBackupSize: number | undefined;
	try {
		const destination = await findDestinationById(backup.destinationId);
		const ageRecipients = parseAgeRecipients(destination.ageRecipients);
		const isEncrypted = ageRecipients.length > 0;
		const { BASE_PATH } = paths();
		const tempDir = await mkdtemp(join(tmpdir(), "dokploy-backup-"));
		const backupFileName = getBackupFileName(
			backup.customName,
			"zip",
			"webserver-backup",
		);
		const uploadFileName = isEncrypted
			? `${backupFileName}${AGE_FILE_EXTENSION}`
			: backupFileName;
		const s3Path = getRcloneS3Destination(
			destination,
			`${backup.appName}/${normalizeS3Path(backup.prefix)}${uploadFileName}`,
		);

		try {
			await execAsync(`mkdir -p ${tempDir}/filesystem`);

			// First get the container ID
			const { stdout: containerId } = await execAsync(
				`docker ps --filter "name=dokploy-postgres" --filter "status=running" -q | head -n 1`,
			);

			if (!containerId) {
				writeStream.write("Dokploy postgres container not found❌\n");
				writeStream.end();
				throw new Error("Dokploy postgres container not found");
			}

			writeStream.write(`Dokploy postgres container ID: ${containerId}\n`);

			const postgresContainerId = containerId.trim();
			const containerDumpPath = `/tmp/dokploy-database-${randomUUID()}.sql`;

			try {
				const dumpCommand = `docker exec ${postgresContainerId} pg_dump -v -Fc -U dokploy -d dokploy -f ${containerDumpPath}`;
				writeStream.write(`Running dump command: ${dumpCommand}\n`);
				await execAsync(dumpCommand);

				const copyCommand = `docker cp ${postgresContainerId}:${containerDumpPath} ${tempDir}/database.sql`;
				writeStream.write(`Copying database dump: ${copyCommand}\n`);
				await execAsync(copyCommand);
			} finally {
				// Best-effort cleanup so a rm failure never masks dump/copy errors or fails a completed backup.
				const cleanupCommand = `docker exec ${postgresContainerId} rm -f ${containerDumpPath}`;
				writeStream.write(`Cleaning up temp file: ${cleanupCommand}\n`);
				try {
					await execAsync(cleanupCommand);
				} catch (cleanupError) {
					console.error(
						"Container dump cleanup error:",
						redactRcloneCredentials(String(cleanupError)),
					);
				}
			}

			// Only .git: code/ can hold compose ./ bind mounts and drop uploads.
			await execAsync(
				buildFilesystemCopyCommand(BASE_PATH, `${tempDir}/filesystem`),
			);

			writeStream.write("Copied filesystem to temp directory\n");

			const rootSecretFiles: string[] = [];
			if (backup.includeEncryptionKey && isEncrypted) {
				// Restoring the filesystem places this file at BASE_PATH, where
				// the encryption keyring picks it up as a decryption fallback.
				await writeFile(
					join(tempDir, "filesystem", ENCRYPTION_KEY_BACKUP_FILE),
					exportEncryptionKeys(),
					{ mode: 0o600 },
				);
				// Keep raw secrets in the archive root (outside filesystem/) so
				// restore never copies them into BASE_PATH while a move can extract them.
				await writeFile(
					join(tempDir, AUTH_SECRET_BACKUP_FILE),
					betterAuthSecret,
					{ mode: 0o600 },
				);
				rootSecretFiles.push(AUTH_SECRET_BACKUP_FILE);
				if (encryptionSecret) {
					await writeFile(
						join(tempDir, ENCRYPTION_SECRET_BACKUP_FILE),
						encryptionSecret,
						{ mode: 0o600 },
					);
					rootSecretFiles.push(ENCRYPTION_SECRET_BACKUP_FILE);
				}
				writeStream.write(
					"Included encryption key and auth secret in backup\n",
				);
			} else if (backup.includeEncryptionKey && !isEncrypted) {
				writeStream.write(
					"Skipped encryption key and auth secret: destination has no age recipients configured\n",
				);
			} else if (!backup.includeEncryptionKey && isEncrypted) {
				writeStream.write(
					"Skipped encryption key and auth secret: includeEncryptionKey is disabled\n",
				);
			}

			const zipTargets = ["*.sql", "filesystem/", ...rootSecretFiles].join(" ");
			try {
				await execAsync(
					// Zip all .sql files since we created more than one
					`cd ${tempDir} && zip -r ${backupFileName} ${zipTargets} > /dev/null 2>&1`,
				);
			} finally {
				if (rootSecretFiles.length > 0) {
					await Promise.all(
						rootSecretFiles.map((file) =>
							rm(join(tempDir, file), { force: true }),
						),
					);
				}
			}

			writeStream.write("Zipped database and filesystem\n");

			const zipPath = join(tempDir, backupFileName);
			let uploadPath = zipPath;
			if (isEncrypted) {
				const encryptedPath = join(tempDir, uploadFileName);
				writeStream.write("Encrypting backup archive with age...\n");
				await encryptFileWithAge(zipPath, encryptedPath, ageRecipients);
				// Remove plaintext artifacts before starting network upload to S3.
				await Promise.all([
					rm(join(tempDir, "database.sql"), { force: true }),
					rm(join(tempDir, "filesystem"), { recursive: true, force: true }),
					rm(zipPath, { force: true }),
				]);
				uploadPath = encryptedPath;
				writeStream.write("Encrypted backup archive with age ✅\n");
			}

			try {
				const { size } = await stat(uploadPath);
				computedBackupSize = size;
				writeStream.write(`Backup size: ${size} bytes\n`);
			} catch {
				// If stat fails, keep undefined
			}

			const safeDestination =
				await assertRcloneS3DestinationAllowed(destination);
			const s3Options = await getS3CredentialsOptions(null, safeDestination);
			const uploadCommand = buildRcloneS3Command(
				"copyto",
				safeDestination,
				[uploadPath, s3Path],
				s3Options,
			);
			writeStream.write("Running command to upload backup to S3\n");
			await execAsync(uploadCommand);
			writeStream.write("Uploaded backup to S3 ✅\n");
			writeStream.end();
			notifyInBackground("Dokploy backup", () =>
				sendDokployBackupNotifications({
					type: "success",
					backupSize: formatBytes(computedBackupSize),
				}),
			);
			await updateDeploymentStatus(deployment.deploymentId, "done");
			return true;
		} finally {
			try {
				await rm(tempDir, { recursive: true, force: true });
			} catch (cleanupError) {
				console.error(
					"Cleanup error:",
					redactRcloneCredentials(String(cleanupError)),
				);
			}
		}
	} catch (error) {
		const safeErrorMessage = redactRcloneCredentials(
			error instanceof Error ? error.message : String(error),
		);
		console.error("Backup error:", redactRcloneCredentials(String(error)));
		writeStream.write("Backup error❌\n");
		writeStream.write(`${safeErrorMessage}\n`);
		writeStream.end();
		notifyInBackground("Dokploy backup", () =>
			sendDokployBackupNotifications({
				type: "error",
				errorMessage: safeErrorMessage || "Error message not provided",
				backupSize: formatBytes(computedBackupSize),
			}),
		);
		await updateDeploymentStatus(deployment.deploymentId, "error");
		throw error;
	}
};
