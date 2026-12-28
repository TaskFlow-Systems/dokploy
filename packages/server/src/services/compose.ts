import { join } from "node:path";
import { paths } from "@dokploy/server/constants";
import { db } from "@dokploy/server/db";
import {
	type apiCreateCompose,
	type apiUpsertComposeEnv,
	buildAppName,
	cleanAppName,
	compose,
	isReservedTraefikAppName,
	RESERVED_TRAEFIK_APP_NAME_MESSAGE,
} from "@dokploy/server/db/schema";
import { assertDecrypted } from "@dokploy/server/lib/encryption";
import {
	getBuildComposeCommand,
	getStackStartCommand,
} from "@dokploy/server/utils/builders/compose";
import { randomizeSpecificationFile } from "@dokploy/server/utils/docker/compose";
import { waitForComposeContainers } from "@dokploy/server/utils/docker/compose-containers";
import { extractComposeVariables } from "@dokploy/server/utils/docker/compose-variables";
import {
	cloneCompose,
	loadDockerCompose,
	loadDockerComposeRemote,
} from "@dokploy/server/utils/docker/domain";
import { waitForStackRollout } from "@dokploy/server/utils/docker/stack-rollout";
import type { ComposeSpecification } from "@dokploy/server/utils/docker/types";
import { quoteShellArg } from "@dokploy/server/utils/filesystem/safe-path";
import { notifyInBackground } from "@dokploy/server/utils/notifications/background";
import { sendBuildErrorNotifications } from "@dokploy/server/utils/notifications/build-error";
import { getBuildErrorMessage } from "@dokploy/server/utils/notifications/build-error-message";
import { sendBuildSuccessNotifications } from "@dokploy/server/utils/notifications/build-success";
import {
	appendToBuildLog,
	createBuildRunner,
	recordBuildFailure,
} from "@dokploy/server/utils/process/build-process";
import {
	execAsync,
	execAsyncRemote,
} from "@dokploy/server/utils/process/execAsync";
import { cloneAzureDevopsRepository } from "@dokploy/server/utils/providers/azure-devops";
import { cloneBitbucketRepository } from "@dokploy/server/utils/providers/bitbucket";
import {
	cloneGitRepository,
	getGitCommitInfo,
} from "@dokploy/server/utils/providers/git";
import { cloneGiteaRepository } from "@dokploy/server/utils/providers/gitea";
import { cloneGithubRepository } from "@dokploy/server/utils/providers/github";
import { cloneGitlabRepository } from "@dokploy/server/utils/providers/gitlab";
import { getCreateComposeFileCommand } from "@dokploy/server/utils/providers/raw";
import { SERVER_ACTION_TIMEOUT_MS } from "@dokploy/server/utils/servers/action-error";
import { quoteShellArgs } from "@dokploy/server/utils/shell";
import { TRPCError } from "@trpc/server";
import { eq } from "drizzle-orm";
import type { z } from "zod";
import {
	assertNoRedactedSecretPlaceholders,
	getComposeEnvRevision,
	upsertEnvVariables,
} from "../utils/env-upsert";
import { getDokployUrl } from "./admin";
import {
	appendDeploymentLog,
	createDeploymentCompose,
	finalizeDeploymentOperation,
	findComposeDeploymentOperation,
	linkDeploymentOperation,
	resolveDeploymentOperationRevision,
	updateDeployment,
	updateDeploymentStatus,
} from "./deployment";
import { generateApplyPatchesCommand } from "./patch";
import { validUniqueServerAppName } from "./project";
import { loginOrganizationRegistries } from "./registry";
import {
	assertComposeCommandAllowed,
	enforceComposeResourceLimits,
} from "./resource-limit-profile";
export type Compose = typeof compose.$inferSelect;

export class ExactDeploymentFinalizationError extends Error {
	constructor(operationId: string, cause: unknown) {
		super(`Exact deployment ${operationId} terminal state is ambiguous`, {
			cause,
		});
		this.name = "ExactDeploymentFinalizationError";
	}
}

