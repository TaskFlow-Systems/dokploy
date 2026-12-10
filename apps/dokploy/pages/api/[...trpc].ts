import {
	emitAuditEvent,
	OPENAPI_MAX_JSON_BODY_SIZE,
	OPENAPI_MAX_UPLOAD_SIZE,
	requestAuditFields,
	validateRequest,
} from "@dokploy/server";
import { createOpenApiNextHandler } from "@dokploy/trpc-openapi";
import type { NextApiRequest, NextApiResponse } from "next";
import { appRouter } from "@/server/api/root";
import { createTRPCContext } from "@/server/api/trpc";
import { logProcedureFailure } from "@/server/api/utils/procedure-error-log";
import { handleApplicationEnvUpsert } from "./application.env.upsert";

// Rejected here, these requests never reach the tRPC audit middleware.
const auditRejected = (
	req: NextApiRequest,
	status: number,
	actor?: Awaited<ReturnType<typeof validateRequest>>,
) =>
	emitAuditEvent({
		source: "http",
		path: (req.url || "").split("?")[0],
		type: req.method,
		ok: false,
		errorCode: String(status),
		...requestAuditFields(req, actor?.session, actor?.user),
		...(!actor?.session && req.headers["x-api-key"]
			? { authMethod: "apiKey" as const }
			: {}),
	});

const handler = async (req: NextApiRequest, res: NextApiResponse) => {
	// Validated once per request: the env upsert handler and the tRPC context
	// get the same result, so an API key's rate limit counts this call once.
	const result = await validateRequest(req);

	if ("rateLimited" in result && result.rateLimited) {
		const { retryAfterSeconds } = result.rateLimited;
		if (retryAfterSeconds) {
			res.setHeader("Retry-After", retryAfterSeconds);
		}
		auditRejected(req, 429);
		res.status(429).json({ message: "Rate limit exceeded" });
		return;
	}

	const path = Array.isArray(req.query.trpc)
		? req.query.trpc.join("/")
		: req.query.trpc;
	const dotPath = Array.isArray(req.query.trpc)
		? req.query.trpc.join(".")
		: req.query.trpc;
	const requestPath = req.url?.split("?")[0] ?? "";
	const routeMarkers = [path, dotPath, requestPath].filter(Boolean).join(" ");

	if (
		routeMarkers.includes("application.env.upsert") ||
		routeMarkers.includes("application/env/upsert")
	) {
		await handleApplicationEnvUpsert(req, res);
		return;
	}

	const { session, user } = result;

	if (!user || !session) {
		// Only rejected credentials; anonymous scans would flood the stream.
		if (req.headers["x-api-key"] || req.headers.cookie) auditRejected(req, 401);
		res.status(401).json({ message: "Unauthorized" });
		return;
	}

	// getMultipartBody doesn't accept maxBodySize, so we cap it here instead.
	const contentLength = Number(req.headers["content-length"]);
	const isMultipart = req.headers["content-type"]?.startsWith(
		"multipart/form-data",
	);

	if (isMultipart && !Number.isFinite(contentLength)) {
		auditRejected(req, 411, result);
		res.status(411).json({ message: "Content-Length required" });
		return;
	}

	const limit = isMultipart
		? OPENAPI_MAX_UPLOAD_SIZE
		: OPENAPI_MAX_JSON_BODY_SIZE;

	if (Number.isFinite(contentLength) && contentLength > limit) {
		auditRejected(req, 413, result);
		res.status(413).json({ message: "Payload too large" });
		return;
	}

	return createOpenApiNextHandler({
		router: appRouter,
		createContext: createTRPCContext,
		maxBodySize: OPENAPI_MAX_JSON_BODY_SIZE,
		onError: ({
			path,
			type,
			error,
		}: {
			path: string | undefined;
			type: string;
			error: Error;
		}) => {
			if (process.env.NODE_ENV === "development") {
				console.error(
					`❌ OpenAPI failed on ${path ?? "<no-path>"}: ${error.message}`,
				);
				return;
			}
			void logProcedureFailure({ source: "openapi", path, type, error });
		},
	})(req, res);
};

export default handler;

export const config = {
	api: {
		bodyParser: false,
	},
};
