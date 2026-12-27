import type { IncomingMessage, ServerResponse } from "node:http";
import { IS_CLOUD, shouldDeploy } from "@dokploy/server";
import { db } from "@dokploy/server/db";
import {
	getEffectiveDeploymentFreeze,
	recordSkippedEffectiveDeploymentFreeze,
} from "@dokploy/server/services/deployment-freeze";
import {
	DEPLOY_FROZEN_CODE,
	formatDeployFrozenWebhookMessage,
} from "@dokploy/server/utils/deployments/deploy-freeze-shared";
import { eq } from "drizzle-orm";
import { applications } from "@/server/db/schema";
import type { DeploymentJob } from "@/server/queues/queue-types";
import { myQueue } from "@/server/queues/queueSetup";
import { auditWebhookDeploy } from "@/server/services/webhook-audit";
import { deploy } from "@/server/utils/deploy";
import {
	branchNotMatchMessage,
	DEPLOY_WEBHOOK_BODY_LIMIT,
	type DeployWebhookRequest,
	extractBranchName,
	extractCommitMessage,
	extractCommittedPaths,
	extractHash,
	extractImageName,
	extractImageNameFromRequest,
	extractImageTag,
	extractImageTagFromRequest,
	getProviderByHeader,
	isProviderDeployWebhookAuthenticated,
	logWebhookError,
	readDeployWebhookBody,
	rejectNonPostDeployWebhook,
	rejectUnauthenticatedProviderDeployWebhook,
} from "@/server/utils/deploy-webhook";
import { sendJson } from "../../http";

export {
	branchNotMatchMessage,
	DEPLOY_WEBHOOK_BODY_LIMIT,
	extractBranchName,
	extractCommitMessage,
	extractCommittedPaths,
	extractHash,
	extractImageName,
	extractImageNameFromRequest,
	extractImageTag,
	extractImageTagFromRequest,
	getProviderByHeader,
	isProviderDeployWebhookAuthenticated,
	logWebhookError,
	readDeployWebhookBody,
	rejectNonPostDeployWebhook,
	rejectUnauthenticatedProviderDeployWebhook,
};

type DeployWebhookHttpRequest = IncomingMessage & DeployWebhookRequest;

