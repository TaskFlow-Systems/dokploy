import {
	createDeploymentVolumeBackup,
	updateDeploymentStatus,
} from "@dokploy/server/services/deployment";
import {
	findDestinationById,
	findDestinationByIdForOrganization,
} from "@dokploy/server/services/destination";
import { findVolumeBackupById } from "@dokploy/server/services/volume-backups";
import { guardScheduledRun } from "@dokploy/server/utils/crons/guard";
import { notifyInBackground } from "@dokploy/server/utils/notifications/background";
import {
	execAsync,
	execAsyncRemote,
} from "@dokploy/server/utils/process/execAsync";
import { formatCommandFailure } from "@dokploy/server/utils/process/failure-message";
import { quoteShellArgument } from "@dokploy/server/utils/shell";
import { scheduledJobs, scheduleJob } from "node-schedule";
import {
	buildAgeVersionPreflight,
	ensureAge,
	hasAgeRecipients,
	isAgeMissingError,
} from "../backups/age";
import {
	appendBackupErrorOutput,
	assertRcloneS3DestinationAllowed,
	buildRcloneS3Command,
	buildRcloneS3DeleteXargsCommand,
	getRcloneS3Destination,
	normalizeS3Path,
	shouldRunBackupRetention,
} from "../backups/utils";
import { sendVolumeBackupNotifications } from "../notifications/volume-backup";
import { wrapBashPipefail } from "../restore/safe-input";
import {
	backupVolume,
	getVolumeServiceAppName,
	resolveVolumeBackupServerId,
} from "./backup";

// Helper functions to extract project info from volume backup
const getProjectName = (
	volumeBackup: Awaited<ReturnType<typeof findVolumeBackupById>>,
): string => {
	const services = [
		volumeBackup.application,
		volumeBackup.compose,
		volumeBackup.postgres,
		volumeBackup.mysql,
		volumeBackup.mariadb,
		volumeBackup.mongo,
		volumeBackup.redis,
		volumeBackup.libsql,
	];

	for (const service of services) {
		if (service?.environment?.project?.name) {
			return service.environment.project.name;
		}
	}

	return "Unknown Project";
};

const getOrganizationId = (
	volumeBackup: Awaited<ReturnType<typeof findVolumeBackupById>>,
): string => {
	const services = [
		volumeBackup.application,
		volumeBackup.compose,
		volumeBackup.postgres,
		volumeBackup.mysql,
		volumeBackup.mariadb,
		volumeBackup.mongo,
		volumeBackup.redis,
		volumeBackup.libsql,
	];

	for (const service of services) {
		if (service?.environment?.project?.organizationId) {
			return service.environment.project.organizationId;
		}
	}

	return "";
};

export const scheduleVolumeBackup = async (volumeBackupId: string) => {
	const volumeBackup = await findVolumeBackupById(volumeBackupId);
	// runVolumeBackup has already marked the deployment and sent the
	// notification; nobody awaits a scheduled run.
	scheduleJob(
		volumeBackupId,
		volumeBackup.cronExpression,
		guardScheduledRun(volumeBackupId, () => runVolumeBackup(volumeBackupId)),
	);
};

export const removeVolumeBackupJob = async (volumeBackupId: string) => {
	const currentJob = scheduledJobs[volumeBackupId];
	currentJob?.cancel();
};

