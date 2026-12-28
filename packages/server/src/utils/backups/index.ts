import { CLEANUP_CRON_JOB, IS_CLOUD } from "@dokploy/server/constants";
import { member } from "@dokploy/server/db/schema";
import type { BackupSchedule } from "@dokploy/server/services/backup";
import { findDestinationById } from "@dokploy/server/services/destination";
import { findServerById, getAllServers } from "@dokploy/server/services/server";
import { getWebServerSettings } from "@dokploy/server/services/web-server-settings";
import { notifyInBackground } from "@dokploy/server/utils/notifications/background";
import { TRPCError } from "@trpc/server";
import { eq } from "drizzle-orm";
import { scheduledJobs, scheduleJob } from "node-schedule";
import { db } from "../../db/index";
import { startLogCleanup } from "../access-log/handler";
import { guardScheduledRun } from "../crons/guard";
import { cleanupAll } from "../docker/utils";
import { sendDockerCleanupNotifications } from "../notifications/docker-cleanup";
import { execAsync, execAsyncRemote } from "../process/execAsync";
import { quoteShellArgument } from "../shell";
import { formatStartupStepError } from "../startup/steps";
import { redactRcloneCredentials } from "./redact";
import {
	assertRcloneS3DestinationAllowed,
	buildRcloneS3Command,
	buildRcloneS3DeleteXargsCommand,
	getBackupFilesInclude,
	getBackupFolder,
	getRcloneS3Destination,
	getS3CredentialsOptions,
	scheduleBackup,
	shouldRunBackupRetention,
} from "./utils";

export const initPanelDockerCleanupCron = async () => {
	const webServerSettings = await getWebServerSettings();

	if (webServerSettings?.enableDockerCleanup) {
		scheduleJob(
			"docker-cleanup",
			CLEANUP_CRON_JOB,
			guardScheduledRun("docker-cleanup", async () => {
				console.log(
					`Docker Cleanup ${new Date().toLocaleString()}]  Running docker cleanup`,
				);

				await cleanupAll();

				const owner = await db.query.member.findFirst({
					where: eq(member.role, "owner"),
				});
				if (owner) {
					notifyInBackground("docker cleanup", () =>
						sendDockerCleanupNotifications(owner.organizationId),
					);
				}
			}),
		);
	}
};

export const initServerDockerCleanupCrons = async () => {
	const servers = await getAllServers();
	const enabledServers = servers.filter((server) => server.enableDockerCleanup);
	const errors: unknown[] = [];

	for (const server of enabledServers) {
		const { serverId } = server;
		try {
			scheduleJob(
				serverId,
				CLEANUP_CRON_JOB,
				guardScheduledRun(serverId, async () => {
					let currentServer: Awaited<ReturnType<typeof findServerById>>;
					try {
						currentServer = await findServerById(serverId);
					} catch (error) {
						if (error instanceof TRPCError && error.code === "NOT_FOUND") {
							scheduledJobs[serverId]?.cancel();
							return;
						}
						throw error;
					}
					if (!currentServer.enableDockerCleanup) {
						scheduledJobs[serverId]?.cancel();
						return;
					}
					console.log(
						`SERVER-BACKUP[${new Date().toLocaleString()}] Running Cleanup ${currentServer.name}`,
					);

					await cleanupAll(serverId);

					notifyInBackground("docker cleanup", () =>
						sendDockerCleanupNotifications(
							currentServer.organizationId,
							`Docker cleanup for Server ${currentServer.name} (${serverId})`,
						),
					);
				}),
			);
		} catch (error) {
			console.error(`[Backup] ${error}`);
			errors.push(error);
		}
	}

	if (errors.length > 0) {
		const first = formatStartupStepError(errors[0]);
		throw new Error(
			`${errors.length} of ${enabledServers.length} server docker cleanup crons failed; first: ${first}`,
		);
	}
};

export const initDatabaseBackupCrons = async () => {
	const backups = await db.query.backups.findMany({
		with: {
			destination: true,
			postgres: true,
			mariadb: true,
			mysql: true,
			mongo: true,
			libsql: true,
			user: true,
			compose: true,
		},
	});

	const enabledBackups = backups.filter((backup) => backup.enabled);
	const errors: unknown[] = [];
	for (const backup of enabledBackups) {
		try {
			scheduleBackup(backup);
			console.log(
				`[Backup] ${backup.databaseType} Enabled with cron: [${backup.schedule}]`,
			);
		} catch (error) {
			console.error(`[Backup] ${backup.databaseType} Error`, error);
			errors.push(error);
		}
	}

	if (errors.length > 0) {
		const first = formatStartupStepError(errors[0]);
		throw new Error(
			`${errors.length} of ${enabledBackups.length} database backup crons failed; first: ${first}`,
		);
	}
};

export const initLogCleanupCron = async () => {
	const webServerSettings = await getWebServerSettings();

	if (webServerSettings?.logCleanupCron) {
		console.log(
			"Starting log requests cleanup",
			webServerSettings.logCleanupCron,
		);
		const started = await startLogCleanup(webServerSettings.logCleanupCron);
		if (!started) {
			throw new Error(
				`Failed to start log cleanup cron (${webServerSettings.logCleanupCron})`,
			);
		}
	}
};

export const keepLatestNBackups = async (
	backup: BackupSchedule,
	serverId?: string | null,
) => {
	// 0 also immediately returns which is good as the empty "keep latest" field in the UI
	// is saved as 0 in the database
	if (!shouldRunBackupRetention(backup.keepLatestCount)) {
		return;
	}
	// The panel host is shared in the cloud, so retention runs only on a server.
	if (IS_CLOUD && !serverId) {
		return;
	}

	try {
		const destination = await assertRcloneS3DestinationAllowed(
			await findDestinationById(backup.destinationId),
		);
		const s3Options = await getS3CredentialsOptions(serverId, destination);
		const backupFilesPath = getRcloneS3Destination(
			destination,
			getBackupFolder(backup),
		);
		// --files-only --include: only this backup's own files are touched by rclone
		// sort by server mtime: custom names break lexical order
		const rcloneList = buildRcloneS3Command(
			"lsf",
			destination,
			[
				"--files-only",
				"--include",
				getBackupFilesInclude(backup),
				"--format",
				"tp",
				"--use-server-modtime",
				backupFilesPath,
			],
			s3Options,
		);
		// when we pipe the above command with this one, we only get the list of files we want to delete
		const sortAndPickUnwantedBackups = `sort -r | tail -n +$((${backup.keepLatestCount}+1)) | cut -d';' -f2- | xargs -I{}`;
		// this command deletes the files
		// the object name from xargs is passed as $1, not interpolated into shell code
		const rcloneDelete = buildRcloneS3DeleteXargsCommand(
			destination,
			backupFilesPath,
			s3Options,
		);

		const rcloneCommand = `${rcloneList} | ${sortAndPickUnwantedBackups} sh -c ${quoteShellArgument(rcloneDelete)} _ {}`;

		if (serverId) {
			await execAsyncRemote(serverId, rcloneCommand);
		} else {
			await execAsync(rcloneCommand);
		}
	} catch (error) {
		console.error(redactRcloneCredentials(String(error)));
	}
};