const MISSING_COMPOSE_CONTAINERS_MESSAGE =
	"Контейнеры стека не найдены - нажмите Deploy";

const isMissingComposeContainersError = (error: unknown): boolean => {
	if (!error || typeof error !== "object") {
		return false;
	}
	const details = error as {
		exitCode?: unknown;
		stderr?: unknown;
		stdout?: unknown;
		message?: unknown;
	};
	if (typeof details.exitCode === "number" && details.exitCode === 0) {
		return false;
	}
	const output = [details.stderr, details.stdout, details.message]
		.filter(
			(part): part is string => typeof part === "string" && part.length > 0,
		)
		.join("\n");
	return (
		/\bno container found for project\b/i.test(output) ||
		/\bno containers? to start\b/i.test(output)
	);
};

export const createCompose = async (
	input: z.infer<typeof apiCreateCompose>,
) => {
	const appName = buildAppName("compose", input.appName);

	const valid = await validUniqueServerAppName(appName);
	if (!valid) {
		throw new TRPCError({
			code: "CONFLICT",
			message: "Service with this 'AppName' already exists",
		});
	}

	const newDestination = await db
		.insert(compose)
		.values({
			...input,
			composeFile: input.composeFile || "",
			appName,
		})
		.returning()
		.then((value) => value[0]);

	if (!newDestination) {
		throw new TRPCError({
			code: "BAD_REQUEST",
			message: "Error input: Inserting compose",
		});
	}

	return newDestination;
};

export const createComposeByTemplate = async (
	input: typeof compose.$inferInsert,
) => {
	const appName = cleanAppName(input.appName);
	if (appName && isReservedTraefikAppName(appName)) {
		throw new TRPCError({
			code: "BAD_REQUEST",
			message: RESERVED_TRAEFIK_APP_NAME_MESSAGE,
		});
	}
	if (appName) {
		const valid = await validUniqueServerAppName(appName);

		if (!valid) {
			throw new TRPCError({
				code: "CONFLICT",
				message: "Service with this 'AppName' already exists",
			});
		}
	}
	const newDestination = await db
		.insert(compose)
		.values({
			...input,
			appName,
		})
		.returning()
		.then((value) => value[0]);

	if (!newDestination) {
		throw new TRPCError({
			code: "BAD_REQUEST",
			message: "Error input: Inserting compose",
		});
	}

	return newDestination;
};

export const findComposeById = async (composeId: string) => {
	const result = await db.query.compose.findFirst({
		where: eq(compose.composeId, composeId),
		with: {
			environment: {
				with: {
					project: true,
				},
			},
			deployments: true,
			mounts: true,
			domains: true,
			github: {
				columns: {
					githubClientSecret: false,
					githubPrivateKey: false,
					githubWebhookSecret: false,
				},
			},
			gitlab: {
				columns: { secret: false, accessToken: false, refreshToken: false },
			},
			bitbucket: { columns: { appPassword: false, apiToken: false } },
			gitea: {
				columns: {
					clientSecret: false,
					accessToken: false,
					refreshToken: false,
				},
			},
			azureDevops: { columns: { personalAccessToken: false } },
			server: true,
			backups: {
				with: {
					destination: {
						columns: {
							accessKey: false,
							secretAccessKey: false,
							encryptionKey: false,
						},
					},
					deployments: true,
				},
			},
		},
	});
	if (!result) {
		throw new TRPCError({
			code: "NOT_FOUND",
			message: "Compose not found",
		});
	}
	return result;
};

