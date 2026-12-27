import type { IncomingMessage, ServerResponse } from "node:http";
import { validateRequest } from "@dokploy/server/lib/auth";
import {
	canManageGitProviderOAuth,
	signGitProviderOAuthState,
} from "@dokploy/server/utils/providers/oauth-state";
import { getQueryParam, redirect, sendJson } from "../../../http";
import { findGitea, redirectWithError } from "./helper";

export const GITEA_OAUTH_SCOPE = "read:user read:repository read:organization";

export default async function handler(
	req: IncomingMessage,
	res: ServerResponse,
) {
	try {
		if (req.method !== "GET") {
			return sendJson(res, 405, { error: "Method not allowed" });
		}

		const giteaId = getQueryParam(req, "giteaId");

		if (!giteaId) {
			return sendJson(res, 400, { error: "Invalid Gitea provider ID" });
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

		const gitea = await findGitea(giteaId);
		if (!gitea || !canManageGitProviderOAuth(gitea, session, user)) {
			return redirectWithError(res, "Forbidden");
		}
		if (!gitea?.clientId || !gitea.redirectUri) {
			return redirectWithError(res, "Incomplete OAuth configuration");
		}

		// Generate the Gitea authorization URL
		const authorizationUrl = new URL(`${gitea.giteaUrl}/login/oauth/authorize`);
		authorizationUrl.searchParams.append("client_id", gitea.clientId as string);
		authorizationUrl.searchParams.append("response_type", "code");
		authorizationUrl.searchParams.append(
			"redirect_uri",
			gitea.redirectUri as string,
		);
		authorizationUrl.searchParams.append("scope", GITEA_OAUTH_SCOPE);
		authorizationUrl.searchParams.append(
			"state",
			signGitProviderOAuthState({
				providerType: "gitea",
				providerId: giteaId,
				redirectUri: gitea.redirectUri as string,
				sessionId,
				userId: session.userId,
				organizationId: session.activeOrganizationId,
			}),
		);

		return redirect(res, 307, authorizationUrl.toString());
	} catch (error) {
		console.error("Error initiating Gitea OAuth flow:", error);
		return sendJson(res, 500, { error: "Internal server error" });
	}
}
