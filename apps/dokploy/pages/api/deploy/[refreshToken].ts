import { createHmac, timingSafeEqual } from "node:crypto";
import {
	type Bitbucket,
	getBitbucketHeaders,
	IS_CLOUD,
	shouldDeploy,
} from "@dokploy/server";
import { db } from "@dokploy/server/db";
import { assertDecrypted } from "@dokploy/server/lib/encryption";
import {
	getEffectiveDeploymentFreeze,
	recordSkippedEffectiveDeploymentFreeze,
} from "@dokploy/server/services/deployment-freeze";
import {
	DEPLOY_FROZEN_CODE,
	formatDeployFrozenWebhookMessage,
} from "@dokploy/server/utils/deployments/deploy-freeze-shared";
import { Webhooks } from "@octokit/webhooks";
import { TRPCError } from "@trpc/server";
import { eq } from "drizzle-orm";
import type { NextApiRequest, NextApiResponse } from "next";
import { applications } from "@/server/db/schema";
import type { DeploymentJob } from "@/server/queues/queue-types";
import { myQueue } from "@/server/queues/queueSetup";
import { deploy } from "@/server/utils/deploy";

/**
 * Log a webhook handler error server-side without leaking its shape to the HTTP
 * response. Drizzle errors carry the raw SQL query, column list and parameters,
 * so we never forward the error object to the client.
 */
export const logWebhookError = (context: string, error: unknown) => {
	console.error(context, error);
};

export const rejectNonPostDeployWebhook = (
	req: NextApiRequest,
	res: NextApiResponse,
) => {
	if (req.method === "POST") {
		return false;
	}

	res.setHeader("Allow", "POST");
	res.status(405).json({ message: "Method Not Allowed" });
	return true;
};

const getHeaderValue = (header: string | string[] | undefined) =>
	Array.isArray(header) ? header[0] : header;

const constantTimeEquals = (actual: string | undefined, expected: string) => {
	if (!actual) {
		return false;
	}
	const actualBuffer = Buffer.from(actual);
	const expectedBuffer = Buffer.from(expected);
	return (
		actualBuffer.length === expectedBuffer.length &&
		timingSafeEqual(actualBuffer, expectedBuffer)
	);
};

type DeployWebhookProviderCredentials = {
	github?: { githubWebhookSecret?: string | null } | null;
	gitlab?: { secret?: string | null; webhookSecret?: string | null } | null;
	bitbucket?: object | null;
	gitea?: { webhookSecret?: string | null } | null;
	/**
	 * The service's own Deploy Webhook Secret. It is the only proof for the
	 * sources that have no provider row (Custom Git) and for the providers that
	 * have no panel-side credentials (Bitbucket, Soft Serve).
	 */
	service?: { sourceType?: string | null; webhookSecret?: string | null };
};

export const DEPLOY_WEBHOOK_BODY_LIMIT = 25 * 1024 * 1024;

type RawBodyRequest = NextApiRequest & { rawBody?: Buffer };

/**
 * The deploy endpoints turn Next's body parser off so that a provider's
 * signature can be checked against the bytes it signed: Gitea marshals its
 * payload in Go, and JSON.stringify of the parsed body does not give the same
 * text. This reads the body, keeps the bytes in `req.rawBody` and parses it as
 * Next's parser would (JSON or form fields). It answers the request itself and
 * returns true when the body cannot be read.
 */
export const readDeployWebhookBody = async (
	req: NextApiRequest,
	res: NextApiResponse,
) => {
	if (req.body !== undefined) {
		return false;
	}

	const chunks: Buffer[] = [];
	let size = 0;
	try {
		for await (const chunk of req) {
			const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
			size += buffer.length;
			if (size > DEPLOY_WEBHOOK_BODY_LIMIT) {
				res.status(413).json({ message: "Request body too large" });
				return true;
			}
			chunks.push(buffer);
		}
	} catch {
		res.status(400).json({ message: "Invalid request body" });
		return true;
	}

	const raw = Buffer.concat(chunks);
	(req as RawBodyRequest).rawBody = raw;
	const text = raw.toString("utf8");
	const contentType = getHeaderValue(req.headers["content-type"]) ?? "";

	if (/^application\/(.+\+)?json/i.test(contentType)) {
		try {
			req.body = text === "" ? {} : JSON.parse(text);
		} catch {
			res.status(400).json({ message: "Invalid JSON body" });
			return true;
		}
	} else if (/^application\/x-www-form-urlencoded/i.test(contentType)) {
		req.body = Object.fromEntries(new URLSearchParams(text));
	} else {
		req.body = text;
	}
	return false;
};

