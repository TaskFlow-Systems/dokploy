import { createHmac } from "node:crypto";
import { encryptValue, isEncrypted } from "@dokploy/server/lib/encryption";
import { REDACTED_SECRET_VALUE } from "@dokploy/server/utils/security/redaction";
import { TRPCError } from "@trpc/server";
import { getTableColumns, getTableName, type SQL } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core/dialect";
import { drizzle } from "drizzle-orm/postgres-js";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createNodeRequest, createNodeResponse } from "../utils/node-http";

const UNREADABLE_CIPHERTEXT = "enc:v1:dW5yZWFkYWJsZS1naXQtc2VjcmV0LXRlc3Q=";

type MockRow = Record<string, string | null>;

const mocks = vi.hoisted(() => ({
	tableRows: new Map<string, MockRow[]>(),
	updateSqls: [] as Array<{
		table: string;
		sql: string;
		params: unknown[];
		setKeys: string[];
	}>,
	onBeforeUpdate: null as (() => void) | null,
	findGithubFirst: vi.fn(),
	findGitlabFirst: vi.fn(),
	findGiteaFirst: vi.fn(),
	findBitbucketFirst: vi.fn(),
	findGitProviderFirst: vi.fn(),
	findGitProviderMany: vi.fn(),
	findMemberFirst: vi.fn(),
	deleteReturning: vi.fn(),
	updateReturning: vi.fn(),
	fetchWithPublicEgress: vi.fn(),
	assertGitProviderBaseUrlAllowed: vi.fn(async (url: string) =>
		url.replace(/\/+$/, ""),
	),
	validateRequest: vi.fn(),
	verifyGitProviderOAuthState: vi.fn(),
	canManageGitProviderOAuth: vi.fn(() => true),
	hasValidLicense: vi.fn(async () => true),
}));

const dialect = new PgDialect();
const sqlBuilderDb = drizzle.mock();

const extractColumnName = (query: unknown) => {
	const rendered = dialect.sqlToQuery(query as never).sql;
	const match = rendered.match(/"([^"]+)"$/);
	return match?.[1] ?? "";
};

vi.mock("@dokploy/server/db", async () => {
	const schema = await import("@dokploy/server/db/schema");
	const tables = [
		schema.registry,
		schema.certificates,
		schema.ai,
		schema.applications,
		schema.security,
		schema.github,
		schema.gitlab,
		schema.gitea,
		schema.bitbucket,
	];
	const idColByTable = new Map<string, string>([
		[getTableName(schema.registry), "registryId"],
		[getTableName(schema.certificates), "certificateId"],
		[getTableName(schema.ai), "aiId"],
		[getTableName(schema.applications), "applicationId"],
		[getTableName(schema.security), "securityId"],
		[getTableName(schema.github), "githubId"],
		[getTableName(schema.gitlab), "gitlabId"],
		[getTableName(schema.gitea), "giteaId"],
		[getTableName(schema.bitbucket), "bitbucketId"],
	]);
	const colsByTable = new Map<string, Record<string, any>>(
		tables.map((t) => [getTableName(t), getTableColumns(t)]),
	);

	const mapToDriver = (tableName: string, key: string, value: unknown) => {
		const col = colsByTable.get(tableName)?.[key];
		return col?.mapToDriverValue ? col.mapToDriverValue(value) : value;
	};

	const dbMock = {
		transaction: async (cb: (tx: unknown) => Promise<unknown>) => cb(dbMock),
		query: {
			github: { findFirst: mocks.findGithubFirst },
			gitlab: { findFirst: mocks.findGitlabFirst },
			gitea: { findFirst: mocks.findGiteaFirst },
			bitbucket: { findFirst: mocks.findBitbucketFirst },
			gitProvider: {
				findFirst: mocks.findGitProviderFirst,
				findMany: mocks.findGitProviderMany,
			},
			member: { findFirst: mocks.findMemberFirst },
			session: {
				findFirst: vi.fn(async () => ({
					id: "sess-1",
					createdAt: new Date(),
					updatedAt: new Date(),
					sensitiveVerifiedAt: new Date(),
				})),
			},
		},
		select: (fields: { id: unknown; value: unknown }) => ({
			from: (table: Parameters<typeof getTableName>[0]) => {
				const tableName = getTableName(table);
				const idCol = extractColumnName(fields.id);
				const valueCol = extractColumnName(fields.value);
				return {
					where: async () => {
						const rows = mocks.tableRows.get(tableName) ?? [];
						return rows
							.filter((r) => r[valueCol] !== null && r[valueCol] !== undefined)
							.map((r) => ({ id: r[idCol], value: r[valueCol] }));
					},
				};
			},
		}),
		update: (table: Parameters<typeof getTableName>[0]) => {
			const tableName = getTableName(table);
			const idCol = idColByTable.get(tableName) ?? "id";
			return {
				set: (values: Record<string, unknown>) => ({
					where: (whereClause: SQL) => ({
						returning: async () => {
							const setKeys = Object.keys(values);
							const renderedWhere = dialect.sqlToQuery(whereClause);
							// Build real Drizzle UPDATE SQL to catch TS-key vs SQL-column mismatches.
							let realUpdateSql = "";
							let realUpdateParams: unknown[] = [];
							try {
								const query = sqlBuilderDb
									.update(table as never)
									.set(values as never)
									.where(whereClause)
									.toSQL();
								realUpdateSql = query.sql;
								realUpdateParams = query.params;
							} catch {
								realUpdateSql = "INVALID_SET_KEYS";
							}
							mocks.updateSqls.push({
								table: tableName,
								sql: realUpdateSql,
								params: realUpdateParams,
								setKeys,
							});

							const rows = mocks.tableRows.get(tableName) ?? [];
							if (rows.length > 0 && realUpdateSql !== "INVALID_SET_KEYS") {
								// Simulate a concurrent write occurring between SELECT and UPDATE.
								mocks.onBeforeUpdate?.();
								const cols = colsByTable.get(tableName) ?? {};
								const [targetId, expectedValue] = renderedWhere.params;
								const target = rows.find((r) => r[idCol] === targetId);
								if (!target) {
									return [];
								}
								for (const key of setKeys) {
									const col = cols[key];
									if (!col) {
										continue;
									}
									const dbColName = col.name as string;
									if (
										expectedValue !== undefined &&
										target[dbColName] !== expectedValue
									) {
										return [];
									}
									target[dbColName] = mapToDriver(
										tableName,
										key,
										values[key],
									) as string | null;
								}
								return [{ id: targetId }];
							}
							return mocks.updateReturning();
						},
					}),
				}),
			};
		},
		delete: () => ({
			where: () => ({
				returning: mocks.deleteReturning,
			}),
		}),
	};

	return { db: dbMock };
});

