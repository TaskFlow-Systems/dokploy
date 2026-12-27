import { TRPCError } from "@trpc/server";

type SessionLike =
	| {
			id?: string | null;
			authMethod?: string | null;
			apiKeyId?: string | null;
			oauthClientId?: string | null;
	  }
	| null
	| undefined;

// validateApiRequest marks sessions built from an x-api-key header or OAuth
// Bearer token; browser cookie sessions always carry a better-auth session id
// and neither apiKeyId nor oauthClientId.
export const isApiKeySession = (session: SessionLike) =>
	session?.authMethod === "api-key" || !!session?.apiKeyId;

export const isOAuthSession = (session: SessionLike) =>
	session?.authMethod === "oauth" || !!session?.oauthClientId;

export const isBrowserCookieSession = (session: SessionLike) =>
	Boolean(
		session?.id && !isApiKeySession(session) && !isOAuthSession(session),
	);

export const isGuardedNonBrowserSession = (session: SessionLike) =>
	Boolean(session && !isBrowserCookieSession(session));

export const assertBrowserSession = (ctx: { session: SessionLike }) => {
	if (!isBrowserCookieSession(ctx.session)) {
		throw new TRPCError({
			code: "FORBIDDEN",
			message: "This action is only available from a browser session.",
		});
	}
};
