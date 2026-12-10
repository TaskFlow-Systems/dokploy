import type { BackupSchedule } from "@dokploy/server/services/backup";
import type { Compose } from "@dokploy/server/services/compose";
import {
	createDeploymentBackup,
	updateDeploymentStatus,
} from "@dokploy/server/services/deployment";
import { findDestinationByIdForOrganization } from "@dokploy/server/services/destination";
import { findEnvironmentById } from "@dokploy/server/services/environment";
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

export const runComposeBackup = async (
	compose: Compose,
	backup: BackupSchedule,
) => {
	const { environmentId, name, appName } = compose;
	const environment = await findEnvironmentById(environmentId);
	const project = await findProjectById(environment.projectId);
	const { prefix, databaseType, serviceName } = backup;
	const destination = await findDestinationByIdForOrganization(
		backup.destinationId,
		project.organizationId,
	);
	const backupFileName = getBackupFileName(
		backup.customName,
		databaseType === "mongo" ? "bson.gz" : "sql.gz",
		backup.appName,
	);
	const s3AppName = serviceName ? `${appName}_${serviceName}` : appName;
	const bucketDestination = `${s3AppName}/${normalizeS3Path(prefix)}${backupFileName}`;
	const deployment = await createDeploymentBackup({
		backupId: backup.backupId,
		title: "Compose Backup",
		description: "Compose Backup",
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
		await runBackupCommand(backupCommand, deployment.logPath, compose.serverId);

		notifyInBackground("database backup", () =>
			sendDatabaseBackupNotifications({
				applicationName: name,
				projectName: project.name,
				databaseType: getDatabaseType(databaseType),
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
				databaseType: getDatabaseType(databaseType),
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

const getDatabaseType = (databaseType: BackupSchedule["databaseType"]) => {
	if (databaseType === "mongo") {
		return "mongodb";
	}
	if (databaseType === "postgres") {
		return "postgres";
	}
	if (databaseType === "mariadb") {
		return "mariadb";
	}
	if (databaseType === "mysql") {
		return "mysql";
	}
	return "mongodb";
};