vi.mock("@dokploy/server/utils/url/network", () => ({
	fetchWithPublicEgress: mocks.fetchWithPublicEgress,
}));

vi.mock("@dokploy/server/utils/providers/url", () => ({
	assertGitProviderBaseUrlAllowed: mocks.assertGitProviderBaseUrlAllowed,
}));

vi.mock("@dokploy/server/lib/auth", () => ({
	validateRequest: mocks.validateRequest,
	validateApiRequest: vi.fn(),
}));

vi.mock("@dokploy/server/utils/providers/oauth-state", () => ({
	verifyGitProviderOAuthState: mocks.verifyGitProviderOAuthState,
	canManageGitProviderOAuth: mocks.canManageGitProviderOAuth,
	signGitProviderOAuthState: vi.fn(() => "state"),
	buildGithubAppSetupStateProviderId: vi.fn((id: string) => id),
	GITHUB_APP_INIT_STATE_PROVIDER_ID: "init",
}));

vi.mock("@dokploy/server/services/proprietary/license-key", () => ({
	hasValidLicense: mocks.hasValidLicense,
}));

vi.mock("@/server/api/utils/audit", () => ({
	audit: vi.fn(async () => undefined),
}));

vi.mock("@/server/queues/queueSetup", () => ({
	myQueue: { add: vi.fn() },
}));

vi.mock("@/server/utils/deploy", () => ({
	deploy: vi.fn(),
}));

import {
	apiBitbucketTestConnection,
	apiCreateBitbucket,
	apiCreateGitea,
	apiCreateGithub,
	apiCreateGitlab,
	apiUpdateBitbucket,
	apiUpdateGitea,
	apiUpdateGitlab,
	bitbucket,
	gitea,
	github,
	gitlab,
} from "@dokploy/server/db/schema";
import { encryptStoredGitProviderSecrets } from "@dokploy/server/services/encrypt-stored-secrets";
import { removeGitProvider } from "@dokploy/server/services/git-provider";
import {
	commentPreviewStatus,
	isPullRequestOpen,
	updateGithub,
} from "@dokploy/server/services/github";
import {
	assertGiteaRepositoryAllowed,
	assertGitlabRepositoryAllowed,
} from "@dokploy/server/services/repository-exclusions";
import {
	getBitbucketBranches,
	getBitbucketCloneCredentials,
	getBitbucketHeaders,
	getBitbucketRepositories,
	testBitbucketConnection,
} from "@dokploy/server/utils/providers/bitbucket";
import {
	cloneGiteaRepository,
	getGiteaBranches,
	getGiteaRepositories,
	refreshGiteaToken,
	testGiteaConnection,
} from "@dokploy/server/utils/providers/gitea";
import {
	authGithub,
	checkUserRepositoryPermissions,
	cloneGithubRepository,
	getGithubBranches,
	getGithubComposeFiles,
	getGithubRepositories,
} from "@dokploy/server/utils/providers/github";
import {
	cloneGitlabRepository,
	getGitlabBranches,
	getGitlabRepositories,
	refreshGitlabToken,
	testGitlabConnection,
} from "@dokploy/server/utils/providers/gitlab";
import { bitbucketRouter } from "@/server/api/routers/bitbucket";
import { gitProviderRouter } from "@/server/api/routers/git-provider";
import { giteaRouter } from "@/server/api/routers/gitea";
import { githubRouter } from "@/server/api/routers/github";
import { gitlabRouter } from "@/server/api/routers/gitlab";
import githubWebhookHandler from "@/server/routes/deploy/github";
import giteaCallbackHandler from "@/server/routes/providers/gitea/callback";
import gitlabCallbackHandler from "@/server/routes/providers/gitlab/callback";
import { rejectUnauthenticatedProviderDeployWebhook } from "@/server/utils/deploy-webhook";

const baseGitProvider = {
	gitProviderId: "gp-1",
	name: "Provider",
	providerType: "github" as const,
	createdAt: "2026-01-01T00:00:00.000Z",
	organizationId: "org-1",
	userId: "user-1",
	sharedWithOrganization: false,
	excludedRepositories: [],
};

const sessionCtx = {
	session: {
		id: "sess-1",
		userId: "user-1",
		activeOrganizationId: "org-1",
	},
	user: { id: "user-1", role: "owner", email: "owner@example.com" },
	req: { headers: { host: "panel.example.com" } },
};

const expectPreconditionFailed = async (fn: () => unknown) => {
	let caught: unknown;
	try {
		await fn();
	} catch (error) {
		caught = error;
	}
	expect(caught).toBeInstanceOf(TRPCError);
	expect((caught as TRPCError).code).toBe("PRECONDITION_FAILED");
	expect((caught as TRPCError).message).toContain("could not be decrypted");
};

const signGithub = (secret: string, body: string) =>
	`sha256=${createHmac("sha256", secret).update(body).digest("hex")}`;

const signGitea = (secret: string, body: string) =>
	createHmac("sha256", secret).update(body).digest("hex");

beforeEach(() => {
	vi.clearAllMocks();
	mocks.tableRows.clear();
	mocks.updateSqls.length = 0;
	mocks.onBeforeUpdate = null;
	mocks.findMemberFirst.mockResolvedValue({ role: "owner" });
	mocks.findGitProviderFirst.mockResolvedValue(baseGitProvider);
	mocks.findGitProviderMany.mockResolvedValue([baseGitProvider]);
	mocks.deleteReturning.mockResolvedValue([baseGitProvider]);
	mocks.updateReturning.mockResolvedValue([{ id: "row-1" }]);
	mocks.validateRequest.mockResolvedValue({
		session: sessionCtx.session,
		user: sessionCtx.user,
	});
	mocks.canManageGitProviderOAuth.mockReturnValue(true);
});

