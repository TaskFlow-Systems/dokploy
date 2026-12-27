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
import { eq, inArray, or, sql } from "drizzle-orm";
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

		const result =
			deploymentIdsToCancel.length > 0
				? await tx
						.update(deployments)
						.set({
							status: "cancelled",
						})
						.where(inArray(deployments.deploymentId, deploymentIdsToCancel))
						.returning({
							deploymentId: deployments.deploymentId,
							applicationId: deployments.applicationId,
							composeId: deployments.composeId,
							previewDeploymentId: deployments.previewDeploymentId,
						})
				: [];
		const cancelled = result.length;

		const applicationIds = [
			...new Set(
				result
					.map((deployment) => deployment.applicationId)
					.filter((id): id is string => !!id),
			),
		];
		const composeIds = [
			...new Set(
				result
					.map((deployment) => deployment.composeId)
					.filter((id): id is string => !!id),
			),
		];
		const previewDeploymentIds = [
			...new Set(
				result
					.map((deployment) => deployment.previewDeploymentId)
					.filter((id): id is string => !!id),
			),
		];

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
			.where(
				applicationIds.length > 0
					? or(
							eq(applications.applicationStatus, "running"),
							inArray(applications.applicationId, applicationIds),
						)
					: eq(applications.applicationStatus, "running"),
			);
		await tx
			.update(compose)
			.set({ composeStatus: "idle" })
			.where(
				composeIds.length > 0
					? or(
							eq(compose.composeStatus, "running"),
							inArray(compose.composeId, composeIds),
						)
					: eq(compose.composeStatus, "running"),
			);
		await tx
			.update(previewDeployments)
			.set({ previewStatus: "idle" })
			.where(
				previewDeploymentIds.length > 0
					? or(
							eq(previewDeployments.previewStatus, "running"),
							inArray(
								previewDeployments.previewDeploymentId,
								previewDeploymentIds,
							),
						)
					: eq(previewDeployments.previewStatus, "running"),
			);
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
