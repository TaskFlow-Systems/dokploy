import { docker } from "@dokploy/server/constants";
import { db } from "@dokploy/server/db";
import {
	type apiCreateApplication,
	type apiUpsertApplicationEnv,
	applications,
	buildAppName,
} from "@dokploy/server/db/schema";
import { assertDecrypted } from "@dokploy/server/lib/encryption";
import { getAdvancedStats } from "@dokploy/server/monitoring/utils";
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
import type { z } from "zod";
import {
	assertNoRedactedSecretPlaceholders,
	getApplicationEnvRevision,
	upsertEnvVariables,
} from "../utils/env-upsert";
import { getDokployUrl } from "./admin";
import {
	createDeployment,
	createDeploymentPreview,
	updateDeployment,
	updateDeploymentStatus,
} from "./deployment";
import { type Domain, getDomainHost } from "./domain";
import {
	createPreviewDeploymentComment,
	getIssueComment,
	issueCommentExists,
	updateIssueComment,
} from "./github";
import { generateApplyPatchesCommand } from "./patch";
import {
	findPreviewDeploymentById,
	updatePreviewDeployment,
	withPreviewDeploymentLock,
} from "./preview-deployment";
import { validUniqueServerAppName } from "./project";
import { loginDockerSourceRegistry } from "./registry";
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

	const buildLink = `${await getDokployUrl()}/dashboard/project/${application.environment.projectId}/environment/${application.environmentId}/services/application/${application.applicationId}?tab=deployments`;
	const deployment = await createDeployment({
		applicationId: applicationId,
		title: titleLog,
		description: descriptionLog,
	});

	try {
		let command = "set -e;";
		if (application.sourceType === "github") {
			command += await cloneGithubRepository(applicationEntity);
		} else if (application.sourceType === "gitlab") {
			command += await cloneGitlabRepository(applicationEntity);
		} else if (application.sourceType === "gitea") {
			command += await cloneGiteaRepository(applicationEntity);
		} else if (application.sourceType === "bitbucket") {
			command += await cloneBitbucketRepository(applicationEntity);
		} else if (application.sourceType === "git") {
			command += await cloneGitRepository(applicationEntity);
		} else if (application.sourceType === "docker") {
			command += await buildRemoteDocker(application);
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

		await rollOutApplication(application, deployment.logPath, serverId);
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
			}),
		);

		throw error;
	} finally {
		// Only extract commit info for non-docker sources
		if (application.sourceType !== "docker") {
			const commitInfo = await getGitCommitInfo({
				appName: application.appName,
				type: "application",
				serverId: serverId,
			});
			if (commitInfo) {
				await updateDeployment(deployment.deploymentId, {
					title: commitInfo.message,
					description: `Commit: ${commitInfo.hash}`,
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
	const buildLink = `${await getDokployUrl()}/dashboard/project/${application.environment.projectId}/environment/${application.environmentId}/services/application/${application.applicationId}?tab=deployments`;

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
		await rollOutApplication(application, deployment.logPath, serverId);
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
			}),
		);

		throw error;
	}

	return true;
};

type PreviewIssueParams = {
	owner: string;
	repository: string;
	issue_number: string;
	comment_id: number;
	githubId: string;
};

// The comment on the pull request only tells the reader: GitHub being down or
// a token without access must neither stop the deployment nor leave it in
// `running`, which is what happened when a comment call came before the
// status and threw.
const commentOnPreview = async (
	issueParams: PreviewIssueParams,
	comment: string,
) => {
	if (!Number.isFinite(issueParams.comment_id)) return;
	try {
		await updateIssueComment({
			...issueParams,
			body: `### Dokploy Preview Deployment\n\n${comment}`,
		});
	} catch (error) {
		console.error("Could not update the preview comment on GitHub:", error);
	}
};

const ensurePreviewComment = async (
	issueParams: PreviewIssueParams,
	preview: {
		previewDomain: string;
		appName: string;
		previewDeploymentId: string;
	},
) => {
	try {
		if (await issueCommentExists({ ...issueParams })) {
			return issueParams.comment_id;
		}
		const result = await createPreviewDeploymentComment({
			...issueParams,
			...preview,
		});
		return result
			? Number.parseInt(result.pullRequestCommentId, 10)
			: Number.NaN;
	} catch (error) {
		console.error("Could not create the preview comment on GitHub:", error);
		return Number.NaN;
	}
};

