import { randomBytes } from "node:crypto";
import { join } from "node:path";
import {
	addDomainToCompose,
	assertRepositorySourceAllowed,
	clearOldDeployments,
	cloneCompose,
	createCommand,
	createCompose,
	createComposeByTemplate,
	createComposeDeploymentOperation,
	createDomain,
	createMount,
	deleteMount,
	execAsync,
	execAsyncRemote,
	findBackupsByComposeId,
	findComposeById,
	findComposeDeploymentOperation,
	findDomainsByComposeId,
	findProjectById,
	findServerById,
	getAccessibleServerIds,
	getComposeContainer,
	getContainerLogs,
	getContainersByAppNameMatch,
	getWebServerSettings,
	IS_CLOUD,
	IS_DEMO,
	loadComposeVariables,
	loadServices,
	markDeploymentOperationDispatched,
	randomizeComposeFile,
	randomizeIsolatedDeploymentComposeFile,
	removeComposeDirectory,
	removeDeploymentsByComposeId,
	removeDomainById,
	startCompose,
	stopCompose,
	updateCompose,
	updateDeploymentStatus,
	upsertComposeEnvironment,
} from "@dokploy/server";
import { paths } from "@dokploy/server/constants";
import { db } from "@dokploy/server/db";
import { assertDecrypted } from "@dokploy/server/lib/encryption";
import { stopComposeStrict } from "@dokploy/server/services/compose";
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
	checkEnvironmentAccess,
	checkPermission,
	checkServiceAccess,
	checkServiceCreationAccess,
	checkServicePermissionAndAccess,
	findMemberByUserId,
	getDomainRestriction,
	hasPermission,
	isDomainAllowed,
	templateDomainInput,
} from "@dokploy/server/services/permission";
import {
	type CompleteTemplate,
	fetchTemplateFiles,
	fetchTemplateLogo,
	fetchTemplatesList,
} from "@dokploy/server/templates/github";
import { processTemplate } from "@dokploy/server/templates/processors";
import {
	appendForcedFreezeNote,
	toDeployFreezeState,
} from "@dokploy/server/utils/deployments/deploy-freeze-shared";
import { assertCustomGitUrlAllowed } from "@dokploy/server/utils/providers/git";
import {
	preserveSecretPlaceholderFields,
	redactBackupScheduleSecrets,
	redactDeployableServiceSecretsFor,
	redactSecretFields,
	redactSecretValue,
	type SharedEnvReadAccess,
} from "@dokploy/server/utils/security/redaction";
import {
	SERVER_ACTION_TIMEOUT_MS,
	toServerActionError,
} from "@dokploy/server/utils/servers/action-error";
import { runBestEffort } from "@dokploy/server/utils/servers/best-effort";
import { TRPCError } from "@trpc/server";
import { and, desc, eq, ilike, or, sql } from "drizzle-orm";
import _ from "lodash";
import { nanoid } from "nanoid";
import { parse } from "toml";
import { parse as parseYaml, stringify } from "yaml";
import { z } from "zod";
import { slugify } from "@/lib/slug";
import {
	assertBrowserSession,
	isApiKeySession,
} from "@/server/api/utils/api-key-session";
import { canUserManageEnvironmentDeployFreeze } from "@/server/api/utils/deploy-freeze-access";
import {
	resolveDeployFreezeChangeAuditMetadata,
	resolveForcedDeployAuditMetadata,
} from "@/server/api/utils/deploy-freeze-audit";
import {
	apiCreateCompose,
	apiDeleteCompose,
	apiDeployCompose,
	apiDeployComposeExact,
	apiDeployComposeExactResponse,
	apiFetchServices,
	apiFindCompose,
	apiRandomizeCompose,
	apiRedeployCompose,
	apiSaveEnvironmentVariablesCompose,
	apiSetComposeDeployFreeze,
	apiSetDeployFreezeResponse,
	apiUpdateCompose,
	apiUpsertComposeEnv,
	apiUpsertComposeEnvResponse,
	compose as composeTable,
	environments,
	projects,
} from "@/server/db/schema";
import type { DeploymentJob } from "@/server/queues/queue-types";
import {
	cleanQueuesByCompose,
	killDockerBuild,
	myQueue,
} from "@/server/queues/queueSetup";
import { cancelJobs } from "@/server/utils/backup";
import { cancelDeployment, deploy } from "@/server/utils/deploy";
import {
	cancelScheduleJobsByOwner,
	cancelVolumeBackupJobsByOwner,
} from "@/server/utils/schedule-jobs";
import { generatePassword } from "@/templates/utils";
import {
	createTRPCRouter,
	protectedProcedure,
	requireSensitiveVerification,
} from "../trpc";
import { restoreApiKeyText } from "../utils/api-key-output-guard";
import { audit } from "../utils/audit";
import { assertDeploySourceCredentialAccess } from "../utils/deploy-source-access";
import { assertTargetEnvironmentAccess } from "../utils/placement-access";
import { assertAppNameUpdateAllowed } from "../utils/reserved-app-name";
import {
	assertServiceEnvironmentReadAccess,
	getSharedEnvReadAccess,
} from "../utils/service-environment";

type SecretRecord = Record<string, unknown>;

const redactComposeSecrets = <T extends SecretRecord | null | undefined>(
	record: T,
	{
		redactComposeFile = true,
		sharedEnvAccess,
	}: {
		redactComposeFile?: boolean;
		sharedEnvAccess?: SharedEnvReadAccess;
	} = {},
) => {
	if (!record) {
		return record;
	}

	const redacted = redactDeployableServiceSecretsFor(
		redactGitProviderSecrets(
			record as T & {
				bitbucket?: object | null;
				gitea?: object | null;
				github?: object | null;
				gitlab?: object | null;
			},
		),
		sharedEnvAccess,
	);
	const withBackups = Array.isArray(record.backups)
		? ({
				...redacted,
				backups: record.backups.map((backup) =>
					redactBackupScheduleSecrets(backup),
				),
			} as typeof redacted)
		: redacted;

	return redactComposeFile
		? redactSecretFields(withBackups, ["composeFile"])
		: withBackups;
};

const composeSourceUpdateFields = [
	"bitbucketBranch",
	"bitbucketId",
	"bitbucketOwner",
	"bitbucketRepository",
	"bitbucketRepositorySlug",
	"branch",
	"composePath",
	"customGitBranch",
	"customGitSSHKeyId",
	"customGitUrl",
	"enableSubmodules",
	"giteaBranch",
	"giteaId",
	"giteaOwner",
	"giteaRepository",
	"githubId",
	"gitlabBranch",
	"gitlabId",
	"gitlabOwner",
	"gitlabPathNamespace",
	"gitlabProjectId",
	"gitlabRepository",
	"owner",
	"repository",
	"sourceType",
	"triggerTags",
	"triggerType",
	"watchPaths",
] as const;

