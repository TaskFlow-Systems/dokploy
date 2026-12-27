import type { apiRestoreBackup } from "@dokploy/server/db/schema";
import type { Destination } from "@dokploy/server/services/destination";
import type { Mariadb } from "@dokploy/server/services/mariadb";
import type { z } from "zod";
import { ensureAge, isAgeBackupFile } from "../backups/age";
import {
	assertRcloneS3DestinationAllowed,
	buildRcloneS3Command,
	getRcloneS3Destination,
	getS3CredentialsOptions,
} from "../backups/utils";
import { execAsync, execAsyncRemote } from "../process/execAsync";
import { formatRestoreError } from "./failure";
import { normalizeRestoreBackupFile } from "./safe-input";
import { getRestoreCommand } from "./utils";

export const restoreMariadbBackup = async (
	mariadb: Mariadb,
	destination: Destination,
	backupInput: z.infer<typeof apiRestoreBackup>,
	emit: (log: string) => void,
	ageSecretKey?: string,
) => {
	try {
		const { appName, serverId, databaseUser, databasePassword } = mariadb;

		const { objectPath } = normalizeRestoreBackupFile(backupInput.backupFile, [
			".sql.gz",
			".sql.gz.age",
		]);
		const encrypted = isAgeBackupFile(objectPath);
		if (encrypted && !ageSecretKey) {
			throw new Error(
				"Decryption key is required to restore an encrypted backup",
			);
		}
		const safeDestination = await assertRcloneS3DestinationAllowed(destination);
		const s3Options = await getS3CredentialsOptions(serverId, safeDestination);
		const backupPath = getRcloneS3Destination(safeDestination, objectPath);
		const rcloneCatCommand = buildRcloneS3Command(
			"cat",
			safeDestination,
			[backupPath],
			s3Options,
		);
		const rcloneCommand = encrypted
			? rcloneCatCommand
			: `${rcloneCatCommand} | gunzip`;

		const command = getRestoreCommand({
			appName,
			credentials: {
				database: backupInput.databaseName,
				databaseUser,
				databasePassword,
			},
			type: "mariadb",
			rcloneCommand,
			restoreType: "database",
			encrypted,
		});

		emit("Starting restore...");
		emit(`Restoring database: ${backupInput.databaseName} from ${objectPath}`);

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
			await execAsync(command, {
				shell: "/bin/bash",
				...(encrypted ? { input: ageSecretKey } : {}),
			});
		}

		emit("Restore completed successfully!");
	} catch (error) {
		console.error(error);
		emit(`Error: ${formatRestoreError(error)}`);
		throw error;
	}
};