export default async function handler(
	req: DeployWebhookHttpRequest,
	res: ServerResponse,
	refreshToken: string,
) {
	try {
		if (rejectNonPostDeployWebhook(req, res)) {
			return;
		}
		if (await readDeployWebhookBody(req, res)) {
			return;
		}
		const body = req.body;

		if (req.headers["x-github-event"] === "ping") {
			sendJson(res, 200, { message: "Ping received, webhook is active" });
			return;
		}
		const application = await db.query.applications.findFirst({
			where: eq(applications.refreshToken, refreshToken),
			with: {
				environment: {
					with: {
						project: true,
					},
				},
				bitbucket: true,
				github: true,
				gitlab: true,
				gitea: true,
			},
		});

		if (!application) {
			sendJson(res, 404, { message: "Application Not Found" });
			return;
		}
		if (!application?.autoDeploy) {
			sendJson(res, 400, {
				message: "Automatic deployments are disabled for this application",
			});
			return;
		}

		if (
			await rejectUnauthenticatedProviderDeployWebhook(req, res, {
				github: application.github,
				gitlab: application.gitlab,
				bitbucket: application.bitbucket,
				gitea: application.gitea,
				service: {
					sourceType: application.sourceType,
					webhookSecret: application.webhookSecret,
				},
			})
		) {
			return;
		}

		const { effective: activeFreeze, environmentId } =
			await getEffectiveDeploymentFreeze({
				scopeType: "application",
				scopeId: application.applicationId,
				environmentId:
					application.environmentId ?? application.environment?.environmentId,
			});
		if (activeFreeze) {
			await recordSkippedEffectiveDeploymentFreeze({
				scopeType: "application",
				scopeId: application.applicationId,
				environmentId,
				source: "webhook",
			});
			sendJson(res, 200, {
				skipped: true,
				code: DEPLOY_FROZEN_CODE,
				message: formatDeployFrozenWebhookMessage(activeFreeze),
				expiresAt: activeFreeze.expiresAt,
			});
			return;
		}

		const deploymentTitle = extractCommitMessage(req.headers, body);
		const deploymentHash = extractHash(req.headers, body);
		const sourceType = application.sourceType;

		if (sourceType === "docker") {
			const applicationImageName = extractImageName(application.dockerImage);
			const applicationDockerTag = extractImageTag(application.dockerImage);

			const webhookImageName = extractImageNameFromRequest(req.headers, body);
			const webhookDockerTag = extractImageTagFromRequest(req.headers, body);

			if (!applicationImageName) {
				sendJson(res, 301, {
					message: "Application Docker Image Name Not Found",
				});
				return;
			}

			// If webhook provides image information, validate it matches the configured image
			// If webhook doesn't provide image information, fall back to using the configured image (backward compatibility)
			if (webhookImageName) {
				// Validate image name matches
				if (webhookImageName !== applicationImageName) {
					sendJson(res, 301, {
						message: `Application Image Name (${applicationImageName}) doesn't match request event payload Image Name (${webhookImageName}).`,
					});
					return;
				}

				if (!applicationDockerTag) {
					sendJson(res, 301, {
						message: "Application Docker Tag Not Found",
					});
					return;
				}

				// GHCR sends registry_package events for every manifest of a push,
				// including untagged per-platform manifests and attestations
				if (!webhookDockerTag) {
					sendJson(res, 200, {
						message: "Untagged image version, skipping deployment",
					});
					return;
				}

				if (webhookDockerTag !== applicationDockerTag) {
					sendJson(res, 301, {
						message: `Application Image Tag (${applicationDockerTag}) doesn't match request event payload Image Tag (${webhookDockerTag}).`,
					});
					return;
				}
			}
			// If webhook doesn't provide image info, we'll use the configured image (old behavior)
		} else if (sourceType === "github") {
			const normalizedCommits = body?.commits?.flatMap((commit: any) => [
				...(commit.added || []),
				...(commit.modified || []),
				...(commit.removed || []),
			]);

			const shouldDeployPaths = shouldDeploy(
				application.watchPaths,
				normalizedCommits,
			);

			if (!shouldDeployPaths) {
				sendJson(res, 301, { message: "Watch Paths Not Match" });
				return;
			}

			const branchName = extractBranchName(req.headers, body);
			if (!branchName || branchName !== application.branch) {
				sendJson(res, 301, { message: branchNotMatchMessage(req.headers) });
				return;
			}
		} else if (sourceType === "git") {
			const branchName = extractBranchName(req.headers, body);

			if (!branchName || branchName !== application.customGitBranch) {
				sendJson(res, 301, { message: branchNotMatchMessage(req.headers) });
				return;
			}

			const provider = getProviderByHeader(req.headers);
			let normalizedCommits: string[] = [];

			if (provider === "github") {
				normalizedCommits = body?.commits?.flatMap((commit: any) => [
					...(commit.added || []),
					...(commit.modified || []),
					...(commit.removed || []),
				]);
			} else if (provider === "gitlab") {
				normalizedCommits = body?.commits?.flatMap((commit: any) => [
					...(commit.added || []),
					...(commit.modified || []),
					...(commit.removed || []),
				]);
			} else if (provider === "gitea") {
				normalizedCommits = body?.commits?.flatMap((commit: any) => [
					...(commit.added || []),
					...(commit.modified || []),
					...(commit.removed || []),
				]);
			} else if (provider === "soft-serve") {
				normalizedCommits = body?.commits?.flatMap((commit: any) => [
					...(commit.added || []),
					...(commit.modified || []),
					...(commit.removed || []),
				]);
			}

			const shouldDeployPaths = shouldDeploy(
				application.watchPaths,
				normalizedCommits,
			);

			if (!shouldDeployPaths) {
				sendJson(res, 301, { message: "Watch Paths Not Match" });
				return;
			}
		} else if (sourceType === "gitlab") {
			const branchName = extractBranchName(req.headers, body);

			const normalizedCommits = body?.commits?.flatMap((commit: any) => [
				...(commit.added || []),
				...(commit.modified || []),
				...(commit.removed || []),
			]);

			const shouldDeployPaths = shouldDeploy(
				application.watchPaths,
				normalizedCommits,
			);

			if (!shouldDeployPaths) {
				sendJson(res, 301, { message: "Watch Paths Not Match" });
				return;
			}

			if (!branchName || branchName !== application.gitlabBranch) {
				sendJson(res, 301, { message: branchNotMatchMessage(req.headers) });
				return;
			}
		} else if (sourceType === "bitbucket") {
			const branchName = extractBranchName(req.headers, body);

			if (!branchName || branchName !== application.bitbucketBranch) {
				sendJson(res, 301, { message: branchNotMatchMessage(req.headers) });
				return;
			}

			const committedPaths = await extractCommittedPaths(
				body,
				application.bitbucket,
				application.bitbucketRepositorySlug ||
					application.bitbucketRepository ||
					"",
			);

			const shouldDeployPaths =
				committedPaths === null ||
				shouldDeploy(application.watchPaths, committedPaths);

			if (!shouldDeployPaths) {
				sendJson(res, 301, { message: "Watch Paths Not Match" });
				return;
			}
		} else if (sourceType === "gitea") {
			const branchName = extractBranchName(req.headers, body);

			const normalizedCommits = body?.commits?.flatMap((commit: any) => [
				...(commit.added || []),
				...(commit.modified || []),
				...(commit.removed || []),
			]);

			const shouldDeployPaths = shouldDeploy(
				application.watchPaths,
				normalizedCommits,
			);

			if (!shouldDeployPaths) {
				sendJson(res, 301, { message: "Watch Paths Not Match" });
				return;
			}

			if (!branchName || branchName !== application.giteaBranch) {
				sendJson(res, 301, { message: branchNotMatchMessage(req.headers) });
				return;
			}
		} else if (sourceType === "azure-devops") {
			const branchName = extractBranchName(req.headers, body);
			if (!branchName || branchName !== application.azureDevopsBranch) {
				sendJson(res, 301, { message: "Branch Not Match" });
				return;
			}
		}

		try {
			const jobData: DeploymentJob = {
				applicationId: application.applicationId as string,
				titleLog: deploymentTitle,
				...(deploymentHash && { descriptionLog: `Hash: ${deploymentHash}` }),
				type: "deploy",
				applicationType: "application",
				server: !!application.serverId,
				serverId: application.serverId ?? undefined,
			};

			if (IS_CLOUD && application.serverId) {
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
			await auditWebhookDeploy(req, body, jobData);
		} catch (error) {
			logWebhookError("Error deploying Application:", error);
			sendJson(res, 400, { message: "Error deploying Application" });
			return;
		}

		sendJson(res, 200, { message: "Application deployed successfully" });
	} catch (error) {
		logWebhookError("Error deploying Application:", error);
		sendJson(res, 400, { message: "Error deploying Application" });
	}
}