const cleanupOldVolumeBackups = async (
	volumeBackup: Awaited<ReturnType<typeof findVolumeBackupById>>,
	serverId?: string | null,
) => {
	const { keepLatestCount, prefix, volumeName } = volumeBackup;
	const destination = await findDestinationById(volumeBackup.destinationId);

	if (!shouldRunBackupRetention(keepLatestCount)) {
		return;
	}

	try {
		const safeDestination = await assertRcloneS3DestinationAllowed(destination);
		const s3AppName = getVolumeServiceAppName(volumeBackup);
		const backupFilesPath = getRcloneS3Destination(
			safeDestination,
			`${s3AppName}/${normalizeS3Path(prefix || "")}`,
		);
		const listCommand = buildRcloneS3Command("lsf", safeDestination, [
			"--include",
			`{${volumeName}-*.tar,${volumeName}-*.tar.age}`,
			backupFilesPath,
		]);
		const sortAndPick = `sort -r | tail -n +$((${keepLatestCount}+1)) | xargs -I{}`;
		const deleteCommand = buildRcloneS3DeleteXargsCommand(
			safeDestination,
			backupFilesPath,
		);
		const fullCommand = `${listCommand} | ${sortAndPick} sh -c ${quoteShellArgument(deleteCommand)} _ {}`;

		if (serverId) {
			await execAsyncRemote(serverId, fullCommand);
		} else {
			await execAsync(fullCommand);
		}
	} catch (error) {
		console.error("Volume backup retention error", error);
	}
};

export const runVolumeBackup = async (volumeBackupId: string) => {
	const volumeBackup = await findVolumeBackupById(volumeBackupId);
	const serverId = resolveVolumeBackupServerId(volumeBackup);
	const projectName = getProjectName(volumeBackup);
	const organizationId = getOrganizationId(volumeBackup);
	const destination = await findDestinationByIdForOrganization(
		volumeBackup.destinationId,
		organizationId,
	);
	const deployment = await createDeploymentVolumeBackup({
		volumeBackupId: volumeBackup.volumeBackupId,
		title: "Volume Backup",
		description: "Volume Backup",
	});
	try {
		const isEncrypted = hasAgeRecipients(destination);
		const command = await backupVolume(volumeBackup);

		const commandWithLog = `(${command}) >> ${quoteShellArgument(deployment.logPath)} 2>&1`;
		const runnableCommand = isEncrypted
			? wrapBashPipefail(`${buildAgeVersionPreflight()}\n${commandWithLog}`)
			: commandWithLog;
		const executeOnce = async () => {
			if (serverId) {
				await execAsyncRemote(serverId, runnableCommand);
			} else {
				await execAsync(runnableCommand);
			}
		};

		try {
			await executeOnce();
		} catch (error) {
			if (serverId && isEncrypted && isAgeMissingError(error)) {
				try {
					await ensureAge(serverId);
				} catch (ensureError) {
					await appendBackupErrorOutput(
						ensureError,
						deployment.logPath,
						serverId,
					);
					throw ensureError;
				}
				await executeOnce();
			} else {
				if (isEncrypted && isAgeMissingError(error)) {
					await appendBackupErrorOutput(error, deployment.logPath, serverId);
				}
				throw error;
			}
		}

		if (volumeBackup.keepLatestCount && volumeBackup.keepLatestCount > 0) {
			await cleanupOldVolumeBackups(volumeBackup, serverId);
		}

		await updateDeploymentStatus(deployment.deploymentId, "done");

		// Map service type to match notification function expectations
		const mappedServiceType =
			volumeBackup.serviceType === "mongo"
				? "mongodb"
				: volumeBackup.serviceType;

		notifyInBackground("volume backup", () =>
			sendVolumeBackupNotifications({
				projectName,
				applicationName: volumeBackup.name,
				volumeName: volumeBackup.volumeName,
				serviceType: mappedServiceType,
				type: "success",
				organizationId,
			}),
		);
	} catch (error) {
		await updateDeploymentStatus(deployment.deploymentId, "error");

		// Send error notification
		const mappedServiceType =
			volumeBackup.serviceType === "mongo"
				? "mongodb"
				: volumeBackup.serviceType;

		notifyInBackground("volume backup", () =>
			sendVolumeBackupNotifications({
				projectName,
				applicationName: volumeBackup.name,
				volumeName: volumeBackup.volumeName,
				serviceType: mappedServiceType,
				type: "error",
				organizationId,
				errorMessage: formatCommandFailure(error),
			}),
		);

		// The deployment and the notification carry the failure; the caller
		// (a manual run) still has to learn about it.
		throw error;
	}
};
