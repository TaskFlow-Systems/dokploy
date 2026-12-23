import {
	COMPONENTS_UPDATE_FAILED,
	CONNECT_TOKEN_TTL_SECONDS,
	createConnectToken,
	createSshKey,
	defaultCommand,
	deleteServer,
	findCloudServerByServerId,
	findCloudServerIds,
	findPlanServersByUserId,
	findServerById,
	findUserById,
	generateSSHKey,
	getAccessibleServerIds,
	getAllContainerStats,
	getContainerProcesses,
	getDokployUrl,
	getPostHogSessionId,
	getPublicIpWithFallback,
	getServicesByServerId,
	getWebServerSettings,
	hardenServer,
	haveActiveServices,
	IS_CLOUD,
	redactServer,
	redactServers,
	removeDeploymentsByServerId,
	removeServerVectorAgent,
	resolveServerMetricsConfigUpdate,
	SERVER_HARDENING_FAILED,
	SERVER_HARDENING_ITEMS,
	serverAudit,
	serverComponentsStatus,
	serverSetup,
	serverValidate,
	setupMonitoring,
	UPDATABLE_COMPONENTS,
	updateServerById,
	updateServerComponents,
	updateUser,
} from "@dokploy/server";
import { db } from "@dokploy/server/db";
import {
	checkPermission,
	findMemberByUserId,
	hasPermission,
} from "@dokploy/server/services/permission";
import { hasValidLicense } from "@dokploy/server/services/proprietary/license-key";
import {
	assertSshKeyAccess,
	findSSHKeyById,
} from "@dokploy/server/services/ssh-key";
import { isRedactedSecretValue } from "@dokploy/server/utils/security/redaction";
import { assertServerDestinationAllowed } from "@dokploy/server/utils/servers/destination";
import { fetchWithPublicEgress } from "@dokploy/server/utils/url/network";
import { TRPCError } from "@trpc/server";
import { observable } from "@trpc/server/observable";
import { and, desc, eq, getTableColumns, isNotNull, sql } from "drizzle-orm";
import { z } from "zod";
import { updateServersBasedOnQuantity } from "@/pages/api/stripe/webhook";
import {
	createTRPCRouter,
	protectedProcedure,
	requireSensitiveVerification,
	withPermission,
} from "@/server/api/trpc";
import { audit } from "@/server/api/utils/audit";
import {
	apiCreateServer,
	apiFindOneServer,
	apiGenerateConnectCommand,
	apiRemoveServer,
	apiUpdateServer,
	apiUpdateServerBuildsConcurrency,
	apiUpdateServerBuildTimeout,
	apiUpdateServerMonitoring,
	applications,
	compose,
	mariadb,
	mongo,
	mysql,
	postgres,
	redis,
	server,
} from "@/server/db/schema";
import { assertBuildsConcurrencyAllowed } from "@/server/queues/concurrency";
import {
	canOwnerCreateMoreServers,
	createServerWithSideEffects,
	readServerSetupLog,
} from "@/server/utils/connect-server";
import { applyDockerCleanupSchedule } from "@/server/utils/docker-cleanup";
import { cancelScheduleJobsByOwner } from "@/server/utils/schedule-jobs";

const getMetricsTarget = async (
	input: { serverId?: string },
	ctx: { session: Parameters<typeof getAccessibleServerIds>[0] },
) => {
	if (input.serverId) {
		const accessibleIds = await getAccessibleServerIds(ctx.session);
		if (!accessibleIds.has(input.serverId)) {
			throw new TRPCError({
				code: "UNAUTHORIZED",
				message: "You are not authorized to access this server",
			});
		}

		const currentServer = await findServerById(input.serverId);
		if (currentServer.organizationId !== ctx.session.activeOrganizationId) {
			throw new TRPCError({
				code: "UNAUTHORIZED",
				message: "You are not authorized to access this server",
			});
		}

		return {
			host: currentServer.ipAddress,
			port: currentServer.metricsConfig?.server?.port,
			token: currentServer.metricsConfig?.server?.token,
		};
	}

	const settings = await getWebServerSettings();
	return {
		host: settings?.serverIp,
		port: settings?.metricsConfig?.server?.port,
		token: settings?.metricsConfig?.server?.token,
	};
};

