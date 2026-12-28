import type { IncomingMessage, ServerResponse } from "node:http";
import { findGitlabById, updateGitlab } from "@dokploy/server";
import { validateRequest } from "@dokploy/server/lib/auth";
import { assertDecrypted } from "@dokploy/server/lib/encryption";
import {
	canManageGitProviderOAuth,
	verifyGitProviderOAuthState,
} from "@dokploy/server/utils/providers/oauth-state";
import { assertGitProviderBaseUrlAllowed } from "@dokploy/server/utils/providers/url";
import { fetchWithPublicEgress } from "@dokploy/server/utils/url/network";
import { TRPCError } from "@trpc/server";
import { getQueryParam, redirect, sendJson } from "../../../http";

export default async function handler(
	req: IncomingMessage,
	res: ServerResponse,
) {
	const code = getQueryParam(req, "code");
	const gitlabId = getQueryParam(req, "gitlabId");
	const state = getQueryParam(req, "state");

	if (!code) {
		return sendJson(res, 400, { error: "Missing or invalid code" });
	}
	if (!gitlabId || !state) {
		return sendJson(res, 400, { error: "Missing or invalid OAuth state" });
	}

	const { session, user } = await validateRequest(req);
	const sessionId = session && "id" in session ? session.id : undefined;
	if (
		!sessionId ||
		!session?.userId ||
		!session?.activeOrganizationId ||
		!user
	) {
		return sendJson(res, 401, { error: "Authentication required" });
	}
	if ("signInBlock" in session && session.signInBlock) {
		return sendJson(res, 403, { error: session.signInBlock });
	}

	let statePayload: { providerId: string; redirectUri: string };
	try {
		statePayload = verifyGitProviderOAuthState(state, {
			providerType: "gitlab",
			providerId: gitlabId,
			sessionId,
			userId: session.userId,
			organizationId: session.activeOrganizationId,
		});
	} catch {
		return sendJson(res, 400, { error: "Invalid OAuth state" });
	}

	const gitlab = await findGitlabById(gitlabId);
	if (!canManageGitProviderOAuth(gitlab, session, user)) {
		return sendJson(res, 403, { error: "Forbidden" });
	}
	const redirectUri = `${gitlab.redirectUri}?gitlabId=${gitlabId}`;
	if (statePayload.redirectUri !== redirectUri) {
		return sendJson(res, 400, { error: "Invalid OAuth state" });
	}
	// Use internal URL for token exchange when GitLab is on same instance as Dokploy
	const baseUrl = gitlab.gitlabInternalUrl || gitlab.gitlabUrl;
	let gitlabUrl: URL;
	try {
		gitlabUrl = new URL(baseUrl);
	} catch {
		return sendJson(res, 400, { error: "Invalid GitLab provider URL" });
	}

	const headers: HeadersInit = {
		"Content-Type": "application/x-www-form-urlencoded",
	};

	// In case of basic auth being present in the URL, we need to remove it from the URL
	// and add it to the Authorization header.
	if (gitlabUrl.username || gitlabUrl.password) {
		if (!gitlabUrl.username || !gitlabUrl.password) {
			return sendJson(res, 400, { error: "Invalid GitLab provider URL" });
		}
		headers.Authorization = `Basic ${Buffer.from(`${gitlabUrl.username}:${gitlabUrl.password}`).toString("base64")}`;
	}

	const sanitizedGitlabUrl = new URL(gitlabUrl.toString());
	sanitizedGitlabUrl.username = "";
	sanitizedGitlabUrl.password = "";

	let url: string;
	try {
		url = await assertGitProviderBaseUrlAllowed(sanitizedGitlabUrl.toString(), {
			fieldName: "GitLab provider URL",
		});
	} catch {
		return sendJson(res, 400, { error: "Invalid GitLab provider URL" });
	}

	let clientSecret: string | null;
	try {
		clientSecret = assertDecrypted(gitlab.secret, "GitLab application secret");
	} catch (error) {
		if (error instanceof TRPCError && error.code === "PRECONDITION_FAILED") {
			return sendJson(res, 412, { error: error.message });
		}
		throw error;
	}

	const response = await fetchWithPublicEgress(
		new URL("oauth/token", `${url}/`),
		{
			method: "POST",
			headers,
			body: new URLSearchParams({
				client_id: gitlab.applicationId as string,
				client_secret: clientSecret as string,
				code,
				grant_type: "authorization_code",
				redirect_uri: redirectUri,
			}),
		},
		{ fieldName: "GitLab provider URL" },
	);

	const result = await response.json();

	if (!result.access_token || !result.refresh_token) {
		return sendJson(res, 400, { error: "Missing or invalid code" });
	}

	const expiresAt = result.expires_in
		? Math.floor(Date.now() / 1000) + result.expires_in
		: null;
	await updateGitlab(gitlab.gitlabId, {
		accessToken: result.access_token,
		refreshToken: result.refresh_token,
		expiresAt,
	});

	return redirect(res, 307, "/settings/git-providers");
}
