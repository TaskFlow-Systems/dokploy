import {
	assertGitProviderAccess,
	canViewGitProviderSecrets,
	filterExcludedRepositories,
	findGithubById,
	findGithubGitProviderId,
	getAccessibleGitProviderIds,
	getGithubBranches,
	getGithubComposeFiles,
	getGithubRepositories,
	haveGithubRequirements,
	omitRepositoryExclusions,
	redactGithubProvider,
	updateGithub,
	updateGitProvider,
} from "@dokploy/server";
import { db } from "@dokploy/server/db";
import { parseGithubBaseUrl } from "@dokploy/server/utils/providers/github";
import {
	buildGithubAppSetupStateProviderId,
	canManageGitProviderOAuth,
	GITHUB_APP_INIT_STATE_PROVIDER_ID,
	signGitProviderOAuthState,
} from "@dokploy/server/utils/providers/oauth-state";
import { TRPCError } from "@trpc/server";
import { z } from "zod";
import {
	createTRPCRouter,
	protectedProcedure,
	requireSensitiveVerification,
	withPermission,
} from "@/server/api/trpc";
import { audit } from "@/server/api/utils/audit";
import {
	apiFindGithubBranches,
	apiFindGithubComposeFiles,
	apiFindOneGithub,
	apiUpdateGithub,
} from "@/server/db/schema";

const getHeaderValue = (header: string | string[] | undefined) =>
	Array.isArray(header) ? header[0] : header;

const getRequestOrigin = (req: {
	headers: Record<string, string | string[] | undefined>;
}) => {
	const host =
		getHeaderValue(req.headers["x-forwarded-host"]) ??
		getHeaderValue(req.headers.host);
	const protocol =
		getHeaderValue(req.headers["x-forwarded-proto"]) ??
		(host?.startsWith("localhost") || host?.startsWith("127.0.0.1")
			? "http"
			: "https");

	return host ? `${protocol}://${host}` : "";
};

const getGithubAppCallbackUrl = (req: {
	headers: Record<string, string | string[] | undefined>;
}) => {
	const origin = getRequestOrigin(req);
	return origin
		? `${origin}/api/providers/github/setup`
		: "/api/providers/github/setup";
};

// The Enterprise host comes from the authenticated user's own input and is
// validated here, then sealed into the signed state — the setup callback
// never trusts a linkable query parameter for the host.
const requireGithubBaseUrl = (githubUrl: string) => {
	const parsed = parseGithubBaseUrl(githubUrl);
	if ("error" in parsed) {
		throw new TRPCError({ code: "BAD_REQUEST", message: parsed.error });
	}
	return parsed.url;
};

const apiGithubAppSetupState = z.discriminatedUnion("action", [
	z.object({
		action: z.literal("init"),
		githubUrl: z.string().trim().max(200).optional(),
	}),
	z.object({ action: z.literal("setup"), githubId: z.string().min(1) }),
]);
const GITHUB_APP_SETUP_STATE_TTL_MS = 60 * 60 * 1000;

