import type { BackupSchedule } from "@dokploy/server/services/backup";
import {
	createDeploymentBackup,
	updateDeploymentStatus,
} from "@dokploy/server/services/deployment";
import { findDestinationByIdForOrganization } from "@dokploy/server/services/destination";
import { findEnvironmentById } from "@dokploy/server/services/environment";
import type { Postgres } from "@dokploy/server/services/postgres";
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

export const runPostgresBackup = async (
	postgres: Postgres,
	backup: BackupSchedule,
) => {
	const { name, environmentId, appName } = postgres;
	const environment = await findEnvironmentById(environmentId);
	const project = await findProjectById(environment.projectId);
	const destination = await findDestinationByIdForOrganization(
		backup.destinationId,
		project.organizationId,
	);

	const deployment = await createDeploymentBackup({
		backupId: backup.backupId,
		title: "Initializing Backup",
		description: "Initializing Backup",
	});
	const { prefix } = backup;
	const backupFileName = getBackupFileName(
		backup.customName,
		"sql.gz",
		backup.appName,
	);
	const bucketDestination = `${appName}/${normalizeS3Path(prefix)}${backupFileName}`;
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
		await runBackupCommand(
			backupCommand,
			deployment.logPath,
			postgres.serverId,
		);

		notifyInBackground("database backup", () =>
			sendDatabaseBackupNotifications({
				applicationName: name,
				projectName: project.name,
				databaseType: "postgres",
				type: "success",
				organizationId: project.organizationId,
				databaseName: backup.database,
			}),
		);

		await updateDeploymentStatus(deployment.deploymentId, "done");
	} catch (error) {
		notifyInBackground("database backup", () =>
			sendDatabaseBackupNotifications({
				applicationName: name,
				projectName: project.name,
				databaseType: "postgres",
				type: "error",
				// @ts-expect-error
				errorMessage: error?.message || "Error message not provided",
				organizationId: project.organizationId,
				databaseName: backup.database,
			}),
		);

		await updateDeploymentStatus(deployment.deploymentId, "error");

		throw error;
	} finally {
	}
};
