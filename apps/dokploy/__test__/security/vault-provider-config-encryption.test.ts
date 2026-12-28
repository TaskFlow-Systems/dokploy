import {
	apiCreateVaultProvider,
	type VaultProviderConfig,
	vaultProvider,
} from "@dokploy/server/db/schema/vault-provider";
import { encryptValue, isEncrypted } from "@dokploy/server/lib/encryption";
import { TRPCError } from "@trpc/server";
import { getTableColumns, type SQL } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core/dialect";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const UNREADABLE_CIPHERTEXT = "enc:v1:dW5yZWFkYWJsZS12YXVsdC1jb25maWc=";

type StoredRow = {
	vaultProviderId: string;
	config: string | null;
};

const mocks = vi.hoisted(() => ({
	rows: [] as StoredRow[],
	selectCalls: [] as Array<{
		fields: string[];
		whereSql: string;
		whereParams: unknown[];
		limit?: number;
	}>,
	updateCalls: [] as Array<{
		rawSet: unknown;
		whereSql: string;
		whereParams: unknown[];
	}>,
	simulateConcurrentChange: false,
	findFirst: vi.fn(),
	findMany: vi.fn(),
	projectsFindMany: vi.fn(),
	updateReturning: vi.fn(),
	deleteReturning: vi.fn(),
	checkPermission: vi.fn(),
	findMemberByUserId: vi.fn(),
	audit: vi.fn(),
	fetch: vi.fn(),
}));

const dialect = new PgDialect();

const columnToDriver = (value: unknown) => {
	const col = getTableColumns(vaultProvider).config as unknown as {
		mapToDriverValue: (v: unknown) => unknown;
	};
	return col.mapToDriverValue(value);
};

const columnFromDriver = (value: unknown) => {
	const col = getTableColumns(vaultProvider).config as unknown as {
		mapFromDriverValue: (v: unknown) => unknown;
	};
	return col.mapFromDriverValue(value);
};

vi.mock("@dokploy/server/db", () => {
	const dbMock = {
		query: {
			vaultProvider: {
				findFirst: mocks.findFirst,
				findMany: mocks.findMany,
			},
			projects: {
				findMany: mocks.projectsFindMany,
			},
		},
		select: (fields: Record<string, unknown>) => {
			const fieldNames = Object.keys(fields);
			return {
				from: () => ({
					where: (condition: SQL) => {
						const rendered = dialect.sqlToQuery(condition);
						const execute = (limit?: number) => {
							mocks.selectCalls.push({
								fields: fieldNames,
								whereSql: rendered.sql,
								whereParams: rendered.params,
								limit,
							});
							const isIdOnly =
								fieldNames.length === 1 && fieldNames[0] === "id";
							let matched = mocks.rows.filter((r) => r.config !== null);
							if (rendered.sql.includes("NOT LIKE")) {
								matched = matched.filter(
									(r) => !r.config?.startsWith('"enc:v1:'),
								);
							}
							if (rendered.sql.includes('"vaultProviderId" =')) {
								const targetId = rendered.params[0];
								matched = matched.filter((r) => r.vaultProviderId === targetId);
							}
							if (typeof limit === "number") {
								matched = matched.slice(0, limit);
							}
							if (isIdOnly) {
								return matched.map((r) => ({ id: r.vaultProviderId }));
							}
							return matched.map((r) => ({ rawText: r.config }));
						};
						return {
							limit: async (n: number) => execute(n),
							// biome-ignore lint/suspicious/noThenProperty: mimics Drizzle's lazy query builder
							then: (
								resolve: (value: unknown) => unknown,
								reject: (reason: unknown) => unknown,
							) => Promise.resolve(execute()).then(resolve, reject),
						};
					},
				}),
			};
		},
		update: () => ({
			set: (values: Record<string, unknown>) => ({
				where: (condition: SQL) => {
					const rendered = dialect.sqlToQuery(condition);
					if (rendered.sql.includes("::jsonb")) {
						const encoded =
							values.config === null || values.config === undefined
								? null
								: (columnToDriver(values.config) as string);
						mocks.updateCalls.push({
							rawSet: encoded,
							whereSql: rendered.sql,
							whereParams: rendered.params,
						});
						return {
							returning: async () => {
								const targetId = rendered.params[0];
								const expectedJsonText = rendered.params[1] as string;
								const row = mocks.rows.find(
									(r) => r.vaultProviderId === targetId,
								);
								if (!row) return [];
								if (mocks.simulateConcurrentChange) {
									row.config = JSON.stringify({
										providerType: "hashicorp",
										url: "https://vault.example.com",
										token: "concurrent-token",
										mount: "secret",
									});
								}
								if (row.config !== expectedJsonText) {
									return [];
								}
								row.config = encoded;
								return [{ id: row.vaultProviderId }];
							},
						};
					}
					return {
						returning: () => mocks.updateReturning(values),
					};
				},
			}),
		}),
		delete: () => ({
			where: () => ({
				returning: mocks.deleteReturning,
			}),
		}),
	};
	return { db: dbMock };
});

