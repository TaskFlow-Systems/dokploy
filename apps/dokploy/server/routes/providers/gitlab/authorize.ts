import type { IncomingMessage, ServerResponse } from "node:http";
import { findGitlabById } from "@dokploy/server";
import { validateRequest } from "@dokploy/server/lib/auth";
import {
	canManageGitProviderOAuth,
	signGitProviderOAuthState,
} from "@dokploy/server/utils/providers/oauth-state";
import { getQueryParam, redirect, sendJson } from "../../../http";

export default async function handler(
	req: IncomingMessage,
	res: ServerResponse,
) {
	if (req.method !== "GET") {
		return sendJson(res, 405, { error: "Method not allowed" });
	}

	const gitlabId = getQueryParam(req, "gitlabId");
	if (!gitlabId) {
		return sendJson(res, 400, { error: "Invalid GitLab provider ID" });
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

	const gitlab = await findGitlabById(gitlabId);
	if (!canManageGitProviderOAuth(gitlab, session, user)) {
		return sendJson(res, 403, { error: "Forbidden" });
	}
	if (!gitlab.applicationId || !gitlab.redirectUri || !gitlab.gitlabUrl) {
		return sendJson(res, 400, { error: "Incomplete OAuth configuration" });
	}

	const redirectUri = `${gitlab.redirectUri}?gitlabId=${gitlabId}`;
	const authorizationUrl = new URL(`${gitlab.gitlabUrl}/oauth/authorize`);
	authorizationUrl.searchParams.append("client_id", gitlab.applicationId);
	authorizationUrl.searchParams.append("redirect_uri", redirectUri);
	authorizationUrl.searchParams.append("response_type", "code");
	authorizationUrl.searchParams.append(
		"scope",
		"api read_user read_repository",
	);
	authorizationUrl.searchParams.append(
		"state",
		signGitProviderOAuthState({
			providerType: "gitlab",
			providerId: gitlabId,
			redirectUri,
			sessionId,
			userId: session.userId,
			organizationId: session.activeOrganizationId,
		}),
	);

	return redirect(res, 307, authorizationUrl.toString());
}
