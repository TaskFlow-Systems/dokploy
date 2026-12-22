import {
	applications,
	compose,
	deploymentOperations,
	deployments,
	libsql,
	mariadb,
	mongo,
	mysql,
	postgres,
	previewDeployments,
	redis,
	schedules,
} from "@dokploy/server/db/schema";
import { eq, inArray, sql } from "drizzle-orm";
import { db } from "../../db/index";

export const initCancelDeployments = async () => {
	console.log("Setting up cancel deployments....");

	const cancelledCount = await db.transaction(async (tx) => {
		// Bound lock wait and query time so a contended table cannot block server.listen indefinitely.
		await tx.execute(sql`SET LOCAL lock_timeout = '10s'`);
		await tx.execute(sql`SET LOCAL statement_timeout = '10s'`);

		const runningDeployments = await tx
			.select({
				deploymentId: deployments.deploymentId,
				scheduleId: deployments.scheduleId,
				scheduleType: schedules.scheduleType,
			})
			.from(deployments)
			.leftJoin(schedules, eq(deployments.scheduleId, schedules.scheduleId))
			.where(eq(deployments.status, "running"));

		const deploymentIdsToCancel = runningDeployments
			.filter(
				(deployment) =>
					!deployment.scheduleId ||
					deployment.scheduleType === "dokploy-server",
			)
			.map((deployment) => deployment.deploymentId);

		let cancelled = 0;
		if (deploymentIdsToCancel.length > 0) {
			const result = await tx
				.update(deployments)
				.set({
					status: "cancelled",
				})
				.where(inArray(deployments.deploymentId, deploymentIdsToCancel))
				.returning({ deploymentId: deployments.deploymentId });
			cancelled = result.length;
		}

		// Reset stuck running rows regardless of deployments: database deploys have no
		// deployment rows, and deployment.reconcile skips running operations.
		const now = new Date().toISOString();
		await tx
			.update(deploymentOperations)
			.set({
				status: "failed",
				finishedAt: now,
				updatedAt: now,
			})
			.where(eq(deploymentOperations.status, "running"));

		await tx
			.update(applications)
			.set({ applicationStatus: "idle" })
			.where(eq(applications.applicationStatus, "running"));
		await tx
			.update(compose)
			.set({ composeStatus: "idle" })
			.where(eq(compose.composeStatus, "running"));
		await tx
			.update(previewDeployments)
			.set({ previewStatus: "idle" })
			.where(eq(previewDeployments.previewStatus, "running"));
		await tx
			.update(postgres)
			.set({ applicationStatus: "idle" })
			.where(eq(postgres.applicationStatus, "running"));
		await tx
			.update(mysql)
			.set({ applicationStatus: "idle" })
			.where(eq(mysql.applicationStatus, "running"));
		await tx
			.update(mariadb)
			.set({ applicationStatus: "idle" })
			.where(eq(mariadb.applicationStatus, "running"));
		await tx
			.update(mongo)
			.set({ applicationStatus: "idle" })
			.where(eq(mongo.applicationStatus, "running"));
		await tx
			.update(redis)
			.set({ applicationStatus: "idle" })
			.where(eq(redis.applicationStatus, "running"));
		await tx
			.update(libsql)
			.set({ applicationStatus: "idle" })
			.where(eq(libsql.applicationStatus, "running"));

		return cancelled;
	});

	console.log(`Cancelled ${cancelledCount} deployments`);
};
