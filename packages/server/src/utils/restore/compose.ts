import type { apiRestoreBackup } from "@dokploy/server/db/schema";
import type { Compose } from "@dokploy/server/services/compose";
import type { Destination } from "@dokploy/server/services/destination";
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

interface DatabaseCredentials {
	databaseUser?: string;
	databasePassword?: string;
}

export const restoreComposeBackup = async (
	compose: Compose,
	destination: Destination,
	backupInput: z.infer<typeof apiRestoreBackup>,
	emit: (log: string) => void,
	ageSecretKey?: string,
) => {
	try {
		if (backupInput.databaseType === "web-server") {
			return;
		}
		const { serverId, appName, composeType } = compose;

		const { objectPath } = normalizeRestoreBackupFile(
			backupInput.backupFile,
			backupInput.databaseType === "mongo"
				? [".bson.gz", ".bson.gz.age"]
				: [".sql.gz", ".sql.gz.age"],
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
		const isMongo =
			backupInput.databaseType === "mongo" ||
			Boolean(backupInput.metadata?.mongo);
		let rcloneCommand: string;
		if (encrypted) {
			rcloneCommand = buildRcloneS3Command(
				"cat",
				safeDestination,
				[backupPath],
				s3Options,
			);
		} else if (isMongo) {
			rcloneCommand = buildRcloneS3Command(
				"copyto",
				safeDestination,
				[backupPath],
				s3Options,
			);
		} else {
			rcloneCommand = `${buildRcloneS3Command(
				"cat",
				safeDestination,
				[backupPath],
				s3Options,
			)} | gunzip`;
		}

		let credentials: DatabaseCredentials = {};

		switch (backupInput.databaseType) {
			case "postgres":
				credentials = {
					databaseUser: backupInput.metadata?.postgres?.databaseUser,
				};
				break;
			case "mariadb":
				credentials = {
					databaseUser: backupInput.metadata?.mariadb?.databaseUser,
					databasePassword: backupInput.metadata?.mariadb?.databasePassword,
				};
				break;
			case "mysql":
				credentials = {
					databasePassword: backupInput.metadata?.mysql?.databaseRootPassword,
				};
				break;
			case "mongo":
				credentials = {
					databaseUser: backupInput.metadata?.mongo?.databaseUser,
					databasePassword: backupInput.metadata?.mongo?.databasePassword,
				};
				break;
		}

		const restoreCommand = getRestoreCommand({
			appName: appName,
			serviceName: backupInput.metadata?.serviceName,
			type: backupInput.databaseType as
				| "postgres"
				| "mariadb"
				| "mysql"
				| "mongo",
			credentials: {
				database: backupInput.databaseName,
				...credentials,
			},
			restoreType: composeType,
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
				restoreCommand,
				undefined,
				encrypted ? { input: ageSecretKey } : undefined,
			);
		} else {
			await execAsync(
				restoreCommand,
				encrypted ? { input: ageSecretKey } : undefined,
			);
		}

		emit("Restore completed successfully!");
	} catch (error) {
		console.error(error);
		emit(`Error: ${formatRestoreError(error)}`);
		throw error;
	}
};
