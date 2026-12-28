import { randomBytes } from "node:crypto";
import {
	assertPreviewMatchesAuthSettings,
	assertRepositorySourceAllowed,
	assertResourceLimitsWrite,
	assertServiceCredentialAccess,
	clearOldDeployments,
	createApplication,
	createDomain,
	disableHighAvailability,
	enableHighAvailability,
	findApplicationById,
	findEnvironmentById,
	findPreviewDeploymentsByApplicationId,
	findProjectById,
	findRegistryById,
	generateTraefikMeDomain,
	getAccessibleServerIds,
	getContainerLogs,
	getForwardAuthSettings,
	getHighAvailabilityReplicas,
	getHighAvailabilityStatus,
	getWebServerSettings,
	IS_CLOUD,
	readConfig,
	readRemoteConfig,
	rebalanceHighAvailability,
	reloadApplication,
	startService,
	startServiceRemote,
	stopService,
	stopServiceRemote,
	unzipDrop,
	updateApplication,
	updateApplicationStatus,
	updateDeploymentStatus,
	upsertApplicationEnvironment,
	writeConfig,
	writeConfigRemote,
} from "@dokploy/server";
import { db } from "@dokploy/server/db";
import { assertDecrypted } from "@dokploy/server/lib/encryption";
import { cleanupDeletedApplication } from "@dokploy/server/services/application-cleanup";
import {
	assertDeploymentNotFrozen,
	deleteDeploymentFreezesForScope,
	formatUserActorLabel,
	getEffectiveDeploymentFreeze,
	setDeploymentFreeze,
} from "@dokploy/server/services/deployment-freeze";
import {
	canEditDeployGitSource,
	redactGitProviderSecrets,
} from "@dokploy/server/services/git-provider";
import {
	addNewService,
	assertNoTraefikLabels,
	checkEnvironmentAccess,
	checkPermission,
	checkServiceAccess,
	checkServiceCreationAccess,
	checkServicePermissionAndAccess,
	findMemberByUserId,
	getDomainRestriction,
	isDomainAllowed,
	previewViolation,
} from "@dokploy/server/services/permission";
import {
	appendForcedFreezeNote,
	toDeployFreezeState,
} from "@dokploy/server/utils/deployments/deploy-freeze-shared";
import { removeServiceStrict } from "@dokploy/server/utils/docker/utils";
import { assertCustomGitUrlAllowed } from "@dokploy/server/utils/providers/git";
import {
	preserveSecretPlaceholderFields,
	redactDeployableServiceSecrets,
	redactDeployableServiceSecretsFor,
} from "@dokploy/server/utils/security/redaction";
import {
	SERVER_ACTION_TIMEOUT_MS,
	toServerActionError,
} from "@dokploy/server/utils/servers/action-error";
import { runBestEffort } from "@dokploy/server/utils/servers/best-effort";
import {
	removeTraefikConfigStrict,
	withTraefikConfigLock,
} from "@dokploy/server/utils/traefik/application";
import { TRPCError } from "@trpc/server";
import { and, desc, eq, ilike, or, sql } from "drizzle-orm";
import { nanoid } from "nanoid";
import { z } from "zod";
import { zfd } from "zod-form-data";
import {
	createTRPCRouter,
	protectedProcedure,
	requireSensitiveVerification,
} from "@/server/api/trpc";
import {
	assertBrowserSession,
	isApiKeySession,
} from "@/server/api/utils/api-key-session";
import { audit } from "@/server/api/utils/audit";
import { canUserManageEnvironmentDeployFreeze } from "@/server/api/utils/deploy-freeze-access";
import {
	resolveDeployFreezeChangeAuditMetadata,
	resolveForcedDeployAuditMetadata,
} from "@/server/api/utils/deploy-freeze-audit";
import { assertDeploySourceCredentialAccess } from "@/server/api/utils/deploy-source-access";
import { assertTargetEnvironmentAccess } from "@/server/api/utils/placement-access";
import { assertAppNameUpdateAllowed } from "@/server/api/utils/reserved-app-name";
import {
	assertServiceEnvironmentReadAccess,
	getSharedEnvReadAccess,
} from "@/server/api/utils/service-environment";
import {
	apiCreateApplication,
	apiDeleteApplication,
	apiDeployApplication,
	apiFindOneApplication,
	apiRedeployApplication,
	apiReloadApplication,
	apiSaveAzureDevopsProvider,
	apiSaveBitbucketProvider,
	apiSaveBuildType,
	apiSaveDockerProvider,
	apiSaveEnvironmentVariables,
	apiSaveGiteaProvider,
	apiSaveGithubProvider,
	apiSaveGitlabProvider,
	apiSaveGitProvider,
	apiSetApplicationDeployFreeze,
	apiSetDeployFreezeResponse,
	apiUpdateApplication,
	apiUpsertApplicationEnv,
	apiUpsertApplicationEnvResponse,
	applications,
	BUILD_PATH_MESSAGE,
	environments,
	isSafeBuildPath,
	projects,
} from "@/server/db/schema";
import type { DeploymentJob } from "@/server/queues/queue-types";
import {
	cleanQueuesByApplication,
	killDockerBuild,
	myQueue,
} from "@/server/queues/queueSetup";
import { cancelDeployment, deploy } from "@/server/utils/deploy";
import {
	cancelScheduleJobsByOwner,
	cancelVolumeBackupJobsByOwner,
} from "@/server/utils/schedule-jobs";

const applicationRegistryFields = [
	"registryId",
	"buildRegistryId",
	"rollbackRegistryId",
] as const;

const applicationSourceUpdateFields = [
	"bitbucketBranch",
	"bitbucketBuildPath",
	"bitbucketId",
	"bitbucketOwner",
	"bitbucketRepository",
	"bitbucketRepositorySlug",
	"branch",
	"buildPath",
	"customGitBranch",
	"customGitBuildPath",
	"customGitSSHKeyId",
	"customGitUrl",
	"dockerImage",
	"enableSubmodules",
	"giteaBranch",
	"giteaBuildPath",
	"giteaId",
	"giteaOwner",
	"giteaRepository",
	"githubId",
	"gitlabBranch",
	"gitlabBuildPath",
	"gitlabId",
	"gitlabOwner",
	"gitlabPathNamespace",
	"gitlabProjectId",
	"gitlabRepository",
	"owner",
	"password",
	"registryUrl",
	"repository",
	"sourceType",
	"triggerType",
	"username",
	"watchPaths",
] as const;

type ApplicationRegistryUpdateInput = Pick<
	z.infer<typeof apiUpdateApplication>,
	(typeof applicationRegistryFields)[number]
>;

const assertApplicationRegistryAccess = async (
	input: ApplicationRegistryUpdateInput,
	ctx: Parameters<typeof checkPermission>[0],
) => {
	const registryIds = [
		...new Set(
			applicationRegistryFields
				.map((field) => input[field])
				.filter((registryId): registryId is string => !!registryId),
		),
	];

	if (registryIds.length === 0) {
		return;
	}

	await checkPermission(ctx, { registry: ["read"] });

	for (const registryId of registryIds) {
		const registry = await findRegistryById(registryId);
		if (registry.organizationId !== ctx.session.activeOrganizationId) {
			throw new TRPCError({
				code: "UNAUTHORIZED",
				message: "You are not authorized to use this registry",
			});
		}
	}
};

type ApplicationSourceUpdateInput = {
	applicationId: string;
	[key: string]: unknown;
};

const hasApplicationSourceUpdate = (input: ApplicationSourceUpdateInput) =>
	applicationSourceUpdateFields.some((field) => Object.hasOwn(input, field));