vi.mock("@dokploy/server/services/permission", () => ({
	checkPermission: mocks.checkPermission,
	findMemberByUserId: mocks.findMemberByUserId,
}));

vi.mock("@/server/api/utils/audit", () => ({
	audit: mocks.audit,
}));

vi.mock("@/server/api/utils/sensitive-verification", () => ({
	assertSensitiveVerification: vi.fn(async () => undefined),
}));

import { encryptStoredVaultProviderConfigs } from "@dokploy/server/services/encrypt-stored-secrets";
import {
	listVaultProviderSecretNames,
	maskVaultProviderConfig,
	mergeVaultProviderConfig,
	testVaultProviderConnection,
	updateVaultProvider,
	VAULT_SECRET_MASK,
} from "@dokploy/server/services/vault-provider";
import { resolveVaultReferences } from "@dokploy/server/utils/vault";

const makeHashicorpConfig = (): VaultProviderConfig => ({
	providerType: "hashicorp",
	url: "https://vault.example.com",
	token: "hvs.super-secret-vault-token",
	mount: "secret",
});

describe("encryptedJsonb vault_provider.config column", () => {
	afterEach(() => {
		vi.restoreAllMocks();
	});

	it("stores one JSON-quoted enc:v1: token with no plaintext secret and round-trips", () => {
		const config = makeHashicorpConfig();
		const driverValue = columnToDriver(config) as string;

		expect(typeof driverValue).toBe("string");
		const parsedOnce = JSON.parse(driverValue);
		expect(typeof parsedOnce).toBe("string");
		expect(isEncrypted(parsedOnce)).toBe(true);
		expect(driverValue).not.toContain("hvs.super-secret-vault-token");
		expect(driverValue).not.toContain("vault.example.com");

		const restored = columnFromDriver(parsedOnce);
		expect(restored).toEqual(config);
	});

	it("passes legacy plain objects through and fails open on unreadable ciphertext", () => {
		const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
		const legacy = makeHashicorpConfig();
		expect(columnFromDriver(legacy)).toBe(legacy);
		expect(columnFromDriver(UNREADABLE_CIPHERTEXT)).toBe(UNREADABLE_CIPHERTEXT);
		expect(errSpy).toHaveBeenCalledTimes(1);
	});

	it("rejects enc:v1: input in secret fields at schema validation", () => {
		const ciphertext = encryptValue("secret");
		const parsed = apiCreateVaultProvider.safeParse({
			name: "prod_vault",
			config: {
				providerType: "hashicorp",
				url: "https://vault.example.com",
				token: ciphertext,
				mount: "secret",
			},
			assignments: [],
		});
		expect(parsed.success).toBe(false);
	});
});

describe("encryptStoredVaultProviderConfigs startup step", () => {
	beforeEach(() => {
		vi.clearAllMocks();
		mocks.rows = [];
		mocks.selectCalls = [];
		mocks.updateCalls = [];
		mocks.simulateConcurrentChange = false;
	});

	it("reads IDs first, encrypts legacy rows one by one with CAS, and changes 0 on second run", async () => {
		const legacyA = makeHashicorpConfig();
		const legacyB: VaultProviderConfig = {
			providerType: "doppler",
			serviceToken: "dp.st.secret-doppler-token",
		};
		const preEncrypted = columnToDriver(makeHashicorpConfig()) as string;

		mocks.rows = [
			{ vaultProviderId: "vp-1", config: JSON.stringify(legacyA) },
			{ vaultProviderId: "vp-2", config: JSON.stringify(legacyB) },
			{ vaultProviderId: "vp-enc", config: preEncrypted },
		];

		const firstRun = await encryptStoredVaultProviderConfigs();
		expect(firstRun).toBe(2);

		expect(mocks.selectCalls[0]?.fields).toEqual(["id"]);
		expect(mocks.selectCalls[0]?.whereSql).toContain("NOT LIKE");
		expect(mocks.selectCalls[0]?.whereParams).toEqual(['"enc:v1:%']);

		expect(mocks.selectCalls.slice(1)).toHaveLength(2);
		for (const call of mocks.selectCalls.slice(1)) {
			expect(call.fields).toEqual(["rawText"]);
			expect(call.limit).toBe(1);
		}
		for (const update of mocks.updateCalls) {
			expect(update.whereSql).toContain("::jsonb");
		}

		const vp1Raw = mocks.rows.find((r) => r.vaultProviderId === "vp-1")
			?.config as string;
		expect(isEncrypted(JSON.parse(vp1Raw))).toBe(true);
		expect(vp1Raw).not.toContain("hvs.super-secret-vault-token");
		expect(columnFromDriver(JSON.parse(vp1Raw))).toEqual(legacyA);

		mocks.updateCalls = [];
		const secondRun = await encryptStoredVaultProviderConfigs();
		expect(secondRun).toBe(0);
		expect(mocks.updateCalls).toHaveLength(0);
	});

	it("skips overwriting a row changed concurrently before CAS update", async () => {
		mocks.rows = [
			{
				vaultProviderId: "vp-race",
				config: JSON.stringify(makeHashicorpConfig()),
			},
		];
		mocks.simulateConcurrentChange = true;

		const count = await encryptStoredVaultProviderConfigs();
		expect(count).toBe(0);
	});
});

