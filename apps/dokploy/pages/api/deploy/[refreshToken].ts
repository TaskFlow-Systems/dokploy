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
import type { NextApiRequest, NextApiResponse } from "next";
import { applications } from "@/server/db/schema";
import type { DeploymentJob } from "@/server/queues/queue-types";
import { myQueue } from "@/server/queues/queueSetup";
import { deploy } from "@/server/utils/deploy";
import {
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
} from "@/server/utils/deploy-webhook";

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

export const config = {
	api: {
		bodyParser: false,
	},
};

export default async function handler(
	req: NextApiRequest,
	res: NextApiResponse,
) {
	const { refreshToken } = req.query;
	try {
		if (rejectNonPostDeployWebhook(req, res)) {
			return;
		}
		if (await readDeployWebhookBody(req, res)) {
			return;
		}

		if (req.headers["x-github-event"] === "ping") {
			res.status(200).json({ message: "Ping received, webhook is active" });
			return;
		}
		const application = await db.query.applications.findFirst({
			where: eq(applications.refreshToken, refreshToken as string),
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
			res.status(404).json({ message: "Application Not Found" });
			return;
		}
		if (!application?.autoDeploy) {
			res.status(400).json({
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
			res.status(200).json({
				skipped: true,
				code: DEPLOY_FROZEN_CODE,
				message: formatDeployFrozenWebhookMessage(activeFreeze),
				expiresAt: activeFreeze.expiresAt,
			});
			return;
		}

		const deploymentTitle = extractCommitMessage(req.headers, req.body);

		const deploymentHash = extractHash(req.headers, req.body);
		const sourceType = application.sourceType;

		if (sourceType === "docker") {
			const applicationImageName = extractImageName(application.dockerImage);
			const applicationDockerTag = extractImageTag(application.dockerImage);

			const webhookImageName = extractImageNameFromRequest(
				req.headers,
				req.body,
			);
			const webhookDockerTag = extractImageTagFromRequest(
				req.headers,
				req.body,
			);

			if (!applicationImageName) {
				res.status(301).json({
					message: "Application Docker Image Name Not Found",
				});
				return;
			}

			// If webhook provides image information, validate it matches the configured image
			// If webhook doesn't provide image information, fall back to using the configured image (backward compatibility)
			if (webhookImageName) {
				// Validate image name matches
				if (webhookImageName !== applicationImageName) {
					res.status(301).json({
						message: `Application Image Name (${applicationImageName}) doesn't match request event payload Image Name (${webhookImageName}).`,
					});
					return;
				}

				if (!applicationDockerTag) {
					res.status(301).json({
						message: "Application Docker Tag Not Found",
					});
					return;
				}

				// GHCR sends registry_package events for every manifest of a push,
				// including untagged per-platform manifests and attestations
				if (!webhookDockerTag) {
					res.status(200).json({
						message: "Untagged image version, skipping deployment",
					});
					return;
				}

				if (webhookDockerTag !== applicationDockerTag) {
					res.status(301).json({
						message: `Application Image Tag (${applicationDockerTag}) doesn't match request event payload Image Tag (${webhookDockerTag}).`,
					});
					return;
				}
			}
			// If webhook doesn't provide image info, we'll use the configured image (old behavior)
		} else if (sourceType === "github") {
			const normalizedCommits = req.body?.commits?.flatMap((commit: any) => [
				...(commit.added || []),
				...(commit.modified || []),
				...(commit.removed || []),
			]);

			const shouldDeployPaths = shouldDeploy(
				application.watchPaths,
				normalizedCommits,
			);

			if (!shouldDeployPaths) {
				res.status(301).json({ message: "Watch Paths Not Match" });
				return;
			}

			const branchName = extractBranchName(req.headers, req.body);
			if (!branchName || branchName !== application.branch) {
				res.status(301).json({ message: branchNotMatchMessage(req.headers) });
				return;
			}
		} else if (sourceType === "git") {
			const branchName = extractBranchName(req.headers, req.body);

			if (!branchName || branchName !== application.customGitBranch) {
				res.status(301).json({ message: branchNotMatchMessage(req.headers) });
				return;
			}

			const provider = getProviderByHeader(req.headers);
			let normalizedCommits: string[] = [];

			if (provider === "github") {
				normalizedCommits = req.body?.commits?.flatMap((commit: any) => [
					...(commit.added || []),
					...(commit.modified || []),
					...(commit.removed || []),
				]);
			} else if (provider === "gitlab") {
				normalizedCommits = req.body?.commits?.flatMap((commit: any) => [
					...(commit.added || []),
					...(commit.modified || []),
					...(commit.removed || []),
				]);
			} else if (provider === "gitea") {
				normalizedCommits = req.body?.commits?.flatMap((commit: any) => [
					...(commit.added || []),
					...(commit.modified || []),
					...(commit.removed || []),
				]);
			} else if (provider === "soft-serve") {
				normalizedCommits = req.body?.commits?.flatMap((commit: any) => [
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
				res.status(301).json({ message: "Watch Paths Not Match" });
				return;
			}
		} else if (sourceType === "gitlab") {
			const branchName = extractBranchName(req.headers, req.body);

			const normalizedCommits = req.body?.commits?.flatMap((commit: any) => [
				...(commit.added || []),
				...(commit.modified || []),
				...(commit.removed || []),
			]);

			const shouldDeployPaths = shouldDeploy(
				application.watchPaths,
				normalizedCommits,
			);

			if (!shouldDeployPaths) {
				res.status(301).json({ message: "Watch Paths Not Match" });
				return;
			}

			if (!branchName || branchName !== application.gitlabBranch) {
				res.status(301).json({ message: branchNotMatchMessage(req.headers) });
				return;
			}
		} else if (sourceType === "bitbucket") {
			const branchName = extractBranchName(req.headers, req.body);

			if (!branchName || branchName !== application.bitbucketBranch) {
				res.status(301).json({ message: branchNotMatchMessage(req.headers) });
				return;
			}

			const committedPaths = await extractCommittedPaths(
				req.body,
				application.bitbucket,
				application.bitbucketRepositorySlug ||
					application.bitbucketRepository ||
					"",
			);

			const shouldDeployPaths =
				committedPaths === null ||
				shouldDeploy(application.watchPaths, committedPaths);

			if (!shouldDeployPaths) {
				res.status(301).json({ message: "Watch Paths Not Match" });
				return;
			}
		} else if (sourceType === "gitea") {
			const branchName = extractBranchName(req.headers, req.body);

			const normalizedCommits = req.body?.commits?.flatMap((commit: any) => [
				...(commit.added || []),
				...(commit.modified || []),
				...(commit.removed || []),
			]);

			const shouldDeployPaths = shouldDeploy(
				application.watchPaths,
				normalizedCommits,
			);

			if (!shouldDeployPaths) {
				res.status(301).json({ message: "Watch Paths Not Match" });
				return;
			}

			if (!branchName || branchName !== application.giteaBranch) {
				res.status(301).json({ message: branchNotMatchMessage(req.headers) });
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
		} catch (error) {
			logWebhookError("Error deploying Application:", error);
			res.status(400).json({ message: "Error deploying Application" });
			return;
		}

		res.status(200).json({ message: "Application deployed successfully" });
	} catch (error) {
		logWebhookError("Error deploying Application:", error);
		res.status(400).json({ message: "Error deploying Application" });
	}
}
