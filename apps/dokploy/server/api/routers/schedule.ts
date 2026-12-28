import { IS_CLOUD, removeScheduleJob, scheduleJob } from "@dokploy/server";
import { db } from "@dokploy/server/db";
import { deployments } from "@dokploy/server/db/schema/deployment";
import {
	createScheduleSchema,
	databaseScheduleTypes,
	type ScheduleType,
	schedules,
	scheduleType,
	updateScheduleSchema,
} from "@dokploy/server/db/schema/schedule";
import { runCommand } from "@dokploy/server/index";
import {
	checkPermission,
	checkServicePermissionAndAccess,
	findMemberByUserId,
} from "@dokploy/server/services/permission";
import {
	assertHostScheduleAccess,
	assertScheduleTarget,
	createSchedule,
	deleteSchedule,
	findScheduleById,
	getScheduleServiceId,
	isDatabaseSchedule,
	isServiceSchedule,
	updateSchedule,
} from "@dokploy/server/services/schedule";
import { signScheduledQueueJob } from "@dokploy/server/utils/schedules/signed-job";
import { redactServiceRelationSecrets } from "@dokploy/server/utils/security/redaction";
import { TRPCError } from "@trpc/server";
import { asc, desc, eq } from "drizzle-orm";
import { z } from "zod";
import { assertBrowserSession } from "@/server/api/utils/api-key-session";
import { audit } from "@/server/api/utils/audit";
import { assertTargetServerAccess } from "@/server/api/utils/placement-access";
import { assertScheduledJobLimit } from "@/server/api/utils/plan-limits";
import {
	removeJob,
	removeSignedJob,
	schedule,
	updateJob,
} from "@/server/utils/backup";
import { createTRPCRouter, protectedProcedure } from "../trpc";

const scheduleBindingError = () =>
	new TRPCError({
		code: "FORBIDDEN",
		message: "Changing schedule service or server binding is not allowed.",
	});

const resolveCreateScheduleType = (input: {
	applicationId?: string | null;
	composeId?: string | null;
	postgresId?: string | null;
	mysqlId?: string | null;
	mariadbId?: string | null;
	mongoId?: string | null;
	redisId?: string | null;
	libsqlId?: string | null;
	scheduleType?: ScheduleType;
}): ScheduleType => {
	if (input.applicationId && input.composeId) {
		throw scheduleBindingError();
	}

	if (input.applicationId) {
		if (
			input.scheduleType &&
			input.scheduleType !== "application" &&
			!isDatabaseSchedule(input.scheduleType)
		) {
			throw scheduleBindingError();
		}
		return input.scheduleType ?? "application";
	}

	if (input.composeId) {
		if (
			input.scheduleType &&
			input.scheduleType !== "compose" &&
			!isDatabaseSchedule(input.scheduleType)
		) {
			throw scheduleBindingError();
		}
		return input.scheduleType ?? "compose";
	}

	const databaseType = databaseScheduleTypes.find((type) => input[`${type}Id`]);
	if (databaseType) {
		if (
			input.scheduleType === "server" ||
			input.scheduleType === "dokploy-server"
		) {
			throw scheduleBindingError();
		}
		return input.scheduleType ?? databaseType;
	}

	if (
		!input.scheduleType ||
		input.scheduleType === "application" ||
		input.scheduleType === "compose"
	) {
		throw scheduleBindingError();
	}

	return input.scheduleType;
};

const assertScheduleBindingUnchanged = (
	existingSchedule: Awaited<ReturnType<typeof findScheduleById>>,
	input: z.infer<typeof updateScheduleSchema>,
) => {
	const fields = [
		"scheduleType",
		"applicationId",
		"composeId",
		"postgresId",
		"mysqlId",
		"mariadbId",
		"mongoId",
		"redisId",
		"libsqlId",
		"serverId",
	] as const;

	for (const field of fields) {
		const inputValue = input[field];
		if (
			inputValue !== undefined &&
			inputValue !== (existingSchedule[field] ?? null)
		) {
			throw scheduleBindingError();
		}
	}
};

