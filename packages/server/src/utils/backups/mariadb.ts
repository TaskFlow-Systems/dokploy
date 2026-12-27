import type { BackupSchedule } from "@dokploy/server/services/backup";
import {
	createDeploymentBackup,
	updateDeploymentStatus,
} from "@dokploy/server/services/deployment";
import { findDestinationByIdForOrganization } from "@dokploy/server/services/destination";
import { findEnvironmentById } from "@dokploy/server/services/environment";
import type { Mariadb } from "@dokploy/server/services/mariadb";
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

export const runMariadbBackup = async (
	mariadb: Mariadb,
	backup: BackupSchedule,
) => {
	const { environmentId, name, appName } = mariadb;
	const environment = await findEnvironmentById(environmentId);
	const project = await findProjectById(environment.projectId);
	const { prefix } = backup;
	const destination = await findDestinationByIdForOrganization(
		backup.destinationId,
		project.organizationId,
	);
	const backupFileName = getBackupFileName(
		backup.customName,
		"sql.gz",
		backup.appName,
	);
	const bucketDestination = `${appName}/${normalizeS3Path(prefix)}${backupFileName}`;
	const deployment = await createDeploymentBackup({
		backupId: backup.backupId,
		title: "MariaDB Backup",
		description: "MariaDB Backup",
	});
	try {
		const safeDestination = await assertRcloneS3DestinationAllowed(destination);
		const s3Options = await getS3CredentialsOptions(
			mariadb.serverId,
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
			mariadb.serverId,
			{ encrypted },
		);

		notifyInBackground("database backup", () =>
			sendDatabaseBackupNotifications({
				applicationName: name,
				projectName: project.name,
				databaseType: "mariadb",
				type: "success",
				organizationId: project.organizationId,
				projectId: project.projectId,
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
				databaseType: "mariadb",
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
	}
};