export const loadServices = async (
	composeId: string,
	type: "fetch" | "cache" = "fetch",
) => {
	const compose = await findComposeById(composeId);

	if (type === "fetch") {
		const command = await cloneCompose(compose);
		if (compose.serverId) {
			await execAsyncRemote(compose.serverId, command);
		} else {
			await execAsync(command);
		}
	}

	let composeData: ComposeSpecification | null;

	if (compose.serverId) {
		composeData = await loadDockerComposeRemote(compose);
	} else {
		composeData = await loadDockerCompose(compose);
	}

	if (compose.randomize && composeData) {
		const randomizedCompose = randomizeSpecificationFile(
			composeData,
			compose.suffix,
		);
		composeData = randomizedCompose;
	}

	if (!composeData?.services) {
		throw new TRPCError({
			code: "NOT_FOUND",
			message: "Services not found",
		});
	}

	const services = Object.keys(composeData.services);

	return [...services];
};

const getComposeBranch = (compose: Compose) => {
	switch (compose.sourceType) {
		case "github":
			return compose.branch;
		case "gitlab":
			return compose.gitlabBranch;
		case "bitbucket":
			return compose.bitbucketBranch;
		case "gitea":
			return compose.giteaBranch;
		case "git":
			return compose.customGitBranch;
		default:
			return null;
	}
};

export const loadComposeVariables = async (composeId: string) => {
	const compose = await findComposeById(composeId);

	// Fetching replaces the code directory that a running build reads from.
	if (compose.composeStatus === "running") {
		throw new TRPCError({
			code: "CONFLICT",
			message: "A deployment is running. Try again when it finishes.",
		});
	}

	try {
		const command = await cloneCompose(compose);
		if (compose.serverId) {
			await execAsyncRemote(compose.serverId, command);
		} else {
			await execAsync(command);
		}
	} catch (error) {
		throw new TRPCError({
			code: "BAD_REQUEST",
			message: "Could not fetch the source of this compose service",
			cause: error,
		});
	}

	let composeData: ComposeSpecification | null;
	try {
		composeData = compose.serverId
			? await loadDockerComposeRemote(compose)
			: await loadDockerCompose(compose);
	} catch (error) {
		throw new TRPCError({
			code: "BAD_REQUEST",
			message: "The compose file is not valid YAML",
			cause: error,
		});
	}

	if (!composeData) {
		throw new TRPCError({
			code: "NOT_FOUND",
			message: "Compose file not found",
		});
	}

	return {
		composePath:
			compose.sourceType === "raw" ? "docker-compose.yml" : compose.composePath,
		branch: getComposeBranch(compose),
		variables: extractComposeVariables(composeData),
	};
};

export const updateCompose = async (
	composeId: string,
	composeData: Partial<Compose>,
) => {
	const { appName, ...rest } = composeData;
	const composeResult = await db
		.update(compose)
		.set({
			...rest,
		})
		.where(eq(compose.composeId, composeId))
		.returning();

	return composeResult[0];
};

export const upsertComposeEnvironment = async (
	input: z.infer<typeof apiUpsertComposeEnv>,
) => {
	try {
		assertNoRedactedSecretPlaceholders(input.variables);
	} catch (error) {
		throw new TRPCError({
			code: "BAD_REQUEST",
			message:
				error instanceof Error
					? error.message
					: "Invalid environment variables",
		});
	}

	return await db.transaction(async (tx) => {
		// compose.env is encrypted with a random IV, so it can't be compared in
		// SQL; the row lock is what makes the revision check and write atomic.
		const [row] = await tx
			.select({ env: compose.env })
			.from(compose)
			.where(eq(compose.composeId, input.composeId))
			.for("update");

		if (!row) {
			throw new TRPCError({
				code: "NOT_FOUND",
				message: "Compose not found",
			});
		}

		const capturedEnv = assertDecrypted(
			row.env,
			"Compose environment variables",
		);
		const currentRevision = getComposeEnvRevision(input.composeId, capturedEnv);

		if (input.expectedRevision && input.expectedRevision !== currentRevision) {
			throw new TRPCError({
				code: "CONFLICT",
				message: "Compose environment revision does not match",
			});
		}

		const result = upsertEnvVariables(capturedEnv, input.variables);
		const dryRun = input.dryRun ?? false;
		if (dryRun || !result.changed) {
			return {
				composeId: input.composeId,
				changed: result.changed,
				revision: currentRevision,
				dryRun,
				variables: result.variables,
			};
		}

		await tx
			.update(compose)
			.set({ env: result.env })
			.where(eq(compose.composeId, input.composeId));

		return {
			composeId: input.composeId,
			changed: true,
			revision: getComposeEnvRevision(input.composeId, result.env),
			dryRun: false,
			variables: result.variables,
		};
	});
};

