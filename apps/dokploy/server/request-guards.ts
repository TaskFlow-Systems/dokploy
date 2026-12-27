import type http from "node:http";
import path from "node:path";
import { isMcpPolicyEnabled } from "@dokploy/server";

export const isLoopbackAddress = (req: http.IncomingMessage) => {
	const address = req.socket?.remoteAddress ?? "";
	return (
		address === "127.0.0.1" ||
		address === "::1" ||
		address === "::ffff:127.0.0.1"
	);
};

// In production, SSR invokes the API in-process via globalThis.__DOKPLOY_SSR_API
// and never loops back over HTTP. Restricting x-forwarded-host rewriting to dev
// blocks loopback Host spoofing in production.
export const applyDevLoopbackForwardedHost = (
	req: http.IncomingMessage,
	isProd: boolean,
) => {
	if (isProd) return;
	const forwardedHost = req.headers["x-forwarded-host"];
	if (isLoopbackAddress(req) && typeof forwardedHost === "string") {
		req.headers.host = forwardedHost;
	}
};

const matchesMcpPath = (pathname: string) =>
	pathname === "/api/mcp" ||
	pathname.startsWith("/api/mcp/") ||
	pathname === "/api/mcp-oauth" ||
	pathname.startsWith("/api/mcp-oauth/") ||
	pathname.startsWith("/.well-known/oauth-") ||
	pathname === "/api/auth/.well-known/oauth-authorization-server";

export const isMcpHttpPath = (pathname: string) => {
	if (matchesMcpPath(pathname) || matchesMcpPath(pathname.toLowerCase())) {
		return true;
	}
	let decoded: string;
	try {
		decoded = decodeURIComponent(pathname);
	} catch {
		// Fail closed on malformed percent-encoding if caller did not pre-validate.
		return true;
	}
	const normalized = path.posix.normalize(decoded);
	return (
		matchesMcpPath(decoded) ||
		matchesMcpPath(normalized) ||
		matchesMcpPath(normalized.toLowerCase())
	);
};

export const isMcpRequestBlocked = (pathname: string) =>
	isMcpHttpPath(pathname) && !isMcpPolicyEnabled();

export const handleRequestError = (
	res: http.ServerResponse,
	label: string,
	error: unknown,
) => {
	console.error(label, error);
	if (res.headersSent) {
		res.destroy();
		return;
	}
	res.writeHead(500, { "content-type": "text/plain" });
	res.end("Internal Server Error");
};
