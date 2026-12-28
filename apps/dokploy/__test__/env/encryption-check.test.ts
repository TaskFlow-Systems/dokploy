import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const uiMocks = vi.hoisted(() => ({
	startupStatus: undefined as
		| {
				steps: Array<{
					name: string;
					status: "ok" | "failed";
					durationMs: number;
					error?: string;
				}>;
				encryption?: {
					checkedColumns: number;
					unreadable: Array<{ table: string; column: string; count: number }>;
					fallbackKeyCount: number;
					checkedAt: string;
				} | null;
		  }
		| undefined,
}));

vi.mock("@/utils/api", () => ({
	api: {
		settings: {
			getWebServerSettings: {
				useQuery: () => ({ data: { serverIp: "127.0.0.1" } }),
			},
			getDokployVersionData: {
				useQuery: () => ({
					data: { officialVersion: "v0.31.8", forkVersion: "Fork_local" },
				}),
			},
			isCloud: {
				useQuery: () => ({ data: false }),
			},
			getStartupStatus: {
				useQuery: () => ({ data: uiMocks.startupStatus }),
			},
		},
	},
}));

vi.mock(
	"@/components/dashboard/settings/servers/actions/show-dokploy-actions",
	() => ({
		ShowDokployActions: () => null,
	}),
);
vi.mock(
	"@/components/dashboard/settings/servers/actions/show-storage-actions",
	() => ({
		ShowStorageActions: () => null,
	}),
);
vi.mock(
	"@/components/dashboard/settings/servers/actions/show-traefik-actions",
	() => ({
		ShowTraefikActions: () => null,
	}),
);
vi.mock(
	"@/components/dashboard/settings/servers/actions/toggle-docker-cleanup",
	() => ({
		ToggleDockerCleanup: () => null,
	}),
);
vi.mock("@/components/dashboard/settings/web-server/update-server", () => ({
	UpdateServer: () => null,
}));
vi.mock(
	"@/components/dashboard/settings/servers/actions/build-timeout",
	() => ({
		BuildTimeout: () => null,
	}),
);
vi.mock(
	"@/components/dashboard/settings/servers/actions/server-components-update",
	() => ({
		ServerComponentsUpdate: () => null,
	}),
);
vi.mock(
	"@/components/dashboard/settings/servers/actions/harden-server",
	() => ({
		HardenServer: () => null,
	}),
);
vi.mock("@/components/dashboard/settings/web-server/panel-host-stack", () => ({
	PanelHostStack: () => null,
}));

import { encryptedText } from "@dokploy/server/db/schema/utils";
import { HARDCODED_LEGACY_SECRET } from "@dokploy/server/lib/auth-secret";
import { encryptValue } from "@dokploy/server/lib/encryption";
import {
	type EncryptionCheckSummary,
	getEncryptedColumns,
	getEncryptionCheckSummary,
	resetEncryptionCheckSummary,
	runEncryptionCheck,
} from "@dokploy/server/lib/encryption-check";
import { getTableName, type SQL } from "drizzle-orm";
import {
	type AnyPgTable,
	customType,
	pgTable,
	text,
} from "drizzle-orm/pg-core";
import { PgDialect } from "drizzle-orm/pg-core/dialect";
import { WebServer } from "@/components/dashboard/settings/web-server";

const EXPECTED_ENCRYPTED_COLUMNS = [
	"ai.apiKey",
	"apikey_secret.key",
	"application.buildArgs",
	"application.buildSecrets",
	"application.env",
	"application.password",
	"application.previewBuildArgs",
	"application.previewBuildSecrets",
	"application.previewEnv",
	"application.webhookSecret",
	"azure_devops.personalAccessToken",
	"bitbucket.apiToken",
	"bitbucket.appPassword",
	"certificate.privateKey",
	"compose.env",
	"compose.webhookSecret",
	"custom.endpoint",
	"destination.accessKey",
	"destination.encryptionKey",
	"destination.secretAccessKey",
	"discord.webhookUrl",
	"email.password",
	"environment.env",
	"gitea.access_token",
	"gitea.client_secret",
	"gitea.refresh_token",
	"gitea.webhook_secret",
	"github.githubClientSecret",
	"github.githubPrivateKey",
	"github.githubWebhookSecret",
	"gitlab.access_token",
	"gitlab.refresh_token",
	"gitlab.secret",
	"gitlab.webhook_secret",
	"gotify.appToken",
	"lark.webhookUrl",
	"libsql.env",
	"libsql_grpc_ca.privateKey",
	"mariadb.env",
	"mattermost.webhookUrl",
	"mongo.env",
	"mysql.env",
	"ntfy.accessToken",
	"postgres.env",
	"project.env",
	"pushover.apiToken",
	"pushover.userKey",
	"redis.env",
	"registry.password",
	"resend.apiKey",
	"rollback.fullContext",
	"sandbox.envVars",
	"security.password",
	"slack.webhookUrl",
	"ssh-key.privateKey",
	"teams.webhookUrl",
	"telegram.botToken",
	"telemetryProvider.apiKey",
	"telemetryProvider.apiSecret",
	"telemetryProvider.endpoint",
	"vault_provider.config",
];