export const githubRouter = createTRPCRouter({
	appSetupState: withPermission("gitProviders", "create")
		// The generator can't express a discriminated-union query input, and this
		// state only drives the in-panel GitHub App setup redirect.
		.meta({
			openapi: {
				path: "/github-app-setup-state",
				method: "GET",
				override: true,
				enabled: false,
			},
		})
		.input(apiGithubAppSetupState)
		.query(async ({ input, ctx }) => {
			if (
				!ctx.session.id ||
				!ctx.session.userId ||
				!ctx.session.activeOrganizationId
			) {
				throw new TRPCError({ code: "UNAUTHORIZED" });
			}

			let providerId = GITHUB_APP_INIT_STATE_PROVIDER_ID;
			if (input.action === "setup") {
				const githubProvider = await findGithubById(input.githubId);
				if (!canManageGitProviderOAuth(githubProvider, ctx.session, ctx.user)) {
					throw new TRPCError({ code: "UNAUTHORIZED" });
				}
				providerId = buildGithubAppSetupStateProviderId(input.githubId);
			}

			return {
				state: signGitProviderOAuthState({
					providerType: "github-app",
					providerId,
					...(input.action === "init" && input.githubUrl !== undefined
						? { githubUrl: requireGithubBaseUrl(input.githubUrl) }
						: {}),
					redirectUri: getGithubAppCallbackUrl(ctx.req),
					sessionId: ctx.session.id,
					userId: ctx.session.userId,
					organizationId: ctx.session.activeOrganizationId,
					ttlMs: GITHUB_APP_SETUP_STATE_TTL_MS,
				}),
			};
		}),
	one: protectedProcedure
		.input(apiFindOneGithub)
		.query(async ({ input, ctx }) => {
			const gitProviderId = await findGithubGitProviderId(input.githubId);
			await assertGitProviderAccess(gitProviderId, ctx.session);

			const github = await findGithubById(input.githubId);
			const redacted = redactGithubProvider(github);
			if (!(await canViewGitProviderSecrets(ctx.session, github.gitProvider))) {
				return {
					...redacted,
					gitProvider: omitRepositoryExclusions(redacted.gitProvider),
				};
			}

			return redacted;
		}),
	getGithubRepositories: protectedProcedure
		.input(apiFindOneGithub)
		.query(async ({ input, ctx }) => {
			const github = await findGithubById(input.githubId);
			await assertGitProviderAccess(ctx.session, github.gitProvider);
			return await filterExcludedRepositories(
				github.gitProvider,
				await getGithubRepositories(input.githubId),
				(repo) => String(repo.id),
			);
		}),
	getGithubBranches: protectedProcedure
		.input(apiFindGithubBranches)
		.query(async ({ input, ctx }) => {
			if (input.githubId) {
				const gitProviderId = await findGithubGitProviderId(input.githubId);
				await assertGitProviderAccess(gitProviderId, ctx.session);
			}

			return await getGithubBranches(input);
		}),
	getGithubComposeFiles: protectedProcedure
		.input(apiFindGithubComposeFiles)
		.query(async ({ input, ctx }) => {
			const gitProviderId = await findGithubGitProviderId(input.githubId);
			await assertGitProviderAccess(gitProviderId, ctx.session);

			return await getGithubComposeFiles(input);
		}),
	githubProviders: protectedProcedure.query(async ({ ctx }) => {
		const accessibleIds = await getAccessibleGitProviderIds(ctx.session);

		let result = await db.query.github.findMany({
			with: {
				gitProvider: { columns: { excludedRepositories: false } },
			},
		});

		result = result.filter(
			(provider) =>
				provider.gitProvider.organizationId ===
					ctx.session.activeOrganizationId &&
				accessibleIds.has(provider.gitProvider.gitProviderId),
		);

		const filtered = result
			.filter((provider) => haveGithubRequirements(provider))
			.map((provider) => {
				return {
					githubId: provider.githubId,
					githubUrl: provider.githubUrl,
					gitProvider: {
						...provider.gitProvider,
					},
				};
			});

		return filtered;
	}),

	testConnection: protectedProcedure
		.input(apiFindOneGithub)
		.mutation(async ({ input, ctx }) => {
			const gitProviderId = await findGithubGitProviderId(input.githubId);
			await assertGitProviderAccess(gitProviderId, ctx.session);

			try {
				const github = await findGithubById(input.githubId);
				await assertGitProviderAccess(ctx.session, github.gitProvider);
				const result = await getGithubRepositories(input.githubId);
				return `Found ${result.length} repositories`;
			} catch (err) {
				if (err instanceof TRPCError && err.code === "PRECONDITION_FAILED") {
					throw err;
				}
				throw new TRPCError({
					code: "BAD_REQUEST",
					message: err instanceof Error ? err?.message : `Error: ${err}`,
				});
			}
		}),
	update: withPermission("gitProviders", "create")
		.use(requireSensitiveVerification)
		.input(apiUpdateGithub)
		.mutation(async ({ input, ctx }) => {
			const existing = await findGithubById(input.githubId);
			const { gitProviderId } = existing.gitProvider;
			if (gitProviderId !== input.gitProviderId) {
				throw new TRPCError({
					code: "UNAUTHORIZED",
					message: "You are not authorized to update this Git provider",
				});
			}
			await assertGitProviderAccess(ctx.session, existing.gitProvider);

			await updateGitProvider(gitProviderId, {
				name: input.name,
				organizationId: ctx.session.activeOrganizationId,
			});

			await updateGithub(input.githubId, {
				...input,
				gitProviderId,
			});

			await audit(ctx, {
				action: "update",
				resourceType: "gitProvider",
				resourceId: gitProviderId,
				resourceName: input.name,
			});
		}),
});