describe("Git provider schema round trip and Zod validation", () => {
	const columnDefs = [
		["github.githubClientSecret", github.githubClientSecret],
		["github.githubPrivateKey", github.githubPrivateKey],
		["github.githubWebhookSecret", github.githubWebhookSecret],
		["gitlab.secret", gitlab.secret],
		["gitlab.webhookSecret", gitlab.webhookSecret],
		["gitlab.accessToken", gitlab.accessToken],
		["gitlab.refreshToken", gitlab.refreshToken],
		["gitea.clientSecret", gitea.clientSecret],
		["gitea.webhookSecret", gitea.webhookSecret],
		["gitea.accessToken", gitea.accessToken],
		["gitea.refreshToken", gitea.refreshToken],
		["bitbucket.appPassword", bitbucket.appPassword],
		["bitbucket.apiToken", bitbucket.apiToken],
	] as const;

	it("encrypts and decrypts all 13 columns, keeps SQL type text, and returns unreadable ciphertext", () => {
		for (const [, col] of columnDefs) {
			expect(col.getSQLType()).toBe("text");
			const cipher = String(col.mapToDriverValue("s3cr3t-value"));
			expect(isEncrypted(cipher)).toBe(true);
			expect(cipher).not.toContain("s3cr3t-value");
			expect(col.mapFromDriverValue(cipher)).toBe("s3cr3t-value");
			expect(col.mapFromDriverValue("legacy-plain")).toBe("legacy-plain");
			expect(col.mapFromDriverValue("")).toBe("");
			expect(col.mapFromDriverValue(UNREADABLE_CIPHERTEXT)).toBe(
				UNREADABLE_CIPHERTEXT,
			);
		}
	});

	it("rejects enc:v1: input (incl. leading spaces) while keeping empty, null, undefined, and redacted placeholder", () => {
		for (const bad of [UNREADABLE_CIPHERTEXT, `  ${UNREADABLE_CIPHERTEXT}`]) {
			expect(
				apiCreateGithub.safeParse({
					name: "gh",
					githubClientSecret: bad,
					githubWebhookSecret: null,
				}).success,
			).toBe(false);
			expect(
				apiCreateGithub.safeParse({
					name: "gh",
					githubPrivateKey: bad,
					githubWebhookSecret: null,
				}).success,
			).toBe(false);
			expect(
				apiCreateGithub.safeParse({ name: "gh", githubWebhookSecret: bad })
					.success,
			).toBe(false);

			expect(
				apiCreateGitlab.safeParse({
					name: "gl",
					authId: "a",
					gitlabUrl: "https://gitlab.example.com",
					secret: bad,
				}).success,
			).toBe(false);
			expect(
				apiUpdateGitlab.safeParse({
					name: "gl",
					gitlabId: "gl-1",
					gitProviderId: "gp-1",
					gitlabUrl: "https://gitlab.example.com",
					webhookSecret: bad,
				}).success,
			).toBe(false);

			expect(
				apiCreateGitea.safeParse({
					name: "gt",
					giteaUrl: "https://gitea.example.com",
					gitProviderId: "gp-1",
					clientSecret: bad,
				}).success,
			).toBe(false);
			expect(
				apiUpdateGitea.safeParse({
					name: "gt",
					giteaId: "gt-1",
					giteaUrl: "https://gitea.example.com",
					gitProviderId: "gp-1",
					webhookSecret: bad,
				}).success,
			).toBe(false);
			expect(
				apiUpdateGitea.safeParse({
					name: "gt",
					giteaId: "gt-1",
					giteaUrl: "https://gitea.example.com",
					gitProviderId: "gp-1",
					accessToken: bad,
				}).success,
			).toBe(false);
			expect(
				apiUpdateGitea.safeParse({
					name: "gt",
					giteaId: "gt-1",
					giteaUrl: "https://gitea.example.com",
					gitProviderId: "gp-1",
					refreshToken: bad,
				}).success,
			).toBe(false);

			expect(
				apiCreateBitbucket.safeParse({
					name: "bb",
					authId: "a",
					gitProviderId: "gp-1",
					appPassword: bad,
				}).success,
			).toBe(false);
			expect(
				apiUpdateBitbucket.safeParse({
					name: "bb",
					bitbucketId: "bb-1",
					apiToken: bad,
				}).success,
			).toBe(false);
			expect(
				apiBitbucketTestConnection.safeParse({
					bitbucketId: "bb-1",
					appPassword: bad,
				}).success,
			).toBe(false);
		}

		expect(
			apiCreateGithub.safeParse({
				name: "gh",
				githubClientSecret: "",
				githubPrivateKey: undefined,
				githubWebhookSecret: null,
			}).success,
		).toBe(true);
		expect(
			apiUpdateGitlab.safeParse({
				name: "gl",
				gitlabId: "gl-1",
				gitProviderId: "gp-1",
				gitlabUrl: "https://gitlab.example.com",
				secret: REDACTED_SECRET_VALUE,
				webhookSecret: "",
			}).success,
		).toBe(true);
		expect(
			apiUpdateGitea.safeParse({
				name: "gt",
				giteaId: "gt-1",
				giteaUrl: "https://gitea.example.com",
				gitProviderId: "gp-1",
				clientSecret: REDACTED_SECRET_VALUE,
				webhookSecret: "",
				accessToken: undefined,
			}).success,
		).toBe(true);
		expect(
			apiUpdateBitbucket.safeParse({
				name: "bb",
				bitbucketId: "bb-1",
				gitProviderId: "gp-1",
				appPassword: "",
				apiToken: REDACTED_SECRET_VALUE,
			}).success,
		).toBe(true);
	});
});

describe("encryptStoredGitProviderSecrets", () => {
	it("encrypts all 13 columns using TS keys so Drizzle emits valid SQL column names, and second run changes 0", async () => {
		mocks.tableRows.set("github", [
			{
				githubId: "gh-1",
				githubClientSecret: "plain-gh-client",
				githubPrivateKey: "plain-gh-key",
				githubWebhookSecret: "plain-gh-hook",
			},
		]);
		mocks.tableRows.set("gitlab", [
			{
				gitlabId: "gl-1",
				secret: "plain-gl-secret",
				webhook_secret: "plain-gl-hook",
				access_token: "plain-gl-access",
				refresh_token: "plain-gl-refresh",
			},
		]);
		mocks.tableRows.set("gitea", [
			{
				giteaId: "gt-1",
				client_secret: "plain-gt-client",
				webhook_secret: "plain-gt-hook",
				access_token: "plain-gt-access",
				refresh_token: "plain-gt-refresh",
			},
		]);
		mocks.tableRows.set("bitbucket", [
			{
				bitbucketId: "bb-1",
				appPassword: "plain-bb-pass",
				apiToken: "plain-bb-token",
			},
		]);

		const firstCount = await encryptStoredGitProviderSecrets();
		expect(firstCount).toBe(13);
		expect(mocks.updateSqls).toHaveLength(13);

		const expectedTargets: Array<[string, string]> = [
			["github", "githubClientSecret"],
			["github", "githubPrivateKey"],
			["github", "githubWebhookSecret"],
			["gitlab", "secret"],
			["gitlab", "webhook_secret"],
			["gitlab", "access_token"],
			["gitlab", "refresh_token"],
			["gitea", "client_secret"],
			["gitea", "webhook_secret"],
			["gitea", "access_token"],
			["gitea", "refresh_token"],
			["bitbucket", "appPassword"],
			["bitbucket", "apiToken"],
		];
		for (let i = 0; i < expectedTargets.length; i++) {
			const [table, sqlCol] = expectedTargets[i]!;
			const update = mocks.updateSqls[i]!;
			expect(update.table).toBe(table);
			expect(update.sql).toContain(`set "${sqlCol}" = $1`);
			expect(update.sql).toContain(`"${sqlCol}" = $3`);
			expect(isEncrypted(String(update.params[0]))).toBe(true);
		}

		for (const [table, sqlCol] of expectedTargets) {
			const row = mocks.tableRows.get(table)?.[0];
			expect(isEncrypted(row?.[sqlCol] ?? "")).toBe(true);
		}

		mocks.updateSqls.length = 0;
		const secondCount = await encryptStoredGitProviderSecrets();
		expect(secondCount).toBe(0);
		expect(mocks.updateSqls).toHaveLength(0);
	});

	it("skips empty/null rows and respects CAS when a concurrent refresh changed the row between select and update", async () => {
		const concurrentlyRefreshed = encryptValue("fresh-rotated-token");
		mocks.tableRows.set("gitlab", [
			{
				gitlabId: "gl-1",
				secret: null,
				webhook_secret: "",
				access_token: "plain-token",
				refresh_token: encryptValue("already-encrypted"),
			},
		]);
		mocks.onBeforeUpdate = () => {
			const row = mocks.tableRows.get("gitlab")?.[0];
			if (row) {
				row.access_token = concurrentlyRefreshed;
			}
		};

		const count = await encryptStoredGitProviderSecrets();
		expect(count).toBe(0);
		expect(mocks.updateSqls).toHaveLength(1);
		expect(mocks.updateSqls[0]?.sql).toContain('set "access_token" = $1');
		expect(mocks.tableRows.get("gitlab")?.[0]?.access_token).toBe(
			concurrentlyRefreshed,
		);
	});
});

