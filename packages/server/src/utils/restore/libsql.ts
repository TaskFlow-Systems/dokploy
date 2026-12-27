import type { apiRestoreBackup } from "@dokploy/server/db/schema";
import type { Destination } from "@dokploy/server/services/destination";
import type { Libsql } from "@dokploy/server/services/libsql";
import type { z } from "zod";
import {
	buildAgeStreamDecryptSnippet,
	ensureAge,
	isAgeBackupFile,
} from "../backups/age";
import {
	assertRcloneS3DestinationAllowed,
	buildRcloneS3Command,
	getRcloneS3Destination,
	getS3CredentialsOptions,
	getServiceContainerCommand,
} from "../backups/utils";
import { execAsync, execAsyncRemote } from "../process/execAsync";
import { formatRestoreError } from "./failure";
import {
	normalizeRestoreBackupFile,
	quoteRestoreShellArg,
	wrapBashPipefail,
} from "./safe-input";

export const buildGzipTarArchivePolicyCommand = (
	localBackupPath: string,
	options?: { rawShellExpr?: boolean },
) => {
	const pathExpr = options?.rawShellExpr
		? localBackupPath
		: quoteRestoreShellArg(localBackupPath);
	return `
		echo "Validating libsql backup archive..."
		gzip -dc ${pathExpr} | tar -tf - | awk '
			BEGIN { valid = 1 }
			{
				entry = $0
				if (entry == "" || entry ~ /^\\// || entry ~ /(^|\\/)\\.\\.(\\/|$)/ || entry ~ /\\\\/) {
					print "Unsafe archive member: " entry > "/dev/stderr"
					valid = 0
				}
			}
			END { exit valid ? 0 : 1 }
		'
		gzip -dc ${pathExpr} | tar -tvf - | awk '
			{
				mode = substr($1, 1, 1)
				if (mode != "-" && mode != "d") {
					print "Unsupported archive member: " $0 > "/dev/stderr"
					exit 1
				}
			}
		'
		echo "Libsql backup archive validation completed ✅"
	`;
};

export const restoreLibsqlBackup = async (
	libsql: Libsql,
	destination: Destination,
	backupInput: z.infer<typeof apiRestoreBackup>,
	emit: (log: string) => void,
	ageSecretKey?: string,
) => {
	try {
		const { appName, serverId } = libsql;

		const { fileName, objectPath } = normalizeRestoreBackupFile(
			backupInput.backupFile,
			[".sql.gz", ".sql.gz.age"],
		);
		const encrypted = isAgeBackupFile(objectPath);
		if (encrypted && !ageSecretKey) {
			throw new Error(
				"Decryption key is required to restore an encrypted backup",
			);
		}
		const safeDestination = await assertRcloneS3DestinationAllowed(destination);
		const s3Options = await getS3CredentialsOptions(serverId, safeDestination);
		const backupPath = getRcloneS3Destination(safeDestination, objectPath);
		const plainFileName = fileName.replace(/\.age$/, "");
		const quotedPlainFileName = quoteRestoreShellArg(plainFileName);
		const localBackupExpr = `"$T/"${quotedPlainFileName}`;

		const acquireStep = encrypted
			? buildAgeStreamDecryptSnippet({
					rcloneCatCommand: buildRcloneS3Command(
						"cat",
						safeDestination,
						[backupPath],
						s3Options,
					),
					workDirVar: "T",
					outputPathExpr: localBackupExpr,
				})
			: `${buildRcloneS3Command("copyto", safeDestination, [backupPath], s3Options)} ${localBackupExpr}`;

		const containerSearch = getServiceContainerCommand(appName);
		const restoreCommand = `cat ${localBackupExpr} | docker exec -i "$CONTAINER_ID" sh -c ${quoteRestoreShellArg("tar xzf - -C /var/lib/sqld")}`;

		const command = wrapBashPipefail(`
set -e
T=$(mktemp -d)
trap 'rm -rf -- "$T" || true' EXIT
${acquireStep}
${buildGzipTarArchivePolicyCommand(localBackupExpr, { rawShellExpr: true })}
CONTAINER_ID=$(${containerSearch} </dev/null)
if [ -z "$CONTAINER_ID" ]; then
	echo "No running container found" >&2
	exit 1
fi
${restoreCommand}
`);

		emit("Starting restore...");
		emit(`Restoring libsql from ${objectPath}`);

		if (encrypted && serverId) {
			emit("Ensuring age is installed on remote server...");
			await ensureAge(serverId, emit);
		}

		if (serverId) {
			await execAsyncRemote(
				serverId,
				command,
				undefined,
				encrypted ? { input: ageSecretKey } : undefined,
			);
		} else {
			await execAsync(command, encrypted ? { input: ageSecretKey } : undefined);
		}

		emit("Restore completed successfully!");
	} catch (error) {
		emit(`Error: ${formatRestoreError(error)}`);
		throw error;
	}
};
