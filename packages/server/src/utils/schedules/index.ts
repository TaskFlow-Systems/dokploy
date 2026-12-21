import { schedules } from "@dokploy/server/db/schema";
import { eq } from "drizzle-orm";
import { db } from "../../db/index";
import { formatStartupStepError } from "../startup/steps";
import { scheduleJob } from "./utils";

export const initSchedules = async () => {
	const schedulesResult = await db.query.schedules.findMany({
		where: eq(schedules.enabled, true),
		with: {
			server: true,
			application: {
				columns: { applicationId: true, appName: true, serverId: true },
			},
			compose: {
				columns: { composeId: true, appName: true, serverId: true },
			},
			organization: true,
		},
	});

	console.log(`Initializing ${schedulesResult.length} schedules`);
	const errors: unknown[] = [];
	for (const schedule of schedulesResult) {
		try {
			scheduleJob(schedule);
			console.log(
				`Initialized schedule: ${schedule.name} ${schedule.scheduleType} ✅`,
			);
		} catch (error) {
			console.error(`Error initializing schedule ${schedule.name}:`, error);
			errors.push(error);
		}
	}
	if (errors.length > 0) {
		const first = formatStartupStepError(errors[0]);
		throw new Error(
			`${errors.length} of ${schedulesResult.length} schedules failed; first: ${first}`,
		);
	}
};