const dialect = new PgDialect();

const createMockDatabase = (
	rowsByTableAndColumn: Record<string, Array<{ value: string }>>,
) => {
	const executedStatements: string[] = [];
	const queries: Array<{
		table: string;
		fieldSql: string;
		whereSql: string;
		whereParams: unknown[];
		limit: number;
	}> = [];

	const dbMock = {
		transaction: vi.fn(
			async (callback: (tx: unknown) => Promise<unknown>) =>
				await callback({
					execute: vi.fn(async (statement: SQL) => {
						executedStatements.push(dialect.sqlToQuery(statement).sql);
					}),
					select: vi.fn((fields: { value: SQL }) => {
						const fieldSql = dialect.sqlToQuery(fields.value).sql;
						return {
							from: (table: AnyPgTable) => {
								const tableName = getTableName(table);
								return {
									where: (condition: SQL) => {
										const rendered = dialect.sqlToQuery(condition);
										return {
											limit: async (limitCount: number) => {
												queries.push({
													table: tableName,
													fieldSql,
													whereSql: rendered.sql,
													whereParams: rendered.params,
													limit: limitCount,
												});
												const columnMatch = fieldSql.match(
													/"([^"]+)"(?:\s*#>>\s*'\{\}')?$/,
												);
												const columnName = columnMatch?.[1] ?? "";
												return (
													rowsByTableAndColumn[`${tableName}.${columnName}`] ??
													[]
												);
											},
										};
									},
								};
							},
						};
					}),
				}),
		),
	};

	return {
		dbMock: dbMock as unknown as Parameters<typeof runEncryptionCheck>[0],
		executedStatements,
		queries,
	};
};

describe("getEncryptedColumns", () => {
	it("discovers all 61 encrypted columns across 39 tables in Drizzle schema", () => {
		const columns = getEncryptedColumns();
		const fullNames = columns.map((c) => `${c.tableName}.${c.columnName}`);
		const uniqueTables = new Set(columns.map((c) => c.tableName));

		expect(columns).toHaveLength(61);
		expect(uniqueTables.size).toBe(39);
		expect(fullNames).toEqual(EXPECTED_ENCRYPTED_COLUMNS);
		const rollbackCol = columns.find(
			(c) => `${c.tableName}.${c.columnName}` === "rollback.fullContext",
		);
		expect(rollbackCol?.kind).toBe("jsonb");
		const vaultCol = columns.find(
			(c) => `${c.tableName}.${c.columnName}` === "vault_provider.config",
		);
		expect(vaultCol?.kind).toBe("jsonb");
	});

	it("ignores non-encrypted customType columns", () => {
		const plainCustomType = customType<{ data: string; driverData: string }>({
			dataType() {
				return "text";
			},
			fromDriver(value) {
				return value;
			},
			toDriver(value) {
				return value;
			},
		});

		const syntheticTable = pgTable("synthetic_table", {
			id: text("id").primaryKey(),
			secret: encryptedText("secret"),
			customPlain: plainCustomType("customPlain"),
		});

		const discovered = getEncryptedColumns({
			syntheticTable,
			duplicateRef: syntheticTable,
			nonTableExport: { notATable: true },
		});

		expect(discovered.map((c) => `${c.tableName}.${c.columnName}`)).toEqual([
			"synthetic_table.secret",
		]);
	});
});