// Both `docker stack deploy` and `docker compose up -d` exit 0 once they have written
// the specs or started the containers, and `--detach=false` exits 0 after a rollback.
// Only the services and containers themselves tell how it went.
const rollOutCompose = async (
	compose: Pick<Compose, "composeType" | "appName" | "serverId">,
	logPath: string,
	upStartedAt: number,
) => {
	if (compose.composeType === "stack") {
		await appendToBuildLog(
			compose.serverId,
			logPath,
			"Waiting for Swarm to start the services of the stack...",
		);
		const waitedFor = await waitForStackRollout(
			compose.appName,
			compose.serverId,
		);
		await appendToBuildLog(
			compose.serverId,
			logPath,
			waitedFor === 0
				? "This stack has no service to wait for."
				: `The stack runs the new version ✅ (${waitedFor} services)`,
		);
		return;
	}
	if (compose.composeType !== "docker-compose") {
		return;
	}
	await appendToBuildLog(
		compose.serverId,
		logPath,
		"Checking that the containers stay up...",
	);
	const checked = await waitForComposeContainers(
		compose.appName,
		compose.serverId,
		{ startedSince: upStartedAt },
	);
	await appendToBuildLog(
		compose.serverId,
		logPath,
		checked === 0
			? "This project has no container to check."
			: `The containers run ✅ (${checked} containers)`,
	);
};

const composeStillExists = async (composeId: string) =>
	Boolean(
		await db.query.compose.findFirst({
			columns: { composeId: true },
			where: eq(compose.composeId, composeId),
		}),
	);

const runWithComposeLimits = async (
	compose: Parameters<typeof enforceComposeResourceLimits>[0],
	run: () => Promise<unknown>,
) => {
	try {
		await run();
	} catch (error) {
		// A failed `up` can leave some containers running; cap them before failing.
		await enforceComposeResourceLimits(compose).catch(() => undefined);
		throw error;
	}
	return enforceComposeResourceLimits(compose);
};