const assertServerLevelScheduleAccess = async (
	ctx: {
		user: { id: string; role: string };
		session: { userId: string; activeOrganizationId: string };
	},
	scheduleItem: Awaited<ReturnType<typeof findScheduleById>>,
) => {
	if (
		scheduleItem.scheduleType !== "server" &&
		scheduleItem.scheduleType !== "dokploy-server"
	) {
		return;
	}

	if (scheduleItem.scheduleType === "dokploy-server") {
		if (IS_CLOUD) {
			throw new TRPCError({
				code: "FORBIDDEN",
				message: "Host-level schedules are not available in the cloud version.",
			});
		}

		if (scheduleItem.organizationId !== ctx.session.activeOrganizationId) {
			throw new TRPCError({
				code: "FORBIDDEN",
				message: "You are not allowed to access this host-level schedule.",
			});
		}
	}

	const member = await findMemberByUserId(
		ctx.user.id,
		ctx.session.activeOrganizationId,
	);
	if (member.role !== "owner" && member.role !== "admin") {
		throw new TRPCError({
			code: "FORBIDDEN",
			message: "Only owners and admins can manage server-level schedules.",
		});
	}

	if (scheduleItem.scheduleType === "server" && scheduleItem.serverId) {
		await assertTargetServerAccess(ctx, scheduleItem.serverId);
	}
};