const signedBody = (req: NextApiRequest) =>
	(req as RawBodyRequest).rawBody ?? JSON.stringify(req.body);

const hmacSha256Hex = (secret: string, body: Buffer | string) =>
	createHmac("sha256", secret).update(body).digest("hex");

/**
 * Names the missing piece when a push cannot be matched to a branch, so a
 * request without a provider event header is not read as a wrong branch.
 */
export const branchNotMatchMessage = (headers: NextApiRequest["headers"]) =>
	getProviderByHeader(headers)
		? "Branch Not Match"
		: "Branch Not Match: the request has no Git provider event header (X-GitHub-Event, X-Gitlab-Event, X-Gitea-Event or X-Event-Key), so the pushed branch cannot be read";

const sha256Signature = (secret: string, body: Buffer | string) =>
	`sha256=${hmacSha256Hex(secret, body)}`;

/**
 * Checks a request against the service's own secret, by the proof the sender's
 * provider uses (the event header names the provider):
 *  - GitHub: X-Hub-Signature-256 = sha256=<hex HMAC of the raw body>
 *  - GitLab: X-Gitlab-Token = the secret
 *  - Gitea / Forgejo: X-Gitea-Signature = <hex HMAC>, or the GitHub-compatible
 *    X-Hub-Signature-256 they also send
 *  - Bitbucket Cloud and Data Center: X-Hub-Signature = sha256=<hex HMAC>
 *  - Soft Serve: X-SoftServe-Signature = sha256=<hex HMAC>
 */
const isServiceSecretValid = (
	req: NextApiRequest,
	provider: string,
	secret: string,
) => {
	const header = (name: string) => getHeaderValue(req.headers[name]);
	const prefixed = (name: string) =>
		constantTimeEquals(
			header(name)?.toLowerCase(),
			sha256Signature(secret, signedBody(req)),
		);

	switch (provider) {
		case "github":
			return prefixed("x-hub-signature-256");
		case "gitlab":
			return constantTimeEquals(header("x-gitlab-token"), secret);
		case "gitea":
			return (
				constantTimeEquals(
					header("x-gitea-signature")?.toLowerCase(),
					hmacSha256Hex(secret, signedBody(req)),
				) || prefixed("x-hub-signature-256")
			);
		case "bitbucket":
			return prefixed("x-hub-signature");
		case "soft-serve":
			return prefixed("x-softserve-signature");
		default:
			return false;
	}
};

export const isProviderDeployWebhookAuthenticated = async (
	req: NextApiRequest,
	providers: DeployWebhookProviderCredentials,
) => {
	const provider = getProviderByHeader(req.headers);
	if (!provider) {
		return true;
	}

	const serviceSecret = providers.service?.webhookSecret;
	if (
		provider === "bitbucket" ||
		provider === "soft-serve" ||
		providers.service?.sourceType === "git"
	) {
		assertDecrypted(serviceSecret, "Deploy webhook secret");
		// No provider row to take a secret from: only the service's own secret
		// can prove the sender, and without one the request stays refused.
		return (
			!!serviceSecret && isServiceSecretValid(req, provider, serviceSecret)
		);
	}

	if (provider === "github") {
		const secret = providers.github?.githubWebhookSecret;
		const signature = getHeaderValue(req.headers["x-hub-signature-256"]);
		if (!secret || !signature) {
			return false;
		}

		const webhooks = new Webhooks({ secret });
		return webhooks.verify(signedBody(req).toString(), signature);
	}

	if (provider === "gitlab") {
		const secret = providers.gitlab?.webhookSecret || providers.gitlab?.secret;
		if (!secret) {
			return false;
		}

		return constantTimeEquals(
			getHeaderValue(req.headers["x-gitlab-token"]),
			secret,
		);
	}

	if (provider === "gitea") {
		const secret = providers.gitea?.webhookSecret;
		const signature = getHeaderValue(req.headers["x-gitea-signature"]);
		if (!secret || !signature) {
			return false;
		}

		return constantTimeEquals(
			signature.toLowerCase(),
			hmacSha256Hex(secret, signedBody(req)),
		);
	}

	return false;
};