export const deployCompose = async ({
	composeId,
	titleLog = "Manual deployment",
	descriptionLog = "",
	operationId,
	expectedRevision,
	freshVolumes = false,
}: {
	composeId: string;
	titleLog: string;
	descriptionLog: string;
	operationId?: string;
	expectedRevision?: string;
	freshVolumes?: boolean;
}) => {
	const compose = await findComposeById(composeId);
	const isExact = operationId !== undefined || expectedRevision !== undefined;
	if (isExact && (!operationId || !expectedRevision)) {
		throw new TRPCError({
			code: "BAD_REQUEST",
			message: "Exact deployment requires an operation id and source revision",
		});
	}
	if (isExact && compose.sourceType === "raw") {
		throw new TRPCError({
			code: "BAD_REQUEST",
			message: "Exact deployment requires a Git-based Compose source",
		});
	}
	const operation =
		operationId && expectedRevision
			? await findComposeDeploymentOperation(composeId, operationId)
			: null;
	if (operation && operation.sourceRevision !== expectedRevision) {
		throw new TRPCError({
			code: "CONFLICT",
			message: "Exact deployment revision does not match its operation",
		});
	}

	const buildLink = `${await getDokployUrl()}/project/${compose.environment.projectId}?environmentId=${compose.environmentId}&service=${compose.composeId}&tab=deployments`;
	let deployment: Awaited<ReturnType<typeof createDeploymentCompose>> | null =
		null;
	if (!isExact) {
		deployment = await createDeploymentCompose({
			composeId,
			title: titleLog,
			description: descriptionLog,
		});
	}

	try {
		const runBuildCommand = await createBuildRunner(
			"compose",
			compose.serverId,
			compose.appName,
		);
		const entity = {
			...compose,
			type: "compose" as const,
			checkoutRevision: operation ? expectedRevision : undefined,
		};
		let command = "set -e;";
		if (compose.sourceType === "github") {
			command += await cloneGithubRepository(entity);
		} else if (compose.sourceType === "gitlab") {
			command += await cloneGitlabRepository(entity);
		} else if (compose.sourceType === "bitbucket") {
			command += await cloneBitbucketRepository(entity);
		} else if (compose.sourceType === "git") {
			command += await cloneGitRepository(entity);
		} else if (compose.sourceType === "gitea") {
			command += await cloneGiteaRepository(entity);
		} else if (compose.sourceType === "azure-devops") {
			command += await cloneAzureDevopsRepository(entity);
		} else if (compose.sourceType === "raw") {
			command += getCreateComposeFileCommand(entity);
		}

		let commandWithLog = deployment
			? `(${command}) >> ${deployment.logPath} 2>&1`
			: command;
		await runBuildCommand(commandWithLog);

		if (operationId && expectedRevision && operation) {
			const { COMPOSE_PATH } = paths(!!compose.serverId);
			const checkoutPath = join(COMPOSE_PATH, compose.appName, "code");
			const revParseCommand = quoteShellArgs([
				"git",
				"-C",
				checkoutPath,
				"rev-parse",
				"HEAD",
			]);
			const resolved = compose.serverId
				? await execAsyncRemote(compose.serverId, revParseCommand)
				: await execAsync(revParseCommand);
			const resolvedRevision = resolved.stdout.trim().split(/\s+/).at(-1) ?? "";
			if (resolvedRevision !== expectedRevision) {
				throw new TRPCError({
					code: "CONFLICT",
					message: "Cloned Git revision does not match the requested revision",
				});
			}
			await resolveDeploymentOperationRevision(operationId, resolvedRevision);
			const currentCompose = await findComposeById(composeId);
			if (
				getComposeEnvRevision(composeId, currentCompose.env) !==
				operation.envRevision
			) {
				throw new TRPCError({
					code: "CONFLICT",
					message: "Compose environment changed after deployment acceptance",
				});
			}
		}

		deployment ??= await createDeploymentCompose({
			composeId,
			title: titleLog,
			description: descriptionLog,
		});
		if (operationId) {
			await linkDeploymentOperation(operationId, deployment.deploymentId);
		}
		if (compose.sourceType !== "raw") {
			if (operation) {
				const currentCompose = await findComposeById(composeId);
				if (
					getComposeEnvRevision(composeId, currentCompose.env) !==
					operation.envRevision
				) {
					throw new TRPCError({
						code: "CONFLICT",
						message: "Compose environment changed before patch application",
					});
				}
			}
			command = "set -e;";
			command += await generateApplyPatchesCommand({
				id: compose.composeId,
				type: "compose",
				serverId: compose.serverId,
			});
			commandWithLog = `(${command}) >> ${deployment.logPath} 2>&1`;
			await runBuildCommand(commandWithLog);
		}

		if (freshVolumes && compose.composeType === "docker-compose") {
			if (!(await composeStillExists(composeId))) return;
			const downCommand = `set -e; env -i PATH="$PATH" docker compose -p ${compose.appName} down --volumes 2>&1 || true;`;
			const downWithLog = `(${downCommand}) >> ${deployment.logPath} 2>&1`;
			await runBuildCommand(downWithLog);
		}

		await loginOrganizationRegistries(
			compose.environment.project.organizationId,
			compose.serverId,
			deployment.logPath,
		);
		await assertComposeCommandAllowed(compose);
		if (!(await composeStillExists(composeId))) return;
		command = "set -e;";
		if (operation) {
			const currentCompose = await findComposeById(composeId);
			if (
				getComposeEnvRevision(composeId, currentCompose.env) !==
				operation.envRevision
			) {
				throw new TRPCError({
					code: "CONFLICT",
					message: "Compose environment changed before build",
				});
			}
		}
		command += await getBuildComposeCommand(entity);
		commandWithLog = `(${command}) >> ${deployment.logPath} 2>&1`;
		const upStartedAt = Date.now();
		const applied = await runWithComposeLimits(compose, () =>
			runBuildCommand(commandWithLog),
		);
		await appendDeploymentLog(deployment, compose.serverId, applied);
		await rollOutCompose(compose, deployment.logPath, upStartedAt);

		await updateDeploymentStatus(deployment.deploymentId, "done");
		await updateCompose(composeId, {
			composeStatus: "done",
		});
		const sendSuccessNotification = () =>
			sendBuildSuccessNotifications({
				projectName: compose.environment.project.name,
				applicationName: compose.name,
				applicationType: "compose",
				buildLink,
				organizationId: compose.environment.project.organizationId,
				projectId: compose.environment.project.projectId,
				domains: compose.domains,
				environmentName: compose.environment.name,
			});
		if (operationId) {
			try {
				await finalizeDeploymentOperation(operationId, "succeeded");
			} catch (error) {
				throw new ExactDeploymentFinalizationError(operationId, error);
			}
		}
		notifyInBackground("build success", sendSuccessNotification);
	} catch (error) {
		if (error instanceof ExactDeploymentFinalizationError) {
			throw error;
		}
		// Without a deployment there is no build log to tail.
		const errorMessage = deployment
			? await getBuildErrorMessage(error, deployment.logPath, compose.serverId)
			: (error instanceof Error && error.message) || "Error building";
		if (deployment) {
			await recordBuildFailure({
				deploymentId: deployment.deploymentId,
				logPath: deployment.logPath,
				serverId: compose.serverId,
				error,
			});
			await updateDeploymentStatus(deployment.deploymentId, "error");
		}
		await updateCompose(composeId, {
			composeStatus: "error",
		});
		if (operationId) {
			await finalizeDeploymentOperation(operationId, "failed");
		}
		notifyInBackground("build error", () =>
			sendBuildErrorNotifications({
				projectName: compose.environment.project.name,
				applicationName: compose.name,
				applicationType: "compose",
				errorMessage,
				buildLink,
				organizationId: compose.environment.project.organizationId,
				projectId: compose.environment.project.projectId,
			}),
		);
		throw error;
	} finally {
		if (deployment && compose.sourceType !== "raw") {
			const commitInfo = await getGitCommitInfo({
				...compose,
				type: "compose",
			});
			if (commitInfo) {
				await updateDeployment(deployment.deploymentId, {
					title: commitInfo.message,
					description: descriptionLog.startsWith("Tag: ")
						? `${descriptionLog}\nCommit: ${commitInfo.hash}`
						: `Commit: ${commitInfo.hash}`,
				});
			}
		}
	}
};

