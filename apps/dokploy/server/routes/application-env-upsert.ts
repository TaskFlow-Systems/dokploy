import type { IncomingMessage, ServerResponse } from "node:http";
import {
	emitAuditEvent,
	findApplicationById,
	IS_CLOUD,
	OPENAPI_MAX_JSON_BODY_SIZE,
	requestAuditFields,
	upsertApplicationEnvironment,
	validateApiRequest,
} from "@dokploy/server";
import { apiUpsertApplicationEnv } from "@dokploy/server/db/schema";
import { runWithApiKey } from "@dokploy/server/services/api-key-access";
import { assertDeploymentNotFrozen } from "@dokploy/server/services/deployment-freeze";
import { resetKnownSecretMatcherCache } from "@dokploy/server/services/known-secrets";
import { checkServicePermissionAndAccess } from "@dokploy/server/services/permission";
import { appendForcedFreezeNote } from "@dokploy/server/utils/deployments/deploy-freeze-shared";
import { TRPCError } from "@trpc/server";
import { ZodError } from "zod";
import { audit } from "@/server/api/utils/audit";
import { resolveForcedDeployAuditMetadata } from "@/server/api/utils/deploy-freeze-audit";
import { isAllowedForOAuthClient } from "@/server/api/utils/oauth-access";
import type { DeploymentJob } from "@/server/queues/queue-types";
import { myQueue } from "@/server/queues/queueSetup";
import { deploy } from "@/server/utils/deploy";
import { readBody, sendJson } from "../http";

const getErrorStatus = (error: unknown) => {
	if (error instanceof ZodError) {
		return 400;
	}

	if (!(error instanceof TRPCError)) {
		return 500;
	}

	switch (error.code) {
		case "BAD_REQUEST":
			return 400;
		case "UNAUTHORIZED":
		case "FORBIDDEN":
			return 403;
		case "NOT_FOUND":
			return 404;
		case "CONFLICT":
			return 409;
		case "PRECONDITION_FAILED":
			return 412;
		default:
			return 500;
	}
};

const getErrorMessage = (error: unknown) => {
	if (error instanceof ZodError) {
		return "Invalid request body";
	}

	if (error instanceof Error) {
		return error.message;
	}

	return "Internal server error";
};

export const handleApplicationEnvUpsert = async (
	req: IncomingMessage,
	res: ServerResponse,
) => {
	if (req.method !== "POST") {
		res.setHeader("Allow", "POST");
		sendJson(res, 405, { message: "Method Not Allowed" });
		return;
	}

	const authResult = await validateApiRequest(req);
	if ("rateLimited" in authResult && authResult.rateLimited) {
		const { retryAfterSeconds } = authResult.rateLimited;
		if (retryAfterSeconds) {
			res.setHeader("Retry-After", retryAfterSeconds);
		}
		emitAuditEvent({
			source: "http",
			path: (req.url || "").split("?")[0],
			type: req.method,
			ok: false,
			errorCode: "429",
			...requestAuditFields(req, undefined, undefined),
			...(req.headers["x-api-key"] ? { authMethod: "apiKey" as const } : {}),
		});
		sendJson(res, 429, { message: "Rate limit exceeded" });
		return;
	}

	const { session, user } = authResult;

	if (!user || !session) {
		if (req.headers["x-api-key"] || req.headers.cookie) {
			emitAuditEvent({
				source: "http",
				path: (req.url || "").split("?")[0],
				type: req.method,
				ok: false,
				errorCode: "401",
				...requestAuditFields(req, undefined, undefined),
				...(req.headers["x-api-key"] ? { authMethod: "apiKey" as const } : {}),
			});
		}
		sendJson(res, 401, { message: "Unauthorized" });
		return;
	}

	if ("oauthClientId" in session && session.oauthClientId) {
		if (!isAllowedForOAuthClient("application.env.upsert")) {
			sendJson(res, 403, {
				message: "This action is not available to connected apps",
			});
			return;
		}
	}

	const restrictedApiKey =
		"restrictedApiKey" in session ? session.restrictedApiKey : undefined;
	if (restrictedApiKey?.access.type === "readOnly") {
		sendJson(res, 403, {
			message: "This action is not available to read-only API keys",
		});
		return;
	}

	const signInBlock =
		"signInBlock" in session ? session.signInBlock : undefined;
	if (signInBlock) {
		sendJson(res, 403, { message: signInBlock });
		return;
	}

	const parsed = await readBody(req, res, OPENAPI_MAX_JSON_BODY_SIZE);
	if (!parsed) {
		return;
	}

	const ctx = {
		session: {
			...session,
			activeOrganizationId: session.activeOrganizationId || "",
		},
		user: {
			...user,
			role: user.role as "owner" | "member" | "admin",
		},
	};

	const execute = async () => {
		const input = apiUpsertApplicationEnv.parse(parsed.body);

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

		const result = await upsertApplicationEnvironment(input);
		let redeployed = false;

		if (!result.dryRun && result.changed) {
			resetKnownSecretMatcherCache();
			const application = await findApplicationById(input.applicationId);

			await audit(ctx, {
				action: "update",
				resourceType: "application",
				resourceId: application.applicationId,
				resourceName: application.appName,
			});

			if (input.redeploy) {
				const forcedAuditMetadata = resolveForcedDeployAuditMetadata(
					"application.env.upsert",
					input.applicationId,
					ctx,
					bypassedFreeze,
				);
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

		sendJson(res, 200, {
			...result,
			redeployed,
		});
	};

	try {
		if (restrictedApiKey) {
			await runWithApiKey(restrictedApiKey, execute);
		} else {
			await execute();
		}
	} catch (error) {
		sendJson(res, getErrorStatus(error), { message: getErrorMessage(error) });
	}
};

export default handleApplicationEnvUpsert;