export const rejectUnauthenticatedProviderDeployWebhook = async (
	req: NextApiRequest,
	res: NextApiResponse,
	providers: DeployWebhookProviderCredentials,
) => {
	try {
		if (await isProviderDeployWebhookAuthenticated(req, providers)) {
			return false;
		}
	} catch (error) {
		if (error instanceof TRPCError && error.code === "PRECONDITION_FAILED") {
			logWebhookError("Webhook secret could not be decrypted:", error);
			res.status(412).json({ message: error.message });
			return true;
		}
		throw error;
	}

	res.status(401).json({ message: "Invalid webhook signature" });
	return true;
};

/**
 * Helper function to get package_version from registry_package events
 */
const getPackageVersion = (headers: any, body: any) => {
	const event = headers["x-github-event"];
	if (event === "registry_package") {
		return body.registry_package?.package_version;
	}
	return null;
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

/**
 * Return the image name without the tag
 * Example: "my-image" => "my-image"
 * Example: "my-image:latest" => "my-image"
 * Example: "my-image:1.0.0" => "my-image"
 * Example: "myregistryhost:5000/fedora/httpd:version1.0" => "myregistryhost:5000/fedora/httpd"
 * @link https://docs.docker.com/reference/cli/docker/image/tag/
 */
export function extractImageName(dockerImage: string | null): string | null {
	if (!dockerImage || typeof dockerImage !== "string") {
		return null;
	}

	// Handle case where there's no tag (no colon or colon is part of port number)
	const lastColonIndex = dockerImage.lastIndexOf(":");
	if (lastColonIndex === -1) {
		return dockerImage;
	}

	// Check if the part after the last colon looks like a tag (not a port number)
	// Port numbers are typically 1-5 digits, tags are usually longer or contain letters
	const afterColon = dockerImage.substring(lastColonIndex + 1);
	const isPortNumber = /^\d{1,5}$/.test(afterColon);

	// If it's a port number (like registry:5000/image), don't split
	if (isPortNumber) {
		return dockerImage;
	}

	// Otherwise, split at the last colon to get image name
	return dockerImage.substring(0, lastColonIndex);
}

/**
 * Return the last part of the image name, which is the tag
 * Example: "my-image" => null
 * Example: "my-image:latest" => "latest"
 * Example: "my-image:1.0.0" => "1.0.0"
 * Example: "myregistryhost:5000/fedora/httpd:version1.0" => "version1.0"
 * @link https://docs.docker.com/reference/cli/docker/image/tag/
 */
export function extractImageTag(dockerImage: string | null) {
	if (!dockerImage || typeof dockerImage !== "string") {
		return null;
	}

	const lastColonIndex = dockerImage.lastIndexOf(":");
	if (lastColonIndex === -1) {
		return "latest";
	}

	const afterColon = dockerImage.substring(lastColonIndex + 1);
	const isPortWithPath = /^\d{1,5}\//.test(afterColon);

	if (isPortWithPath) {
		return "latest";
	}

	return afterColon;
}

/**
 * Extract the image name (without tag) from webhook request
 * @link https://docs.docker.com/docker-hub/webhooks/#example-webhook-payload
 * @link https://docs.github.com/en/webhooks/webhook-events-and-payloads#registry_package
 */
export const extractImageNameFromRequest = (
	headers: any,
	body: any,
): string | null => {
	// GitHub Packages: registry_package events (container registry)
	const packageVersion = getPackageVersion(headers, body);
	if (packageVersion?.package_url) {
		const packageUrl = packageVersion.package_url;
		// Remove tag if present (everything after the last colon)
		if (packageUrl.includes(":")) {
			const lastColonIndex = packageUrl.lastIndexOf(":");
			// Check if it's a port number (like registry:5000/image)
			const afterColon = packageUrl.substring(lastColonIndex + 1);
			const isPortNumber = /^\d{1,5}$/.test(afterColon);
			if (isPortNumber) {
				return packageUrl;
			}
			return packageUrl.substring(0, lastColonIndex);
		}
		return packageUrl;
	}

	// Docker Hub
	if (headers["user-agent"]?.includes("Go-http-client")) {
		if (body.repository) {
			const repoName = body.repository.repo_name;
			return `${repoName}`;
		}
	}
	return null;
};

/**
 * @link https://docs.docker.com/docker-hub/webhooks/#example-webhook-payload
 * @link https://docs.github.com/en/webhooks/webhook-events-and-payloads#registry_package
 */
export const extractImageTagFromRequest = (
	headers: any,
	body: any,
): string | null => {
	// GitHub Packages: registry_package events (container registry)
	const packageVersion = getPackageVersion(headers, body);
	if (packageVersion) {
		// Try to get tag from container_metadata first (most reliable)
		// Only use it if it's not empty and not the same as the version (digest)
		const tagName = packageVersion.container_metadata?.tag?.name?.trim() || "";
		if (
			tagName &&
			tagName !== packageVersion.version &&
			!tagName.startsWith("sha256:")
		) {
			return tagName;
		}
		// Fallback: extract tag from package_url (e.g., "ghcr.io/owner/repo:tag")
		if (packageVersion.package_url) {
			const packageUrl = packageVersion.package_url;
			// Handle case where package_url ends with colon (no tag)
			if (packageUrl.endsWith(":")) {
				return null;
			}
			const tagMatch = packageUrl.match(/:([^:]+)$/);
			if (tagMatch?.[1]?.trim()) {
				return tagMatch[1].trim();
			}
		}
	}

	// Docker Hub
	if (headers["user-agent"]?.includes("Go-http-client")) {
		if (body.push_data && body.repository) {
			return body.push_data.tag;
		}
	}
	return null;
};

export const extractCommitMessage = (headers: any, body: any) => {
	// GitHub Packages: registry_package events (container tags)
	const githubEvent = headers["x-github-event"];
	if (githubEvent === "registry_package") {
		const packageVersion = getPackageVersion(headers, body);
		if (packageVersion) {
			if (packageVersion.package_url) {
				return `Docker GHCR image pushed: ${packageVersion.package_url}`;
			}
			return "Docker GHCR image pushed";
		}
		// If package_version is missing, fall through to default behavior
	}
	// GitHub
	if (headers["x-github-event"]) {
		return body.head_commit ? body.head_commit.message : "NEW COMMIT";
	}

	// GitLab
	if (headers["x-gitlab-event"]) {
		return body.commits && body.commits.length > 0
			? body.commits[0].message
			: "NEW COMMIT";
	}

	// Bitbucket
	if (isBitbucketEvent(headers)) {
		return (
			body?.push?.changes?.[0]?.new?.target?.message ??
			body?.changes?.[0]?.ref?.displayId ??
			"NEW COMMIT"
		);
	}

	// Gitea
	if (headers["x-gitea-event"]) {
		return body.commits && body.commits.length > 0
			? body.commits[0].message
			: "NEW COMMIT";
	}

	// Soft Serve
	if (headers["x-softserve-event"]) {
		return body.commits && body.commits.length > 0
			? body.commits[0].message
			: "NEW COMMIT";
	}

	if (headers["user-agent"]?.includes("Go-http-client")) {
		if (body.push_data && body.repository) {
			return `DockerHub image pushed: ${body.repository.repo_name}:${body.push_data.tag} by ${body.push_data.pusher}`;
		}
	}

	return "NEW CHANGES";
};

export const extractHash = (headers: any, body: any) => {
	// GitHub
	if (headers["x-github-event"]) {
		return body.head_commit ? body.head_commit.id : "";
	}

	// GitLab
	if (headers["x-gitlab-event"]) {
		return (
			body.checkout_sha ||
			(body.commits && body.commits.length > 0
				? body.commits[0].id
				: "NEW COMMIT")
		);
	}

	// Bitbucket
	if (isBitbucketEvent(headers)) {
		return (
			body?.push?.changes?.[0]?.new?.target?.hash ??
			body?.changes?.[0]?.toHash ??
			"NEW COMMIT"
		);
	}

	// Gitea
	if (headers["x-gitea-event"]) {
		return body.after || "NEW COMMIT";
	}

	// Soft Serve
	if (headers["x-softserve-event"]) {
		return body.after || "NEW COMMIT";
	}

	return "";
};

export const extractBranchName = (headers: any, body: any) => {
	if (headers["x-github-event"] || headers["x-gitea-event"]) {
		return body?.ref?.replace("refs/heads/", "");
	}

	if (
		headers["x-gitlab-event"] ||
		headers["x-softserve-event"]?.includes("push")
	) {
		return body?.ref ? body?.ref.replace("refs/heads/", "") : null;
	}

	if (isBitbucketEvent(headers)) {
		// Cloud: push.changes[].new.name; Data Center: changes[].ref.displayId
		const cloud = body?.push?.changes?.[0]?.new;
		if (cloud) {
			return cloud.type && cloud.type !== "branch" ? null : cloud.name;
		}
		const change = body?.changes?.[0];
		if (change?.ref?.type === "BRANCH" && change.type !== "DELETE") {
			return change.ref.displayId;
		}
	}

	return null;
};

// repo:push is Bitbucket Cloud, repo:refs_changed Bitbucket Data Center.
const isBitbucketEvent = (headers: any) =>
	typeof headers["x-event-key"] === "string" &&
	(headers["x-event-key"].includes("repo:push") ||
		headers["x-event-key"].includes("repo:refs_changed"));

export const getProviderByHeader = (headers: any) => {
	// Gitea (and Forgejo) also send X-GitHub-Event and X-Hub-Signature-256 for
	// GitHub compatibility, so a provider's own header has to win over GitHub's.
	if (headers["x-gitea-event"]) {
		return "gitea";
	}

	if (headers["x-gitlab-event"]) {
		return "gitlab";
	}

	if (isBitbucketEvent(headers)) {
		return "bitbucket";
	}

	if (headers["x-softserve-event"]) {
		return "soft-serve";
	}

	if (headers["x-github-event"]) {
		return "github";
	}

	return null;
};

const DIFFSTAT_PAGE_LIMIT = 10;
const DIFFSTAT_TIMEOUT_MS = 10_000;

export const extractCommittedPaths = async (
	body: any,
	bitbucket: Bitbucket | null,
	repository: string,
) => {
	const changes = body.push?.changes || [];

	const committedPaths: string[] = [];
	const username =
		bitbucket?.bitbucketWorkspaceName || bitbucket?.bitbucketUsername || "";
	const signal = AbortSignal.timeout(DIFFSTAT_TIMEOUT_MS);
	let pages = 0;
	for (const change of changes) {
		const newHash = change.new?.target?.hash;
		if (!newHash) continue;
		const oldHash = change.old?.target?.hash;
		// Bitbucket range specs are "new..old", the reverse of git diff
		const spec = oldHash ? `${newHash}..${oldHash}` : newHash;
		let url: string | undefined =
			`https://api.bitbucket.org/2.0/repositories/${username}/${repository}/diffstat/${spec}`;
		try {
			while (url) {
				if (++pages > DIFFSTAT_PAGE_LIMIT) {
					throw new Error(`more than ${DIFFSTAT_PAGE_LIMIT} diffstat pages`);
				}
				const response = await fetch(url, {
					headers: getBitbucketHeaders(bitbucket!),
					signal,
				});
				if (!response.ok) {
					throw new Error(`HTTP ${response.status}`);
				}
				const data: { values?: any[]; next?: string } = await response.json();
				for (const value of data.values ?? []) {
					if (value?.new?.path) committedPaths.push(value.new.path);
					if (value?.old?.path) committedPaths.push(value.old.path);
				}
				url = data.next;
			}
		} catch (error) {
			console.error(
				`Error fetching Bitbucket diffstat for ${spec}:`,
				error instanceof Error ? error.message : "Unknown error",
			);

			// Unknown paths: deploy instead of silently skipping
			return null;
		}
	}

	return committedPaths;
};
