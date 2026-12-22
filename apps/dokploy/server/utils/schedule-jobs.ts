import { IS_CLOUD } from "@dokploy/server/constants";
import { findSchedulesByOwner } from "@dokploy/server/services/schedule";
import { removeScheduleJobsByOwner } from "@dokploy/server/utils/schedules/utils";
import { runBestEffort } from "@dokploy/server/utils/servers/best-effort";
import { removeJob } from "@/server/utils/backup";

// Schedule rows are deleted by cascade with their owner, so the jobs have to
// be cancelled before the owner goes. A failure here must not block the delete
// or prevent cancelling the remaining jobs.
export const cancelScheduleJobsByOwner = async (owner: {
	applicationId?: string;
	composeId?: string;
	serverId?: string;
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
