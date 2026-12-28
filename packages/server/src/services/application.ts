import { join } from "node:path";
import { paths } from "@dokploy/server/constants";
import { db } from "@dokploy/server/db";
import {
	type apiCreateApplication,
	type apiUpsertApplicationEnv,
	applications,
	buildAppName,
} from "@dokploy/server/db/schema";
import { assertDecrypted } from "@dokploy/server/lib/encryption";
import {
	type ApplicationNested,
	getBuildCommand,
	getImageName,
	type MechanizeOptions,
	mechanizeDockerContainer,
	resolvePushedImageRef,
	waitForApplicationRollout,
} from "@dokploy/server/utils/builders";
import { uploadApplicationImages } from "@dokploy/server/utils/cluster/upload";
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
import { buildRemoteDocker } from "@dokploy/server/utils/providers/docker";
import {
	cloneGitRepository,
	getGitCommitInfo,
} from "@dokploy/server/utils/providers/git";
import { cloneGiteaRepository } from "@dokploy/server/utils/providers/gitea";
import { cloneGithubRepository } from "@dokploy/server/utils/providers/github";
import { cloneGitlabRepository } from "@dokploy/server/utils/providers/gitlab";
import { getRemoteDocker } from "@dokploy/server/utils/servers/remote-docker";
import { createTraefikConfig } from "@dokploy/server/utils/traefik/application";
import { syncApplicationRoutes } from "@dokploy/server/utils/traefik/sync-routes";
import { TRPCError } from "@trpc/server";
import { eq } from "drizzle-orm";
import { quote } from "shell-quote";
import type { z } from "zod";
import {
	assertNoRedactedSecretPlaceholders,
	getApplicationEnvRevision,
	upsertEnvVariables,
} from "../utils/env-upsert";
import { withImageTag } from "../utils/image-tag";
import { getDokployUrl } from "./admin";
import {
	appendDeploymentLog,
	createDeployment,
	createDeploymentPreview,
	updateDeployment,
	updateDeploymentStatus,
} from "./deployment";
import { commentPreviewStatus } from "./github";
import { generateApplyPatchesCommand } from "./patch";
import {
	assertPreviewSource,
	findPreviewDeploymentById,
	updatePreviewDeployment,
	withPreviewDeploymentLock,
} from "./preview-deployment";
import { validUniqueServerAppName } from "./project";
import { loginDockerSourceRegistry } from "./registry";
import { resolveServiceResources } from "./resource-limit-profile";
export type Application = typeof applications.$inferSelect;

export const createApplication = async (
	input: z.infer<typeof apiCreateApplication>,
) => {
	const appName = buildAppName("app", input.appName);

	const valid = await validUniqueServerAppName(appName);
	if (!valid) {
		throw new TRPCError({
			code: "CONFLICT",
			message: "Application with this 'AppName' already exists",
		});
	}

	return await db.transaction(async (tx) => {
		const newApplication = await tx
			.insert(applications)
			.values({
				...input,
				appName,
			})
			.returning()
			.then((value) => value[0]);

		if (!newApplication) {
			throw new TRPCError({
				code: "BAD_REQUEST",
				message: "Error creating the application",
			});
		}

		if (process.env.NODE_ENV === "development") {
			createTraefikConfig(newApplication.appName);
		}

		return newApplication;
	});
};

