export * from "./backup";
export * from "./restore";
export * from "./utils";

import { volumeBackups } from "@dokploy/server/db/schema";
import { eq } from "drizzle-orm";
import { db } from "../../db/index";
import { formatStartupStepError } from "../startup/steps";
import { scheduleVolumeBackup } from "./utils";

export const initVolumeBackupsCronJobs = async () => {
	console.log("Setting up volume backups cron jobs....");
	const volumeBackupsResult = await db.query.volumeBackups.findMany({
		where: eq(volumeBackups.enabled, true),
		with: {
			application: { columns: { applicationId: true } },
			compose: { columns: { composeId: true } },
		},
	});

	console.log(`Initializing ${volumeBackupsResult.length} volume backups`);
	const errors: unknown[] = [];
	for (const volumeBackup of volumeBackupsResult) {
		try {
			await scheduleVolumeBackup(volumeBackup.volumeBackupId);
			console.log(
				`Initialized volume backup: ${volumeBackup.name} ${volumeBackup.serviceType} ✅`,
			);
		} catch (error) {
			console.error(
				`Error initializing volume backup ${volumeBackup.name}:`,
				error,
			);
			errors.push(error);
		}
	}
	if (errors.length > 0) {
		const first = formatStartupStepError(errors[0]);
		throw new Error(
			`${errors.length} of ${volumeBackupsResult.length} volume backup crons failed; first: ${first}`,
		);
	}
};