describe("runEncryptionCheck", () => {
	beforeEach(() => {
		resetEncryptionCheckSummary();
	});

	afterEach(() => {
		resetEncryptionCheckSummary();
		vi.unstubAllEnvs();
		vi.restoreAllMocks();
		vi.resetModules();
	});

	it("applies lock_timeout, statement_timeout, LIKE 'enc:v1:%' filter, LIMIT 100 and classifies values without leaking secrets", async () => {
		const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
		const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});

		const currentCiphertext = encryptValue("CURRENT_SECRET_ALPHA=1");

		vi.stubEnv("BETTER_AUTH_SECRET", HARDCODED_LEGACY_SECRET);
		vi.resetModules();
		const legacyMod = await import("@dokploy/server/lib/encryption");
		const fallbackCiphertext = legacyMod.encryptValue("FALLBACK_SECRET_BETA=2");

		vi.stubEnv("BETTER_AUTH_SECRET", "unrelated-foreign-secret");
		vi.resetModules();
		const foreignMod = await import("@dokploy/server/lib/encryption");
		const unreadableCiphertext = foreignMod.encryptValue(
			"FOREIGN_SECRET_GAMMA=3",
		);

		vi.unstubAllEnvs();
		vi.resetModules();
		const freshCheck = await import("@dokploy/server/lib/encryption-check");
		freshCheck.resetEncryptionCheckSummary();

		const { dbMock, executedStatements, queries } = createMockDatabase({
			"application.env": [
				{ value: currentCiphertext },
				{ value: fallbackCiphertext },
				{ value: unreadableCiphertext },
				{ value: `${currentCiphertext}\nAPPENDED_PLAIN=4` },
			],
			"rollback.fullContext": [
				{ value: currentCiphertext },
				{ value: unreadableCiphertext },
			],
			"vault_provider.config": [
				{ value: currentCiphertext },
				{ value: unreadableCiphertext },
			],
			"ssh-key.privateKey": [{ value: unreadableCiphertext }],
		});

		const summary = await freshCheck.runEncryptionCheck(dbMock);

		expect(executedStatements).toEqual([
			"SET LOCAL lock_timeout = '2s'",
			"SET LOCAL statement_timeout = '5s'",
		]);
		expect(queries).toHaveLength(61);
		for (const q of queries) {
			if (q.table === "rollback" || q.table === "vault_provider") {
				expect(q.fieldSql).toContain("#>> '{}'");
				expect(q.whereSql).toContain("::text LIKE $1");
				expect(q.whereParams).toEqual(['"enc:v1:%']);
			} else {
				expect(q.whereSql).toContain("LIKE $1");
				expect(q.whereSql).not.toContain("::text LIKE $1");
				expect(q.whereParams).toEqual(["enc:v1:%"]);
			}
			expect(q.limit).toBe(100);
		}

		expect(summary).toEqual({
			checkedColumns: 61,
			unreadable: [
				{ table: "application", column: "env", count: 2 },
				{ table: "rollback", column: "fullContext", count: 1 },
				{ table: "ssh-key", column: "privateKey", count: 1 },
				{ table: "vault_provider", column: "config", count: 1 },
			],
			fallbackKeyCount: 1,
			checkedAt: expect.any(String),
		});
		expect(freshCheck.getEncryptionCheckSummary()).toEqual(summary);

		expect(warnSpy).toHaveBeenCalledTimes(1);
		expect(logSpy).not.toHaveBeenCalled();
		const logged = warnSpy.mock.calls.map((args) => args.join(" ")).join("\n");
		expect(logged).toContain("application.env (2)");
		expect(logged).toContain("rollback.fullContext (1)");
		expect(logged).toContain("ssh-key.privateKey (1)");
		expect(logged).toContain("vault_provider.config (1)");
		expect(logged).not.toContain("enc:v1:");
		expect(logged).not.toContain("FOREIGN_SECRET_GAMMA");
		expect(logged).not.toContain("CURRENT_SECRET_ALPHA");
		expect(logged).not.toContain("FALLBACK_SECRET_BETA");
	});

	it("logs a clean summary when all sampled encrypted values are readable", async () => {
		const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
		const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
		const currentCiphertext = encryptValue("READABLE_VALUE=ok");

		const { dbMock } = createMockDatabase({
			"project.env": [{ value: currentCiphertext }],
		});

		const summary = await runEncryptionCheck(dbMock);

		expect(summary.checkedColumns).toBe(61);
		expect(summary.unreadable).toEqual([]);
		expect(summary.fallbackKeyCount).toBe(0);
		expect(warnSpy).not.toHaveBeenCalled();
		expect(logSpy).toHaveBeenCalledWith(
			expect.stringContaining("Checked 61 encrypted columns"),
		);
	});

	it("shares the recorded summary on globalThis across separate module instances", async () => {
		vi.spyOn(console, "log").mockImplementation(() => {});
		vi.resetModules();
		const copyA = await import("@dokploy/server/lib/encryption-check");
		vi.resetModules();
		const copyB = await import("@dokploy/server/lib/encryption-check");

		expect(copyA).not.toBe(copyB);

		const { dbMock } = createMockDatabase({});
		const recorded = await copyA.runEncryptionCheck(dbMock);

		expect(copyB.getEncryptionCheckSummary()).toEqual(recorded);

		copyB.resetEncryptionCheckSummary();
		expect(copyA.getEncryptionCheckSummary()).toBeNull();
	});

	it("leaves summary unset when the database transaction fails", async () => {
		const failingDb = {
			transaction: vi.fn(async () => {
				throw new Error("canceling statement due to lock timeout");
			}),
		} as unknown as Parameters<typeof runEncryptionCheck>[0];

		await expect(runEncryptionCheck(failingDb)).rejects.toThrow(
			"canceling statement due to lock timeout",
		);
		expect(getEncryptionCheckSummary()).toBeNull();
	});
});

