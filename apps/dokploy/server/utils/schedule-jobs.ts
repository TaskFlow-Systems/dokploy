import { IS_CLOUD } from "@dokploy/server/constants";
import { findSchedulesByOwner } from "@dokploy/server/services/schedule";
import {
	findVolumeBackupsByOwner,
	type VolumeBackupOwner,
} from "@dokploy/server/services/volume-backups";
import { removeScheduleJobsByOwner } from "@dokploy/server/utils/schedules/utils";
import { runBestEffort } from "@dokploy/server/utils/servers/best-effort";
import { removeVolumeBackupJob } from "@dokploy/server/utils/volume-backups/utils";
import { removeJob } from "@/server/utils/backup";

// Schedule rows are deleted by cascade with their owner, so the jobs have to
// be cancelled before the owner goes. A failure here must not block the delete
// or prevent cancelling the remaining jobs.
export const cancelScheduleJobsByOwner = async (owner: {
	applicationId?: string;
	composeId?: string;
	serverId?: string;
	postgresId?: string;
	mysqlId?: string;
	mariadbId?: string;
	mongoId?: string;
	redisId?: string;
	libsqlId?: string;
}) => {
	await runBestEffort("cancel schedule jobs", async () => {
		if (!IS_CLOUD) {
			await removeScheduleJobsByOwner(owner);
			return;
		}
		for (const ownedSchedule of await findSchedulesByOwner(owner)) {
			await runBestEffort(
				`cancel schedule job ${ownedSchedule.scheduleId}`,
				() =>
					removeJob({
						cronSchedule: ownedSchedule.cronExpression,
						scheduleId: ownedSchedule.scheduleId,
						type: "schedule",
						timezone: ownedSchedule.timezone,
					}),
			);
		}
	});
};

export const cancelVolumeBackupJobsByOwner = async (
	owner: VolumeBackupOwner,
) => {
	await runBestEffort("cancel volume backup jobs", async () => {
		for (const vb of await findVolumeBackupsByOwner(owner)) {
			await runBestEffort(
				`cancel volume backup job ${vb.volumeBackupId}`,
				async () => {
					if (IS_CLOUD) {
						await removeJob({
							cronSchedule: vb.cronExpression,
							volumeBackupId: vb.volumeBackupId,
							type: "volume-backup",
						});
					} else {
						await removeVolumeBackupJob(vb.volumeBackupId);
					}
				},
			);
		}
	});
};