export const deployPreviewApplication = async ({
	applicationId,
	titleLog = "Preview Deployment",
	descriptionLog = "",
	previewDeploymentId,
}: {
	applicationId: string;
	titleLog: string;
	descriptionLog: string;
	previewDeploymentId: string;
}) => {
	const application = await findApplicationById(applicationId);

	const deployment = await createDeploymentPreview({
		title: titleLog,
		description: descriptionLog,
		previewDeploymentId: previewDeploymentId,
	});

	const previewDeployment =
		await findPreviewDeploymentById(previewDeploymentId);

	await updatePreviewDeployment(previewDeploymentId, {
		createdAt: new Date().toISOString(),
	});

	const previewDomain = getDomainHost(previewDeployment?.domain as Domain);
	const issueParams = {
		owner: application?.owner || "",
		repository: application?.repository || "",
		issue_number: previewDeployment.pullRequestNumber,
		comment_id: Number.parseInt(previewDeployment.pullRequestCommentId, 10),
		githubId: application?.githubId || "",
	};
	try {
		issueParams.comment_id = await ensurePreviewComment(issueParams, {
			previewDomain,
			appName: previewDeployment.appName,
			previewDeploymentId,
		});
		await commentOnPreview(
			issueParams,
			getIssueComment(application.name, "running", previewDomain),
		);
		application.appName = previewDeployment.appName;
		application.env = `${application.previewEnv}\nDOKPLOY_DEPLOY_URL=${previewDeployment?.domain?.host}`;
		application.buildArgs = `${application.previewBuildArgs}\nDOKPLOY_DEPLOY_URL=${previewDeployment?.domain?.host}`;
		application.buildSecrets = `${application.previewBuildSecrets}\nDOKPLOY_DEPLOY_URL=${previewDeployment?.domain?.host}`;
		application.rollbackActive = false;
		application.rollbackRegistry = null;

		const serverId = application.buildServerId || application.serverId;
		let command = "set -e;";
		if (application.sourceType === "github") {
			command += await cloneGithubRepository({
				...application,
				serverId,
				appName: previewDeployment.appName,
				branch: previewDeployment.branch,
			});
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
			const isActive = await rollOutApplication(
				application,
				deployment.logPath,
				serverId,
				previewDeploymentId,
			);
			if (!isActive) return false;
		}
		await updateDeploymentStatus(deployment.deploymentId, "done");
		await updatePreviewDeployment(previewDeploymentId, {
			previewStatus: "done",
		});
		await commentOnPreview(
			issueParams,
			getIssueComment(application.name, "success", previewDomain),
		);
	} catch (error) {
		await recordBuildFailure({
			deploymentId: deployment.deploymentId,
			logPath: deployment.logPath,
			serverId: application.buildServerId || application.serverId,
			error,
		});

		await updateDeploymentStatus(deployment.deploymentId, "error");
		await updatePreviewDeployment(previewDeploymentId, {
			previewStatus: "error",
		});
		await commentOnPreview(
			issueParams,
			getIssueComment(application.name, "error", previewDomain),
		);
		throw error;
	}

	return true;
};

export const rebuildPreviewApplication = async ({
	applicationId,
	titleLog = "Rebuild Preview Deployment",
	descriptionLog = "",
	previewDeploymentId,
}: {
	applicationId: string;
	titleLog: string;
	descriptionLog: string;
	previewDeploymentId: string;
}) => {
	const application = await findApplicationById(applicationId);
	const previewDeployment =
		await findPreviewDeploymentById(previewDeploymentId);

	const deployment = await createDeploymentPreview({
		title: titleLog,
		description: descriptionLog,
		previewDeploymentId: previewDeploymentId,
	});

	const previewDomain = getDomainHost(previewDeployment?.domain as Domain);
	const issueParams = {
		owner: application?.owner || "",
		repository: application?.repository || "",
		issue_number: previewDeployment.pullRequestNumber,
		comment_id: Number.parseInt(previewDeployment.pullRequestCommentId, 10),
		githubId: application?.githubId || "",
	};

	try {
		issueParams.comment_id = await ensurePreviewComment(issueParams, {
			previewDomain,
			appName: previewDeployment.appName,
			previewDeploymentId,
		});

		await commentOnPreview(
			issueParams,
			getIssueComment(application.name, "running", previewDomain),
		);

		// Set application properties for preview deployment
		application.appName = previewDeployment.appName;
		application.env = `${application.previewEnv}\nDOKPLOY_DEPLOY_URL=${previewDeployment?.domain?.host}`;
		application.buildArgs = `${application.previewBuildArgs}\nDOKPLOY_DEPLOY_URL=${previewDeployment?.domain?.host}`;
		application.buildSecrets = `${application.previewBuildSecrets}\nDOKPLOY_DEPLOY_URL=${previewDeployment?.domain?.host}`;
		application.rollbackActive = false;
		application.rollbackRegistry = null;

		const serverId = application.buildServerId || application.serverId;
		let command = "set -e;";
		// Only rebuild, don't clone repository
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
		const isActive = await rollOutApplication(
			application,
			deployment.logPath,
			serverId,
			previewDeploymentId,
		);
		if (!isActive) return false;

		await updateDeploymentStatus(deployment.deploymentId, "done");
		await updatePreviewDeployment(previewDeploymentId, {
			previewStatus: "done",
		});
		await commentOnPreview(
			issueParams,
			getIssueComment(application.name, "success", previewDomain),
		);
	} catch (error) {
		await recordBuildFailure({
			deploymentId: deployment.deploymentId,
			logPath: deployment.logPath,
			serverId: application.buildServerId || application.serverId,
			error,
		});

		await updateDeploymentStatus(deployment.deploymentId, "error");
		await updatePreviewDeployment(previewDeploymentId, {
			previewStatus: "error",
		});
		await commentOnPreview(
			issueParams,
			getIssueComment(application.name, "error", previewDomain),
		);
		throw error;
	}

	return true;
};

export const getApplicationStats = async (appName: string) => {
	if (appName === "dokploy") {
		return await getAdvancedStats(appName);
	}
	const filter = {
		status: ["running"],
		label: [`com.docker.swarm.service.name=${appName}`],
	};

	const containers = await docker.listContainers({
		filters: JSON.stringify(filter),
	});

	const container = containers[0];
	if (container?.State !== "running") {
		return null;
	}

	const data = await getAdvancedStats(appName);

	return data;
};
