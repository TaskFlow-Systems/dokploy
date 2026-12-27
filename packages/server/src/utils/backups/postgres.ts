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
	buildBackupUploadCommands,
	getBackupCommand,
	getBackupFileName,
	getS3CredentialsOptions,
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
		const s3Options = await getS3CredentialsOptions(
			postgres.serverId,
			safeDestination,
		);
		const { encrypted, uploadCommand, deleteCommand } =
			buildBackupUploadCommands(safeDestination, bucketDestination, s3Options);

		const backupCommand = getBackupCommand(
			backup,
			uploadCommand,
			deleteCommand,
			deployment.logPath,
			{ encrypted },
		);
		await runBackupCommand(
			backupCommand,
			deployment.logPath,
			postgres.serverId,
			{ encrypted },
		);

		notifyInBackground("database backup", () =>
			sendDatabaseBackupNotifications({
				applicationName: name,
				projectName: project.name,
				databaseType: "postgres",
				type: "success",
				organizationId: project.organizationId,
				projectId: project.projectId,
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
				projectId: project.projectId,
				databaseName: backup.database,
			}),
		);

		await updateDeploymentStatus(deployment.deploymentId, "error");

		throw error;
	} finally {
	}
};