describe("Provider operations fail closed on unreadable ciphertext", () => {
	it("GitHub refuses unreadable privateKey across auth, repos, branches, compose files, clone, permissions, and router", async () => {
		const unreadableGithub = {
			githubId: "gh-1",
			githubAppName: "App",
			githubAppId: 123,
			githubClientId: "cid",
			githubClientSecret: UNREADABLE_CIPHERTEXT,
			githubInstallationId: "456",
			githubPrivateKey: UNREADABLE_CIPHERTEXT,
			githubWebhookSecret: UNREADABLE_CIPHERTEXT,
			githubUrl: "https://github.com",
			gitProviderId: "gp-1",
			gitProvider: { ...baseGitProvider, providerType: "github" as const },
		};
		mocks.findGithubFirst.mockResolvedValue(unreadableGithub);

		await expectPreconditionFailed(() => authGithub(unreadableGithub));
		await expectPreconditionFailed(() => getGithubRepositories("gh-1"));
		await expectPreconditionFailed(() =>
			getGithubBranches({ githubId: "gh-1", owner: "org", repo: "repo" }),
		);
		await expectPreconditionFailed(() =>
			getGithubComposeFiles({
				githubId: "gh-1",
				owner: "org",
				repo: "repo",
				branch: "main",
			}),
		);
		await expectPreconditionFailed(() =>
			cloneGithubRepository({
				appName: "app",
				owner: "org",
				branch: "main",
				githubId: "gh-1",
				repository: "repo",
				enableSubmodules: false,
				serverId: null,
			}),
		);
		await expectPreconditionFailed(() =>
			checkUserRepositoryPermissions(unreadableGithub, "org", "repo", "alice"),
		);

		const caller = githubRouter.createCaller(sessionCtx as never);
		await expectPreconditionFailed(() =>
			caller.testConnection({ githubId: "gh-1" }),
		);
	});

	it("optional GitHub PR helpers log decryption errors without throwing, calling GitHub, or failing previews", async () => {
		const unreadableGithub = {
			githubId: "gh-1",
			githubAppName: "App",
			githubAppId: 123,
			githubClientId: "cid",
			githubClientSecret: UNREADABLE_CIPHERTEXT,
			githubInstallationId: "456",
			githubPrivateKey: UNREADABLE_CIPHERTEXT,
			githubWebhookSecret: UNREADABLE_CIPHERTEXT,
			githubUrl: "https://github.com",
			gitProviderId: "gp-1",
			gitProvider: { ...baseGitProvider, providerType: "github" as const },
		};
		mocks.findGithubFirst.mockResolvedValue(unreadableGithub);
		const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
		const fetchSpy = vi
			.spyOn(globalThis, "fetch")
			.mockRejectedValue(new Error("unexpected fetch"));
		try {
			await expect(
				isPullRequestOpen(
					{ githubId: "gh-1", owner: "org", repository: "repo" },
					42,
				),
			).resolves.toBe(true);
			await expect(
				commentPreviewStatus(
					{ name: "app", githubId: "gh-1", owner: "org", repository: "repo" },
					{
						previewDeploymentId: "pd-1",
						pullRequestNumber: "42",
						pullRequestCommentId: null,
						domain: { host: "preview.example.com", https: true, path: "/" },
					} as never,
					"error",
				),
			).resolves.toBeUndefined();

			expect(fetchSpy).not.toHaveBeenCalled();
			const logged = errorSpy.mock.calls
				.flat()
				.map((arg) => (arg instanceof Error ? arg.message : String(arg)))
				.join("\n");
			expect(logged).toContain("Failed to read the pull request state:");
			expect(logged).toContain("Failed to update preview comment:");
			expect(logged).toContain("could not be decrypted");
		} finally {
			errorSpy.mockRestore();
			fetchSpy.mockRestore();
		}
	});

	it("GitLab refuses unreadable secrets across refresh, clone, branches, repos, testConnection, exclusions, and router", async () => {
		const baseGitlab = {
			gitlabId: "gl-1",
			gitlabUrl: "https://gitlab.example.com",
			gitlabInternalUrl: null,
			applicationId: "app-id",
			redirectUri: "https://panel.example.com/api/providers/gitlab/callback",
			secret: "valid-secret",
			webhookSecret: null,
			accessToken: UNREADABLE_CIPHERTEXT,
			refreshToken: UNREADABLE_CIPHERTEXT,
			groupName: null,
			expiresAt: 1,
			gitProviderId: "gp-1",
			gitProvider: {
				...baseGitProvider,
				providerType: "gitlab" as const,
				excludedRepositories: [{ id: "1", name: "org/repo" }],
			},
		};
		mocks.findGitlabFirst.mockResolvedValue(baseGitlab);

		await expectPreconditionFailed(() => refreshGitlabToken("gl-1"));
		expect(mocks.fetchWithPublicEgress).not.toHaveBeenCalled();

		mocks.findGitlabFirst.mockResolvedValue({
			...baseGitlab,
			refreshToken: "valid-refresh",
			secret: UNREADABLE_CIPHERTEXT,
		});
		await expectPreconditionFailed(() => refreshGitlabToken("gl-1"));
		expect(mocks.fetchWithPublicEgress).not.toHaveBeenCalled();

		const unexpiredGitlab = {
			...baseGitlab,
			expiresAt: Math.floor(Date.now() / 1000) + 3600,
		};
		mocks.findGitlabFirst.mockResolvedValue(unexpiredGitlab);

		await expectPreconditionFailed(() =>
			cloneGitlabRepository({
				appName: "app",
				...({ gitlabOwner: "org", gitlabRepository: "repo" } as object),
				gitlabBranch: "main",
				gitlabId: "gl-1",
				gitlabPathNamespace: "org/repo",
				enableSubmodules: false,
				serverId: null,
			}),
		);
		await expectPreconditionFailed(() =>
			getGitlabBranches({
				id: 1,
				gitlabId: "gl-1",
				owner: "org",
				repo: "repo",
			}),
		);
		await expectPreconditionFailed(() => getGitlabRepositories("gl-1"));
		await expectPreconditionFailed(() =>
			testGitlabConnection({ gitlabId: "gl-1" }),
		);
		await expectPreconditionFailed(() =>
			assertGitlabRepositoryAllowed("gl-1", null, "org/repo"),
		);

		const caller = gitlabRouter.createCaller(sessionCtx as never);
		await expectPreconditionFailed(() =>
			caller.testConnection({ gitlabId: "gl-1" }),
		);
	});

	it("Gitea refuses unreadable secrets across all 5 refreshGiteaToken early returns, API helpers, exclusions, and router", async () => {
		const future = Math.floor(Date.now() / 1000) + 3600;
		const baseGitea = {
			giteaId: "gt-1",
			giteaUrl: "https://gitea.example.com",
			giteaInternalUrl: null,
			redirectUri: "https://panel.example.com/api/providers/gitea/callback",
			clientId: "cid",
			clientSecret: "plain-client-secret",
			webhookSecret: null,
			organizationName: null,
			gitProviderId: "gp-1",
			accessToken: UNREADABLE_CIPHERTEXT,
			refreshToken: "plain-refresh",
			expiresAt: future,
			scopes: "repo",
			lastAuthenticatedAt: null,
			gitProvider: {
				...baseGitProvider,
				providerType: "gitea" as const,
				excludedRepositories: [{ id: "1", name: "org/repo" }],
			},
		};

		// 1. Missing clientId early return
		mocks.findGiteaFirst.mockResolvedValue({ ...baseGitea, clientId: null });
		await expectPreconditionFailed(() => refreshGiteaToken("gt-1"));

		// 2. Unexpired token early return
		mocks.findGiteaFirst.mockResolvedValue(baseGitea);
		await expectPreconditionFailed(() => refreshGiteaToken("gt-1"));

		// 3. Expired with unreadable refreshToken / clientSecret (no HTTP call)
		mocks.findGiteaFirst.mockResolvedValue({
			...baseGitea,
			expiresAt: 1,
			refreshToken: UNREADABLE_CIPHERTEXT,
		});
		await expectPreconditionFailed(() => refreshGiteaToken("gt-1"));
		expect(mocks.fetchWithPublicEgress).not.toHaveBeenCalled();

		mocks.findGiteaFirst.mockResolvedValue({
			...baseGitea,
			expiresAt: 1,
			clientSecret: UNREADABLE_CIPHERTEXT,
		});
		await expectPreconditionFailed(() => refreshGiteaToken("gt-1"));
		expect(mocks.fetchWithPublicEgress).not.toHaveBeenCalled();

		// 4. !response.ok fallback return
		mocks.findGiteaFirst.mockResolvedValue({ ...baseGitea, expiresAt: 1 });
		mocks.fetchWithPublicEgress.mockResolvedValueOnce({
			ok: false,
			statusText: "Bad Request",
		});
		await expectPreconditionFailed(() => refreshGiteaToken("gt-1"));

		// 5. Missing access_token in response fallback return
		mocks.fetchWithPublicEgress.mockResolvedValueOnce({
			ok: true,
			json: async () => ({}),
		});
		await expectPreconditionFailed(() => refreshGiteaToken("gt-1"));

		// 6. Catch fallback return on network error
		mocks.fetchWithPublicEgress.mockRejectedValueOnce(new Error("net down"));
		await expectPreconditionFailed(() => refreshGiteaToken("gt-1"));

		// Other helpers + router + exclusions
		mocks.findGiteaFirst.mockResolvedValue(baseGitea);
		await expectPreconditionFailed(() =>
			cloneGiteaRepository({
				appName: "app",
				giteaBranch: "main",
				giteaId: "gt-1",
				giteaOwner: "org",
				giteaRepository: "repo",
				enableSubmodules: false,
				serverId: null,
			}),
		);
		await expectPreconditionFailed(() =>
			testGiteaConnection({ giteaId: "gt-1" }),
		);
		await expectPreconditionFailed(() => getGiteaRepositories("gt-1"));
		await expectPreconditionFailed(() =>
			getGiteaBranches({ giteaId: "gt-1", owner: "org", repo: "repo" }),
		);
		await expectPreconditionFailed(() =>
			assertGiteaRepositoryAllowed("gt-1", "org", "repo"),
		);

		const caller = giteaRouter.createCaller(sessionCtx as never);
		await expectPreconditionFailed(() =>
			caller.getGiteaRepositories({ giteaId: "gt-1" }),
		);
		await expectPreconditionFailed(() =>
			caller.getGiteaBranches({
				giteaId: "gt-1",
				owner: "org",
				repositoryName: "repo",
			}),
		);
		await expectPreconditionFailed(() =>
			caller.testConnection({ giteaId: "gt-1" }),
		);
	});

	it("Bitbucket refuses unreadable apiToken and appPassword across helpers and router", async () => {
		const unreadableApiToken = {
			bitbucketId: "bb-1",
			bitbucketUsername: "user",
			bitbucketEmail: "user@example.com",
			appPassword: null,
			apiToken: UNREADABLE_CIPHERTEXT,
			bitbucketWorkspaceName: "ws",
			gitProviderId: "gp-1",
			gitProvider: { ...baseGitProvider, providerType: "bitbucket" as const },
		};
		const unreadableAppPassword = {
			...unreadableApiToken,
			apiToken: null,
			appPassword: UNREADABLE_CIPHERTEXT,
		};

		await expectPreconditionFailed(() =>
			getBitbucketCloneCredentials(unreadableApiToken),
		);
		await expectPreconditionFailed(() =>
			getBitbucketCloneCredentials(unreadableAppPassword),
		);
		await expectPreconditionFailed(() =>
			getBitbucketHeaders(unreadableApiToken),
		);
		await expectPreconditionFailed(() =>
			getBitbucketHeaders(unreadableAppPassword),
		);

		mocks.findBitbucketFirst.mockResolvedValue(unreadableApiToken);
		await expectPreconditionFailed(() => getBitbucketRepositories("bb-1"));
		await expectPreconditionFailed(() =>
			getBitbucketBranches({ bitbucketId: "bb-1", owner: "ws", repo: "repo" }),
		);
		await expectPreconditionFailed(() =>
			testBitbucketConnection({ bitbucketId: "bb-1", workspaceName: "ws" }),
		);

		const caller = bitbucketRouter.createCaller(sessionCtx as never);
		await expectPreconditionFailed(() =>
			caller.testConnection({ bitbucketId: "bb-1", workspaceName: "ws" }),
		);
	});
});