type ComposeSourceUpdateInput = {
	composeId: string;
	[key: string]: unknown;
};

const hasComposeSourceUpdate = (input: ComposeSourceUpdateInput) =>
	composeSourceUpdateFields.some((field) => Object.hasOwn(input, field));

const getCurrentComposeGitProviderId = (
	compose: Awaited<ReturnType<typeof findComposeById>>,
) => {
	switch (compose.sourceType) {
		case "github":
			return compose.github?.gitProviderId;
		case "gitlab":
			return compose.gitlab?.gitProviderId;
		case "bitbucket":
			return compose.bitbucket?.gitProviderId;
		case "gitea":
			return compose.gitea?.gitProviderId;
		default:
			return null;
	}
};

const assertCurrentComposeSourceEditAccess = async (
	input: ComposeSourceUpdateInput,
	session: { userId: string; activeOrganizationId: string },
) => {
	if (!hasComposeSourceUpdate(input)) {
		return;
	}

	const compose = await findComposeById(input.composeId);
	const gitProviderId = getCurrentComposeGitProviderId(compose);
	if (!gitProviderId) {
		return;
	}

	const canEdit = await canEditDeployGitSource(gitProviderId, session);
	if (!canEdit) {
		throw new TRPCError({
			code: "UNAUTHORIZED",
			message: "You are not authorized to edit this compose source",
		});
	}
};