export const rebuildCompose = async ({
	composeId,
	titleLog = "Rebuild deployment",
	descriptionLog = "",
	freshVolumes = false,
}: {
	composeId: string;
	titleLog: string;
	descriptionLog: string;
	freshVolumes?: boolean;
}) => {
	const compose = await findComposeById(composeId);

	const deployment = await createDeploymentCompose({
		composeId: composeId,
		title: titleLog,
		description: descriptionLog,
	});

	try {
		const runBuildCommand = await createBuildRunner(
			"compose",
			compose.serverId,
			compose.appName,
		);
		let command = "set -e;";
		if (compose.sourceType === "raw") {
			command += getCreateComposeFileCommand(compose);
		}

		let commandWithLog = `(${command}) >> ${deployment.logPath} 2>&1`;
		await runBuildCommand(commandWithLog);

		if (compose.sourceType !== "raw") {
			command = "set -e;";
			command += await generateApplyPatchesCommand({
				id: compose.composeId,
				type: "compose",
				serverId: compose.serverId,
			});
			commandWithLog = `(${command}) >> ${deployment.logPath} 2>&1`;
			await runBuildCommand(commandWithLog);
		}

		if (freshVolumes && compose.composeType === "docker-compose") {
			if (!(await composeStillExists(composeId))) return true;
			const downCommand = `set -e; env -i PATH="$PATH" docker compose -p ${compose.appName} down --volumes 2>&1 || true;`;
			const downWithLog = `(${downCommand}) >> ${deployment.logPath} 2>&1`;
			await runBuildCommand(downWithLog);
		}

		await loginOrganizationRegistries(
			compose.environment.project.organizationId,
			compose.serverId,
			deployment.logPath,
		);
		await assertComposeCommandAllowed(compose);
		if (!(await composeStillExists(composeId))) return true;
		command = "set -e;";
		command += await getBuildComposeCommand(compose);
		commandWithLog = `(${command}) >> ${deployment.logPath} 2>&1`;
		const upStartedAt = Date.now();
		const applied = await runWithComposeLimits(compose, () =>
			runBuildCommand(commandWithLog),
		);
		await appendDeploymentLog(deployment, compose.serverId, applied);
		await rollOutCompose(compose, deployment.logPath, upStartedAt);

		await updateDeploymentStatus(deployment.deploymentId, "done");
		await updateCompose(composeId, {
			composeStatus: "done",
		});
	} catch (error) {
		await recordBuildFailure({
			deploymentId: deployment.deploymentId,
			logPath: deployment.logPath,
			serverId: compose.serverId,
			error,
		});
		await updateDeploymentStatus(deployment.deploymentId, "error");
		await updateCompose(composeId, {
			composeStatus: "error",
		});
		throw error;
	}

	return true;
};