describe("OAuth callbacks refuse unreadable client secrets without sending HTTP requests", () => {
	it("GitLab callback returns 412 when secret is unreadable", async () => {
		mocks.verifyGitProviderOAuthState.mockReturnValue({
			providerId: "gl-1",
			redirectUri:
				"https://panel.example.com/api/providers/gitlab/callback?gitlabId=gl-1",
		});
		mocks.findGitlabFirst.mockResolvedValue({
			gitlabId: "gl-1",
			gitlabUrl: "https://gitlab.example.com",
			gitlabInternalUrl: null,
			applicationId: "app-id",
			redirectUri: "https://panel.example.com/api/providers/gitlab/callback",
			secret: UNREADABLE_CIPHERTEXT,
			gitProvider: { ...baseGitProvider, providerType: "gitlab" as const },
		});

		const req = createNodeRequest({
			method: "GET",
			url: "/api/providers/gitlab/callback?code=c&gitlabId=gl-1&state=s",
		});
		const res = createNodeResponse();
		await gitlabCallbackHandler(req, res);

		expect(res.statusCode).toBe(412);
		expect(JSON.stringify(res.body)).toContain("could not be decrypted");
		expect(mocks.fetchWithPublicEgress).not.toHaveBeenCalled();
	});

	it("Gitea callback redirects with error when clientSecret is unreadable", async () => {
		mocks.verifyGitProviderOAuthState.mockReturnValue({
			providerId: "gt-1",
			redirectUri: "https://panel.example.com/api/providers/gitea/callback",
		});
		mocks.findGiteaFirst.mockResolvedValue({
			giteaId: "gt-1",
			giteaUrl: "https://gitea.example.com",
			giteaInternalUrl: null,
			clientId: "cid",
			clientSecret: UNREADABLE_CIPHERTEXT,
			redirectUri: "https://panel.example.com/api/providers/gitea/callback",
			gitProvider: { ...baseGitProvider, providerType: "gitea" as const },
		});

		const req = createNodeRequest({
			method: "GET",
			url: "/api/providers/gitea/callback?code=c&state=s",
		});
		const res = createNodeResponse();
		await giteaCallbackHandler(req, res);

		expect(res.statusCode).toBe(307);
		expect(res.redirectedTo).toContain("could%20not%20be%20decrypted");
		expect(mocks.fetchWithPublicEgress).not.toHaveBeenCalled();
	});
});