const assertServerAccess = async (
	ctx: { session: Parameters<typeof getAccessibleServerIds>[0] },
	serverId: string,
) => {
	const accessibleIds = await getAccessibleServerIds(ctx.session);
	if (!accessibleIds.has(serverId)) {
		throw new TRPCError({
			code: "UNAUTHORIZED",
			message: "You are not authorized to access this server",
		});
	}
};

const assertServerSshKeyUseAllowed = async (
	ctx: {
		user: { id: string };
		session: { activeOrganizationId: string };
	},
	sshKeyId: string | null | undefined,
) => {
	if (!sshKeyId) {
		return;
	}

	await checkPermission(ctx, { sshKeys: ["read"] });
	await assertSshKeyAccess(sshKeyId, ctx.session);
};

const assertServerExecuteAllowed = async (ctx: {
	user: { id: string };
	session: { activeOrganizationId: string };
}) => {
	await checkPermission(ctx, { server: ["execute"] });
};

const assertServerCloudDestinationAllowed = async (input: {
	ipAddress: string;
}) => {
	try {
		await assertServerDestinationAllowed(input);
	} catch (error) {
		throw new TRPCError({
			code: "BAD_REQUEST",
			message:
				error instanceof Error
					? error.message
					: "Server address is not allowed in cloud deployments",
		});
	}
};

const buildMetricsRequest = ({
	host,
	port,
	token,
	dataPoints,
}: {
	host?: string | null;
	port?: number | string | null;
	token?: string | null;
	dataPoints: string;
}) => {
	const normalizedHost = host?.trim();
	const normalizedToken = token?.trim();
	const normalizedPort = Number(port);

	if (
		!normalizedHost ||
		!Number.isInteger(normalizedPort) ||
		normalizedPort <= 0 ||
		normalizedPort > 65535 ||
		!normalizedToken
	) {
		throw new TRPCError({
			code: "BAD_REQUEST",
			message: "Monitoring metrics target is not configured",
		});
	}

	const urlHost =
		normalizedHost.includes(":") && !normalizedHost.startsWith("[")
			? `[${normalizedHost}]`
			: normalizedHost;
	const url = new URL(`http://${urlHost}:${normalizedPort}/metrics`);
	url.searchParams.append("limit", dataPoints);

	return {
		url,
		token: normalizedToken,
	};
};

const metricsFetchOptions = {
	allowPrivateNetwork: true,
	fieldName: "Monitoring metrics URL",
} as const;

// Users without server.read only get what the server pickers render
const toServerOptions = async (
	ctx: Parameters<typeof hasPermission>[0],
	servers: (typeof server.$inferSelect)[],
) => {
	await findMemberByUserId(ctx.user.id, ctx.session.activeOrganizationId);
	if (await hasPermission(ctx, { server: ["read"] })) {
		return servers;
	}
	return servers.map(({ serverId, name, ipAddress }) => ({
		serverId,
		name,
		ipAddress,
	}));
};

const assertSshKeyInOrganization = async (
	sshKeyId: string | null | undefined,
	organizationId: string,
) => {
	if (!sshKeyId) return;
	const sshKey = await findSSHKeyById(sshKeyId);
	if (sshKey.organizationId !== organizationId) {
		throw new TRPCError({
			code: "UNAUTHORIZED",
			message: "You are not authorized to use this SSH key",
		});
	}
};