// Multi-container stacks and services with custom stop_grace_period can take
// well over 20s to stop; probe Docker quickly first, then allow up to 10 min.
export const COMPOSE_STOP_TIMEOUT_MS = 10 * 60_000;

export interface StopComposeOptions {
	probeTimeoutMs?: number;
	timeoutMs?: number;
}

const assertDockerReachable = async (
	serverId: string | null,
	timeoutMs: number,
) => {
	const command = "docker info >/dev/null";
	if (serverId) {
		await execAsyncRemote(serverId, command, undefined, { timeoutMs });
	} else {
		await execAsync(command, { timeoutMs });
	}
};

const getStopComposeCommand = (compose: Compose, deleteVolumes: boolean) => {
	const quotedAppName = quoteShellArg(compose.appName);
	// Detaching traefik fails with rc=1 when the network does not exist.
	const disconnectCommand = `(docker network disconnect ${quotedAppName} dokploy-traefik || true)`;
	if (compose.composeType === "stack") {
		return `${disconnectCommand} && docker stack rm ${quotedAppName}`;
	}
	const downArgs = [
		"docker",
		"compose",
		"-p",
		compose.appName,
		"down",
		...(deleteVolumes ? ["--volumes"] : []),
	];
	return `${disconnectCommand} && env -i PATH="$PATH" ${quoteShellArgs(downArgs)}`;
};

export const stopComposeStrict = async (
	compose: Compose,
	deleteVolumes: boolean,
	options?: StopComposeOptions,
) => {
	const probeTimeoutMs = options?.probeTimeoutMs ?? SERVER_ACTION_TIMEOUT_MS;
	const timeoutMs = options?.timeoutMs ?? COMPOSE_STOP_TIMEOUT_MS;
	await assertDockerReachable(compose.serverId, probeTimeoutMs);
	const command = getStopComposeCommand(compose, deleteVolumes);
	if (compose.serverId) {
		await execAsyncRemote(compose.serverId, command, undefined, { timeoutMs });
	} else {
		await execAsync(command, { timeoutMs });
	}
	return true;
};