describe("Webhooks fail closed on unreadable secrets and never accept ciphertext", () => {
	const rawBody = Buffer.from(JSON.stringify({ ref: "refs/heads/main" }));

	it("GitHub webhook refuses unreadable secret even when signed with ciphertext itself", async () => {
		const res = createNodeResponse();
		const rejected = await rejectUnauthenticatedProviderDeployWebhook(
			{
				headers: {
					"x-github-event": "push",
					"x-hub-signature-256": signGithub(
						UNREADABLE_CIPHERTEXT,
						rawBody.toString(),
					),
				},
				rawBody,
			},
			res,
			{ github: { githubWebhookSecret: UNREADABLE_CIPHERTEXT } },
		);
		expect(rejected).toBe(true);
		expect(res.status).toHaveBeenCalledWith(412);
		expect(res.json).toHaveBeenCalledWith(
			expect.objectContaining({
				message: expect.stringContaining("could not be decrypted"),
			}),
		);
	});

	it("GitHub webhook keeps accepting valid readable secrets", async () => {
		const res = createNodeResponse();
		const rejected = await rejectUnauthenticatedProviderDeployWebhook(
			{
				headers: {
					"x-github-event": "push",
					"x-hub-signature-256": signGithub("valid-hook", rawBody.toString()),
				},
				rawBody,
			},
			res,
			{ github: { githubWebhookSecret: "valid-hook" } },
		);
		expect(rejected).toBe(false);
	});

	it("GitLab webhook refuses unreadable webhookSecret without falling back to readable secret or accepting ciphertext", async () => {
		const resCipher = createNodeResponse();
		const rejectedCipher = await rejectUnauthenticatedProviderDeployWebhook(
			{
				headers: {
					"x-gitlab-event": "Push Hook",
					"x-gitlab-token": UNREADABLE_CIPHERTEXT,
				},
				rawBody,
			},
			resCipher,
			{
				gitlab: {
					webhookSecret: UNREADABLE_CIPHERTEXT,
					secret: "readable-oauth-secret",
				},
			},
		);
		expect(rejectedCipher).toBe(true);
		expect(resCipher.status).toHaveBeenCalledWith(412);

		const resFallback = createNodeResponse();
		const rejectedFallback = await rejectUnauthenticatedProviderDeployWebhook(
			{
				headers: {
					"x-gitlab-event": "Push Hook",
					"x-gitlab-token": "readable-oauth-secret",
				},
				rawBody,
			},
			resFallback,
			{
				gitlab: {
					webhookSecret: UNREADABLE_CIPHERTEXT,
					secret: "readable-oauth-secret",
				},
			},
		);
		expect(rejectedFallback).toBe(true);
		expect(resFallback.status).toHaveBeenCalledWith(412);

		// Empty webhookSecret falls back to readable OAuth secret as before.
		const resLegacy = createNodeResponse();
		const rejectedLegacy = await rejectUnauthenticatedProviderDeployWebhook(
			{
				headers: {
					"x-gitlab-event": "Push Hook",
					"x-gitlab-token": "readable-oauth-secret",
				},
				rawBody,
			},
			resLegacy,
			{
				gitlab: {
					webhookSecret: "",
					secret: "readable-oauth-secret",
				},
			},
		);
		expect(rejectedLegacy).toBe(false);

		// Readable webhookSecret succeeds even when legacy OAuth secret is unreadable.
		const resReadableHook = createNodeResponse();
		const rejectedReadableHook =
			await rejectUnauthenticatedProviderDeployWebhook(
				{
					headers: {
						"x-gitlab-event": "Push Hook",
						"x-gitlab-token": "readable-hook-secret",
					},
					rawBody,
				},
				resReadableHook,
				{
					gitlab: {
						webhookSecret: "readable-hook-secret",
						secret: UNREADABLE_CIPHERTEXT,
					},
				},
			);
		expect(rejectedReadableHook).toBe(false);

		// Null or empty webhookSecret with unreadable OAuth secret fails closed even
		// when the caller sends the ciphertext itself as X-Gitlab-Token.
		for (const webhookSecret of [null, ""]) {
			const resUnreadableSecret = createNodeResponse();
			const rejectedUnreadableSecret =
				await rejectUnauthenticatedProviderDeployWebhook(
					{
						headers: {
							"x-gitlab-event": "Push Hook",
							"x-gitlab-token": UNREADABLE_CIPHERTEXT,
						},
						rawBody,
					},
					resUnreadableSecret,
					{
						gitlab: {
							webhookSecret,
							secret: UNREADABLE_CIPHERTEXT,
						},
					},
				);
			expect(rejectedUnreadableSecret).toBe(true);
			expect(resUnreadableSecret.status).toHaveBeenCalledWith(412);
			expect(resUnreadableSecret.json).toHaveBeenCalledWith(
				expect.objectContaining({
					message: expect.stringContaining("could not be decrypted"),
				}),
			);
		}
	});

	it("Gitea webhook refuses unreadable webhookSecret even when HMACed with ciphertext itself", async () => {
		const res = createNodeResponse();
		const rejected = await rejectUnauthenticatedProviderDeployWebhook(
			{
				headers: {
					"x-gitea-event": "push",
					"x-gitea-signature": signGitea(
						UNREADABLE_CIPHERTEXT,
						rawBody.toString(),
					),
				},
				rawBody,
			},
			res,
			{ gitea: { webhookSecret: UNREADABLE_CIPHERTEXT } },
		);
		expect(rejected).toBe(true);
		expect(res.status).toHaveBeenCalledWith(412);
		expect(res.json).toHaveBeenCalledWith(
			expect.objectContaining({
				message: expect.stringContaining("could not be decrypted"),
			}),
		);

		const resOk = createNodeResponse();
		const rejectedOk = await rejectUnauthenticatedProviderDeployWebhook(
			{
				headers: {
					"x-gitea-event": "push",
					"x-gitea-signature": signGitea(
						"valid-gitea-hook",
						rawBody.toString(),
					),
				},
				rawBody,
			},
			resOk,
			{ gitea: { webhookSecret: "valid-gitea-hook" } },
		);
		expect(rejectedOk).toBe(false);
	});

	it("routes/deploy/github.ts returns 412 without crashing when githubWebhookSecret is unreadable", async () => {
		const payload = { installation: { id: "inst-1" } };
		const body = JSON.stringify(payload);
		mocks.findGithubFirst.mockResolvedValue({
			githubId: "gh-1",
			githubInstallationId: "inst-1",
			githubWebhookSecret: UNREADABLE_CIPHERTEXT,
		});

		const req = createNodeRequest({
			method: "POST",
			url: "/api/deploy/github",
			headers: {
				"content-type": "application/json",
				"x-github-event": "ping",
				"x-hub-signature-256": signGithub(UNREADABLE_CIPHERTEXT, body),
			},
			body: payload,
		});
		const res = createNodeResponse();
		await githubWebhookHandler(req, res);

		expect(res.statusCode).toBe(412);
		expect(JSON.stringify(res.body)).toContain("could not be decrypted");
	});

	it("routes/deploy/github.ts blocks fail-closed without crashing on pull_request when githubPrivateKey is unreadable", async () => {
		const validHookSecret = "readable-gh-webhook-secret";
		const payload = {
			action: "opened",
			installation: { id: "inst-1" },
			repository: { name: "repo", owner: { login: "org" } },
			pull_request: {
				id: 1,
				number: 1,
				state: "open",
				title: "PR",
				html_url: "https://github.com/org/repo/pull/1",
				user: { login: "alice" },
				head: { ref: "feat", sha: "abc" },
				base: { ref: "main" },
				labels: [],
			},
		};
		const body = JSON.stringify(payload);
		mocks.findGithubFirst.mockResolvedValue({
			githubId: "gh-1",
			githubInstallationId: "inst-1",
			githubAppId: 123,
			githubWebhookSecret: validHookSecret,
			githubPrivateKey: UNREADABLE_CIPHERTEXT,
			githubUrl: "https://github.com",
		});
		const dbModule = await import("@dokploy/server/db");
		const queryMap = dbModule.db.query as Record<string, unknown>;
		const prevApps = queryMap.applications;
		queryMap.applications = {
			findMany: vi.fn(async () => [
				{
					applicationId: "app-1",
					name: "app",
					previewRequireCollaboratorPermissions: true,
				},
			]),
		};
		const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
		const fetchSpy = vi
			.spyOn(globalThis, "fetch")
			.mockRejectedValue(new Error("unexpected fetch"));

		try {
			const req = createNodeRequest({
				method: "POST",
				url: "/api/deploy/github",
				headers: {
					"content-type": "application/json",
					"x-github-event": "pull_request",
					"x-hub-signature-256": signGithub(validHookSecret, body),
				},
				body: payload,
			});
			const res = createNodeResponse();
			await githubWebhookHandler(req, res);

			expect(res.statusCode).toBe(200);
			expect(fetchSpy).not.toHaveBeenCalled();
			const logged = errorSpy.mock.calls
				.flat()
				.map((arg) => (arg instanceof Error ? arg.message : String(arg)))
				.join("\n");
			expect(logged).toContain("permission check failed (blocked fail-closed)");
			expect(logged).toContain("could not be decrypted");
		} finally {
			queryMap.applications = prevApps;
			errorSpy.mockRestore();
			fetchSpy.mockRestore();
		}
	});
});