describe("vault provider fail-closed decryption and redaction", () => {
	beforeEach(() => {
		vi.clearAllMocks();
		mocks.projectsFindMany.mockResolvedValue([]);
		mocks.checkPermission.mockResolvedValue(undefined);
	});

	it("keeps redaction unchanged for decrypted configs and safely masks unreadable ciphertext", () => {
		const masked = maskVaultProviderConfig(makeHashicorpConfig());
		expect(masked).toEqual({
			providerType: "hashicorp",
			url: "https://vault.example.com",
			token: VAULT_SECRET_MASK,
			mount: "secret",
		});

		const unreadableMasked = maskVaultProviderConfig(
			UNREADABLE_CIPHERTEXT as unknown as VaultProviderConfig,
			"hashicorp",
		);
		expect(unreadableMasked).toEqual({
			providerType: "hashicorp",
			token: VAULT_SECRET_MASK,
		});
		expect(JSON.stringify(unreadableMasked)).not.toContain(
			UNREADABLE_CIPHERTEXT,
		);
	});

	it("fails closed with PRECONDITION_FAILED on every use of an unreadable config", async () => {
		const badConfig = UNREADABLE_CIPHERTEXT as unknown as VaultProviderConfig;

		const testErr = await testVaultProviderConnection(badConfig).then(
			() => null,
			(err: unknown) => err,
		);
		expect(testErr).toBeInstanceOf(TRPCError);
		expect((testErr as TRPCError).code).toBe("PRECONDITION_FAILED");
		expect((testErr as TRPCError).message).not.toContain(UNREADABLE_CIPHERTEXT);

		const listErr = await listVaultProviderSecretNames(badConfig).then(
			() => null,
			(err: unknown) => err,
		);
		expect(listErr).toBeInstanceOf(TRPCError);
		expect((listErr as TRPCError).code).toBe("PRECONDITION_FAILED");

		mocks.findMany.mockResolvedValue([
			{
				vaultProviderId: "vp-bad",
				name: "prod",
				providerType: "hashicorp",
				config: badConfig,
				assignments: [{ projectId: "proj-1", environmentIds: [] }],
				organizationId: "org-1",
			},
		]);
		const resolveErr = await resolveVaultReferences(
			"DB_PASS=${{vault.prod.db/pass}}",
			{ organizationId: "org-1", projectId: "proj-1" },
		).then(
			() => null,
			(err: unknown) => err,
		);
		expect(resolveErr).toBeInstanceOf(TRPCError);
		expect((resolveErr as TRPCError).code).toBe("PRECONDITION_FAILED");

		// Keeping stored secret (********) against an unreadable config must fail closed.
		expect(() =>
			mergeVaultProviderConfig(
				{
					providerType: "hashicorp",
					url: "https://vault.example.com",
					token: VAULT_SECRET_MASK,
					mount: "secret",
				},
				badConfig,
			),
		).toThrow(TRPCError);
	});

	it("allows replacing an unreadable config when fresh credentials are provided", async () => {
		const badConfig = UNREADABLE_CIPHERTEXT as unknown as VaultProviderConfig;
		const freshConfig = makeHashicorpConfig();

		mocks.findFirst.mockResolvedValue({
			vaultProviderId: "vp-bad",
			name: "prod",
			providerType: "hashicorp",
			config: badConfig,
			assignments: [],
			organizationId: "org-1",
		});
		mocks.updateReturning.mockResolvedValue([
			{
				vaultProviderId: "vp-bad",
				name: "prod",
				providerType: "hashicorp",
				config: freshConfig,
				assignments: [],
				organizationId: "org-1",
			},
		]);

		const updated = await updateVaultProvider(
			"vp-bad",
			"prod",
			freshConfig,
			[],
		);
		expect(updated.config).toEqual(freshConfig);
	});
});