const getCurrentApplicationGitProviderId = (
	application: Awaited<ReturnType<typeof findApplicationById>>,
) => {
	switch (application.sourceType) {
		case "github":
			return application.github?.gitProviderId;
		case "gitlab":
			return application.gitlab?.gitProviderId;
		case "bitbucket":
			return application.bitbucket?.gitProviderId;
		case "gitea":
			return application.gitea?.gitProviderId;
		default:
			return null;
	}
};

const assertCurrentApplicationSourceEditAccess = async (
	input: ApplicationSourceUpdateInput,
	session: { userId: string; activeOrganizationId: string },
) => {
	if (!hasApplicationSourceUpdate(input)) {
		return;
	}

	const application = await findApplicationById(input.applicationId);
	const gitProviderId = getCurrentApplicationGitProviderId(application);
	if (!gitProviderId) {
		return;
	}

	const canEdit = await canEditDeployGitSource(gitProviderId, session);
	if (!canEdit) {
		throw new TRPCError({
			code: "UNAUTHORIZED",
			message: "You are not authorized to edit this application source",
		});
	}
};

export const applicationRouter = createTRPCRouter({
	create: protectedProcedure
		.input(apiCreateApplication)
		.mutation(async ({ input, ctx }) => {
			try {
				const environment = await assertTargetEnvironmentAccess(
					ctx,
					input.environmentId,
				);
				const project = environment.project;

				await checkServiceCreationAccess(ctx, environment);

				const webServerSettings = await getWebServerSettings();
				if (
					(IS_CLOUD || webServerSettings?.remoteServersOnly) &&
					!input.serverId
				) {
					throw new TRPCError({
						code: "UNAUTHORIZED",
						message: "You need to use a server to create an application",
					});
				}

				if (project.organizationId !== ctx.session.activeOrganizationId) {
					throw new TRPCError({
						code: "UNAUTHORIZED",
						message: "You are not authorized to access this project",
					});
				}

				if (input.serverId) {
					const accessibleIds = await getAccessibleServerIds(ctx.session);
					if (!accessibleIds.has(input.serverId)) {
						throw new TRPCError({
							code: "UNAUTHORIZED",
							message: "You are not authorized to access this server",
						});
					}
				}

				const newApplication = await createApplication(input);

				await addNewService(ctx, newApplication.applicationId);
				await audit(ctx, {
					action: "create",
					resourceType: "application",
					resourceId: newApplication.applicationId,
					resourceName: newApplication.appName,
				});
				return redactDeployableServiceSecrets(newApplication);
			} catch (error: unknown) {
				console.log("error", error);
				if (error instanceof TRPCError) {
					throw error;
				}
				throw new TRPCError({
					code: "BAD_REQUEST",
					message: "Error creating the application",
					cause: error,
				});
			}
		}),

	deployNginxQuickstart: protectedProcedure
		.input(
			z.object({
				environmentId: z.string().min(1),
				serverId: z.string().min(1).optional(),
			}),
		)
		.mutation(async ({ input, ctx }) => {
			const environment = await findEnvironmentById(input.environmentId);
			const project = await findProjectById(environment.projectId);

			await checkServiceCreationAccess(ctx, environment);

			if (project.organizationId !== ctx.session.activeOrganizationId) {
				throw new TRPCError({
					code: "UNAUTHORIZED",
					message: "You are not authorized to access this project",
				});
			}

			if (IS_CLOUD && !input.serverId) {
				throw new TRPCError({
					code: "BAD_REQUEST",
					message: "You need to use a server to create an application",
				});
			}

			if (input.serverId) {
				const accessibleIds = await getAccessibleServerIds(ctx.session);
				if (!accessibleIds.has(input.serverId)) {
					throw new TRPCError({
						code: "UNAUTHORIZED",
						message: "You are not authorized to access this server",
					});
				}
			}

			const suffix = nanoid(6).toLowerCase();
			const newApplication = await createApplication({
				name: "Hello World",
				appName: `hello-world-${suffix}`,
				description: "Nginx demo app created by the onboarding wizard",
				environmentId: input.environmentId,
				serverId: input.serverId,
				sourceType: "docker",
			});

			await addNewService(ctx, newApplication.applicationId);

			await updateApplication(newApplication.applicationId, {
				dockerImage: "nginxdemos/hello",
				sourceType: "docker",
				applicationStatus: "idle",
			});

			const host = await generateTraefikMeDomain(
				newApplication.appName,
				ctx.user.ownerId,
				input.serverId,
			);

			const domain = isDomainAllowed(await getDomainRestriction(ctx), {
				host,
				https: false,
			})
				? await createDomain({
						host,
						port: 80,
						https: false,
						applicationId: newApplication.applicationId,
						domainType: "application",
					})
				: null;

			await audit(ctx, {
				action: "create",
				resourceType: "application",
				resourceId: newApplication.applicationId,
				resourceName: newApplication.appName,
			});

			const jobData: DeploymentJob = {
				applicationId: newApplication.applicationId,
				titleLog: "Onboarding quickstart deployment",
				descriptionLog: "",
				type: "deploy",
				applicationType: "application",
				server: !!input.serverId,
				serverId: input.serverId,
			};

			if (IS_CLOUD && input.serverId) {
				deploy(jobData).catch((error) => {
					console.error("Background deployment failed:", error);
				});
			} else {
				await myQueue.add(
					"deployments",
					{ ...jobData },
					{ removeOnComplete: true, removeOnFail: true },
				);
			}

			await audit(ctx, {
				action: "deploy",
				resourceType: "application",
				resourceId: newApplication.applicationId,
				resourceName: newApplication.appName,
			});

			return {
				applicationId: newApplication.applicationId,
				domainUrl: domain ? `http://${domain.host}` : null,
			};
		}),

	one: protectedProcedure
		.input(apiFindOneApplication)
		.query(async ({ input, ctx }) => {
			await checkServiceAccess(ctx, input.applicationId, "read");
			const application = await findApplicationById(input.applicationId);
			if (
				application.environment.project.organizationId !==
				ctx.session.activeOrganizationId
			) {
				throw new TRPCError({
					code: "UNAUTHORIZED",
					message: "You are not authorized to access this application",
				});
			}

			let hasGitProviderAccess = true;
			let unauthorizedProvider: string | null = null;

			const getGitProviderId = () => {
				switch (application.sourceType) {
					case "github":
						return application.github?.gitProviderId;
					case "gitlab":
						return application.gitlab?.gitProviderId;
					case "bitbucket":
						return application.bitbucket?.gitProviderId;
					case "gitea":
						return application.gitea?.gitProviderId;
					case "azure-devops":
						return application.azureDevops?.gitProviderId;
					default:
						return null;
				}
			};

			const gitProviderId = getGitProviderId();

			if (gitProviderId) {
				const canEdit = await canEditDeployGitSource(
					gitProviderId,
					ctx.session,
				);
				if (!canEdit) {
					hasGitProviderAccess = false;
					unauthorizedProvider = application.sourceType;
				}
			}

			const environmentId =
				application.environmentId ?? application.environment?.environmentId;
			const [
				{ effective: effectiveFreeze, serviceFreeze, environmentFreeze },
				canManageEnvironmentFreeze,
			] = await Promise.all([
				getEffectiveDeploymentFreeze({
					scopeType: "application",
					scopeId: input.applicationId,
					environmentId,
				}),
				canUserManageEnvironmentDeployFreeze(ctx, {
					environmentId: environmentId ?? "",
				}),
			]);
			const includeActorLabel = !isApiKeySession(ctx.session);

			return {
				...redactDeployableServiceSecretsFor(
					redactGitProviderSecrets(application),
					await getSharedEnvReadAccess(ctx),
				),
				hasGitProviderAccess,
				unauthorizedProvider,
				deployFreeze: toDeployFreezeState(effectiveFreeze, {
					includeActorLabel,
				}),
				serviceFreeze: toDeployFreezeState(serviceFreeze, {
					includeActorLabel,
				}),
				environmentFreeze: toDeployFreezeState(environmentFreeze, {
					includeActorLabel,
				}),
				canManageEnvironmentFreeze,
			};
		}),

	setDeployFreeze: protectedProcedure
		.input(apiSetApplicationDeployFreeze)
		.output(apiSetDeployFreezeResponse)
		.mutation(async ({ input, ctx }) => {
			await checkServicePermissionAndAccess(ctx, input.applicationId, {
				deployment: ["create"],
			});
			const application = await findApplicationById(input.applicationId);
			const authMethod = isApiKeySession(ctx.session) ? "api-key" : "session";
			const label = input.frozen
				? await formatUserActorLabel(ctx.user.id, ctx.user.email)
				: null;
			const row = await setDeploymentFreeze({
				scopeType: "application",
				scopeId: input.applicationId,
				frozen: input.frozen,
				durationMinutes: input.durationMinutes,
				reason: input.reason,
				actor: {
					userId: ctx.user.id,
					label,
					authMethod,
				},
			});
			await audit(ctx, {
				action: "update",
				resourceType: "application",
				resourceId: application.applicationId,
				resourceName: application.appName,
				metadata: resolveDeployFreezeChangeAuditMetadata({
					scopeType: "application",
					scopeId: application.applicationId,
					frozen: input.frozen,
					durationMinutes: input.durationMinutes,
					ctx,
				}),
			});
			return {
				serviceId: input.applicationId,
				serviceType: "application" as const,
				deployFreeze: toDeployFreezeState(row, {
					includeActorLabel: authMethod !== "api-key",
				}),
			};
		}),

	revealEnvironment: protectedProcedure
		.input(apiFindOneApplication)
		.mutation(async ({ input, ctx }) => {
			const application = await assertServiceEnvironmentReadAccess(
				ctx,
				input.applicationId,
				() => findApplicationById(input.applicationId),
				"application",
			);

			return {
				env: assertDecrypted(
					application.env ?? "",
					"Application environment variables",
				),
				buildArgs: assertDecrypted(
					application.buildArgs ?? "",
					"Application build arguments",
				),
				buildSecrets: assertDecrypted(
					application.buildSecrets ?? "",
					"Application build secrets",
				),
			};
		}),

	reload: protectedProcedure
		.input(apiReloadApplication)
		.mutation(async ({ input, ctx }) => {
			await checkServicePermissionAndAccess(ctx, input.applicationId, {
				deployment: ["create"],
			});
			try {
				const application = await reloadApplication(input.applicationId);
				await audit(ctx, {
					action: "reload",
					resourceType: "application",
					resourceId: application.applicationId,
					resourceName: application.appName,
				});
				return true;
			} catch (error) {
				if (
					error instanceof TRPCError &&
					error.code === "PRECONDITION_FAILED"
				) {
					throw error;
				}
				throw new TRPCError({
					code: "INTERNAL_SERVER_ERROR",
					message:
						error instanceof Error && error.message
							? `Error reloading application: ${error.message}`
							: "Error reloading application",
					cause: error,
				});
			}
		}),

	delete: protectedProcedure
		.use(requireSensitiveVerification)
		.input(apiDeleteApplication)
		.mutation(async ({ input, ctx }) => {
			await checkServiceAccess(ctx, input.applicationId, "delete");
			const application = await findApplicationById(input.applicationId);

			if (
				application.environment.project.organizationId !==
				ctx.session.activeOrganizationId
			) {
				throw new TRPCError({
					code: "UNAUTHORIZED",
					message: "You are not authorized to delete this application",
				});
			}

			if (application.applicationStatus === "running") {
				throw new TRPCError({
					code: "BAD_REQUEST",
					message:
						"The application is being deployed. Wait for it to finish or kill the build before deleting it.",
				});
			}

			const previewDeploymentsList =
				await findPreviewDeploymentsByApplicationId(input.applicationId);

			if (!input.panelOnly) {
				await runBestEffort(`kill build for ${application.appName}`, () =>
					killDockerBuild(
						"application",
						application.buildServerId || application.serverId,
						application.appName,
						{ timeoutMs: SERVER_ACTION_TIMEOUT_MS },
					),
				);
				for (const previewDeployment of previewDeploymentsList) {
					try {
						await removeServiceStrict(
							previewDeployment.appName,
							application.serverId,
							{ timeoutMs: SERVER_ACTION_TIMEOUT_MS },
						);
						await withTraefikConfigLock(
							previewDeployment.appName,
							application.serverId,
							() =>
								removeTraefikConfigStrict(
									previewDeployment.appName,
									application.serverId,
								),
						);
					} catch (error) {
						throw toServerActionError(error, "Removing preview deployment");
					}
				}

				try {
					await removeServiceStrict(application.appName, application.serverId, {
						timeoutMs: SERVER_ACTION_TIMEOUT_MS,
					});
					await withTraefikConfigLock(
						application.appName,
						application.serverId,
						() =>
							removeTraefikConfigStrict(
								application.appName,
								application.serverId,
							),
					);
				} catch (error) {
					throw toServerActionError(error, "Removing application");
				}
			}

			await cancelScheduleJobsByOwner({
				applicationId: input.applicationId,
			});
			await cancelVolumeBackupJobsByOwner({
				applicationId: input.applicationId,
			});
			await deleteDeploymentFreezesForScope("application", input.applicationId);

			await db
				.delete(applications)
				.where(eq(applications.applicationId, input.applicationId))
				.returning();

			if (!IS_CLOUD) {
				await cleanQueuesByApplication(input.applicationId);
			}

			if (!input.panelOnly) {
				await cleanupDeletedApplication(application, previewDeploymentsList);
			}

			await audit(ctx, {
				action: "delete",
				resourceType: "application",
				resourceId: application.applicationId,
				resourceName: application.appName,
				...(input.panelOnly ? { metadata: { panelOnly: true } } : {}),
			});
			return redactDeployableServiceSecrets(application);
		}),

	stop: protectedProcedure
		.input(apiFindOneApplication)
		.mutation(async ({ input, ctx }) => {
			await checkServicePermissionAndAccess(ctx, input.applicationId, {
				deployment: ["create"],
			});
			const service = await findApplicationById(input.applicationId);
			if (service.serverId) {
				await stopServiceRemote(service.serverId, service.appName);
			} else {
				await stopService(service.appName);
			}
			await updateApplicationStatus(input.applicationId, "idle");
			await audit(ctx, {
				action: "stop",
				resourceType: "application",
				resourceId: service.applicationId,
				resourceName: service.appName,
			});
			return redactDeployableServiceSecrets(service);
		}),

	start: protectedProcedure
		.input(apiFindOneApplication)
		.mutation(async ({ input, ctx }) => {
			await checkServicePermissionAndAccess(ctx, input.applicationId, {
				deployment: ["create"],
			});
			const service = await findApplicationById(input.applicationId);
			if (service.serverId) {
				await startServiceRemote(service.serverId, service.appName);
			} else {
				await startService(service.appName);
			}
			await updateApplicationStatus(input.applicationId, "done");
			await audit(ctx, {
				action: "start",
				resourceType: "application",
				resourceId: service.applicationId,
				resourceName: service.appName,
			});
			return redactDeployableServiceSecrets(service);
		}),

	redeploy: protectedProcedure
		.input(apiRedeployApplication)
		.mutation(async ({ input, ctx }) => {
			await checkServicePermissionAndAccess(ctx, input.applicationId, {
				deployment: ["create"],
			});
			const application = await findApplicationById(input.applicationId);
			const bypassedFreeze = await assertDeploymentNotFrozen({
				scopeType: "application",
				scopeId: input.applicationId,
				environmentId: application.environmentId,
				force: input.force,
				source: "api",
			});
			const forcedAuditMetadata = resolveForcedDeployAuditMetadata(
				"application.redeploy",
				input.applicationId,
				ctx,
				bypassedFreeze,
			);
			const jobData: DeploymentJob = {
				applicationId: input.applicationId,
				titleLog: input.title || "Rebuild deployment",
				descriptionLog: appendForcedFreezeNote(
					input.description,
					bypassedFreeze,
				),
				type: "redeploy",
				applicationType: "application",
				server: !!application.serverId,
				serverId: application.serverId ?? undefined,
				...(bypassedFreeze || input.force ? { bypassFreeze: true } : {}),
			};

			if (IS_CLOUD && application.serverId) {
				deploy(jobData).catch((error) => {
					console.error("Background deployment failed:", error);
				});
				await audit(ctx, {
					action: "rebuild",
					resourceType: "application",
					resourceId: application.applicationId,
					resourceName: application.appName,
					...(forcedAuditMetadata ? { metadata: forcedAuditMetadata } : {}),
				});
				return true;
			}
			await myQueue.add(
				"deployments",
				{ ...jobData },
				{
					removeOnComplete: true,
					removeOnFail: true,
				},
			);
			await audit(ctx, {
				action: "rebuild",
				resourceType: "application",
				resourceId: application.applicationId,
				resourceName: application.appName,
				...(forcedAuditMetadata ? { metadata: forcedAuditMetadata } : {}),
			});
		}),
	envUpsert: protectedProcedure
		.meta({
			openapi: {
				path: "/application/env/upsert",
				method: "POST",
			},
		})
		.input(apiUpsertApplicationEnv)
		.output(apiUpsertApplicationEnvResponse)
		.mutation(async ({ input, ctx }) => {
			await checkServicePermissionAndAccess(
				ctx,
				input.applicationId,
				input.redeploy
					? {
							envVars: ["write"],
							deployment: ["create"],
						}
					: {
							envVars: ["write"],
						},
			);

			const bypassedFreeze =
				input.redeploy && !input.dryRun
					? await assertDeploymentNotFrozen({
							scopeType: "application",
							scopeId: input.applicationId,
							force: input.force,
							source: "api",
						})
					: null;
			const forcedAuditMetadata = resolveForcedDeployAuditMetadata(
				"application.envUpsert",
				input.applicationId,
				ctx,
				bypassedFreeze,
			);

			const result = await upsertApplicationEnvironment(input);
			let redeployed = false;

			if (!result.dryRun && result.changed) {
				const application = await findApplicationById(input.applicationId);

				await audit(ctx, {
					action: "update",
					resourceType: "application",
					resourceId: application.applicationId,
					resourceName: application.appName,
				});

				if (input.redeploy) {
					const jobData: DeploymentJob = {
						applicationId: input.applicationId,
						titleLog: "Rebuild deployment",
						descriptionLog: appendForcedFreezeNote(
							"Environment variables updated",
							bypassedFreeze,
						),
						type: "redeploy",
						applicationType: "application",
						server: !!application.serverId,
						...(bypassedFreeze || input.force ? { bypassFreeze: true } : {}),
					};

					if (IS_CLOUD && application.serverId) {
						jobData.serverId = application.serverId;
						deploy(jobData).catch((error) => {
							console.error("Background deployment failed:", error);
						});
					} else {
						await myQueue.add(
							"deployments",
							{ ...jobData },
							{
								removeOnComplete: true,
								removeOnFail: true,
							},
						);
					}

					await audit(ctx, {
						action: "rebuild",
						resourceType: "application",
						resourceId: application.applicationId,
						resourceName: application.appName,
						...(forcedAuditMetadata ? { metadata: forcedAuditMetadata } : {}),
					});
					redeployed = true;
				}
			}

			return {
				...result,
				redeployed,
			};
		}),
	saveEnvironment: protectedProcedure
		.input(apiSaveEnvironmentVariables)
		.mutation(async ({ input, ctx }) => {
			await checkServicePermissionAndAccess(ctx, input.applicationId, {
				envVars: ["write"],
			});
			const currentApplication = await findApplicationById(input.applicationId);
			await updateApplication(
				input.applicationId,
				preserveSecretPlaceholderFields(
					{
						env: input.env,
						buildArgs: input.buildArgs,
						buildSecrets: input.buildSecrets,
						createEnvFile: input.createEnvFile,
					},
					currentApplication,
					["env", "buildArgs", "buildSecrets"],
				),
			);
			await audit(ctx, {
				action: "update",
				resourceType: "application",
				resourceId: currentApplication.applicationId,
				resourceName: currentApplication.appName,
			});
			return true;
		}),
	saveBuildType: protectedProcedure
		.input(apiSaveBuildType)
		.mutation(async ({ input, ctx }) => {
			await checkServicePermissionAndAccess(ctx, input.applicationId, {
				service: ["create"],
			});
			await updateApplication(input.applicationId, {
				buildType: input.buildType,
				dockerfile: input.dockerfile,
				publishDirectory: input.publishDirectory,
				dockerContextPath: input.dockerContextPath,
				dockerBuildStage: input.dockerBuildStage,
				herokuVersion: input.herokuVersion,
				isStaticSpa: input.isStaticSpa,
				railpackVersion: input.railpackVersion,
			});
			const application = await findApplicationById(input.applicationId);
			await audit(ctx, {
				action: "update",
				resourceType: "application",
				resourceId: application.applicationId,
				resourceName: application.appName,
			});
			return true;
		}),
	saveGithubProvider: protectedProcedure
		.input(apiSaveGithubProvider)
		.mutation(async ({ input, ctx }) => {
			await checkServicePermissionAndAccess(ctx, input.applicationId, {
				service: ["create"],
			});
			await assertCurrentApplicationSourceEditAccess(input, ctx.session);
			await assertDeploySourceCredentialAccess(
				{ githubId: input.githubId },
				ctx.session,
				{ permissionCtx: ctx, requireSshKeyRead: true },
			);
			await assertRepositorySourceAllowed(
				{ ...input, sourceType: "github" },
				await findApplicationById(input.applicationId),
			);
			await updateApplication(input.applicationId, {
				repository: input.repository,
				branch: input.branch,
				sourceType: "github",
				owner: input.owner,
				buildPath: input.buildPath,
				githubId: input.githubId,
				watchPaths: input.watchPaths,
				triggerType: input.triggerType,
				triggerTags: input.triggerTags,
				enableSubmodules: input.enableSubmodules,
			});
			const application = await findApplicationById(input.applicationId);
			await audit(ctx, {
				action: "update",
				resourceType: "application",
				resourceId: application.applicationId,
				resourceName: application.appName,
			});
			return true;
		}),
	saveGitlabProvider: protectedProcedure
		.input(apiSaveGitlabProvider)
		.mutation(async ({ input, ctx }) => {
			await checkServicePermissionAndAccess(ctx, input.applicationId, {
				service: ["create"],
			});
			await assertCurrentApplicationSourceEditAccess(input, ctx.session);
			await assertDeploySourceCredentialAccess(
				{
					gitlabId: input.gitlabId,
					gitlabOwner: input.gitlabOwner,
					gitlabPathNamespace: input.gitlabPathNamespace,
					gitlabRepository: input.gitlabRepository,
				},
				ctx.session,
				{ permissionCtx: ctx, requireSshKeyRead: true },
			);
			await assertRepositorySourceAllowed(
				{ ...input, sourceType: "gitlab" },
				await findApplicationById(input.applicationId),
			);
			await updateApplication(input.applicationId, {
				gitlabRepository: input.gitlabRepository,
				gitlabOwner: input.gitlabOwner,
				gitlabBranch: input.gitlabBranch,
				gitlabBuildPath: input.gitlabBuildPath,
				sourceType: "gitlab",
				gitlabId: input.gitlabId,
				gitlabProjectId: input.gitlabProjectId,
				gitlabPathNamespace: input.gitlabPathNamespace,
				watchPaths: input.watchPaths,
				enableSubmodules: input.enableSubmodules,
			});
			const application = await findApplicationById(input.applicationId);
			await audit(ctx, {
				action: "update",
				resourceType: "application",
				resourceId: application.applicationId,
				resourceName: application.appName,
			});
			return true;
		}),
	saveBitbucketProvider: protectedProcedure
		.input(apiSaveBitbucketProvider)
		.mutation(async ({ input, ctx }) => {
			await checkServicePermissionAndAccess(ctx, input.applicationId, {
				service: ["create"],
			});
			await assertCurrentApplicationSourceEditAccess(input, ctx.session);
			await assertDeploySourceCredentialAccess(
				{
					bitbucketId: input.bitbucketId,
					bitbucketOwner: input.bitbucketOwner,
				},
				ctx.session,
				{ permissionCtx: ctx, requireSshKeyRead: true },
			);
			await assertRepositorySourceAllowed(
				{ ...input, sourceType: "bitbucket" },
				await findApplicationById(input.applicationId),
			);
			await updateApplication(input.applicationId, {
				bitbucketRepository: input.bitbucketRepository,
				bitbucketRepositorySlug: input.bitbucketRepositorySlug,
				bitbucketOwner: input.bitbucketOwner,
				bitbucketBranch: input.bitbucketBranch,
				bitbucketBuildPath: input.bitbucketBuildPath,
				sourceType: "bitbucket",
				bitbucketId: input.bitbucketId,
				watchPaths: input.watchPaths,
				enableSubmodules: input.enableSubmodules,
			});
			const application = await findApplicationById(input.applicationId);
			await audit(ctx, {
				action: "update",
				resourceType: "application",
				resourceId: application.applicationId,
				resourceName: application.appName,
			});
			return true;
		}),
	saveGiteaProvider: protectedProcedure
		.input(apiSaveGiteaProvider)
		.mutation(async ({ input, ctx }) => {
			await checkServicePermissionAndAccess(ctx, input.applicationId, {
				service: ["create"],
			});
			await assertCurrentApplicationSourceEditAccess(input, ctx.session);
			await assertDeploySourceCredentialAccess(
				{
					giteaId: input.giteaId,
					giteaOwner: input.giteaOwner,
					giteaRepository: input.giteaRepository,
				},
				ctx.session,
				{ permissionCtx: ctx, requireSshKeyRead: true },
			);
			await assertRepositorySourceAllowed(
				{ ...input, sourceType: "gitea" },
				await findApplicationById(input.applicationId),
			);
			await updateApplication(input.applicationId, {
				giteaRepository: input.giteaRepository,
				giteaOwner: input.giteaOwner,
				giteaBranch: input.giteaBranch,
				giteaBuildPath: input.giteaBuildPath,
				sourceType: "gitea",
				giteaId: input.giteaId,
				watchPaths: input.watchPaths,
				enableSubmodules: input.enableSubmodules,
			});
			const application = await findApplicationById(input.applicationId);
			await audit(ctx, {
				action: "update",
				resourceType: "application",
				resourceId: application.applicationId,
				resourceName: application.appName,
			});
			return true;
		}),
	saveAzureDevopsProvider: protectedProcedure
		.input(apiSaveAzureDevopsProvider)
		.mutation(async ({ input, ctx }) => {
			await checkServicePermissionAndAccess(ctx, input.applicationId, {
				service: ["create"],
			});
			await assertServiceCredentialAccess(ctx.session, input);
			await updateApplication(input.applicationId, {
				azureDevopsProject: input.azureDevopsProject,
				azureDevopsRepository: input.azureDevopsRepository,
				azureDevopsBranch: input.azureDevopsBranch,
				azureDevopsBuildPath: input.azureDevopsBuildPath,
				azureDevopsId: input.azureDevopsId,
				enableSubmodules: input.enableSubmodules,
				sourceType: "azure-devops",
			});
			const application = await findApplicationById(input.applicationId);
			await audit(ctx, {
				action: "update",
				resourceType: "application",
				resourceId: application.applicationId,
				resourceName: application.appName,
			});
			return true;
		}),
	saveDockerProvider: protectedProcedure
		.input(apiSaveDockerProvider)
		.mutation(async ({ input, ctx }) => {
			await checkServicePermissionAndAccess(ctx, input.applicationId, {
				service: ["create"],
			});
			await assertCurrentApplicationSourceEditAccess(
				{ ...input, sourceType: null },
				ctx.session,
			);
			const currentApplication = await findApplicationById(input.applicationId);
			await updateApplication(
				input.applicationId,
				preserveSecretPlaceholderFields(
					{
						dockerImage: input.dockerImage,
						username: input.username,
						password: input.password,
						sourceType: "docker" as const,
						registryUrl: input.registryUrl,
					},
					currentApplication,
					["password"],
				),
			);
			await audit(ctx, {
				action: "update",
				resourceType: "application",
				resourceId: currentApplication.applicationId,
				resourceName: currentApplication.appName,
			});
			return true;
		}),
	saveGitProvider: protectedProcedure
		.input(apiSaveGitProvider)
		.mutation(async ({ input, ctx }) => {
			await checkServicePermissionAndAccess(ctx, input.applicationId, {
				service: ["create"],
			});
			await assertCurrentApplicationSourceEditAccess(input, ctx.session);
			await assertDeploySourceCredentialAccess(
				{ customGitSSHKeyId: input.customGitSSHKeyId },
				ctx.session,
				{ permissionCtx: ctx, requireSshKeyRead: true },
			);
			const currentApplication = await findApplicationById(input.applicationId);
			const updateData = preserveSecretPlaceholderFields(
				{
					customGitBranch: input.customGitBranch,
					customGitBuildPath: input.customGitBuildPath,
					customGitUrl: input.customGitUrl,
					customGitSSHKeyId: input.customGitSSHKeyId,
					sourceType: "git" as const,
					watchPaths: input.watchPaths,
					enableSubmodules: input.enableSubmodules,
				},
				currentApplication,
				["customGitUrl"],
			);
			if (updateData.customGitUrl) {
				await assertCustomGitUrlAllowed(updateData.customGitUrl);
			}
			await updateApplication(input.applicationId, updateData);
			await audit(ctx, {
				action: "update",
				resourceType: "application",
				resourceId: currentApplication.applicationId,
				resourceName: currentApplication.appName,
			});
			return true;
		}),
	disconnectGitProvider: protectedProcedure
		.input(apiFindOneApplication)
		.mutation(async ({ input, ctx }) => {
			await checkServicePermissionAndAccess(ctx, input.applicationId, {
				service: ["create"],
			});
			await assertCurrentApplicationSourceEditAccess(
				{ ...input, sourceType: null },
				ctx.session,
			);
			await updateApplication(input.applicationId, {
				repository: null,
				branch: null,
				owner: null,
				buildPath: "/",
				githubId: null,
				triggerType: "push",
				triggerTags: null,

				gitlabRepository: null,
				gitlabOwner: null,
				gitlabBranch: null,
				gitlabBuildPath: null,
				gitlabId: null,
				gitlabProjectId: null,
				gitlabPathNamespace: null,

				bitbucketRepository: null,
				bitbucketOwner: null,
				bitbucketBranch: null,
				bitbucketBuildPath: null,
				bitbucketId: null,

				giteaRepository: null,
				giteaOwner: null,
				giteaBranch: null,
				giteaBuildPath: null,
				giteaId: null,

				azureDevopsProject: null,
				azureDevopsRepository: null,
				azureDevopsBranch: null,
				azureDevopsBuildPath: null,
				azureDevopsId: null,

				customGitBranch: null,
				customGitBuildPath: null,
				customGitUrl: null,
				customGitSSHKeyId: null,

				sourceType: "github", // Reset to default
				watchPaths: null,
				enableSubmodules: false,
			});
			const application = await findApplicationById(input.applicationId);
			await audit(ctx, {
				action: "update",
				resourceType: "application",
				resourceId: application.applicationId,
				resourceName: application.appName,
			});
			return true;
		}),
	markRunning: protectedProcedure
		.input(apiFindOneApplication)
		.mutation(async ({ input, ctx }) => {
			await checkServicePermissionAndAccess(ctx, input.applicationId, {
				deployment: ["create"],
			});
			await updateApplicationStatus(input.applicationId, "running");
			const application = await findApplicationById(input.applicationId);
			await audit(ctx, {
				action: "deploy",
				resourceType: "application",
				resourceId: application.applicationId,
				resourceName: application.appName,
			});
		}),
	update: protectedProcedure
		.input(apiUpdateApplication)
		.mutation(async ({ input, ctx }) => {
			await checkServicePermissionAndAccess(ctx, input.applicationId, {
				service: ["create"],
			});
			await assertCurrentApplicationSourceEditAccess(input, ctx.session);
			await assertRepositorySourceAllowed(
				input,
				await findApplicationById(input.applicationId),
			);
			await assertNoTraefikLabels(ctx, input.labelsSwarm, () =>
				findApplicationById(input.applicationId),
			);
			await assertResourceLimitsWrite(
				ctx,
				"application",
				await findApplicationById(input.applicationId),
				input,
			);

			if (
				input.isPreviewDeploymentsActive !== undefined ||
				input.previewWildcard !== undefined ||
				input.previewHttps !== undefined ||
				input.previewPath !== undefined
			) {
				const restriction = await getDomainRestriction(ctx);
				if (restriction) {
					const current = await findApplicationById(input.applicationId);
					const message = previewViolation(restriction, {
						active:
							input.isPreviewDeploymentsActive ??
							current.isPreviewDeploymentsActive,
						wildcard: input.previewWildcard ?? current.previewWildcard,
						https: input.previewHttps ?? current.previewHttps,
						path: input.previewPath ?? current.previewPath,
					});
					if (message) throw new TRPCError({ code: "FORBIDDEN", message });
				}
			}

			if (
				input.previewWildcard !== undefined ||
				input.previewHttps !== undefined
			) {
				const current = await findApplicationById(input.applicationId);
				const next = {
					previewWildcard: input.previewWildcard ?? current.previewWildcard,
					previewHttps: input.previewHttps ?? current.previewHttps,
				};
				const changed =
					next.previewWildcard !== current.previewWildcard ||
					next.previewHttps !== current.previewHttps;
				const settings =
					current.previewForwardAuthEnabled && changed
						? await getForwardAuthSettings(current.serverId ?? null)
						: undefined;
				if (settings) {
					assertPreviewMatchesAuthSettings(settings, next);
				}
			}

			if (input.buildServerId) {
				const accessibleIds = await getAccessibleServerIds(ctx.session);
				if (!accessibleIds.has(input.buildServerId)) {
					throw new TRPCError({
						code: "UNAUTHORIZED",
						message: "You are not authorized to access this build server",
					});
				}
			}

			await assertDeploySourceCredentialAccess(input, ctx.session, {
				permissionCtx: ctx,
				requireSshKeyRead: true,
			});
			await assertApplicationRegistryAccess(input, ctx);

			const { applicationId, ...rest } = input;
			const currentApplication = await findApplicationById(applicationId);
			assertAppNameUpdateAllowed(input.appName, currentApplication.appName);
			const updateApp = await updateApplication(
				applicationId,
				preserveSecretPlaceholderFields(rest, currentApplication, [
					"env",
					"previewEnv",
					"buildArgs",
					"buildSecrets",
					"previewBuildArgs",
					"previewBuildSecrets",
					"password",
					"customGitUrl",
				]),
			);

			if (!updateApp) {
				throw new TRPCError({
					code: "BAD_REQUEST",
					message: "Error updating application",
				});
			}
			await audit(ctx, {
				action: "update",
				resourceType: "application",
				resourceId: updateApp.applicationId,
				resourceName: updateApp.appName,
			});
			return true;
		}),
	revealWebhookToken: protectedProcedure
		.input(apiFindOneApplication)
		.mutation(async ({ input, ctx }) => {
			assertBrowserSession(ctx);
			await checkServicePermissionAndAccess(ctx, input.applicationId, {
				deployment: ["create"],
			});
			const application = await findApplicationById(input.applicationId);
			await audit(ctx, {
				action: "reveal",
				resourceType: "application",
				resourceId: application.applicationId,
				resourceName: `${application.appName} (webhook token)`,
			});
			return { refreshToken: application.refreshToken };
		}),

	revealWebhookSecret: protectedProcedure
		.input(apiFindOneApplication)
		.mutation(async ({ input, ctx }) => {
			assertBrowserSession(ctx);
			await checkServicePermissionAndAccess(ctx, input.applicationId, {
				deployment: ["create"],
			});
			const service = await findApplicationById(input.applicationId);
			const webhookSecret = assertDecrypted(
				service.webhookSecret ?? null,
				"Application webhook secret",
			);
			await audit(ctx, {
				action: "reveal",
				resourceType: "application",
				resourceId: input.applicationId,
				resourceName: `${service.appName} (webhook secret)`,
			});
			return { webhookSecret };
		}),
	regenerateWebhookSecret: protectedProcedure
		.input(apiFindOneApplication)
		.mutation(async ({ input, ctx }) => {
			assertBrowserSession(ctx);
			await checkServicePermissionAndAccess(ctx, input.applicationId, {
				service: ["create"],
			});
			const webhookSecret = randomBytes(24).toString("hex");
			await updateApplication(input.applicationId, { webhookSecret });
			const service = await findApplicationById(input.applicationId);
			await audit(ctx, {
				action: "update",
				resourceType: "application",
				resourceId: input.applicationId,
				resourceName: `${service.appName} (webhook secret)`,
			});
			return { webhookSecret };
		}),
	removeWebhookSecret: protectedProcedure
		.input(apiFindOneApplication)
		.mutation(async ({ input, ctx }) => {
			await checkServicePermissionAndAccess(ctx, input.applicationId, {
				service: ["create"],
			});
			await updateApplication(input.applicationId, { webhookSecret: null });
			const service = await findApplicationById(input.applicationId);
			await audit(ctx, {
				action: "update",
				resourceType: "application",
				resourceId: input.applicationId,
				resourceName: `${service.appName} (webhook secret removed)`,
			});
			return true;
		}),

	refreshToken: protectedProcedure
		.input(apiFindOneApplication)
		.mutation(async ({ input, ctx }) => {
			await checkServicePermissionAndAccess(ctx, input.applicationId, {
				service: ["create"],
			});
			await updateApplication(input.applicationId, {
				refreshToken: nanoid(),
			});
			const application = await findApplicationById(input.applicationId);
			await audit(ctx, {
				action: "update",
				resourceType: "application",
				resourceId: application.applicationId,
				resourceName: application.appName,
			});
			return true;
		}),
	deploy: protectedProcedure
		.input(apiDeployApplication)
		.mutation(async ({ input, ctx }) => {
			await checkServicePermissionAndAccess(ctx, input.applicationId, {
				deployment: ["create"],
			});
			const application = await findApplicationById(input.applicationId);
			const bypassedFreeze = await assertDeploymentNotFrozen({
				scopeType: "application",
				scopeId: input.applicationId,
				environmentId: application.environmentId,
				force: input.force,
				source: "api",
			});
			const forcedAuditMetadata = resolveForcedDeployAuditMetadata(
				"application.deploy",
				input.applicationId,
				ctx,
				bypassedFreeze,
			);
			const jobData: DeploymentJob = {
				applicationId: input.applicationId,
				titleLog: input.title || "Manual deployment",
				descriptionLog: appendForcedFreezeNote(
					input.description,
					bypassedFreeze,
				),
				type: "deploy",
				applicationType: "application",
				server: !!application.serverId,
				serverId: application.serverId ?? undefined,
				...(bypassedFreeze || input.force ? { bypassFreeze: true } : {}),
			};
			if (IS_CLOUD && application.serverId) {
				deploy(jobData).catch((error) => {
					console.error("Background deployment failed:", error);
				});
				await audit(ctx, {
					action: "deploy",
					resourceType: "application",
					resourceId: application.applicationId,
					resourceName: application.appName,
					...(forcedAuditMetadata ? { metadata: forcedAuditMetadata } : {}),
				});
				return true;
			}
			await myQueue.add(
				"deployments",
				{ ...jobData },
				{
					removeOnComplete: true,
					removeOnFail: true,
				},
			);
			await audit(ctx, {
				action: "deploy",
				resourceType: "application",
				resourceId: application.applicationId,
				resourceName: application.appName,
				...(forcedAuditMetadata ? { metadata: forcedAuditMetadata } : {}),
			});
		}),

	cleanQueues: protectedProcedure
		.input(apiFindOneApplication)
		.mutation(async ({ input, ctx }) => {
			await checkServicePermissionAndAccess(ctx, input.applicationId, {
				deployment: ["cancel"],
			});
			await cleanQueuesByApplication(input.applicationId);
		}),
	clearDeployments: protectedProcedure
		.input(apiFindOneApplication)
		.mutation(async ({ input, ctx }) => {
			await checkServicePermissionAndAccess(ctx, input.applicationId, {
				deployment: ["create"],
			});
			const application = await findApplicationById(input.applicationId);
			await clearOldDeployments(application.appName, application.serverId);
			await audit(ctx, {
				action: "delete",
				resourceType: "application",
				resourceId: application.applicationId,
				resourceName: application.appName,
			});
			return true;
		}),
	killBuild: protectedProcedure
		.input(apiFindOneApplication)
		.mutation(async ({ input, ctx }) => {
			await checkServicePermissionAndAccess(ctx, input.applicationId, {
				deployment: ["cancel"],
			});
			const application = await findApplicationById(input.applicationId);
			await killDockerBuild(
				"application",
				application.buildServerId || application.serverId,
				application.appName,
			);
			await audit(ctx, {
				action: "stop",
				resourceType: "application",
				resourceId: application.applicationId,
				resourceName: application.appName,
			});
		}),
	highAvailabilityStatus: protectedProcedure
		.input(
			apiFindOneApplication.extend({ workersOnly: z.boolean().optional() }),
		)
		.query(async ({ input, ctx }) => {
			await checkServicePermissionAndAccess(ctx, input.applicationId, {
				service: ["read"],
			});
			return getHighAvailabilityStatus(input.applicationId, input.workersOnly);
		}),

	highAvailabilityReplicas: protectedProcedure
		.input(apiFindOneApplication)
		.query(async ({ input, ctx }) => {
			await checkServicePermissionAndAccess(ctx, input.applicationId, {
				service: ["read"],
			});
			return getHighAvailabilityReplicas(input.applicationId);
		}),

	setHighAvailability: protectedProcedure
		.input(
			apiFindOneApplication.extend({
				enabled: z.boolean(),
				workersOnly: z.boolean().default(false),
			}),
		)
		.mutation(async ({ input, ctx }) => {
			await checkServicePermissionAndAccess(ctx, input.applicationId, {
				service: ["create"],
			});
			if (input.enabled) {
				try {
					await enableHighAvailability(input.applicationId, input.workersOnly);
				} catch (error) {
					throw new TRPCError({
						code: "BAD_REQUEST",
						message: error instanceof Error ? error.message : String(error),
					});
				}
			} else {
				await disableHighAvailability(input.applicationId);
			}
			const application = await findApplicationById(input.applicationId);
			await audit(ctx, {
				action: "update",
				resourceType: "application",
				resourceId: application.applicationId,
				resourceName: application.appName,
			});
			return true;
		}),

	rebalanceHighAvailability: protectedProcedure
		.input(apiFindOneApplication)
		.mutation(async ({ input, ctx }) => {
			await checkServicePermissionAndAccess(ctx, input.applicationId, {
				deployment: ["create"],
			});
			await rebalanceHighAvailability(input.applicationId);
			const application = await findApplicationById(input.applicationId);
			await audit(ctx, {
				action: "update",
				resourceType: "application",
				resourceId: application.applicationId,
				resourceName: application.appName,
			});
			return true;
		}),

	readTraefikConfig: protectedProcedure
		.input(apiFindOneApplication)
		.query(async ({ input, ctx }) => {
			await checkServicePermissionAndAccess(ctx, input.applicationId, {
				traefikFiles: ["read"],
			});
			const application = await findApplicationById(input.applicationId);
			let traefikConfig = null;
			if (application.serverId) {
				traefikConfig = await readRemoteConfig(
					application.serverId,
					application.appName,
				);
			} else {
				traefikConfig = readConfig(application.appName);
			}
			return traefikConfig;
		}),

	dropDeployment: protectedProcedure
		.input(
			zfd.formData({
				applicationId: z.string(),
				zip: zfd.file(),
				dropBuildPath: z
					.string()
					.refine(isSafeBuildPath, BUILD_PATH_MESSAGE)
					.optional(),
				force: z
					.enum(["true", "false"])
					.optional()
					.transform((value) => value === "true"),
			}),
		)
		.mutation(async ({ input, ctx }) => {
			const zipFile = input.zip;
			const applicationId = input.applicationId;
			const dropBuildPath = input.dropBuildPath ?? null;

			await checkServicePermissionAndAccess(ctx, applicationId, {
				deployment: ["create"],
			});
			await assertCurrentApplicationSourceEditAccess(
				{ applicationId, sourceType: "drop" },
				ctx.session,
			);
			const app = await findApplicationById(applicationId);
			const bypassedFreeze = await assertDeploymentNotFrozen({
				scopeType: "application",
				scopeId: applicationId,
				environmentId: app.environmentId,
				force: input.force,
				source: "api",
			});
			const forcedAuditMetadata = resolveForcedDeployAuditMetadata(
				"application.dropDeployment",
				applicationId,
				ctx,
				bypassedFreeze,
			);

			await updateApplication(applicationId, {
				sourceType: "drop",
				dropBuildPath: dropBuildPath || "",
			});

			await unzipDrop(zipFile, app);
			const jobData: DeploymentJob = {
				applicationId: app.applicationId,
				titleLog: "Manual deployment",
				descriptionLog: appendForcedFreezeNote("", bypassedFreeze),
				type: "deploy",
				applicationType: "application",
				server: !!app.serverId,
				serverId: app.serverId ?? undefined,
				...(bypassedFreeze || input.force ? { bypassFreeze: true } : {}),
			};
			if (IS_CLOUD && app.serverId) {
				deploy(jobData).catch((error) => {
					console.error("Background deployment failed:", error);
				});
				if (forcedAuditMetadata) {
					await audit(ctx, {
						action: "deploy",
						resourceType: "application",
						resourceId: app.applicationId,
						resourceName: app.appName,
						metadata: forcedAuditMetadata,
					});
				}
				return true;
			}

			await myQueue.add(
				"deployments",
				{ ...jobData },
				{
					removeOnComplete: true,
					removeOnFail: true,
				},
			);
			await audit(ctx, {
				action: "deploy",
				resourceType: "application",
				resourceId: app.applicationId,
				resourceName: app.appName,
				...(forcedAuditMetadata ? { metadata: forcedAuditMetadata } : {}),
			});
			return true;
		}),
	updateTraefikConfig: protectedProcedure
		.input(z.object({ applicationId: z.string(), traefikConfig: z.string() }))
		.mutation(async ({ input, ctx }) => {
			await checkServicePermissionAndAccess(ctx, input.applicationId, {
				traefikFiles: ["write"],
			});
			const application = await findApplicationById(input.applicationId);
			await withTraefikConfigLock(
				application.appName,
				application.serverId,
				async () => {
					if (application.serverId) {
						await writeConfigRemote(
							application.serverId,
							application.appName,
							input.traefikConfig,
						);
					} else {
						writeConfig(application.appName, input.traefikConfig);
					}
				},
			);
			await audit(ctx, {
				action: "update",
				resourceType: "application",
				resourceId: application.applicationId,
				resourceName: application.appName,
			});
			return true;
		}),
	move: protectedProcedure
		.input(
			z.object({
				applicationId: z.string(),
				targetEnvironmentId: z.string(),
			}),
		)
		.mutation(async ({ input, ctx }) => {
			await checkEnvironmentAccess(ctx, input.targetEnvironmentId, "read");
			await checkServicePermissionAndAccess(ctx, input.applicationId, {
				service: ["create"],
			});
			await assertTargetEnvironmentAccess(ctx, input.targetEnvironmentId);

			const updatedApplication = await db
				.update(applications)
				.set({
					environmentId: input.targetEnvironmentId,
				})
				.where(eq(applications.applicationId, input.applicationId))
				.returning()
				.then((res) => res[0]);

			if (!updatedApplication) {
				throw new TRPCError({
					code: "INTERNAL_SERVER_ERROR",
					message: "Failed to move application",
				});
			}
			await audit(ctx, {
				action: "update",
				resourceType: "application",
				resourceId: updatedApplication.applicationId,
				resourceName: updatedApplication.appName,
			});
			return redactDeployableServiceSecrets(updatedApplication);
		}),

	cancelDeployment: protectedProcedure
		.input(apiFindOneApplication)
		.mutation(async ({ input, ctx }) => {
			await checkServicePermissionAndAccess(ctx, input.applicationId, {
				deployment: ["cancel"],
			});
			const application = await findApplicationById(input.applicationId);

			if (IS_CLOUD && application.serverId) {
				try {
					await updateApplicationStatus(input.applicationId, "idle");

					if (application.deployments[0]) {
						await updateDeploymentStatus(
							application.deployments[0].deploymentId,
							"done",
						);
					}

					await cancelDeployment({
						applicationId: input.applicationId,
						applicationType: "application",
					});
					await audit(ctx, {
						action: "stop",
						resourceType: "application",
						resourceId: application.applicationId,
						resourceName: application.appName,
					});
					return {
						success: true,
						message: "Deployment cancellation requested",
					};
				} catch (error) {
					throw new TRPCError({
						code: "INTERNAL_SERVER_ERROR",
						message:
							error instanceof Error
								? error.message
								: "Failed to cancel deployment",
					});
				}
			}

			throw new TRPCError({
				code: "BAD_REQUEST",
				message: "Deployment cancellation only available in cloud version",
			});
		}),

	search: protectedProcedure
		.input(
			z.object({
				q: z.string().optional(),
				name: z.string().optional(),
				appName: z.string().optional(),
				description: z.string().optional(),
				repository: z.string().optional(),
				owner: z.string().optional(),
				dockerImage: z.string().optional(),
				projectId: z.string().optional(),
				environmentId: z.string().optional(),
				limit: z.number().min(1).max(100).default(20),
				offset: z.number().min(0).default(0),
			}),
		)
		.query(async ({ ctx, input }) => {
			const baseConditions = [
				eq(projects.organizationId, ctx.session.activeOrganizationId),
			];

			if (input.projectId) {
				baseConditions.push(eq(environments.projectId, input.projectId));
			}
			if (input.environmentId) {
				baseConditions.push(
					eq(applications.environmentId, input.environmentId),
				);
			}

			if (input.q?.trim()) {
				const term = `%${input.q.trim()}%`;
				baseConditions.push(
					or(
						ilike(applications.name, term),
						ilike(applications.appName, term),
						ilike(applications.description ?? "", term),
						ilike(applications.repository ?? "", term),
						ilike(applications.owner ?? "", term),
						ilike(applications.dockerImage ?? "", term),
					)!,
				);
			}

			if (input.name?.trim()) {
				baseConditions.push(ilike(applications.name, `%${input.name.trim()}%`));
			}
			if (input.appName?.trim()) {
				baseConditions.push(
					ilike(applications.appName, `%${input.appName.trim()}%`),
				);
			}
			if (input.description?.trim()) {
				baseConditions.push(
					ilike(
						applications.description ?? "",
						`%${input.description.trim()}%`,
					),
				);
			}
			if (input.repository?.trim()) {
				baseConditions.push(
					ilike(applications.repository ?? "", `%${input.repository.trim()}%`),
				);
			}
			if (input.owner?.trim()) {
				baseConditions.push(
					ilike(applications.owner ?? "", `%${input.owner.trim()}%`),
				);
			}
			if (input.dockerImage?.trim()) {
				baseConditions.push(
					ilike(
						applications.dockerImage ?? "",
						`%${input.dockerImage.trim()}%`,
					),
				);
			}

			const member = await findMemberByUserId(
				ctx.user.id,
				ctx.session.activeOrganizationId,
			);
			if (member.role !== "owner" && member.role !== "admin") {
				if (member.accessedServices.length === 0)
					return { items: [], total: 0 };
				baseConditions.push(
					sql`${applications.applicationId} IN (${sql.join(
						member.accessedServices.map((id) => sql`${id}`),
						sql`, `,
					)})`,
				);
			}

			const where = and(...baseConditions);

			const [items, countResult] = await Promise.all([
				db
					.select({
						applicationId: applications.applicationId,
						name: applications.name,
						appName: applications.appName,
						description: applications.description,
						environmentId: applications.environmentId,
						applicationStatus: applications.applicationStatus,
						sourceType: applications.sourceType,
						createdAt: applications.createdAt,
					})
					.from(applications)
					.innerJoin(
						environments,
						eq(applications.environmentId, environments.environmentId),
					)
					.innerJoin(projects, eq(environments.projectId, projects.projectId))
					.where(where)
					.orderBy(desc(applications.createdAt))
					.limit(input.limit)
					.offset(input.offset),
				db
					.select({ count: sql<number>`count(*)::int` })
					.from(applications)
					.innerJoin(
						environments,
						eq(applications.environmentId, environments.environmentId),
					)
					.innerJoin(projects, eq(environments.projectId, projects.projectId))
					.where(where),
			]);

			return {
				items,
				total: countResult[0]?.count ?? 0,
			};
		}),

	readLogs: protectedProcedure
		.input(
			apiFindOneApplication.extend({
				tail: z.number().int().min(1).max(10000).default(100),
				since: z
					.string()
					.regex(/^(all|\d+[smhd])$/, "Invalid since format")
					.default("all"),
				search: z
					.string()
					.regex(/^[a-zA-Z0-9 ._-]{0,500}$/)
					.optional(),
			}),
		)
		.query(async ({ input, ctx }) => {
			await checkServicePermissionAndAccess(ctx, input.applicationId, {
				service: ["read"],
				logs: ["read"],
			});
			const application = await findApplicationById(input.applicationId);
			if (
				application.environment.project.organizationId !==
				ctx.session.activeOrganizationId
			) {
				throw new TRPCError({
					code: "UNAUTHORIZED",
					message: "You are not authorized to access this application",
				});
			}
			return await getContainerLogs(
				application.appName,
				input.tail,
				input.since,
				input.search,
				application.serverId,
			);
		}),
});