export const scheduleRouter = createTRPCRouter({
	create: protectedProcedure
		.input(createScheduleSchema)
		.mutation(async ({ input, ctx }) => {
			const scheduleType = resolveCreateScheduleType(input);
			assertScheduleTarget({ ...input, scheduleType });
			if (isDatabaseSchedule(scheduleType)) {
				assertBrowserSession(ctx);
			}
			const serviceId = getScheduleServiceId({ ...input, scheduleType });
			if (serviceId) {
				await checkServicePermissionAndAccess(ctx, serviceId, {
					schedule: ["create"],
				});
				if (IS_CLOUD) {
					await assertScheduledJobLimit(
						ctx.session.activeOrganizationId,
						isServiceSchedule(scheduleType) ? scheduleType : "application",
						serviceId,
					);
				}
			} else {
				await checkPermission(ctx, { schedule: ["create"] });
				await assertHostScheduleAccess(ctx, scheduleType, input.serverId);

				if (IS_CLOUD && input.scheduleType === "server" && input.serverId) {
					await assertScheduledJobLimit(
						ctx.session.activeOrganizationId,
						"server",
						input.serverId,
					);
					const member = await findMemberByUserId(
						ctx.user.id,
						ctx.session.activeOrganizationId,
					);
					if (member.role !== "owner" && member.role !== "admin") {
						throw new TRPCError({
							code: "FORBIDDEN",
							message:
								"Only owners and admins can manage server-level schedules.",
						});
					}
				}

				if (input.scheduleType === "server" && input.serverId) {
					await assertTargetServerAccess(ctx, input.serverId);
					if (IS_CLOUD) {
						await assertScheduledJobLimit(
							ctx.session.activeOrganizationId,
							"server",
							input.serverId,
						);
					}
				}
			}
			const newSchedule = await createSchedule({
				...input,
				scheduleType,
				...(scheduleType === "dokploy-server" && {
					organizationId: ctx.session.activeOrganizationId,
				}),
			});

			if (newSchedule?.enabled) {
				if (IS_CLOUD) {
					await schedule({
						scheduleId: newSchedule.scheduleId,
						type: "schedule",
						cronSchedule: newSchedule.cronExpression,
						timezone: newSchedule.timezone,
					});
				} else {
					scheduleJob(newSchedule);
				}
			}
			await audit(ctx, {
				action: "create",
				resourceType: "schedule",
				resourceId: newSchedule?.scheduleId,
				resourceName: newSchedule?.name,
			});
			return newSchedule;
		}),

	update: protectedProcedure
		.input(updateScheduleSchema)
		.mutation(async ({ input, ctx }) => {
			const existingSchedule = await findScheduleById(input.scheduleId);
			const target = {
				scheduleType: existingSchedule.scheduleType,
				applicationId: existingSchedule.applicationId,
				composeId: existingSchedule.composeId,
				serverId: existingSchedule.serverId,
				postgresId: existingSchedule.postgresId,
				mysqlId: existingSchedule.mysqlId,
				mariadbId: existingSchedule.mariadbId,
				mongoId: existingSchedule.mongoId,
				redisId: existingSchedule.redisId,
				libsqlId: existingSchedule.libsqlId,
			};
			await assertHostScheduleAccess(
				ctx,
				existingSchedule.scheduleType,
				existingSchedule.serverId,
			);

			const serviceId = getScheduleServiceId(existingSchedule);
			if (serviceId) {
				await checkServicePermissionAndAccess(ctx, serviceId, {
					schedule: ["update"],
				});
			} else {
				await checkPermission(ctx, { schedule: ["update"] });
				await assertServerLevelScheduleAccess(ctx, existingSchedule);
			}
			if (
				isDatabaseSchedule(existingSchedule.scheduleType) ||
				isDatabaseSchedule(input.scheduleType)
			) {
				assertBrowserSession(ctx);
			}
			// After the access checks, so a caller without access cannot probe which
			// target a schedule has.
			assertScheduleBindingUnchanged(existingSchedule, input);
			const signedRemovalJob =
				IS_CLOUD && existingSchedule.enabled
					? await signScheduledQueueJob(
							{
								scheduleId: existingSchedule.scheduleId,
								type: "schedule",
								cronSchedule: existingSchedule.cronExpression,
								timezone: existingSchedule.timezone ?? undefined,
							},
							{
								operation: "remove",
								requireEnabled: false,
								requireActiveServer: false,
							},
						)
					: null;
			const updatedSchedule = await updateSchedule({ ...input, ...target });

			if (IS_CLOUD) {
				if (updatedSchedule?.enabled) {
					await updateJob({
						scheduleId: updatedSchedule.scheduleId,
						type: "schedule",
						cronSchedule: updatedSchedule.cronExpression,
						timezone: updatedSchedule.timezone,
					});
				} else if (signedRemovalJob) {
					await removeSignedJob(signedRemovalJob);
				}
			} else {
				if (updatedSchedule?.enabled) {
					removeScheduleJob(updatedSchedule.scheduleId);
					scheduleJob(updatedSchedule);
				} else {
					removeScheduleJob(updatedSchedule.scheduleId);
				}
			}
			await audit(ctx, {
				action: "update",
				resourceType: "schedule",
				resourceId: updatedSchedule.scheduleId,
				resourceName: updatedSchedule.name,
			});
			return updatedSchedule;
		}),

	delete: protectedProcedure
		.input(z.object({ scheduleId: z.string() }))
		.mutation(async ({ input, ctx }) => {
			const scheduleItem = await findScheduleById(input.scheduleId);
			await assertHostScheduleAccess(
				ctx,
				scheduleItem.scheduleType,
				scheduleItem.serverId,
			);

			const serviceId = getScheduleServiceId(scheduleItem);
			if (serviceId) {
				await checkServicePermissionAndAccess(ctx, serviceId, {
					schedule: ["delete"],
				});
			} else {
				await checkPermission(ctx, { schedule: ["delete"] });
				await assertServerLevelScheduleAccess(ctx, scheduleItem);
			}
			if (IS_CLOUD) {
				await removeJob({
					cronSchedule: scheduleItem.cronExpression,
					scheduleId: scheduleItem.scheduleId,
					type: "schedule",
					timezone: scheduleItem.timezone,
				});
			} else {
				removeScheduleJob(scheduleItem.scheduleId);
			}
			await deleteSchedule(input.scheduleId);
			await audit(ctx, {
				action: "delete",
				resourceType: "schedule",
				resourceId: scheduleItem.scheduleId,
				resourceName: scheduleItem.name,
			});
			return true;
		}),

	list: protectedProcedure
		.input(
			z.object({
				id: z.string(),
				scheduleType: z.enum(scheduleType.enumValues),
			}),
		)
		.query(async ({ input, ctx }) => {
			if (isServiceSchedule(input.scheduleType)) {
				await checkServicePermissionAndAccess(ctx, input.id, {
					schedule: ["read"],
				});
			} else {
				await checkPermission(ctx, { schedule: ["read"] });

				if (input.scheduleType === "server") {
					await assertTargetServerAccess(ctx, input.id);
				}

				const member = await findMemberByUserId(
					ctx.user.id,
					ctx.session.activeOrganizationId,
				);
				if (member.role !== "owner" && member.role !== "admin") {
					throw new TRPCError({
						code: "FORBIDDEN",
						message: "Only owners and admins can list host-level schedules.",
					});
				}
			}
			const where = {
				application: eq(schedules.applicationId, input.id),
				compose: eq(schedules.composeId, input.id),
				postgres: eq(schedules.postgresId, input.id),
				mysql: eq(schedules.mysqlId, input.id),
				mariadb: eq(schedules.mariadbId, input.id),
				mongo: eq(schedules.mongoId, input.id),
				redis: eq(schedules.redisId, input.id),
				libsql: eq(schedules.libsqlId, input.id),
				server: eq(schedules.serverId, input.id),
				"dokploy-server": eq(
					schedules.organizationId,
					ctx.session.activeOrganizationId,
				),
			};
			const scheduleList = await db.query.schedules.findMany({
				where: where[input.scheduleType],
				orderBy: [asc(schedules.createdAt)],
				with: {
					application: {
						columns: {
							applicationId: true,
							appName: true,
							name: true,
							serverId: true,
						},
					},
					server: true,
					compose: {
						columns: {
							composeId: true,
							appName: true,
							name: true,
							serverId: true,
						},
					},
					postgres: { columns: { serverId: true } },
					mysql: { columns: { serverId: true } },
					mariadb: { columns: { serverId: true } },
					mongo: { columns: { serverId: true } },
					redis: { columns: { serverId: true } },
					libsql: { columns: { serverId: true } },
					deployments: {
						orderBy: [desc(deployments.createdAt)],
					},
				},
			});
			return scheduleList.map((item) => redactServiceRelationSecrets(item));
		}),

	one: protectedProcedure
		.input(z.object({ scheduleId: z.string() }))
		.query(async ({ input, ctx }) => {
			const schedule = await findScheduleById(input.scheduleId);
			const serviceId = getScheduleServiceId(schedule);
			if (serviceId) {
				await checkServicePermissionAndAccess(ctx, serviceId, {
					schedule: ["read"],
				});
			} else {
				await checkPermission(ctx, { schedule: ["read"] });
				await assertServerLevelScheduleAccess(ctx, schedule);
			}
			await assertHostScheduleAccess(
				ctx,
				schedule.scheduleType,
				schedule.serverId,
			);
			return redactServiceRelationSecrets(schedule);
		}),

	runManually: protectedProcedure
		.input(z.object({ scheduleId: z.string().min(1) }))
		.mutation(async ({ input, ctx }) => {
			const scheduleItem = await findScheduleById(input.scheduleId);
			await assertHostScheduleAccess(
				ctx,
				scheduleItem.scheduleType,
				scheduleItem.serverId,
			);

			const serviceId = getScheduleServiceId(scheduleItem);
			if (serviceId) {
				await checkServicePermissionAndAccess(ctx, serviceId, {
					schedule: ["create"],
				});
			} else {
				await checkPermission(ctx, { schedule: ["create"] });
				await assertServerLevelScheduleAccess(ctx, scheduleItem);
			}
			if (isDatabaseSchedule(scheduleItem.scheduleType)) {
				assertBrowserSession(ctx);
			}
			try {
				const deployment = await runCommand(input.scheduleId);
				await audit(ctx, {
					action: "run",
					resourceType: "schedule",
					resourceId: input.scheduleId,
				});
				return {
					status: deployment.status,
					deploymentId: deployment.deploymentId,
					logPath: deployment.logPath,
				};
			} catch (error) {
				throw new TRPCError({
					code: "INTERNAL_SERVER_ERROR",
					message:
						error instanceof Error ? error.message : "Error running schedule",
				});
			}
		}),
});
