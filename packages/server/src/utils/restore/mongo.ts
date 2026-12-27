import type { apiRestoreBackup } from "@dokploy/server/db/schema";
import type { Destination } from "@dokploy/server/services/destination";
import type { Mongo } from "@dokploy/server/services/mongo";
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

export const restoreMongoBackup = async (
	mongo: Mongo,
	destination: Destination,
	backupInput: z.infer<typeof apiRestoreBackup>,
	emit: (log: string) => void,
	ageSecretKey?: string,
) => {
	try {
		const { appName, databasePassword, databaseUser, serverId } = mongo;

		const { objectPath } = normalizeRestoreBackupFile(backupInput.backupFile, [
			".bson.gz",
			".bson.gz.age",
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
		const rcloneCommand = buildRcloneS3Command(
			encrypted ? "cat" : "copyto",
			safeDestination,
			[backupPath],
			s3Options,
		);

		const command = getRestoreCommand({
			appName,
			type: "mongo",
			credentials: {
				database: backupInput.databaseName,
				databaseUser,
				databasePassword,
			},
			restoreType: "database",
			rcloneCommand,
			backupFile: objectPath,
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
			await execAsync(command, encrypted ? { input: ageSecretKey } : undefined);
		}

		emit("Restore completed successfully!");
	} catch (error) {
		console.error(error);
		emit(`Error: ${formatRestoreError(error)}`);
		throw error;
	}
};
