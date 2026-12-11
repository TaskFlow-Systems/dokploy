import type { BackupSchedule } from "@dokploy/server/services/backup";
import {
	createDeploymentBackup,
	updateDeploymentStatus,
} from "@dokploy/server/services/deployment";
import { findDestinationByIdForOrganization } from "@dokploy/server/services/destination";
import { findEnvironmentById } from "@dokploy/server/services/environment";
import type { Mongo } from "@dokploy/server/services/mongo";
import { findProjectById } from "@dokploy/server/services/project";
import { notifyInBackground } from "@dokploy/server/utils/notifications/background";
import { sendDatabaseBackupNotifications } from "../notifications/database-backup";
import {
	assertRcloneS3DestinationAllowed,
	buildRcloneS3Command,
	getBackupCommand,
	getBackupFileName,
	getRcloneS3Destination,
	normalizeS3Path,
	runBackupCommand,
} from "./utils";

export const runMongoBackup = async (mongo: Mongo, backup: BackupSchedule) => {
	const { environmentId, name, appName } = mongo;
	const environment = await findEnvironmentById(environmentId);
	const project = await findProjectById(environment.projectId);
	const { prefix } = backup;
	const destination = await findDestinationByIdForOrganization(
		backup.destinationId,
		project.organizationId,
	);
	const backupFileName = getBackupFileName(
		backup.customName,
		"bson.gz",
		backup.appName,
	);
	const bucketDestination = `${appName}/${normalizeS3Path(prefix)}${backupFileName}`;
	const deployment = await createDeploymentBackup({
		backupId: backup.backupId,
		title: "MongoDB Backup",
		description: "MongoDB Backup",
	});
	try {
		const safeDestination = await assertRcloneS3DestinationAllowed(destination);
		const rcloneTarget = getRcloneS3Destination(
			safeDestination,
			bucketDestination,
		);
		const rcloneCommand = buildRcloneS3Command("rcat", safeDestination, [
			rcloneTarget,
		]);
		const rcloneDeleteCommand = buildRcloneS3Command(
			"deletefile",
			safeDestination,
			[rcloneTarget],
		);

		const backupCommand = getBackupCommand(
			backup,
			rcloneCommand,
			rcloneDeleteCommand,
			deployment.logPath,
		);

		await runBackupCommand(backupCommand, deployment.logPath, mongo.serverId);

		notifyInBackground("database backup", () =>
			sendDatabaseBackupNotifications({
				applicationName: name,
				projectName: project.name,
				databaseType: "mongodb",
				type: "success",
				organizationId: project.organizationId,
				databaseName: backup.database,
			}),
		);
		await updateDeploymentStatus(deployment.deploymentId, "done");
	} catch (error) {
		console.log(error);
		notifyInBackground("database backup", () =>
			sendDatabaseBackupNotifications({
				applicationName: name,
				projectName: project.name,
				databaseType: "mongodb",
				type: "error",
				// @ts-expect-error
				errorMessage: error?.message || "Error message not provided",
				organizationId: project.organizationId,
				databaseName: backup.database,
			}),
		);
		await updateDeploymentStatus(deployment.deploymentId, "error");
		throw error;
	}
};