describe("List, read, delete, and replace keep working with unreadable secrets", () => {
	it("allows listing, reading, deleting, and replacing unreadable secrets", async () => {
		mocks.findGitProviderMany.mockResolvedValue([
			{
				...baseGitProvider,
				github: {
					githubId: "gh-1",
					githubAppName: "App",
					githubAppId: 123,
					githubInstallationId: "456",
					githubUrl: "https://github.com",
					githubPrivateKey: UNREADABLE_CIPHERTEXT,
				},
				gitlab: {
					gitlabId: "gl-1",
					applicationId: "aid",
					gitlabUrl: "https://gitlab.example.com",
					accessToken: UNREADABLE_CIPHERTEXT,
					refreshToken: UNREADABLE_CIPHERTEXT,
				},
				bitbucket: {
					bitbucketId: "bb-1",
					bitbucketUsername: "u",
					appPassword: UNREADABLE_CIPHERTEXT,
					apiToken: null,
				},
				gitea: {
					giteaId: "gt-1",
					giteaUrl: "https://gitea.example.com",
					clientId: "cid",
					accessToken: UNREADABLE_CIPHERTEXT,
					refreshToken: UNREADABLE_CIPHERTEXT,
				},
				azureDevops: null,
			},
		]);

		const list = await gitProviderRouter
			.createCaller(sessionCtx as never)
			.getAll();
		expect(list).toHaveLength(1);
		expect(list[0]?.github?.isConfigured).toBe(true);
		expect(list[0]?.gitlab?.isConfigured).toBe(true);
		expect(list[0]?.gitea?.isConfigured).toBe(true);
		expect(list[0]?.bitbucket?.isDeprecated).toBe(true);

		mocks.findGithubFirst.mockResolvedValue({
			githubId: "gh-1",
			githubPrivateKey: UNREADABLE_CIPHERTEXT,
			githubWebhookSecret: UNREADABLE_CIPHERTEXT,
			githubClientSecret: UNREADABLE_CIPHERTEXT,
			gitProviderId: "gp-1",
			gitProvider: baseGitProvider,
		});
		const oneGh = await githubRouter
			.createCaller(sessionCtx as never)
			.one({ githubId: "gh-1" });
		expect("githubPrivateKey" in oneGh).toBe(false);

		mocks.findGitlabFirst.mockResolvedValue({
			gitlabId: "gl-1",
			secret: UNREADABLE_CIPHERTEXT,
			webhookSecret: UNREADABLE_CIPHERTEXT,
			accessToken: UNREADABLE_CIPHERTEXT,
			refreshToken: UNREADABLE_CIPHERTEXT,
			gitlabUrl: "https://gitlab.example.com",
			gitlabInternalUrl: null,
			applicationId: "aid",
			gitProviderId: "gp-1",
			gitProvider: baseGitProvider,
		});
		const oneGl = await gitlabRouter
			.createCaller(sessionCtx as never)
			.one({ gitlabId: "gl-1" });
		expect("secret" in oneGl).toBe(false);
		expect("webhookSecret" in oneGl).toBe(false);

		mocks.findGiteaFirst.mockResolvedValue({
			giteaId: "gt-1",
			clientSecret: UNREADABLE_CIPHERTEXT,
			webhookSecret: UNREADABLE_CIPHERTEXT,
			accessToken: UNREADABLE_CIPHERTEXT,
			refreshToken: UNREADABLE_CIPHERTEXT,
			giteaUrl: "https://gitea.example.com",
			giteaInternalUrl: null,
			clientId: "cid",
			gitProviderId: "gp-1",
			gitProvider: baseGitProvider,
		});
		const oneGt = await giteaRouter
			.createCaller(sessionCtx as never)
			.one({ giteaId: "gt-1" });
		expect("clientSecret" in oneGt).toBe(false);
		expect("webhookSecret" in oneGt).toBe(false);

		mocks.findBitbucketFirst.mockResolvedValue({
			bitbucketId: "bb-1",
			appPassword: UNREADABLE_CIPHERTEXT,
			apiToken: UNREADABLE_CIPHERTEXT,
			gitProviderId: "gp-1",
			gitProvider: baseGitProvider,
		});
		const oneBb = await bitbucketRouter
			.createCaller(sessionCtx as never)
			.one({ bitbucketId: "bb-1" });
		expect("appPassword" in oneBb).toBe(false);
		expect("apiToken" in oneBb).toBe(false);

		expect(await removeGitProvider("gp-1")).toEqual(baseGitProvider);

		const assertReplaced = (
			stored: string | null | undefined,
			column: { mapFromDriverValue: (value: string) => unknown },
			expectedPlain: string,
		) => {
			expect(stored).not.toBe(UNREADABLE_CIPHERTEXT);
			expect(isEncrypted(stored ?? "")).toBe(true);
			expect(column.mapFromDriverValue(stored ?? "")).toBe(expectedPlain);
		};

		mocks.tableRows.set("github", [
			{
				githubId: "gh-1",
				githubClientSecret: UNREADABLE_CIPHERTEXT,
				githubPrivateKey: UNREADABLE_CIPHERTEXT,
				githubWebhookSecret: UNREADABLE_CIPHERTEXT,
			},
		]);
		await updateGithub("gh-1", {
			githubClientSecret: "new-gh-client",
			githubPrivateKey: "new-gh-key",
			githubWebhookSecret: "new-gh-hook",
		});
		const ghRow = mocks.tableRows.get("github")?.[0];
		assertReplaced(
			ghRow?.githubClientSecret,
			github.githubClientSecret,
			"new-gh-client",
		);
		assertReplaced(
			ghRow?.githubPrivateKey,
			github.githubPrivateKey,
			"new-gh-key",
		);
		assertReplaced(
			ghRow?.githubWebhookSecret,
			github.githubWebhookSecret,
			"new-gh-hook",
		);

		mocks.tableRows.set("gitlab", [
			{
				gitlabId: "gl-1",
				secret: UNREADABLE_CIPHERTEXT,
				webhook_secret: UNREADABLE_CIPHERTEXT,
			},
		]);
		await gitlabRouter.createCaller(sessionCtx as never).update({
			gitlabId: "gl-1",
			gitProviderId: "gp-1",
			name: "GitLab",
			gitlabUrl: "https://gitlab.example.com",
			secret: "new-plain-secret",
			webhookSecret: "new-plain-hook",
		});
		const glRow = mocks.tableRows.get("gitlab")?.[0];
		assertReplaced(glRow?.secret, gitlab.secret, "new-plain-secret");
		assertReplaced(
			glRow?.webhook_secret,
			gitlab.webhookSecret,
			"new-plain-hook",
		);

		mocks.tableRows.set("gitea", [
			{
				giteaId: "gt-1",
				client_secret: UNREADABLE_CIPHERTEXT,
				webhook_secret: UNREADABLE_CIPHERTEXT,
			},
		]);
		await giteaRouter.createCaller(sessionCtx as never).update({
			giteaId: "gt-1",
			gitProviderId: "gp-1",
			name: "Gitea",
			giteaUrl: "https://gitea.example.com",
			clientSecret: "new-gitea-secret",
			webhookSecret: "new-gitea-hook",
		});
		const gtRow = mocks.tableRows.get("gitea")?.[0];
		assertReplaced(
			gtRow?.client_secret,
			gitea.clientSecret,
			"new-gitea-secret",
		);
		assertReplaced(
			gtRow?.webhook_secret,
			gitea.webhookSecret,
			"new-gitea-hook",
		);

		mocks.tableRows.set("bitbucket", [
			{
				bitbucketId: "bb-1",
				appPassword: UNREADABLE_CIPHERTEXT,
				apiToken: UNREADABLE_CIPHERTEXT,
			},
		]);
		await bitbucketRouter.createCaller(sessionCtx as never).update({
			bitbucketId: "bb-1",
			gitProviderId: "gp-1",
			name: "Bitbucket",
			appPassword: "new-app-password",
			apiToken: "new-api-token",
		});
		const bbRow = mocks.tableRows.get("bitbucket")?.[0];
		assertReplaced(
			bbRow?.appPassword,
			bitbucket.appPassword,
			"new-app-password",
		);
		assertReplaced(bbRow?.apiToken, bitbucket.apiToken, "new-api-token");
	});
});