export const serverRouter = createTRPCRouter({
	create: withPermission("server", "create")
		.input(apiCreateServer)
		.mutation(async ({ ctx, input }) => {
			try {
				if (!(await canOwnerCreateMoreServers(ctx.user.ownerId))) {
					throw new TRPCError({
						code: "BAD_REQUEST",
						message: "You cannot create more servers",
					});
				}
				await assertServerCloudDestinationAllowed(input);
				await assertServerSshKeyUseAllowed(ctx, input.sshKeyId);
				const project = await createServerWithSideEffects({
					input,
					organizationId: ctx.session.activeOrganizationId,
					actor: ctx.user,
					ownerId: ctx.user.ownerId,
					sessionId: getPostHogSessionId(ctx.req.headers),
				});
				return redactServer(project);
			} catch (error) {
				if (error instanceof TRPCError) {
					throw error;
				}
				throw new TRPCError({
					code: "BAD_REQUEST",
					message: "Error creating the server",
					cause: error,
				});
			}
		}),

	generateConnectCommand: withPermission("server", "create")
		.input(apiGenerateConnectCommand)
		.mutation(async ({ ctx, input }) => {
			const onboarding = IS_CLOUD && input.onboarding;
			if (!(await canOwnerCreateMoreServers(ctx.user.ownerId))) {
				throw new TRPCError({
					code: "BAD_REQUEST",
					message: "You cannot create more servers",
				});
			}
			if (onboarding) {
				await updateUser(ctx.user.id, { serverConnectFailure: null });
			}
			const organizationId = ctx.session.activeOrganizationId;
			const keys = await generateSSHKey("ed25519");
			const sshKey = await createSshKey({
				name: input.name,
				description: input.description,
				privateKey: keys.privateKey,
				publicKey: keys.publicKey,
				organizationId,
			});
			await audit(ctx, {
				action: "create",
				resourceType: "sshKey",
				resourceId: sshKey.sshKeyId,
				resourceName: sshKey.name,
			});
			const expiresAt =
				Math.floor(Date.now() / 1000) + CONNECT_TOKEN_TTL_SECONDS;
			const token = createConnectToken(
				{
					sshKeyId: sshKey.sshKeyId,
					userId: ctx.user.id,
					expiresAt,
					serverType: input.serverType,
					enableDockerCleanup: input.enableDockerCleanup,
					onboarding,
				},
				keys.privateKey,
			);
			return { token, sshKeyId: sshKey.sshKeyId, expiresAt };
		}),
	connectStatus: withPermission("server", "create")
		.input(z.object({ sshKeyId: z.string().min(1) }))
		.query(async ({ ctx, input }) => {
			await assertSshKeyInOrganization(
				input.sshKeyId,
				ctx.session.activeOrganizationId,
			);
			const connected = await db.query.server.findFirst({
				where: eq(server.sshKeyId, input.sshKeyId),
				columns: { serverId: true, name: true, ipAddress: true },
			});
			return connected ?? null;
		}),

	connectFailure: withPermission("server", "create").query(async ({ ctx }) => {
		const currentUser = await findUserById(ctx.user.id);
		return currentUser.serverConnectFailure;
	}),

	setupLog: withPermission("server", "read")
		.input(apiFindOneServer)
		.query(async ({ ctx, input }) => {
			const target = await findServerById(input.serverId);
			if (target.organizationId !== ctx.session.activeOrganizationId) {
				throw new TRPCError({
					code: "UNAUTHORIZED",
					message: "You are not authorized to access this server",
				});
			}
			const accessibleIds = await getAccessibleServerIds(ctx.session);
			if (!accessibleIds.has(input.serverId)) {
				throw new TRPCError({
					code: "UNAUTHORIZED",
					message: "You are not authorized to access this server",
				});
			}
			return readServerSetupLog(input.serverId);
		}),

	one: withPermission("server", "read")
		.input(apiFindOneServer)
		.query(async ({ input, ctx }) => {
			await assertServerAccess(ctx, input.serverId);
			const server = await findServerById(input.serverId);
			if (server.organizationId !== ctx.session.activeOrganizationId) {
				throw new TRPCError({
					code: "UNAUTHORIZED",
					message: "You are not authorized to access this server",
				});
			}

			return {
				...redactServer(server),
				isCloudServer: !!(await findCloudServerByServerId(server.serverId)),
			};
		}),
	getDefaultCommand: withPermission("server", "read")
		.input(apiFindOneServer)
		.query(async ({ input, ctx }) => {
			await assertServerAccess(ctx, input.serverId);
			const server = await findServerById(input.serverId);
			const isBuildServer = server.serverType === "build";
			return defaultCommand(isBuildServer);
		}),
	getServices: withPermission("server", "read")
		.input(apiFindOneServer)
		.query(async ({ input, ctx }) => {
			const currentServer = await findServerById(input.serverId);
			if (currentServer.organizationId !== ctx.session.activeOrganizationId) {
				throw new TRPCError({
					code: "UNAUTHORIZED",
					message: "You are not authorized to access this server",
				});
			}

			const accessibleIds = await getAccessibleServerIds(ctx.session);
			if (!accessibleIds.has(input.serverId)) {
				throw new TRPCError({
					code: "UNAUTHORIZED",
					message: "You are not authorized to access this server",
				});
			}

			const services = await getServicesByServerId(input.serverId);

			const isPrivileged =
				ctx.user.role === "owner" || ctx.user.role === "admin";
			if (isPrivileged) {
				return services;
			}

			const { accessedServices } = await findMemberByUserId(
				ctx.user.id,
				ctx.session.activeOrganizationId,
			);
			return services.filter((service) =>
				accessedServices.includes(service.id),
			);
		}),
	all: withPermission("server", "read").query(async ({ ctx }) => {
		const accessibleIds = await getAccessibleServerIds(ctx.session);

		const result = await db
			.select({
				...getTableColumns(server),
				totalSum: sql<number>`cast(count(${applications.applicationId}) + count(${compose.composeId}) + count(${redis.redisId}) + count(${mariadb.mariadbId}) + count(${mongo.mongoId}) + count(${mysql.mysqlId}) + count(${postgres.postgresId}) as integer)`,
			})
			.from(server)
			.leftJoin(applications, eq(applications.serverId, server.serverId))
			.leftJoin(compose, eq(compose.serverId, server.serverId))
			.leftJoin(redis, eq(redis.serverId, server.serverId))
			.leftJoin(mariadb, eq(mariadb.serverId, server.serverId))
			.leftJoin(mongo, eq(mongo.serverId, server.serverId))
			.leftJoin(mysql, eq(mysql.serverId, server.serverId))
			.leftJoin(postgres, eq(postgres.serverId, server.serverId))
			.where(eq(server.organizationId, ctx.session.activeOrganizationId))
			.orderBy(desc(server.createdAt))
			.groupBy(server.serverId);

		const cloudServerIds = await findCloudServerIds(
			ctx.session.activeOrganizationId,
		);
		return redactServers(
			result.filter((s) => accessibleIds.has(s.serverId)),
		).map((s) => ({ ...s, isCloudServer: cloudServerIds.has(s.serverId) }));
	}),
	allForPermissions: withPermission("member", "update")
		.use(async ({ ctx, next }) => {
			const licensed = await hasValidLicense(ctx.session.activeOrganizationId);
			if (!licensed) {
				throw new TRPCError({
					code: "FORBIDDEN",
					message: "Valid enterprise license required",
				});
			}
			return next();
		})
		.query(async ({ ctx }) => {
			return await db.query.server.findMany({
				columns: {
					serverId: true,
					name: true,
					ipAddress: true,
					serverType: true,
				},
				orderBy: desc(server.createdAt),
				where: eq(server.organizationId, ctx.session.activeOrganizationId),
			});
		}),
	count: protectedProcedure.query(async ({ ctx }) => {
		const servers = await findPlanServersByUserId(ctx.user.id);
		return servers.length;
	}),
	withSSHKey: protectedProcedure.query(async ({ ctx }) => {
		const accessibleIds = await getAccessibleServerIds(ctx.session);

		const result = await db.query.server.findMany({
			orderBy: desc(server.createdAt),
			where: IS_CLOUD
				? and(
						isNotNull(server.sshKeyId),
						eq(server.organizationId, ctx.session.activeOrganizationId),
						eq(server.serverStatus, "active"),
						eq(server.serverType, "deploy"),
					)
				: and(
						isNotNull(server.sshKeyId),
						eq(server.organizationId, ctx.session.activeOrganizationId),
						eq(server.serverType, "deploy"),
					),
		});
		return toServerOptions(
			ctx,
			redactServers(result.filter((s) => accessibleIds.has(s.serverId))),
		);
	}),
	buildServers: protectedProcedure.query(async ({ ctx }) => {
		const accessibleIds = await getAccessibleServerIds(ctx.session);

		const result = await db.query.server.findMany({
			orderBy: desc(server.createdAt),
			where: IS_CLOUD
				? and(
						isNotNull(server.sshKeyId),
						eq(server.organizationId, ctx.session.activeOrganizationId),
						eq(server.serverStatus, "active"),
						eq(server.serverType, "build"),
					)
				: and(
						isNotNull(server.sshKeyId),
						eq(server.organizationId, ctx.session.activeOrganizationId),
						eq(server.serverType, "build"),
					),
		});
		return toServerOptions(
			ctx,
			redactServers(result.filter((s) => accessibleIds.has(s.serverId))),
		);
	}),
	setup: withPermission("server", "execute")
		.input(apiFindOneServer)
		.mutation(async ({ input, ctx }) => {
			try {
				await assertServerAccess(ctx, input.serverId);
				const server = await findServerById(input.serverId);
				if (server.organizationId !== ctx.session.activeOrganizationId) {
					throw new TRPCError({
						code: "UNAUTHORIZED",
						message: "You are not authorized to setup this server",
					});
				}
				const currentServer = await serverSetup(input.serverId);
				await audit(ctx, {
					action: "update",
					resourceType: "server",
					resourceId: input.serverId,
					resourceName: server.name,
				});
				return currentServer;
			} catch (error) {
				throw error;
			}
		}),
	setupWithLogs: withPermission("server", "execute")
		.meta({
			openapi: {
				path: "/deploy/server-with-logs",
				method: "POST",
				override: true,
				enabled: false,
			},
		})
		.input(apiFindOneServer)
		.subscription(async ({ input, ctx }) => {
			try {
				await assertServerAccess(ctx, input.serverId);
				const server = await findServerById(input.serverId);
				if (server.organizationId !== ctx.session.activeOrganizationId) {
					throw new TRPCError({
						code: "UNAUTHORIZED",
						message: "You are not authorized to setup this server",
					});
				}
				return observable<string>((emit) => {
					// The setup keeps running after the client leaves; emitting then throws.
					let closed = false;
					serverSetup(input.serverId, (log) => {
						if (!closed) emit.next(log);
					})
						.then(() => {
							if (!closed) emit.complete();
						})
						.catch((error) => {
							if (closed) return;
							emit.error(
								new TRPCError({
									code: "INTERNAL_SERVER_ERROR",
									message:
										error instanceof Error ? error.message : String(error),
								}),
							);
						});
					return () => {
						closed = true;
					};
				});
			} catch (error) {
				throw error;
			}
		}),
	validate: withPermission("server", "read")
		.input(apiFindOneServer)
		.query(async ({ input, ctx }) => {
			await assertServerAccess(ctx, input.serverId);
			try {
				const server = await findServerById(input.serverId);
				if (server.organizationId !== ctx.session.activeOrganizationId) {
					throw new TRPCError({
						code: "UNAUTHORIZED",
						message: "You are not authorized to validate this server",
					});
				}
				const response = await serverValidate(input.serverId);
				return response as unknown as {
					docker: {
						enabled: boolean;
						version: string;
					};
					rclone: {
						enabled: boolean;
						version: string;
					};
					nixpacks: {
						enabled: boolean;
						version: string;
					};
					buildpacks: {
						enabled: boolean;
						version: string;
					};
					railpack: {
						enabled: boolean;
						version: string;
					};
					traefik: {
						enabled: boolean;
						version: string;
					};
					isDokployNetworkInstalled: boolean;
					isSwarmInstalled: boolean;
					isMainDirectoryInstalled: boolean;
					privilegeMode: string;
					dockerGroupMember: boolean;
				};
			} catch (error) {
				throw new TRPCError({
					code: "BAD_REQUEST",
					message: error instanceof Error ? error?.message : `Error: ${error}`,
					cause: error as Error,
				});
			}
		}),

	security: withPermission("server", "read")
		.input(apiFindOneServer)
		.query(async ({ input, ctx }) => {
			await assertServerAccess(ctx, input.serverId);
			try {
				const server = await findServerById(input.serverId);
				if (server.organizationId !== ctx.session.activeOrganizationId) {
					throw new TRPCError({
						code: "UNAUTHORIZED",
						message: "You are not authorized to validate this server",
					});
				}
				const response = await serverAudit(input.serverId);
				return response as unknown as {
					ufw: {
						installed: boolean;
						active: boolean;
						defaultIncoming: string;
					};
					ssh: {
						enabled: boolean;
						keyAuth: boolean;
						permitRootLogin: string;
						passwordAuth: string;
						usePam: string;
					};
					nonRootUser: {
						hasValidSudoUser: boolean;
					};
					unattendedUpgrades: {
						installed: boolean;
						active: boolean;
						updateEnabled: number;
						upgradeEnabled: number;
					};
					fail2ban: {
						installed: boolean;
						enabled: boolean;
						active: boolean;
						sshEnabled: string;
						sshMode: string;
					};
				};
			} catch (error) {
				throw new TRPCError({
					code: "BAD_REQUEST",
					message: error instanceof Error ? error?.message : `Error: ${error}`,
					cause: error as Error,
				});
			}
		}),
	components: withPermission("server", "read")
		.input(apiFindOneServer)
		.query(async ({ input, ctx }) => {
			await assertServerAccess(ctx, input.serverId);
			const server = await findServerById(input.serverId);
			if (server.organizationId !== ctx.session.activeOrganizationId) {
				throw new TRPCError({
					code: "UNAUTHORIZED",
					message: "You are not authorized to validate this server",
				});
			}
			try {
				return await serverComponentsStatus(input.serverId);
			} catch (error) {
				throw new TRPCError({
					code: "BAD_REQUEST",
					message: error instanceof Error ? error.message : `Error: ${error}`,
					cause: error as Error,
				});
			}
		}),
	updateComponentsWithLogs: withPermission("server", "execute")
		.meta({
			openapi: {
				path: "/server/update-components-with-logs",
				method: "POST",
				override: true,
				enabled: false,
			},
		})
		.input(
			z.object({
				serverId: z.string(),
				components: z.array(z.enum(UPDATABLE_COMPONENTS)).min(1),
				upgradeDocker: z.boolean().default(false),
			}),
		)
		.subscription(async ({ input, ctx }) => {
			await assertServerAccess(ctx, input.serverId);
			const server = await findServerById(input.serverId);
			if (server.organizationId !== ctx.session.activeOrganizationId) {
				throw new TRPCError({
					code: "UNAUTHORIZED",
					message: "You are not authorized to update this server",
				});
			}
			return observable<string>((emit) => {
				updateServerComponents(
					input.serverId,
					input.components,
					(log) => {
						emit.next(log);
					},
					input.upgradeDocker,
				)
					.catch((error) => {
						emit.next(
							`${error instanceof Error ? error.message : error}\n${COMPONENTS_UPDATE_FAILED}\n`,
						);
					})
					.finally(() => {
						emit.complete();
					});
			});
		}),
	hardenWithLogs: withPermission("server", "execute")
		.meta({
			openapi: {
				path: "/server/harden-with-logs",
				method: "POST",
				override: true,
				enabled: false,
			},
		})
		.input(
			z.object({
				serverId: z.string(),
				items: z.array(z.enum(SERVER_HARDENING_ITEMS)).min(1),
			}),
		)
		.subscription(async ({ input, ctx }) => {
			await assertServerAccess(ctx, input.serverId);
			const server = await findServerById(input.serverId);
			if (server.organizationId !== ctx.session.activeOrganizationId) {
				throw new TRPCError({
					code: "UNAUTHORIZED",
					message: "You are not authorized to harden this server",
				});
			}
			await audit(ctx, {
				action: "update",
				resourceType: "server",
				resourceId: input.serverId,
				resourceName: server.name,
			});
			return observable<string>((emit) => {
				hardenServer(input.serverId, input.items, (log) => {
					emit.next(log);
				})
					.catch((error) => {
						emit.next(
							`\n${error instanceof Error ? error.message : error}\n${SERVER_HARDENING_FAILED}\n`,
						);
					})
					.finally(() => {
						emit.complete();
					});
			});
		}),
	setupMonitoring: withPermission("server", "execute")
		.input(apiUpdateServerMonitoring)
		.mutation(async ({ input, ctx }) => {
			try {
				await assertServerAccess(ctx, input.serverId);
				const server = await findServerById(input.serverId);
				if (server.organizationId !== ctx.session.activeOrganizationId) {
					throw new TRPCError({
						code: "UNAUTHORIZED",
						message: "You are not authorized to setup this server",
					});
				}

				const metricsConfig = resolveServerMetricsConfigUpdate(
					{
						server: {
							type: "Remote",
							refreshRate: input.metricsConfig.server.refreshRate,
							retentionDays: input.metricsConfig.server.retentionDays,
							port: input.metricsConfig.server.port,
							token: input.metricsConfig.server.token,
							urlCallback: `${await getDokployUrl()}/api/trpc/notification.receiveNotification`,
							cronJob: input.metricsConfig.server.cronJob,
							thresholds: {
								cpu: input.metricsConfig.server.thresholds.cpu,
								memory: input.metricsConfig.server.thresholds.memory,
							},
						},
						containers: {
							refreshRate: input.metricsConfig.containers.refreshRate,
							services: {
								include: input.metricsConfig.containers.services.include || [],
								exclude: input.metricsConfig.containers.services.exclude || [],
							},
						},
					},
					server.metricsConfig,
				);

				await updateServerById(input.serverId, {
					metricsConfig,
				});
				const currentServer = await setupMonitoring(input.serverId);
				await audit(ctx, {
					action: "update",
					resourceType: "server",
					resourceId: input.serverId,
					resourceName: server.name,
				});
				return currentServer;
			} catch (error) {
				throw error;
			}
		}),
	remove: withPermission("server", "delete")
		.use(requireSensitiveVerification)
		.input(apiRemoveServer)
		.mutation(async ({ input, ctx }) => {
			try {
				await assertServerAccess(ctx, input.serverId);
				const currentServer = await findServerById(input.serverId);
				if (currentServer.organizationId !== ctx.session.activeOrganizationId) {
					throw new TRPCError({
						code: "UNAUTHORIZED",
						message: "You are not authorized to delete this server",
					});
				}

				if (await findCloudServerByServerId(input.serverId)) {
					throw new TRPCError({
						code: "BAD_REQUEST",
						message:
							"This server is a Cloud Server. Terminate it from Billing → Cloud Servers.",
					});
				}

				const activeServers = await haveActiveServices(input.serverId);

				if (activeServers) {
					throw new TRPCError({
						code: "BAD_REQUEST",
						message: "Server has active services, please delete them first",
					});
				}
				const vectorAgentRemovalWarning =
					await removeServerVectorAgent(currentServer);
				await audit(ctx, {
					action: "delete",
					resourceType: "server",
					resourceId: currentServer.serverId,
					resourceName: currentServer.name,
					...(vectorAgentRemovalWarning
						? { metadata: { vectorAgentRemovalWarning } }
						: {}),
				});
				await removeDeploymentsByServerId(currentServer);
				await cancelScheduleJobsByOwner({ serverId: input.serverId });
				await deleteServer(input.serverId);

				if (IS_CLOUD) {
					const admin = await findUserById(ctx.user.ownerId);

					await updateServersBasedOnQuantity(admin.id, admin.serversQuantity);
				}

				return {
					...redactServer(currentServer),
					vectorAgentRemovalWarning,
				};
			} catch (error) {
				throw error;
			}
		}),
	update: withPermission("server", "update")
		.input(apiUpdateServer)
		.mutation(async ({ input, ctx }) => {
			try {
				await assertServerAccess(ctx, input.serverId);
				const server = await findServerById(input.serverId);
				if (server.organizationId !== ctx.session.activeOrganizationId) {
					throw new TRPCError({
						code: "UNAUTHORIZED",
						message: "You are not authorized to update this server",
					});
				}

				if (server.serverStatus === "inactive") {
					throw new TRPCError({
						code: "NOT_FOUND",
						message: "Server is inactive",
					});
				}

				// Connection settings belong to the droplet; changing them would orphan the server the customer pays for.
				if (
					(await findCloudServerByServerId(input.serverId)) &&
					(input.ipAddress !== server.ipAddress ||
						input.port !== server.port ||
						input.username !== server.username ||
						input.sshKeyId !== server.sshKeyId)
				) {
					throw new TRPCError({
						code: "BAD_REQUEST",
						message:
							"The IP, port, username and SSH key of a Cloud Server can't be changed.",
					});
				}

				await assertServerSshKeyUseAllowed(ctx, input.sshKeyId);
				if (input.command !== undefined) {
					await assertServerExecuteAllowed(ctx);
				}
				await assertServerCloudDestinationAllowed(input);
				const { command, ...serverData } = input;
				const currentServer = await updateServerById(input.serverId, {
					...serverData,
					...(command !== undefined &&
						!isRedactedSecretValue(command) && { command }),
				});

				if (input.enableDockerCleanup !== undefined) {
					await applyDockerCleanupSchedule(
						input.serverId,
						ctx.session.activeOrganizationId,
						input.enableDockerCleanup,
					);
				}

				await audit(ctx, {
					action: "update",
					resourceType: "server",
					resourceId: input.serverId,
					resourceName: server.name,
				});
				return redactServer(currentServer);
			} catch (error) {
				throw error;
			}
		}),
	updateBuildsConcurrency: withPermission("server", "update")
		.input(apiUpdateServerBuildsConcurrency)
		.mutation(async ({ input, ctx }) => {
			await assertServerAccess(ctx, input.serverId);
			const currentServer = await findServerById(input.serverId);
			if (currentServer.organizationId !== ctx.session.activeOrganizationId) {
				throw new TRPCError({
					code: "UNAUTHORIZED",
					message: "You are not authorized to update this server",
				});
			}
			await assertBuildsConcurrencyAllowed(
				input.buildsConcurrency,
				ctx.session.activeOrganizationId,
			);
			const updatedServer = await updateServerById(input.serverId, {
				buildsConcurrency: input.buildsConcurrency,
			});
			return redactServer(updatedServer);
		}),
	updateBuildTimeout: withPermission("server", "update")
		.input(apiUpdateServerBuildTimeout)
		.mutation(async ({ input, ctx }) => {
			await assertServerAccess(ctx, input.serverId);
			const currentServer = await findServerById(input.serverId);
			if (currentServer.organizationId !== ctx.session.activeOrganizationId) {
				throw new TRPCError({
					code: "UNAUTHORIZED",
					message: "You are not authorized to update this server",
				});
			}
			const updatedServer = await updateServerById(input.serverId, {
				buildTimeoutMinutes: input.buildTimeoutMinutes,
			});
			return redactServer(updatedServer);
		}),
	publicIp: protectedProcedure.query(async () => {
		if (IS_CLOUD) {
			return "";
		}
		const ip = await getPublicIpWithFallback();
		return ip;
	}),
	getServerTime: protectedProcedure.query(() => {
		if (IS_CLOUD) {
			return null;
		}
		return {
			time: new Date(),
			timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
		};
	}),
	getServerMetrics: withPermission("monitoring", "read")
		.input(
			z
				.object({
					serverId: z.string().optional(),
					dataPoints: z.string(),
				})
				.strict(),
		)
		.query(async ({ ctx, input }) => {
			const target = await getMetricsTarget(input, ctx);
			const request = buildMetricsRequest({
				...target,
				dataPoints: input.dataPoints,
			});

			try {
				const response = await fetchWithPublicEgress(
					request.url.toString(),
					{
						headers: {
							Authorization: `Bearer ${request.token}`,
						},
					},
					metricsFetchOptions,
				);
				if (!response.ok) {
					throw new Error(
						`Error ${response.status}: ${response.statusText}. Ensure the container is running and this service is included in the monitoring configuration.`,
					);
				}

				const data = await response.json();
				if (!Array.isArray(data) || data.length === 0) {
					throw new Error(
						[
							"No monitoring data available. This could be because:",
							"",
							"1. You don't have setup the monitoring service, you can do in web server section.",
							"2. If you already have setup the monitoring service, wait a few minutes and refresh the page.",
						].join("\n"),
					);
				}
				return data as {
					cpu: string;
					cpuModel: string;
					cpuCores: number;
					cpuPhysicalCores: number;
					cpuSpeed: number;
					os: string;
					distro: string;
					kernel: string;
					arch: string;
					memUsed: string;
					memUsedGB: string;
					memTotal: string;
					uptime: number;
					diskUsed: string;
					totalDisk: string;
					networkIn: string;
					networkOut: string;
					timestamp: string;
				}[];
			} catch (error) {
				throw error;
			}
		}),
	getContainerResourceStats: withPermission("monitoring", "read").query(
		async () => {
			if (IS_CLOUD) {
				throw new TRPCError({
					code: "UNAUTHORIZED",
					message: "Functionality not available in cloud version",
				});
			}

			return await getAllContainerStats();
		},
	),
	getContainerProcesses: withPermission("monitoring", "read")
		.input(
			z.object({
				containerId: z.string().regex(/^[a-zA-Z0-9.\-_]+$/),
			}),
		)
		.query(async ({ input }) => {
			if (IS_CLOUD) {
				throw new TRPCError({
					code: "UNAUTHORIZED",
					message: "Functionality not available in cloud version",
				});
			}

			return await getContainerProcesses(input.containerId);
		}),
});
