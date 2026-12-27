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
import { compose } from "@/server/db/schema";
import type { DeploymentJob } from "@/server/queues/queue-types";
import { myQueue } from "@/server/queues/queueSetup";
import { auditWebhookDeploy } from "@/server/services/webhook-audit";
import { deploy } from "@/server/utils/deploy";
import {
	branchNotMatchMessage,
	type DeployWebhookRequest,
	extractBranchName,
	extractCommitMessage,
	extractCommittedPaths,
	extractHash,
	getProviderByHeader,
	logWebhookError,
	readDeployWebhookBody,
	rejectNonPostDeployWebhook,
	rejectUnauthenticatedProviderDeployWebhook,
} from "@/server/utils/deploy-webhook";
import { sendJson } from "../../http";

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
		const composeResult = await db.query.compose.findFirst({
			where: eq(compose.refreshToken, refreshToken),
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

		if (!composeResult) {
			sendJson(res, 404, { message: "Compose Not Found" });
			return;
		}
		if (!composeResult?.autoDeploy) {
			sendJson(res, 400, {
				message: "Automatic deployments are disabled for this compose",
			});
			return;
		}

		if (
			await rejectUnauthenticatedProviderDeployWebhook(req, res, {
				github: composeResult.github,
				gitlab: composeResult.gitlab,
				bitbucket: composeResult.bitbucket,
				gitea: composeResult.gitea,
				service: {
					sourceType: composeResult.sourceType,
					webhookSecret: composeResult.webhookSecret,
				},
			})
		) {
			return;
		}

		const { effective: activeFreeze, environmentId } =
			await getEffectiveDeploymentFreeze({
				scopeType: "compose",
				scopeId: composeResult.composeId,
				environmentId:
					composeResult.environmentId ??
					composeResult.environment?.environmentId,
			});
		if (activeFreeze) {
			await recordSkippedEffectiveDeploymentFreeze({
				scopeType: "compose",
				scopeId: composeResult.composeId,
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
		const sourceType = composeResult.sourceType;

		if (sourceType === "github") {
			const branchName = extractBranchName(req.headers, body);
			const normalizedCommits = body?.commits?.flatMap((commit: any) => [
				...(commit.added || []),
				...(commit.modified || []),
				...(commit.removed || []),
			]);

			const shouldDeployPaths = shouldDeploy(
				composeResult.watchPaths,
				normalizedCommits,
			);

			if (!shouldDeployPaths) {
				sendJson(res, 301, { message: "Watch Paths Not Match" });
				return;
			}

			if (!branchName || branchName !== composeResult.branch) {
				sendJson(res, 301, { message: branchNotMatchMessage(req.headers) });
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
				composeResult.watchPaths,
				normalizedCommits,
			);

			if (!shouldDeployPaths) {
				sendJson(res, 301, { message: "Watch Paths Not Match" });
				return;
			}
			if (!branchName || branchName !== composeResult.gitlabBranch) {
				sendJson(res, 301, { message: branchNotMatchMessage(req.headers) });
				return;
			}
		} else if (sourceType === "bitbucket") {
			const branchName = extractBranchName(req.headers, body);
			if (!branchName || branchName !== composeResult.bitbucketBranch) {
				sendJson(res, 301, { message: branchNotMatchMessage(req.headers) });
				return;
			}

			const committedPaths = await extractCommittedPaths(
				body,
				composeResult.bitbucket,
				composeResult.bitbucketRepositorySlug ||
					composeResult.bitbucketRepository ||
					"",
			);

			const shouldDeployPaths =
				committedPaths === null ||
				shouldDeploy(composeResult.watchPaths, committedPaths);

			if (!shouldDeployPaths) {
				sendJson(res, 301, { message: "Watch Paths Not Match" });
				return;
			}
		} else if (sourceType === "git") {
			const branchName = extractBranchName(req.headers, body);
			if (!branchName || branchName !== composeResult.customGitBranch) {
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
			}

			const shouldDeployPaths = shouldDeploy(
				composeResult.watchPaths,
				normalizedCommits,
			);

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
				composeResult.watchPaths,
				normalizedCommits,
			);

			if (!shouldDeployPaths) {
				sendJson(res, 301, { message: "Watch Paths Not Match" });
				return;
			}

			if (!branchName || branchName !== composeResult.giteaBranch) {
				sendJson(res, 301, { message: branchNotMatchMessage(req.headers) });
				return;
			}
		} else if (sourceType === "azure-devops") {
			const branchName = extractBranchName(req.headers, body);
			if (!branchName || branchName !== composeResult.azureDevopsBranch) {
				sendJson(res, 301, { message: "Branch Not Match" });
				return;
			}
		}

		try {
			const jobData: DeploymentJob = {
				composeId: composeResult.composeId as string,
				titleLog: deploymentTitle,
				type: "deploy",
				applicationType: "compose",
				descriptionLog: `Hash: ${deploymentHash}`,
				server: !!composeResult.serverId,
				serverId: composeResult.serverId ?? undefined,
			};

			if (IS_CLOUD && composeResult.serverId) {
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
			logWebhookError("Error deploying Compose:", error);
			sendJson(res, 400, { message: "Error deploying Compose" });
			return;
		}

		sendJson(res, 200, { message: "Compose deployed successfully" });
	} catch (error) {
		logWebhookError("Error deploying Compose:", error);
		sendJson(res, 400, { message: "Error deploying Compose" });
	}
}