describe("WebServer unified startup banner", () => {
	afterEach(() => {
		uiMocks.startupStatus = undefined;
	});

	const sampleEncryptionSummary: EncryptionCheckSummary = {
		checkedColumns: 38,
		unreadable: [
			{ table: "application", column: "env", count: 3 },
			{ table: "ssh-key", column: "privateKey", count: 1 },
		],
		fallbackKeyCount: 0,
		checkedAt: "2026-12-22T00:00:00.000Z",
	};

	it("renders no warning banner when all steps succeeded and encryption check is clean", () => {
		uiMocks.startupStatus = {
			steps: [{ name: "encryptionCheck", status: "ok", durationMs: 12 }],
			encryption: {
				checkedColumns: 38,
				unreadable: [],
				fallbackKeyCount: 2,
				checkedAt: "2026-12-22T00:00:00.000Z",
			},
		};

		const html = renderToStaticMarkup(createElement(WebServer));

		expect(html).not.toContain("startup step failed");
		expect(html).not.toContain("Encrypted secrets could not be decrypted");
	});

	it("renders unreadable encrypted columns without failed startup steps", () => {
		uiMocks.startupStatus = {
			steps: [{ name: "encryptionCheck", status: "ok", durationMs: 15 }],
			encryption: sampleEncryptionSummary,
		};

		const html = renderToStaticMarkup(createElement(WebServer));

		expect(html).not.toContain("startup step failed");
		expect(html).toContain(
			"Encrypted secrets could not be decrypted in 2 columns",
		);
		expect(html).toContain("application.env");
		expect(html).toContain("3 rows");
		expect(html).toContain("ssh-key.privateKey");
		expect(html).toContain("1 row");
	});

	it("renders both failed startup steps and unreadable encrypted columns in one banner", () => {
		uiMocks.startupStatus = {
			steps: [
				{
					name: "initSchedules",
					status: "failed",
					durationMs: 25,
					error: "cron failed",
				},
				{ name: "encryptionCheck", status: "ok", durationMs: 15 },
			],
			encryption: sampleEncryptionSummary,
		};

		const html = renderToStaticMarkup(createElement(WebServer));

		expect(html).toContain("1 startup step failed");
		expect(html).toContain("initSchedules");
		expect(html).toContain("cron failed");
		expect(html).toContain(
			"Encrypted secrets could not be decrypted in 2 columns",
		);
		expect(html).toContain("application.env");
		expect(html).toContain("ssh-key.privateKey");
		// Single unified AlertBlock wrapper
		expect(html.match(/text-yellow-600/g)).toHaveLength(1);
	});
});