export const findApplicationById = async (applicationId: string) => {
	const application = await db.query.applications.findFirst({
		where: eq(applications.applicationId, applicationId),
		with: {
			environment: { with: { project: true } },
			domains: true,
			deployments: true,
			mounts: true,
			redirects: true,
			security: true,
			ports: true,
			gitlab: {
				columns: { secret: false, accessToken: false, refreshToken: false },
			},
			github: {
				columns: {
					githubClientSecret: false,
					githubPrivateKey: false,
					githubWebhookSecret: false,
				},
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
			previewDeployments: true,
			registry: { columns: { password: false } },
			buildRegistry: { columns: { password: false } },
			rollbackRegistry: { columns: { password: false } },
		},
	});
	if (!application) {
		throw new TRPCError({
			code: "NOT_FOUND",
			message: "Application not found",
		});
	}
	return application;
};

export const findApplicationByName = async (appName: string) => {
	const application = await db.query.applications.findFirst({
		where: eq(applications.appName, appName),
	});

	return application;
};

export const updateApplication = async (
	applicationId: string,
	applicationData: Partial<Application>,
) => {
	const { appName, ...rest } = applicationData;
	const hasValues = Object.values(rest).some((value) => value !== undefined);
	if (!hasValues) {
		return db.query.applications.findFirst({
			where: eq(applications.applicationId, applicationId),
		});
	}
	const application = await db
		.update(applications)
		.set({
			...rest,
		})
		.where(eq(applications.applicationId, applicationId))
		.returning();

	return application[0];
};

export const upsertApplicationEnvironment = async (
	input: z.infer<typeof apiUpsertApplicationEnv>,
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
	const application = await findApplicationById(input.applicationId);
	const currentEnv = assertDecrypted(
		application.env ?? "",
		"Application environment variables",
	);
	const currentRevision = getApplicationEnvRevision(
		input.applicationId,
		currentEnv,
	);

	if (input.expectedRevision && input.expectedRevision !== currentRevision) {
		throw new TRPCError({
			code: "CONFLICT",
			message: "Application environment revision does not match",
		});
	}

	const result = upsertEnvVariables(currentEnv, input.variables);
	const nextRevision = result.changed
		? getApplicationEnvRevision(input.applicationId, result.env)
		: currentRevision;

	if (!input.dryRun && result.changed) {
		await updateApplication(input.applicationId, {
			env: result.env,
		});
	}

	return {
		applicationId: input.applicationId,
		changed: result.changed,
		revision: input.dryRun ? currentRevision : nextRevision,
		dryRun: input.dryRun ?? false,
		variables: result.variables,
	};
};

export const updateApplicationStatus = async (
	applicationId: string,
	applicationStatus: Application["applicationStatus"],
) => {
	const application = await db
		.update(applications)
		.set({
			applicationStatus: applicationStatus,
		})
		.where(eq(applications.applicationId, applicationId))
		.returning();

	return application;
};

// The service runs on `application.serverId`, the log stays on the server that
// built the image.
const resolveDigestPinForRollout = async (
	application: ApplicationNested,
	logPath: string,
	buildServerId: string | null,
): Promise<string | undefined> => {
	if (
		application.sourceType === "docker" ||
		(!application.registry && !application.buildRegistry)
	) {
		return undefined;
	}
	try {
		const targetImage = await getImageName(application);
		const docker = await getRemoteDocker(buildServerId);
		const pinned = await resolvePushedImageRef({
			docker,
			imageRef: targetImage,
		});
		if (pinned) {
			await appendToBuildLog(
				buildServerId,
				logPath,
				`Pinned image digest: ${pinned}`,
			);
			return pinned;
		}
		await appendToBuildLog(
			buildServerId,
			logPath,
			`⚠️ Could not resolve digest for ${targetImage}; deploying by tag`,
		);
	} catch (error) {
		const detail = error instanceof Error ? error.message : String(error);
		await appendToBuildLog(
			buildServerId,
			logPath,
			`⚠️ Failed to resolve image digest (${detail}); deploying by tag`,
		);
	}
	return undefined;
};

/**
 * Resolves to `false` when a preview was removed while it was building: its
 * service is then neither created nor updated, so there is no rollout to wait
 * for, and the removal has already taken the preview's deployments.
 */
const rollOutApplication = async (
	application: ApplicationNested,
	logPath: string,
	buildServerId: string | null,
	previewDeploymentId?: string,
) => {
	const imageOverride = await resolveDigestPinForRollout(
		application,
		logPath,
		buildServerId,
	);
	// The removal of a preview takes the same row lock around its service
	// removal, so a build that ends during a removal cannot create the service
	// again after it was removed.
	const withServiceMutation = previewDeploymentId
		? (mutate: () => Promise<true>) =>
				withPreviewDeploymentLock(previewDeploymentId, mutate)
		: undefined;
	const options: MechanizeOptions = {};
	if (imageOverride) options.imageOverride = imageOverride;
	if (withServiceMutation) options.withServiceMutation = withServiceMutation;
	const applied = await mechanizeDockerContainer(
		application,
		Object.keys(options).length > 0 ? options : undefined,
	);
	if (applied === false) return false;
	await appendToBuildLog(
		buildServerId,
		logPath,
		"Waiting for Swarm to start the new version...",
	);
	await waitForApplicationRollout(application.appName, application.serverId);
	await appendToBuildLog(
		buildServerId,
		logPath,
		"The service runs the new version ✅",
	);
	return true;
};

// `reload` replaces the task like a deployment does. Without the wait a reload
// whose new version crashes went unseen and the status stayed what it was.
export const reloadApplication = async (applicationId: string) => {
	const application = await findApplicationById(applicationId);
	await updateApplicationStatus(applicationId, "running");
	try {
		await mechanizeDockerContainer(application, { preservePinnedDigest: true });
		await waitForApplicationRollout(application.appName, application.serverId);
	} catch (error) {
		await updateApplicationStatus(applicationId, "error");
		throw error;
	}
	await updateApplicationStatus(applicationId, "done");
	return application;
};

const syncRoutesAfterRollout = async (
	application: {
		applicationId: string;
		appName: string;
		serverId: string | null;
	},
	logServerId: string | null,
	logPath: string,
) => {
	try {
		await syncApplicationRoutes({
			applicationId: application.applicationId,
			appName: application.appName,
			traefikServerId: application.serverId,
			logServerId,
			logPath,
		});
	} catch (error) {
		console.error(
			`Failed to sync Traefik routes for ${application.appName}:`,
			error,
		);
	}
};

const getCloneCommand = async (
	application: Awaited<ReturnType<typeof findApplicationById>> & {
		pullRequestNumber?: string | null;
	},
) => {
	switch (application.sourceType) {
		case "github":
			return cloneGithubRepository(application);
		case "gitlab":
			return cloneGitlabRepository(application);
		case "gitea":
			return cloneGiteaRepository(application);
		case "azure-devops":
			return cloneAzureDevopsRepository(application);
		case "bitbucket":
			return cloneBitbucketRepository(application);
		case "git":
			return cloneGitRepository(application);
		default:
			return "";
	}
};

export const deployApplication = async ({
	applicationId,
	titleLog = "Manual deployment",
	descriptionLog = "",
}: {
	applicationId: string;
	titleLog: string;
	descriptionLog: string;
}) => {
	const application = await findApplicationById(applicationId);
	const serverId = application.buildServerId || application.serverId;
	const applicationEntity = {
		...application,
		serverId: serverId,
	};

	const buildLink = `${await getDokployUrl()}/project/${application.environment.projectId}?environmentId=${application.environmentId}&service=${application.applicationId}&tab=deployments`;
	const deployment = await createDeployment({
		applicationId: applicationId,
		title: titleLog,
		description: descriptionLog,
	});

	try {
		let command = "set -e;";
		if (application.sourceType === "docker") {
			command += await buildRemoteDocker(application);
		} else {
			command += await getCloneCommand(applicationEntity);
		}

		if (application.sourceType !== "docker") {
			command += await generateApplyPatchesCommand({
				id: application.applicationId,
				type: "application",
				serverId,
			});
		}

		command += await getBuildCommand(application);

		const commandWithLog = `(${command}) >> ${deployment.logPath} 2>&1`;
		const runBuildCommand = await createBuildRunner(
			"application",
			serverId,
			application.appName,
		);
		await loginDockerSourceRegistry(
			application,
			serverId,
			runBuildCommand.getRemainingMs(),
		);
		await runBuildCommand(commandWithLog);
		await uploadApplicationImages({
			application,
			serverId,
			logPath: deployment.logPath,
			runBuildCommand,
		});

		const stillExists = await db.query.applications.findFirst({
			columns: { applicationId: true },
			where: eq(applications.applicationId, applicationId),
		});
		if (!stillExists) return true;

		await rollOutApplication(application, deployment.logPath, serverId);
		await appendDeploymentLog(
			deployment,
			serverId,
			(await resolveServiceResources(application, "application")).adjustments,
		);
		await syncRoutesAfterRollout(application, serverId, deployment.logPath);
		await updateDeploymentStatus(deployment.deploymentId, "done");
		await updateApplicationStatus(applicationId, "done");

		notifyInBackground("build success", () =>
			sendBuildSuccessNotifications({
				projectName: application.environment.project.name,
				applicationName: application.name,
				applicationType: "application",
				buildLink,
				organizationId: application.environment.project.organizationId,
				projectId: application.environment.project.projectId,
				domains: application.domains,
				environmentName: application.environment.name,
			}),
		);
	} catch (error) {
		const errorMessage = await getBuildErrorMessage(
			error,
			deployment.logPath,
			serverId,
		);
		await recordBuildFailure({
			deploymentId: deployment.deploymentId,
			logPath: deployment.logPath,
			serverId,
			error,
		});
		await updateDeploymentStatus(deployment.deploymentId, "error");
		await updateApplicationStatus(applicationId, "error");

		notifyInBackground("build error", () =>
			sendBuildErrorNotifications({
				projectName: application.environment.project.name,
				applicationName: application.name,
				applicationType: "application",
				errorMessage,
				buildLink,
				organizationId: application.environment.project.organizationId,
				projectId: application.environment.project.projectId,
			}),
		);

		throw error;
	} finally {
		if (
			application.sourceType !== "docker" &&
			application.sourceType !== "drop"
		) {
			const commitInfo = await getGitCommitInfo({
				appName: application.appName,
				type: "application",
				serverId: serverId,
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
	return true;
};

export const rebuildApplication = async ({
	applicationId,
	titleLog = "Rebuild deployment",
	descriptionLog = "",
}: {
	applicationId: string;
	titleLog: string;
	descriptionLog: string;
}) => {
	const application = await findApplicationById(applicationId);
	const serverId = application.buildServerId || application.serverId;
	const buildLink = `${await getDokployUrl()}/project/${application.environment.projectId}?environmentId=${application.environmentId}&service=${application.applicationId}&tab=deployments`;

	const deployment = await createDeployment({
		applicationId: applicationId,
		title: titleLog,
		description: descriptionLog,
	});

	try {
		let command = "set -e;";
		// Check case for docker only
		command += await getBuildCommand(application);
		const commandWithLog = `(${command}) >> ${deployment.logPath} 2>&1`;
		const runBuildCommand = await createBuildRunner(
			"application",
			serverId,
			application.appName,
		);
		await runBuildCommand(commandWithLog);
		await uploadApplicationImages({
			application,
			serverId,
			logPath: deployment.logPath,
			runBuildCommand,
		});
		const stillExists = await db.query.applications.findFirst({
			columns: { applicationId: true },
			where: eq(applications.applicationId, applicationId),
		});
		if (!stillExists) return true;

		await rollOutApplication(application, deployment.logPath, serverId);
		await appendDeploymentLog(
			deployment,
			serverId,
			(await resolveServiceResources(application, "application")).adjustments,
		);
		await syncRoutesAfterRollout(application, serverId, deployment.logPath);
		await updateDeploymentStatus(deployment.deploymentId, "done");
		await updateApplicationStatus(applicationId, "done");

		notifyInBackground("build success", () =>
			sendBuildSuccessNotifications({
				projectName: application.environment.project.name,
				applicationName: application.name,
				applicationType: "application",
				buildLink,
				organizationId: application.environment.project.organizationId,
				projectId: application.environment.project.projectId,
				domains: application.domains,
				environmentName: application.environment.name,
			}),
		);
	} catch (error) {
		const errorMessage = await getBuildErrorMessage(
			error,
			deployment.logPath,
			serverId,
		);
		await recordBuildFailure({
			deploymentId: deployment.deploymentId,
			logPath: deployment.logPath,
			serverId,
			error,
		});
		await updateDeploymentStatus(deployment.deploymentId, "error");
		await updateApplicationStatus(applicationId, "error");

		notifyInBackground("build error", () =>
			sendBuildErrorNotifications({
				projectName: application.environment.project.name,
				applicationName: application.name,
				applicationType: "application",
				errorMessage,
				buildLink,
				organizationId: application.environment.project.organizationId,
				projectId: application.environment.project.projectId,
			}),
		);

		throw error;
	}

	return true;
};

interface PreviewDeploymentJob {
	applicationId: string;
	titleLog: string;
	descriptionLog: string;
	previewDeploymentId: string;
}

const runPreviewDeployment = async (
	{
		applicationId,
		titleLog,
		descriptionLog,
		previewDeploymentId,
	}: PreviewDeploymentJob,
	pullCode: boolean,
) => {
	const application = await findApplicationById(applicationId);
	const preview = await findPreviewDeploymentById(previewDeploymentId);
	const deployment = await createDeploymentPreview({
		title: titleLog,
		description: descriptionLog,
		previewDeploymentId,
	});

	const buildServerId = application.buildServerId || application.serverId;
	const runOn = (serverId: string | null, command: string) =>
		serverId ? execAsyncRemote(serverId, command) : execAsync(command);

	if (pullCode) {
		await updatePreviewDeployment(previewDeploymentId, {
			createdAt: new Date().toISOString(),
		});
	}

	try {
		assertPreviewSource(application.sourceType, preview);
		await commentPreviewStatus(application, preview, "running");

		const sourceAppName = application.appName;
		const deployUrl = `DOKPLOY_DEPLOY_URL=${preview.domain?.host}`;
		application.appName = preview.appName;
		application.env = `${application.previewEnv ?? ""}\n${deployUrl}`;
		application.buildArgs = `${application.previewBuildArgs ?? ""}\n${deployUrl}`;
		application.buildSecrets = `${application.previewBuildSecrets ?? ""}\n${deployUrl}`;
		application.rollbackActive = false;
		application.rollbackRegistry = null;
		// The source application already holds its published ports.
		application.ports = [];
		if (application.endpointSpecSwarm) {
			application.endpointSpecSwarm.Ports = [];
		}
		if (application.dockerImage && preview.imageTag) {
			application.dockerImage = withImageTag(
				application.dockerImage,
				preview.imageTag,
			);
		}
		if (application.previewIsolatedVolumes) {
			application.mounts = application.mounts
				.filter((mount) => mount.type !== "bind")
				.map((mount) =>
					mount.type === "volume"
						? {
								...mount,
								volumeName: `${preview.appName}-${mount.volumeName}`,
							}
						: mount,
				);
		}

		const codePath = join(
			paths(!!buildServerId).APPLICATIONS_PATH,
			preview.appName,
			"code",
		);
		const hasCode =
			!pullCode &&
			application.sourceType !== "docker" &&
			(await runOn(
				buildServerId,
				`git --git-dir=${quote([join(codePath, ".git")])} rev-parse --verify --quiet HEAD`,
			).then(
				() => true,
				() => false,
			));

		let command = "set -e;";
		if (application.sourceType === "docker") {
			command += await buildRemoteDocker(application);
		} else if (!hasCode) {
			command += await getCloneCommand({
				...application,
				serverId: buildServerId,
				branch: preview.branch,
				gitlabBranch: preview.branch,
				giteaBranch: preview.branch,
				bitbucketBranch: preview.branch,
				azureDevopsBranch: preview.branch,
				customGitBranch: preview.branch,
				pullRequestNumber: preview.pullRequestNumber,
			});
		}
		command += await getBuildCommand(application);
		const commandWithLog = `(${command}) >> ${deployment.logPath} 2>&1`;
		const runBuildCommand = await createBuildRunner(
			"application",
			buildServerId,
			application.appName,
		);
		if (application.sourceType === "docker") {
			await loginDockerSourceRegistry(
				application,
				buildServerId,
				runBuildCommand.getRemainingMs(),
			);
		}
		await runBuildCommand(commandWithLog);
		await uploadApplicationImages({
			application,
			serverId: buildServerId,
			logPath: deployment.logPath,
			runBuildCommand,
		});

		if ((application.mounts ?? []).some((mount) => mount.type === "file")) {
			const { APPLICATIONS_PATH } = paths(!!application.serverId);
			const from = join(APPLICATIONS_PATH, sourceAppName, "files");
			const to = join(APPLICATIONS_PATH, preview.appName, "files");
			await runOn(
				application.serverId,
				`mkdir -p ${quote([to])} && cp -a ${quote([`${from}/.`])} ${quote([to])}`,
			);
		}

		const isActive = await rollOutApplication(
			application,
			deployment.logPath,
			buildServerId,
			previewDeploymentId,
		);
		if (!isActive) return false;

		await updateDeploymentStatus(deployment.deploymentId, "done");
		await updatePreviewDeployment(previewDeploymentId, {
			previewStatus: "done",
		});
		await commentPreviewStatus(application, preview, "success");
	} catch (error) {
		await recordBuildFailure({
			deploymentId: deployment.deploymentId,
			logPath: deployment.logPath,
			serverId: buildServerId,
			error,
		});
		await updateDeploymentStatus(deployment.deploymentId, "error");
		await updatePreviewDeployment(previewDeploymentId, {
			previewStatus: "error",
		});
		await commentPreviewStatus(application, preview, "error");
		throw error;
	}

	return true;
};

export const deployPreviewApplication = (job: PreviewDeploymentJob) =>
	runPreviewDeployment(job, true);

export const rebuildPreviewApplication = (job: PreviewDeploymentJob) =>
	runPreviewDeployment(job, false);