export const composeRouter = createTRPCRouter({
	env: createTRPCRouter({
		upsert: protectedProcedure
			.meta({
				openapi: {
					path: "/compose/env/upsert",
					method: "POST",
				},
			})
			.input(apiUpsertComposeEnv)
			.output(apiUpsertComposeEnvResponse)
			.mutation(async ({ input, ctx }) => {
				await checkServicePermissionAndAccess(ctx, input.composeId, {
					envVars: ["write"],
				});
				const result = await upsertComposeEnvironment(input);
				if (!result.dryRun && result.changed) {
					const currentCompose = await findComposeById(input.composeId);
					await audit(ctx, {
						action: "update",
						resourceType: "compose",
						resourceId: input.composeId,
						resourceName: currentCompose.name,
					});
				}
				return result;
			}),
	}),
	create: protectedProcedure
		.input(apiCreateCompose)
		.mutation(async ({ ctx, input }) => {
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
						message: "You need to use a server to create a compose",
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

				const newService = await createCompose({
					...input,
				});

				await addNewService(ctx, newService.composeId);

				await audit(ctx, {
					action: "create",
					resourceType: "compose",
					resourceId: newService.composeId,
					resourceName: newService.appName,
				});
				return redactComposeSecrets(newService);
			} catch (error) {
				throw error;
			}
		}),

	one: protectedProcedure
		.input(apiFindCompose)
		.query(async ({ input, ctx }) => {
			await checkServiceAccess(ctx, input.composeId, "read");

			const compose = await findComposeById(input.composeId);
			if (
				compose.environment.project.organizationId !==
				ctx.session.activeOrganizationId
			) {
				throw new TRPCError({
					code: "UNAUTHORIZED",
					message: "You are not authorized to access this compose",
				});
			}

			let hasGitProviderAccess = true;
			let unauthorizedProvider: string | null = null;

			const getGitProviderId = () => {
				switch (compose.sourceType) {
					case "github":
						return compose.github?.gitProviderId;
					case "gitlab":
						return compose.gitlab?.gitProviderId;
					case "bitbucket":
						return compose.bitbucket?.gitProviderId;
					case "gitea":
						return compose.gitea?.gitProviderId;
					case "azure-devops":
						return compose.azureDevops?.gitProviderId;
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
					unauthorizedProvider = compose.sourceType;
				}
			}

			const canReadEnvVars = await hasPermission(ctx, { envVars: ["read"] });
			const sharedEnvAccess = await getSharedEnvReadAccess(ctx);
			const environmentId =
				compose.environmentId ?? compose.environment?.environmentId;
			const [
				{ effective: effectiveFreeze, serviceFreeze, environmentFreeze },
				canManageEnvironmentFreeze,
			] = await Promise.all([
				getEffectiveDeploymentFreeze({
					scopeType: "compose",
					scopeId: input.composeId,
					environmentId,
				}),
				canUserManageEnvironmentDeployFreeze(ctx, {
					environmentId: environmentId ?? "",
				}),
			]);
			const includeActorLabel = !isApiKeySession(ctx.session);

			return {
				// The compose file editor loads composeFile from this response.
				...redactComposeSecrets(compose, {
					redactComposeFile: !canReadEnvVars,
					sharedEnvAccess,
				}),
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
		.input(apiSetComposeDeployFreeze)
		.output(apiSetDeployFreezeResponse)
		.mutation(async ({ input, ctx }) => {
			await checkServicePermissionAndAccess(ctx, input.composeId, {
				deployment: ["create"],
			});
			const compose = await findComposeById(input.composeId);
			const authMethod = isApiKeySession(ctx.session) ? "api-key" : "session";
			const label = input.frozen
				? await formatUserActorLabel(ctx.user.id, ctx.user.email)
				: null;
			const row = await setDeploymentFreeze({
				scopeType: "compose",
				scopeId: input.composeId,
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
				resourceType: "compose",
				resourceId: input.composeId,
				resourceName: compose.name,
				metadata: resolveDeployFreezeChangeAuditMetadata({
					scopeType: "compose",
					scopeId: input.composeId,
					frozen: input.frozen,
					durationMinutes: input.durationMinutes,
					ctx,
				}),
			});
			return {
				serviceId: input.composeId,
				serviceType: "compose" as const,
				deployFreeze: toDeployFreezeState(row, {
					includeActorLabel: authMethod !== "api-key",
				}),
			};
		}),

	revealEnvironment: protectedProcedure
		.input(apiFindCompose)
		.mutation(async ({ input, ctx }) => {
			const compose = await assertServiceEnvironmentReadAccess(
				ctx,
				input.composeId,
				() => findComposeById(input.composeId),
				"compose",
			);

			return {
				env: assertDecrypted(
					compose.env ?? "",
					"Compose environment variables",
				),
			};
		}),

	update: protectedProcedure
		.input(apiUpdateCompose)
		.mutation(async ({ input, ctx }) => {
			await checkServicePermissionAndAccess(ctx, input.composeId, {
				service: ["create"],
			});
			await assertCurrentComposeSourceEditAccess(input, ctx.session);
			await assertDeploySourceCredentialAccess(input, ctx.session, {
				permissionCtx: ctx,
				requireSshKeyRead: true,
			});
			const currentCompose = await findComposeById(input.composeId);
			assertAppNameUpdateAllowed(input.appName, currentCompose.appName);
			await assertRepositorySourceAllowed(input, currentCompose);
			const updateData = preserveSecretPlaceholderFields(
				{
					...input,
					composeFile: await restoreApiKeyText(
						ctx.session,
						"compose",
						input.composeFile,
						currentCompose.composeFile,
					),
				},
				currentCompose,
				["env", "composeFile", "customGitUrl"],
			);
			if (updateData.customGitUrl) {
				await assertCustomGitUrlAllowed(updateData.customGitUrl);
			}
			const updated = await updateCompose(input.composeId, updateData);
			await audit(ctx, {
				action: "update",
				resourceType: "compose",
				resourceId: input.composeId,
				resourceName: updated?.name,
			});
			return redactComposeSecrets(updated);
		}),
	saveEnvironment: protectedProcedure
		.input(apiSaveEnvironmentVariablesCompose)
		.mutation(async ({ input, ctx }) => {
			await checkServicePermissionAndAccess(ctx, input.composeId, {
				envVars: ["write"],
			});
			const currentCompose = await findComposeById(input.composeId);
			const updated = await updateCompose(
				input.composeId,
				preserveSecretPlaceholderFields(
					{
						env: input.env,
						createEnvFile: input.createEnvFile,
					},
					currentCompose,
					["env", "createEnvFile"],
				),
			);

			if (!updated) {
				throw new TRPCError({
					code: "BAD_REQUEST",
					message: "Error adding environment variables",
				});
			}

			await audit(ctx, {
				action: "update",
				resourceType: "compose",
				resourceId: input.composeId,
				resourceName: updated?.name,
			});
			return true;
		}),
	delete: protectedProcedure
		.use(requireSensitiveVerification)
		.input(apiDeleteCompose)
		.mutation(async ({ input, ctx }) => {
			await checkServiceAccess(ctx, input.composeId, "delete");
			const composeResult = await findComposeById(input.composeId);

			if (
				composeResult.environment.project.organizationId !==
				ctx.session.activeOrganizationId
			) {
				throw new TRPCError({
					code: "UNAUTHORIZED",
					message: "You are not authorized to delete this compose",
				});
			}

			if (!input.panelOnly) {
				await runBestEffort(`kill build for ${composeResult.appName}`, () =>
					killDockerBuild(
						"compose",
						composeResult.serverId,
						composeResult.appName,
						{ timeoutMs: SERVER_ACTION_TIMEOUT_MS },
					),
				);
				try {
					await stopComposeStrict(composeResult, input.deleteVolumes);
				} catch (error) {
					throw toServerActionError(error, "Removing compose");
				}
			}

			await cancelScheduleJobsByOwner({ composeId: input.composeId });
			await cancelVolumeBackupJobsByOwner({ composeId: input.composeId });
			await runBestEffort("cancel compose backup jobs", async () => {
				const composeBackups = await findBackupsByComposeId(input.composeId);
				await cancelJobs(composeBackups);
			});
			await deleteDeploymentFreezesForScope("compose", input.composeId);

			await db
				.delete(composeTable)
				.where(eq(composeTable.composeId, input.composeId))
				.returning();

			if (!IS_CLOUD) {
				await cleanQueuesByCompose(input.composeId);
			}

			if (!input.panelOnly) {
				await runBestEffort(
					`stop compose ${composeResult.appName} after queue cleanup`,
					() => stopComposeStrict(composeResult, input.deleteVolumes),
				);

				await Promise.all([
					runBestEffort(
						`remove compose logs for ${composeResult.appName}`,
						() => removeDeploymentsByComposeId(composeResult),
					),
					runBestEffort(
						`remove compose directory for ${composeResult.appName}`,
						() =>
							removeComposeDirectory(
								composeResult.appName,
								composeResult.serverId,
							),
					),
				]);
			}

			await audit(ctx, {
				action: "delete",
				resourceType: "compose",
				resourceId: composeResult.composeId,
				resourceName: composeResult.appName,
				...(input.panelOnly ? { metadata: { panelOnly: true } } : {}),
			});
			return redactComposeSecrets(composeResult);
		}),
	cleanQueues: protectedProcedure
		.input(apiFindCompose)
		.mutation(async ({ input, ctx }) => {
			await checkServicePermissionAndAccess(ctx, input.composeId, {
				deployment: ["create"],
			});
			await cleanQueuesByCompose(input.composeId);
			return { success: true, message: "Queues cleaned successfully" };
		}),
	clearDeployments: protectedProcedure
		.input(apiFindCompose)
		.mutation(async ({ input, ctx }) => {
			await checkServicePermissionAndAccess(ctx, input.composeId, {
				deployment: ["create"],
			});
			const compose = await findComposeById(input.composeId);
			await clearOldDeployments(compose.appName, compose.serverId);
			await audit(ctx, {
				action: "update",
				resourceType: "compose",
				resourceId: input.composeId,
				resourceName: compose.name,
			});
			return true;
		}),
	killBuild: protectedProcedure
		.input(apiFindCompose)
		.mutation(async ({ input, ctx }) => {
			await checkServicePermissionAndAccess(ctx, input.composeId, {
				deployment: ["cancel"],
			});
			const compose = await findComposeById(input.composeId);
			await killDockerBuild("compose", compose.serverId, compose.appName);
			await audit(ctx, {
				action: "cancel",
				resourceType: "compose",
				resourceId: compose.composeId,
				resourceName: compose.appName,
			});
		}),

	loadServices: protectedProcedure
		.input(apiFetchServices)
		.query(async ({ input, ctx }) => {
			await checkServicePermissionAndAccess(ctx, input.composeId, {
				service: ["read"],
			});
			return await loadServices(
				input.composeId,
				IS_DEMO ? "cache" : input.type,
			);
		}),
	loadComposeVariables: protectedProcedure
		.input(apiFindCompose)
		.mutation(async ({ input, ctx }) => {
			// Defaults in a compose file are often secrets, so this needs the
			// same access as reading the environment; fetching the source also
			// needs what fetchSourceType needs.
			await checkServicePermissionAndAccess(ctx, input.composeId, {
				service: ["create"],
				envVars: ["read"],
			});
			return await loadComposeVariables(input.composeId);
		}),
	loadMountsByService: protectedProcedure
		.input(
			z.object({
				composeId: z.string().min(1),
				serviceName: z.string().min(1),
			}),
		)
		.query(async ({ input, ctx }) => {
			await checkServicePermissionAndAccess(ctx, input.composeId, {
				service: ["create"],
			});
			const compose = await findComposeById(input.composeId);
			const container = await getComposeContainer(compose, input.serviceName);
			return (
				container?.Mounts.filter(
					(mount) => mount.Type === "volume" && mount.Source !== "",
				) ?? []
			);
		}),
	fetchSourceType: protectedProcedure
		.input(apiFindCompose)
		.mutation(async ({ input, ctx }) => {
			try {
				await checkServicePermissionAndAccess(ctx, input.composeId, {
					service: ["create"],
				});
				const compose = await findComposeById(input.composeId);

				const command = await cloneCompose(compose);
				if (compose.serverId) {
					await execAsyncRemote(compose.serverId, command);
				} else {
					await execAsync(command);
				}
				return compose.sourceType;
			} catch (err) {
				throw new TRPCError({
					code: "BAD_REQUEST",
					message: "Error fetching source type",
					cause: err,
				});
			}
		}),

	randomizeCompose: protectedProcedure
		.input(apiRandomizeCompose)
		.mutation(async ({ input, ctx }) => {
			await checkServicePermissionAndAccess(ctx, input.composeId, {
				service: ["create"],
			});
			const result = await randomizeComposeFile(input.composeId, input.suffix);
			const compose = await findComposeById(input.composeId);
			await audit(ctx, {
				action: "update",
				resourceType: "compose",
				resourceId: input.composeId,
				resourceName: compose.name,
			});
			// Compose files often inline secrets; compose.one hides composeFile
			// from callers without envVars.read the same way.
			const canReadEnvVars = await hasPermission(ctx, { envVars: ["read"] });
			return canReadEnvVars ? result : redactSecretValue(result);
		}),
	isolatedDeployment: protectedProcedure
		.input(apiRandomizeCompose)
		.mutation(async ({ input, ctx }) => {
			await checkServicePermissionAndAccess(ctx, input.composeId, {
				service: ["create"],
			});
			const result = await randomizeIsolatedDeploymentComposeFile(
				input.composeId,
				input.suffix,
			);
			const compose = await findComposeById(input.composeId);
			await audit(ctx, {
				action: "update",
				resourceType: "compose",
				resourceId: input.composeId,
				resourceName: compose.name,
			});
			const canReadEnvVars = await hasPermission(ctx, { envVars: ["read"] });
			return canReadEnvVars ? result : redactSecretValue(result);
		}),
	getConvertedCompose: protectedProcedure
		.input(apiFindCompose)
		.query(async ({ input, ctx }) => {
			await checkServicePermissionAndAccess(ctx, input.composeId, {
				service: ["create"],
			});
			const compose = await findComposeById(input.composeId);
			const domains = await findDomainsByComposeId(input.composeId);
			const composeFile = await addDomainToCompose(compose, domains);
			const converted = stringify(composeFile, {
				lineWidth: 1000,
			});
			const canReadEnvVars = await hasPermission(ctx, { envVars: ["read"] });
			return canReadEnvVars ? converted : redactSecretValue(converted);
		}),

	deploy: protectedProcedure
		.input(apiDeployCompose)
		.mutation(async ({ input, ctx }) => {
			await checkServicePermissionAndAccess(ctx, input.composeId, {
				deployment: ["create"],
			});
			const compose = await findComposeById(input.composeId);
			const bypassedFreeze = await assertDeploymentNotFrozen({
				scopeType: "compose",
				scopeId: input.composeId,
				environmentId: compose.environmentId,
				force: input.force,
				source: "api",
			});
			const forcedAuditMetadata = resolveForcedDeployAuditMetadata(
				"compose.deploy",
				input.composeId,
				ctx,
				bypassedFreeze,
			);

			const jobData: DeploymentJob = {
				composeId: input.composeId,
				titleLog: input.title || "Manual deployment",
				type: "deploy",
				applicationType: "compose",
				descriptionLog: appendForcedFreezeNote(
					input.description,
					bypassedFreeze,
				),
				server: !!compose.serverId,
				serverId: compose.serverId ?? undefined,
				freshVolumes: input.freshVolumes,
				...(bypassedFreeze || input.force ? { bypassFreeze: true } : {}),
			};

			if (IS_CLOUD && compose.serverId) {
				deploy(jobData).catch((error) => {
					console.error("Background deployment failed:", error);
				});
				await audit(ctx, {
					action: "deploy",
					resourceType: "compose",
					resourceId: input.composeId,
					resourceName: compose.name,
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
				resourceType: "compose",
				resourceId: input.composeId,
				resourceName: compose.name,
				...(forcedAuditMetadata ? { metadata: forcedAuditMetadata } : {}),
			});
			return {
				success: true,
				message: "Deployment queued",
				composeId: compose.composeId,
			};
		}),
	deployExact: protectedProcedure
		.meta({
			openapi: {
				path: "/compose/deploy/exact",
				method: "POST",
			},
		})
		.input(apiDeployComposeExact)
		.output(apiDeployComposeExactResponse)
		.mutation(async ({ input, ctx }) => {
			await checkServicePermissionAndAccess(ctx, input.composeId, {
				deployment: ["create"],
			});
			const created = await createComposeDeploymentOperation({
				composeId: input.composeId,
				sourceRevision: input.expectedRevision,
				idempotencyKey: input.idempotencyKey,
				force: input.force,
			});
			if (created.deduplicated) {
				return {
					composeId: created.operation.composeId,
					operationId: created.operation.operationId,
					sourceRevision: created.operation.sourceRevision,
					resolvedRevision: created.operation.resolvedRevision,
					status: created.operation.status,
					deduplicated: true,
				};
			}

			const forcedAuditMetadata = resolveForcedDeployAuditMetadata(
				"compose.deployExact",
				input.composeId,
				ctx,
				created.bypassedFreeze,
			);

			const jobData: DeploymentJob = {
				composeId: input.composeId,
				titleLog: "Exact deployment",
				descriptionLog: appendForcedFreezeNote(
					"Immutable source recovery deployment",
					created.bypassedFreeze,
				),
				type: "deploy",
				applicationType: "compose",
				server: !!created.compose.serverId,
				serverId: created.compose.serverId ?? undefined,
				operationId: created.operation.operationId,
				expectedRevision: created.operation.sourceRevision,
				...(created.bypassedFreeze || input.force
					? { bypassFreeze: true }
					: {}),
			};
			try {
				if (IS_CLOUD && created.compose.serverId) {
					await deploy(jobData);
				} else {
					await myQueue.add("deployments", jobData, {
						jobId: created.operation.operationId,
						removeOnComplete: true,
						removeOnFail: true,
					});
				}
				await markDeploymentOperationDispatched(
					created.operation.operationId,
					"queued",
				);
			} catch {
				await markDeploymentOperationDispatched(
					created.operation.operationId,
					"dispatch_unknown",
				);
			}
			await audit(ctx, {
				action: "deploy",
				resourceType: "compose",
				resourceId: input.composeId,
				resourceName: created.compose.name,
				...(forcedAuditMetadata ? { metadata: forcedAuditMetadata } : {}),
			});
			const operation = await findComposeDeploymentOperation(
				input.composeId,
				created.operation.operationId,
			);
			return {
				composeId: operation.composeId,
				operationId: operation.operationId,
				sourceRevision: operation.sourceRevision,
				resolvedRevision: operation.resolvedRevision,
				status: operation.status,
				deduplicated: false,
			};
		}),
	redeploy: protectedProcedure
		.input(apiRedeployCompose)
		.mutation(async ({ input, ctx }) => {
			await checkServicePermissionAndAccess(ctx, input.composeId, {
				deployment: ["create"],
			});
			const compose = await findComposeById(input.composeId);
			const bypassedFreeze = await assertDeploymentNotFrozen({
				scopeType: "compose",
				scopeId: input.composeId,
				environmentId: compose.environmentId,
				force: input.force,
				source: "api",
			});
			const forcedAuditMetadata = resolveForcedDeployAuditMetadata(
				"compose.redeploy",
				input.composeId,
				ctx,
				bypassedFreeze,
			);
			const jobData: DeploymentJob = {
				composeId: input.composeId,
				titleLog: input.title || "Rebuild deployment",
				type: "redeploy",
				applicationType: "compose",
				descriptionLog: appendForcedFreezeNote(
					input.description,
					bypassedFreeze,
				),
				server: !!compose.serverId,
				serverId: compose.serverId ?? undefined,
				freshVolumes: input.freshVolumes,
				...(bypassedFreeze || input.force ? { bypassFreeze: true } : {}),
			};
			if (IS_CLOUD && compose.serverId) {
				deploy(jobData).catch((error) => {
					console.error("Background deployment failed:", error);
				});
				await audit(ctx, {
					action: "deploy",
					resourceType: "compose",
					resourceId: input.composeId,
					resourceName: compose.name,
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
				resourceType: "compose",
				resourceId: input.composeId,
				resourceName: compose.name,
				...(forcedAuditMetadata ? { metadata: forcedAuditMetadata } : {}),
			});
			return {
				success: true,
				message: "Redeployment queued",
				composeId: compose.composeId,
			};
		}),
	stop: protectedProcedure
		.input(apiFindCompose)
		.mutation(async ({ input, ctx }) => {
			await checkServicePermissionAndAccess(ctx, input.composeId, {
				deployment: ["create"],
			});
			await stopCompose(input.composeId);
			const composeForStop = await findComposeById(input.composeId);
			await audit(ctx, {
				action: "stop",
				resourceType: "compose",
				resourceId: input.composeId,
				resourceName: composeForStop.name,
			});
			return true;
		}),
	start: protectedProcedure
		.input(apiFindCompose)
		.mutation(async ({ input, ctx }) => {
			await checkServicePermissionAndAccess(ctx, input.composeId, {
				deployment: ["create"],
			});
			await startCompose(input.composeId);
			const composeForStart = await findComposeById(input.composeId);
			await audit(ctx, {
				action: "start",
				resourceType: "compose",
				resourceId: input.composeId,
				resourceName: composeForStart.name,
			});
			return true;
		}),
	getDefaultCommand: protectedProcedure
		.input(apiFindCompose)
		.query(async ({ input, ctx }) => {
			await checkServicePermissionAndAccess(ctx, input.composeId, {
				service: ["create"],
			});
			const compose = await findComposeById(input.composeId);
			const { COMPOSE_PATH } = paths(!!compose.serverId);
			const projectPath = join(COMPOSE_PATH, compose.appName, "code");
			const command = createCommand(
				compose,
				compose.mounts.length > 0 ? projectPath : undefined,
			);
			return `docker ${command}`;
		}),
	revealWebhookToken: protectedProcedure
		.input(apiFindCompose)
		.mutation(async ({ input, ctx }) => {
			assertBrowserSession(ctx);
			await checkServicePermissionAndAccess(ctx, input.composeId, {
				deployment: ["create"],
			});
			const compose = await findComposeById(input.composeId);
			await audit(ctx, {
				action: "reveal",
				resourceType: "compose",
				resourceId: compose.composeId,
				resourceName: `${compose.appName} (webhook token)`,
			});
			return { refreshToken: compose.refreshToken };
		}),

	revealWebhookSecret: protectedProcedure
		.input(apiFindCompose)
		.mutation(async ({ input, ctx }) => {
			assertBrowserSession(ctx);
			await checkServicePermissionAndAccess(ctx, input.composeId, {
				deployment: ["create"],
			});
			const service = await findComposeById(input.composeId);
			const webhookSecret = assertDecrypted(
				service.webhookSecret ?? null,
				"Compose webhook secret",
			);
			await audit(ctx, {
				action: "reveal",
				resourceType: "compose",
				resourceId: input.composeId,
				resourceName: `${service.appName} (webhook secret)`,
			});
			return { webhookSecret };
		}),
	regenerateWebhookSecret: protectedProcedure
		.input(apiFindCompose)
		.mutation(async ({ input, ctx }) => {
			assertBrowserSession(ctx);
			await checkServicePermissionAndAccess(ctx, input.composeId, {
				service: ["create"],
			});
			const webhookSecret = randomBytes(24).toString("hex");
			await updateCompose(input.composeId, { webhookSecret });
			const service = await findComposeById(input.composeId);
			await audit(ctx, {
				action: "update",
				resourceType: "compose",
				resourceId: input.composeId,
				resourceName: `${service.appName} (webhook secret)`,
			});
			return { webhookSecret };
		}),
	removeWebhookSecret: protectedProcedure
		.input(apiFindCompose)
		.mutation(async ({ input, ctx }) => {
			await checkServicePermissionAndAccess(ctx, input.composeId, {
				service: ["create"],
			});
			await updateCompose(input.composeId, { webhookSecret: null });
			const service = await findComposeById(input.composeId);
			await audit(ctx, {
				action: "update",
				resourceType: "compose",
				resourceId: input.composeId,
				resourceName: `${service.appName} (webhook secret removed)`,
			});
			return true;
		}),

	refreshToken: protectedProcedure
		.input(apiFindCompose)
		.mutation(async ({ input, ctx }) => {
			await checkServicePermissionAndAccess(ctx, input.composeId, {
				service: ["create"],
			});
			await updateCompose(input.composeId, {
				refreshToken: nanoid(),
			});
			const composeForToken = await findComposeById(input.composeId);
			await audit(ctx, {
				action: "update",
				resourceType: "compose",
				resourceId: input.composeId,
				resourceName: composeForToken.name,
			});
			return true;
		}),
	deployTemplate: protectedProcedure
		.input(
			z.object({
				environmentId: z.string(),
				serverId: z.string().optional(),
				id: z.string(),
				baseUrl: z.string().optional(),
			}),
		)
		.mutation(async ({ ctx, input }) => {
			const environment = await assertTargetEnvironmentAccess(
				ctx,
				input.environmentId,
			);

			await checkServiceCreationAccess(ctx, environment);

			const webServerSettings = await getWebServerSettings();
			if (
				(IS_CLOUD || webServerSettings?.remoteServersOnly) &&
				!input.serverId
			) {
				throw new TRPCError({
					code: "UNAUTHORIZED",
					message: "You need to use a server to create a compose",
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

			const [template, templateLogo] = await Promise.all([
				fetchTemplateFiles(input.id, input.baseUrl),
				fetchTemplateLogo(input.id, input.baseUrl),
			]);

			let serverIp = "127.0.0.1";

			const project = await findProjectById(environment.projectId);

			if (input.serverId) {
				const server = await findServerById(input.serverId);
				serverIp = server.ipAddress;
			} else if (process.env.NODE_ENV === "development") {
				serverIp = "127.0.0.1";
			} else {
				const settings = await getWebServerSettings();
				serverIp = settings?.serverIp || "127.0.0.1";
			}

			const projectName = slugify(`${project.name} ${input.id}`);
			const appName = `${projectName}-${generatePassword(6)}`;
			const config = {
				...template.config,
				variables: {
					APP_NAME: appName,
					...template.config.variables,
				},
			};
			const generate = processTemplate(config, {
				serverIp: serverIp,
				projectName: projectName,
			});

			const compose = await createComposeByTemplate({
				...input,
				composeFile: template.dockerCompose,
				env: generate.envs?.join("\n"),
				serverId: input.serverId,
				name: input.id,
				sourceType: "raw",
				appName: appName,
				isolatedDeployment: template.config.config?.isolated !== false,
				icon: templateLogo,
			});

			await addNewService(ctx, compose.composeId);

			if (generate.mounts && generate.mounts?.length > 0) {
				for (const mount of generate.mounts) {
					await createMount({
						filePath: mount.filePath,
						mountPath: "",
						content: mount.content,
						serviceId: compose.composeId,
						serviceType: "compose",
						type: "file",
					});
				}
			}

			const skippedDomains: string[] = [];
			if (generate.domains && generate.domains?.length > 0) {
				const restriction = await getDomainRestriction(ctx);
				for (const domain of generate.domains) {
					const input = templateDomainInput(domain, restriction);
					if (!isDomainAllowed(restriction, input)) {
						skippedDomains.push(input.host);
						continue;
					}
					await createDomain({
						...input,
						domainType: "compose",
						composeId: compose.composeId,
					});
				}
			}

			await audit(ctx, {
				action: "create",
				resourceType: "compose",
				resourceId: compose.composeId,
				resourceName: compose.name,
			});
			return { ...redactComposeSecrets(compose), skippedDomains };
		}),

	templates: protectedProcedure
		.input(z.object({ baseUrl: z.string().optional() }))
		.query(async ({ input, ctx }) => {
			if (input.baseUrl) {
				await checkPermission(ctx, { service: ["create"] });
			}
			try {
				const githubTemplates = await fetchTemplatesList(
					IS_DEMO ? undefined : input.baseUrl,
				);

				if (githubTemplates.length > 0) {
					return githubTemplates;
				}
			} catch (error) {
				console.warn(
					"Failed to fetch templates from GitHub, falling back to local templates:",
					error,
				);
			}
			return [];
		}),

	getTags: protectedProcedure
		.input(z.object({ baseUrl: z.string().optional() }))
		.query(async ({ input, ctx }) => {
			if (input.baseUrl) {
				await checkPermission(ctx, { service: ["create"] });
			}
			try {
				const githubTemplates = await fetchTemplatesList(
					IS_DEMO ? undefined : input.baseUrl,
				);
				const allTags = githubTemplates.flatMap((template) => template.tags);
				return _.uniq(allTags);
			} catch (error) {
				console.warn("Failed to fetch template tags:", error);
				return [];
			}
		}),
	disconnectGitProvider: protectedProcedure
		.input(apiFindCompose)
		.mutation(async ({ input, ctx }) => {
			await checkServicePermissionAndAccess(ctx, input.composeId, {
				service: ["create"],
			});
			await assertCurrentComposeSourceEditAccess(
				{ composeId: input.composeId, sourceType: "github" },
				ctx.session,
			);

			await updateCompose(input.composeId, {
				repository: null,
				branch: null,
				owner: null,
				composePath: undefined,
				githubId: null,
				triggerType: "push",
				triggerTags: null,

				gitlabRepository: null,
				gitlabOwner: null,
				gitlabBranch: null,
				gitlabId: null,
				gitlabProjectId: null,
				gitlabPathNamespace: null,

				bitbucketRepository: null,
				bitbucketOwner: null,
				bitbucketBranch: null,
				bitbucketId: null,

				giteaRepository: null,
				giteaOwner: null,
				giteaBranch: null,
				giteaId: null,

				azureDevopsProject: null,
				azureDevopsRepository: null,
				azureDevopsBranch: null,
				azureDevopsId: null,

				customGitBranch: null,
				customGitUrl: null,
				customGitSSHKeyId: null,

				sourceType: "github", // Reset to default
				watchPaths: null,
				enableSubmodules: false,
			});

			const composeForDisconnect = await findComposeById(input.composeId);
			await audit(ctx, {
				action: "update",
				resourceType: "compose",
				resourceId: input.composeId,
				resourceName: composeForDisconnect.name,
			});
			return true;
		}),

	move: protectedProcedure
		.input(
			z.object({
				composeId: z.string(),
				targetEnvironmentId: z.string(),
			}),
		)
		.mutation(async ({ input, ctx }) => {
			await checkEnvironmentAccess(ctx, input.targetEnvironmentId, "read");
			await checkServicePermissionAndAccess(ctx, input.composeId, {
				service: ["create"],
			});
			await assertTargetEnvironmentAccess(ctx, input.targetEnvironmentId);

			const updatedCompose = await db
				.update(composeTable)
				.set({
					environmentId: input.targetEnvironmentId,
				})
				.where(eq(composeTable.composeId, input.composeId))
				.returning()
				.then((res) => res[0]);

			if (!updatedCompose) {
				throw new TRPCError({
					code: "INTERNAL_SERVER_ERROR",
					message: "Failed to move compose",
				});
			}

			await audit(ctx, {
				action: "update",
				resourceType: "compose",
				resourceId: input.composeId,
				resourceName: updatedCompose.name,
			});
			return redactComposeSecrets(updatedCompose);
		}),

	processTemplate: protectedProcedure
		.input(
			z.object({
				base64: z.string(),
				composeId: z.string().min(1),
			}),
		)
		.mutation(async ({ input, ctx }) => {
			try {
				await checkServicePermissionAndAccess(ctx, input.composeId, {
					service: ["create"],
				});
				const compose = await findComposeById(input.composeId);

				const decodedData = Buffer.from(input.base64, "base64").toString(
					"utf-8",
				);
				let serverIp = "127.0.0.1";

				if (compose.serverId) {
					const server = await findServerById(compose.serverId);
					serverIp = server.ipAddress;
				} else if (process.env.NODE_ENV === "development") {
					serverIp = "127.0.0.1";
				} else {
					const settings = await getWebServerSettings();
					serverIp = settings?.serverIp || "127.0.0.1";
				}
				const templateData = JSON.parse(decodedData);
				const config = parse(templateData.config) as CompleteTemplate;

				if (!templateData.compose || !config) {
					throw new TRPCError({
						code: "BAD_REQUEST",
						message:
							"Invalid template format. Must contain compose and config fields",
					});
				}

				const configModified = {
					...config,
					variables: {
						APP_NAME: compose.appName,
						...config.variables,
					},
				};

				const processedTemplate = processTemplate(configModified, {
					serverIp: serverIp,
					projectName: compose.appName,
				});

				return {
					compose: templateData.compose,
					template: processedTemplate,
				};
			} catch (error) {
				throw new TRPCError({
					code: "BAD_REQUEST",
					message: `Error processing template: ${error instanceof Error ? error.message : error}`,
				});
			}
		}),

	previewTemplate: protectedProcedure
		.input(
			z.object({
				base64: z.string(),
				appName: z.string(),
				serverId: z.string().optional(),
			}),
		)
		.mutation(async ({ input, ctx }) => {
			try {
				if (input.serverId) {
					const accessibleIds = await getAccessibleServerIds(ctx.session);
					if (!accessibleIds.has(input.serverId)) {
						throw new TRPCError({
							code: "UNAUTHORIZED",
							message: "You are not authorized to access this server",
						});
					}
				}

				const decodedData = Buffer.from(input.base64, "base64").toString(
					"utf-8",
				);

				let serverIp = "127.0.0.1";

				if (input.serverId) {
					const server = await findServerById(input.serverId);
					serverIp = server.ipAddress;
				} else if (process.env.NODE_ENV !== "development") {
					const settings = await getWebServerSettings();
					serverIp = settings?.serverIp || "127.0.0.1";
				}

				const templateData = JSON.parse(decodedData);
				const config = parse(templateData.config) as CompleteTemplate;

				if (!templateData.compose || !config) {
					throw new TRPCError({
						code: "BAD_REQUEST",
						message:
							"Invalid template format. Must contain compose and config fields",
					});
				}

				const configModified = {
					...config,
					variables: {
						APP_NAME: input.appName,
						...config.variables,
					},
				};

				const processedTemplate = processTemplate(configModified, {
					serverIp,
					projectName: input.appName,
				});

				return {
					compose: templateData.compose,
					template: processedTemplate,
				};
			} catch (error) {
				throw new TRPCError({
					code: "BAD_REQUEST",
					message: `Error processing template: ${error instanceof Error ? error.message : error}`,
				});
			}
		}),

	import: protectedProcedure
		.input(
			z.object({
				base64: z.string(),
				composeId: z.string().min(1),
			}),
		)
		.mutation(async ({ input, ctx }) => {
			try {
				await checkServicePermissionAndAccess(ctx, input.composeId, {
					service: ["create"],
				});
				const compose = await findComposeById(input.composeId);
				const decodedData = Buffer.from(input.base64, "base64").toString(
					"utf-8",
				);

				let serverIp = "127.0.0.1";

				if (compose.serverId) {
					const server = await findServerById(compose.serverId);
					serverIp = server.ipAddress;
				} else if (process.env.NODE_ENV === "development") {
					serverIp = "127.0.0.1";
				} else {
					const settings = await getWebServerSettings();
					serverIp = settings?.serverIp || "127.0.0.1";
				}

				const templateData = JSON.parse(decodedData);

				const config = parse(templateData.config) as CompleteTemplate;

				if (!templateData.compose || !config) {
					throw new TRPCError({
						code: "BAD_REQUEST",
						message:
							"Invalid template format. Must contain compose and config fields",
					});
				}

				// Domains the role could not recreate are kept instead of replaced,
				// so their services must still exist in the new compose file.
				const restriction = await getDomainRestriction(ctx);
				const keptDomains = compose.domains.filter(
					(domain) => !isDomainAllowed(restriction, domain),
				);
				const newServices =
					keptDomains.length > 0
						? Object.keys(
								parseYaml(templateData.compose, {
									maxAliasCount: 10000,
									merge: true,
								})?.services ?? {},
							)
						: [];
				// Deploy skips disabled domains, so only enabled ones need their service.
				const orphaned = keptDomains.filter(
					(domain) =>
						domain.enabled &&
						(!domain.serviceName || !newServices.includes(domain.serviceName)),
				);
				if (orphaned.length > 0) {
					throw new TRPCError({
						code: "FORBIDDEN",
						message: `The template removes services used by domains your role cannot recreate: ${orphaned.map((d) => d.host).join(", ")}`,
					});
				}

				const configModified = {
					...config,
					variables: {
						APP_NAME: compose.appName,
						...config.variables,
					},
				};

				const processedTemplate = processTemplate(configModified, {
					serverIp: serverIp,
					projectName: compose.appName,
				});

				if (compose.mounts?.length > 0) {
					await checkServicePermissionAndAccess(ctx, input.composeId, {
						volume: ["delete"],
					});
				}
				if (compose.domains?.length > 0) {
					await checkServicePermissionAndAccess(ctx, input.composeId, {
						domain: ["delete"],
					});
				}
				if (processedTemplate.mounts && processedTemplate.mounts.length > 0) {
					await checkServicePermissionAndAccess(ctx, input.composeId, {
						volume: ["create"],
					});
				}
				if (processedTemplate.domains && processedTemplate.domains.length > 0) {
					await checkServicePermissionAndAccess(ctx, input.composeId, {
						domain: ["create"],
					});
				}

				for (const mount of compose.mounts ?? []) {
					await deleteMount(mount.mountId);
				}

				for (const domain of compose.domains ?? []) {
					if (keptDomains.includes(domain)) continue;
					await removeDomainById(domain.domainId);
				}

				await updateCompose(input.composeId, {
					composeFile: templateData.compose,
					sourceType: "raw",
					env: processedTemplate.envs?.join("\n"),
					isolatedDeployment: true,
				});

				if (processedTemplate.mounts && processedTemplate.mounts.length > 0) {
					for (const mount of processedTemplate.mounts) {
						await createMount({
							filePath: mount.filePath,
							mountPath: "",
							content: mount.content,
							serviceId: compose.composeId,
							serviceType: "compose",
							type: "file",
						});
					}
				}

				const skippedDomains: string[] = [];
				if (processedTemplate.domains && processedTemplate.domains.length > 0) {
					for (const domain of processedTemplate.domains) {
						const input = templateDomainInput(domain, restriction);
						if (!isDomainAllowed(restriction, input)) {
							skippedDomains.push(input.host);
							continue;
						}
						await createDomain({
							...input,
							domainType: "compose",
							composeId: compose.composeId,
						});
					}
				}

				await audit(ctx, {
					action: "update",
					resourceType: "compose",
					resourceId: input.composeId,
					resourceName: compose.appName,
				});
				return {
					success: true,
					message: "Template imported successfully",
					skippedDomains,
				};
			} catch (error) {
				if (error instanceof TRPCError) {
					throw error;
				}
				throw new TRPCError({
					code: "BAD_REQUEST",
					message: `Error importing template: ${error instanceof Error ? error.message : error}`,
				});
			}
		}),

	cancelDeployment: protectedProcedure
		.input(apiFindCompose)
		.mutation(async ({ input, ctx }) => {
			await checkServicePermissionAndAccess(ctx, input.composeId, {
				deployment: ["cancel"],
			});
			const compose = await findComposeById(input.composeId);

			if (IS_CLOUD && compose.serverId) {
				try {
					await updateCompose(input.composeId, {
						composeStatus: "idle",
					});

					if (compose.deployments[0]) {
						await updateDeploymentStatus(
							compose.deployments[0].deploymentId,
							"done",
						);
					}

					await cancelDeployment({
						composeId: input.composeId,
						applicationType: "compose",
					});

					await audit(ctx, {
						action: "stop",
						resourceType: "compose",
						resourceId: input.composeId,
						resourceName: compose.name,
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
					eq(composeTable.environmentId, input.environmentId),
				);
			}

			if (input.q?.trim()) {
				const term = `%${input.q.trim()}%`;
				baseConditions.push(
					or(
						ilike(composeTable.name, term),
						ilike(composeTable.appName, term),
						ilike(composeTable.description ?? "", term),
					)!,
				);
			}

			if (input.name?.trim()) {
				baseConditions.push(ilike(composeTable.name, `%${input.name.trim()}%`));
			}
			if (input.appName?.trim()) {
				baseConditions.push(
					ilike(composeTable.appName, `%${input.appName.trim()}%`),
				);
			}
			if (input.description?.trim()) {
				baseConditions.push(
					ilike(
						composeTable.description ?? "",
						`%${input.description.trim()}%`,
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
					sql`${composeTable.composeId} IN (${sql.join(
						member.accessedServices.map((id) => sql`${id}`),
						sql`, `,
					)})`,
				);
			}

			const where = and(...baseConditions);

			const [items, countResult] = await Promise.all([
				db
					.select({
						composeId: composeTable.composeId,
						name: composeTable.name,
						appName: composeTable.appName,
						description: composeTable.description,
						environmentId: composeTable.environmentId,
						composeStatus: composeTable.composeStatus,
						sourceType: composeTable.sourceType,
						createdAt: composeTable.createdAt,
					})
					.from(composeTable)
					.innerJoin(
						environments,
						eq(composeTable.environmentId, environments.environmentId),
					)
					.innerJoin(projects, eq(environments.projectId, projects.projectId))
					.where(where)
					.orderBy(desc(composeTable.createdAt))
					.limit(input.limit)
					.offset(input.offset),
				db
					.select({ count: sql<number>`count(*)::int` })
					.from(composeTable)
					.innerJoin(
						environments,
						eq(composeTable.environmentId, environments.environmentId),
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
			apiFindCompose.extend({
				containerId: z
					.string()
					.min(1)
					.regex(/^[a-zA-Z0-9.\-_]+$/, "Invalid container id."),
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
			await checkServicePermissionAndAccess(ctx, input.composeId, {
				service: ["read"],
				logs: ["read"],
			});
			const compose = await findComposeById(input.composeId);
			if (
				compose.environment.project.organizationId !==
				ctx.session.activeOrganizationId
			) {
				throw new TRPCError({
					code: "UNAUTHORIZED",
					message: "You are not authorized to access this compose",
				});
			}
			const containers = await getContainersByAppNameMatch(
				compose.appName,
				compose.composeType === "docker-compose" ? "docker-compose" : "stack",
				compose.serverId ?? undefined,
			);
			if (
				!containers.some(
					(container) => container.containerId === input.containerId,
				)
			) {
				throw new TRPCError({
					code: "UNAUTHORIZED",
					message: "You are not authorized to access this container",
				});
			}
			return await getContainerLogs(
				input.containerId,
				input.tail,
				input.since,
				input.search,
				compose.serverId,
				true,
			);
		}),
});
