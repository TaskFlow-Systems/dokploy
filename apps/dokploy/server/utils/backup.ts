import {
	type BackupScheduleList,
	IS_CLOUD,
	removeScheduleBackup,
} from "@dokploy/server/index";
import { postSignedJob } from "@dokploy/server/utils/backups/jobs-service";
import {
	type ScheduledQueueJob,
	type SignedScheduledQueueJob,
	signScheduledQueueJob,
} from "@dokploy/server/utils/schedules/signed-job";
import { runBestEffort } from "@dokploy/server/utils/servers/best-effort";

type QueueJob =
	| {
			type: "backup";
			cronSchedule: string;
			backupId: string;
	  }
	| {
			type: "server";
			cronSchedule: string;
			serverId: string;
	  }
	| {
			type: "schedule";
			cronSchedule: string;
			scheduleId: string;
			timezone?: string | null;
	  }
	| {
			type: "volume-backup";
			cronSchedule: string;
			volumeBackupId: string;
	  };

const normalizeQueueJob = (job: QueueJob): ScheduledQueueJob => {
	if (job.type === "backup") {
		return job;
	}
	if (job.type === "server") {
		return job;
	}
	if (job.type === "volume-backup") {
		return job;
	}
	return {
		type: job.type,
		cronSchedule: job.cronSchedule,
		scheduleId: job.scheduleId,
		timezone: job.timezone ?? undefined,
	};
};

export const schedule = async (job: QueueJob) =>
	postSignedJob(
		"/create-backup",
		await signScheduledQueueJob(normalizeQueueJob(job), {
			operation: "create",
		}),
	);

export const removeJob = async (job: QueueJob) =>
	removeSignedJob(
		await signScheduledQueueJob(normalizeQueueJob(job), {
			operation: "remove",
			requireEnabled: false,
			requireActiveServer: false,
		}),
	);

export const removeSignedJob = (signedJob: SignedScheduledQueueJob) =>
	postSignedJob("/remove-job", signedJob);

export const updateJob = async (job: QueueJob) =>
	postSignedJob(
		"/update-backup",
		await signScheduledQueueJob(normalizeQueueJob(job), {
			operation: "update",
		}),
	);

export const cancelJobs = async (backups: BackupScheduleList) => {
	for (const backup of backups) {
		if (backup.enabled) {
			await runBestEffort(`cancel backup job ${backup.backupId}`, async () => {
				if (IS_CLOUD) {
					await removeJob({
						cronSchedule: backup.schedule,
						backupId: backup.backupId,
						type: "backup",
					});
				} else {
					removeScheduleBackup(backup.backupId);
				}
			});
		}
	}
};
