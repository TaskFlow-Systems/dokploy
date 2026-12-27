import type { IncomingMessage, ServerResponse } from "node:http";
import { createGithub, findGithubById, updateGithub } from "@dokploy/server";
import { validateRequest } from "@dokploy/server/lib/auth";
import {
	deriveGithubApiUrl,
	parseGithubBaseUrl,
} from "@dokploy/server/utils/providers/github";
import {
	canManageGitProviderOAuth,
	GITHUB_APP_INIT_STATE_PROVIDER_ID,
	getGithubIdFromAppSetupStateProviderId,
	verifyGitProviderOAuthState,
} from "@dokploy/server/utils/providers/oauth-state";
import { Octokit } from "octokit";
import { getQueryParam, redirect, sendJson } from "../../../http";

export default async function handler(
	req: IncomingMessage,
	res: ServerResponse,
) {
	const code = getQueryParam(req, "code");
	const state = getQueryParam(req, "state");
	const installationId = getQueryParam(req, "installation_id");

	if (!code) {
		return sendJson(res, 400, { error: "Missing code parameter" });
	}
	if (!state) {
		return sendJson(res, 400, { error: "Missing or invalid state" });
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

	let statePayload: {
		providerId: string;
		organizationId: string;
		userId: string;
		githubUrl?: string;
	};
	try {
		statePayload = verifyGitProviderOAuthState(state, {
			providerType: "github-app",
			sessionId,
			userId: session.userId,
			organizationId: session.activeOrganizationId,
		});
	} catch {
		return sendJson(res, 400, { error: "Invalid state" });
	}

	if (statePayload.providerId === GITHUB_APP_INIT_STATE_PROVIDER_ID) {
		// The host arrives inside the verified signed state (sealed at
		// appSetupState time from the authenticated user's input); re-validate
		// defensively and never read it from a linkable query parameter.
		const parsedBaseUrl = parseGithubBaseUrl(statePayload.githubUrl);
		if ("error" in parsedBaseUrl) {
			return sendJson(res, 400, { error: parsedBaseUrl.error });
		}
		const octokit = new Octokit({
			baseUrl: deriveGithubApiUrl(parsedBaseUrl.url),
		});
		const { data } = await octokit.request(
			"POST /app-manifests/{code}/conversions",
			{ code },
		);

		await createGithub(
			{
				name: data.name,
				githubAppName: data.html_url,
				githubAppId: data.id,
				githubClientId: data.client_id,
				githubClientSecret: data.client_secret,
				githubWebhookSecret: data.webhook_secret,
				githubPrivateKey: data.pem,
				githubUrl: parsedBaseUrl.url,
			},
			statePayload.organizationId,
			statePayload.userId,
		);
	} else {
		if (!installationId) {
			return sendJson(res, 400, { error: "Missing installation_id" });
		}

		const githubId = getGithubIdFromAppSetupStateProviderId(
			statePayload.providerId,
		);
		if (!githubId) {
			return sendJson(res, 400, { error: "Invalid state" });
		}

		const githubProvider = await findGithubById(githubId);
		if (!canManageGitProviderOAuth(githubProvider, session, user)) {
			return sendJson(res, 403, { error: "Forbidden" });
		}

		await updateGithub(githubId, {
			githubInstallationId: installationId,
		});
	}

	redirect(res, 307, "/settings/git-providers");
}