export const removeCompose = async (
	compose: Compose,
	deleteVolumes: boolean,
	options?: StopComposeOptions,
) => {
	const probeTimeoutMs = options?.probeTimeoutMs ?? SERVER_ACTION_TIMEOUT_MS;
	const timeoutMs = options?.timeoutMs ?? COMPOSE_STOP_TIMEOUT_MS;
	await assertDockerReachable(compose.serverId, probeTimeoutMs);
	const { COMPOSE_PATH } = paths(!!compose.serverId);
	const projectPath = join(COMPOSE_PATH, compose.appName);
	const quotedProjectPath = quoteShellArg(projectPath);
	const command = `${getStopComposeCommand(compose, deleteVolumes)} && rm -rf -- ${quotedProjectPath}`;

	if (compose.serverId) {
		await execAsyncRemote(compose.serverId, command, undefined, { timeoutMs });
	} else {
		await execAsync(command, { timeoutMs });
	}

	return true;
};

export const startCompose = async (composeId: string) => {
	const compose = await findComposeById(composeId);
	try {
		if (compose.composeType === "docker-compose") {
			const { COMPOSE_PATH } = paths(!!compose.serverId);
			const projectPath = join(COMPOSE_PATH, compose.appName);
			const quotedProjectPath = quoteShellArg(projectPath);
			const baseCommand = `env -i PATH="$PATH" ${quoteShellArgs(["docker", "compose", "-p", compose.appName, "start"])}`;
			try {
				await runWithComposeLimits(compose, () =>
					compose.serverId
						? execAsyncRemote(
								compose.serverId,
								`cd ${quotedProjectPath} && ${baseCommand}`,
							)
						: execAsync(baseCommand, {
								cwd: projectPath,
							}),
				);
			} catch (error) {
				if (isMissingComposeContainersError(error)) {
					throw new TRPCError({
						code: "PRECONDITION_FAILED",
						message: MISSING_COMPOSE_CONTAINERS_MESSAGE,
						cause: error,
					});
				}
				throw error;
			}
		}

		if (compose.composeType === "stack") {
			const command = await getStackStartCommand(compose);
			if (compose.serverId) {
				await execAsyncRemote(compose.serverId, command);
			} else {
				await execAsync(command);
			}
			await waitForStackRollout(compose.appName, compose.serverId);
		}

		await updateCompose(composeId, {
			composeStatus: "done",
		});
	} catch (error) {
		await updateCompose(composeId, {
			composeStatus: compose.composeType === "stack" ? "error" : "idle",
		});
		throw error;
	}

	return true;
};

export const stopCompose = async (composeId: string) => {
	const compose = await findComposeById(composeId);
	try {
		const { COMPOSE_PATH } = paths(!!compose.serverId);
		const projectPath = join(COMPOSE_PATH, compose.appName);
		const quotedProjectPath = quoteShellArg(projectPath);
		const quotedAppName = quoteShellArg(compose.appName);
		if (compose.composeType === "docker-compose") {
			if (compose.serverId) {
				await execAsyncRemote(
					compose.serverId,
					`cd ${quotedProjectPath} && env -i PATH="$PATH" ${quoteShellArgs(["docker", "compose", "-p", compose.appName, "stop"])}`,
				);
			} else {
				await execAsync(
					`env -i PATH="$PATH" ${quoteShellArgs(["docker", "compose", "-p", compose.appName, "stop"])}`,
					{
						cwd: projectPath,
					},
				);
			}
		}

		if (compose.composeType === "stack") {
			if (compose.serverId) {
				await execAsyncRemote(
					compose.serverId,
					`docker stack rm ${quotedAppName}`,
				);
			} else {
				await execAsync(`docker stack rm ${quotedAppName}`);
			}
		}

		await updateCompose(composeId, {
			composeStatus: "idle",
		});
	} catch (error) {
		await updateCompose(composeId, {
			composeStatus: "error",
		});
		throw error;
	}

	return true;
};
