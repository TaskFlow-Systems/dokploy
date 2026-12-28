import { isEncrypted } from "@dokploy/server/lib/encryption";
import { TRPCError } from "@trpc/server";
import { getTableColumns, getTableName } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core/dialect";
import { beforeEach, describe, expect, it, vi } from "vitest";

const UNREADABLE_CIPHERTEXT = "enc:v1:dW5yZWFkYWJsZS1jaXBoZXJ0ZXh0LXRlc3Q=";
const DYNAMIC_TRAEFIK_PATH = "/etc/dokploy/traefik/dynamic";
const CERTIFICATES_PATH = `${DYNAMIC_TRAEFIK_PATH}/certificates`;

type MockRow = Record<string, string | null>;

const mocks = vi.hoisted(() => ({
	tableRows: new Map<string, MockRow[]>(),
	updateCalls: [] as Array<{
		table: string;
		values: Record<string, unknown>;
		whereSql: string;
		whereParams: unknown[];
	}>,
	simulateConcurrentChange: false,
	execAsync: vi.fn(),
	execAsyncRemote: vi.fn(),
	execFileAsync: vi.fn(),
	removeDirectoryIfExistsContent: vi.fn(),
	reloadTraefikDynamicConfig: vi.fn(),
	writeFileSync: vi.fn(),
	mkdirSync: vi.fn(),
	existsSync: vi.fn(() => false),
	openSync: vi.fn(() => 42),
	closeSync: vi.fn(),
	renameSync: vi.fn(),
	unlinkSync: vi.fn(),
	findRegistryFirst: vi.fn(),
	findCertificateFirst: vi.fn(),
	findAiFirst: vi.fn(),
	findSecurityFirst: vi.fn(),
	findApplicationFirst: vi.fn(),
	insertReturning: vi.fn(),
	deleteReturning: vi.fn(),
	updateReturning: vi.fn(),
	loadOrCreateMiddlewares: vi.fn(),
	loadExistingMiddlewares: vi.fn(),
	writeMiddleware: vi.fn(),
	writeTraefikConfigRemote: vi.fn(),
	loadOrCreateConfig: vi.fn(),
	writeAppTraefikConfig: vi.fn(),
}));

const dialect = new PgDialect();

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
	];
	const idColByTable = new Map<string, string>([
		[getTableName(schema.registry), "registryId"],
		[getTableName(schema.certificates), "certificateId"],
		[getTableName(schema.ai), "aiId"],
		[getTableName(schema.applications), "applicationId"],
		[getTableName(schema.security), "securityId"],
	]);
	const colsByTable = new Map<string, Record<string, unknown>>(
		tables.map((t) => [
			getTableName(t),
			getTableColumns(t) as Record<string, unknown>,
		]),
	);

	const mapToDriver = (tableName: string, key: string, value: unknown) => {
		const cols = colsByTable.get(tableName) as
			| Record<string, { mapToDriverValue?: (v: unknown) => unknown }>
			| undefined;
		const col = cols?.[key];
		return col?.mapToDriverValue ? col.mapToDriverValue(value) : value;
	};

	const dbMock = {
		transaction: async (cb: (tx: unknown) => Promise<unknown>) => cb(dbMock),
		query: {
			registry: { findFirst: mocks.findRegistryFirst },
			certificates: { findFirst: mocks.findCertificateFirst },
			ai: { findFirst: mocks.findAiFirst },
			security: { findFirst: mocks.findSecurityFirst },
			applications: { findFirst: mocks.findApplicationFirst },
		},
		insert: () => ({
			values: (values: Record<string, unknown>) => ({
				returning: async () =>
					mocks.insertReturning.mock.calls.length > 0 ||
					mocks.insertReturning.getMockImplementation()
						? mocks.insertReturning(values)
						: [values],
			}),
		}),
		delete: () => ({
			where: () => ({
				returning: async () => mocks.deleteReturning(),
			}),
		}),
		select: (fields?: {
			id?: unknown;
			value?: unknown;
			password?: unknown;
		}) => ({
			from: (table: Parameters<typeof getTableName>[0]) => {
				const tableName = getTableName(table);
				const rows = mocks.tableRows.get(tableName) ?? [];
				const execute = async () => {
					if (fields?.id !== undefined && fields?.value !== undefined) {
						const idCol = extractColumnName(fields.id);
						const valCol = extractColumnName(fields.value);
						return rows
							.filter(
								(row) => row[valCol] !== null && row[valCol] !== undefined,
							)
							.map((row) => ({
								id: row[idCol] as string,
								value: row[valCol] as string,
							}));
					}
					if (!fields && tableName === "security") {
						const row = await mocks.findSecurityFirst();
						return row ? [row] : [];
					}
					return rows;
				};
				const makeThenable = () => ({
					// biome-ignore lint/suspicious/noThenProperty: Drizzle query builders are lazy thenables
					then: (
						onFulfilled?: (v: unknown) => unknown,
						onRejected?: (e: unknown) => unknown,
					) => execute().then(onFulfilled, onRejected),
					for: () => execute(),
				});
				return {
					// biome-ignore lint/suspicious/noThenProperty: Drizzle query builders are lazy thenables
					then: (
						onFulfilled?: (v: unknown) => unknown,
						onRejected?: (e: unknown) => unknown,
					) => execute().then(onFulfilled, onRejected),
					where: () => makeThenable(),
				};
			},
		}),
		update: (table: Parameters<typeof getTableName>[0]) => {
			const tableName = getTableName(table);
			const idKey = idColByTable.get(tableName) ?? "id";
			return {
				set: (values: Record<string, unknown>) => ({
					where: (condition: unknown) => {
						const rendered = dialect.sqlToQuery(condition as never);
						const runUpdate = async () => {
							mocks.updateCalls.push({
								table: tableName,
								values,
								whereSql: rendered.sql,
								whereParams: rendered.params,
							});
							if (mocks.simulateConcurrentChange) {
								return [];
							}
							const id = rendered.params[0] as string;
							const expectedValue = rendered.params[1];
							const rows = mocks.tableRows.get(tableName) ?? [];
							const row = rows.find((r) => r[idKey] === id);
							if (!row) {
								return [];
							}
							if (expectedValue !== undefined) {
								const secretKey = Object.keys(values)[0];
								if (secretKey && row[secretKey] !== expectedValue) {
									return [];
								}
							}
							for (const [key, value] of Object.entries(values)) {
								if (value === undefined) continue;
								row[key] = mapToDriver(tableName, key, value) as string | null;
							}
							return [{ id, ...row }];
						};
						const promise = runUpdate();
						return Object.assign(promise, {
							returning: () =>
								mocks.updateReturning.getMockImplementation()
									? Promise.resolve(mocks.updateReturning(values))
									: promise,
						});
					},
				}),
			};
		},
	};
	return { db: dbMock };
});

vi.mock("@dokploy/server/constants", async (importOriginal) => ({
	...(await importOriginal<object>()),
	IS_CLOUD: false,
	IS_DEMO: false,
	paths: () => ({ CERTIFICATES_PATH, DYNAMIC_TRAEFIK_PATH }),
}));

vi.mock("node:fs", () => ({
	default: {
		constants: { O_WRONLY: 1, O_CREAT: 64, O_EXCL: 128 },
		existsSync: mocks.existsSync,
		mkdirSync: mocks.mkdirSync,
		openSync: mocks.openSync,
		closeSync: mocks.closeSync,
		renameSync: mocks.renameSync,
		unlinkSync: mocks.unlinkSync,
		writeFileSync: mocks.writeFileSync,
	},
}));

vi.mock("@dokploy/server/utils/filesystem/directory", () => ({
	removeDirectoryIfExistsContent: mocks.removeDirectoryIfExistsContent,
}));

vi.mock("@dokploy/server/utils/traefik/reload", async (importOriginal) => ({
	...(await importOriginal<
		typeof import("@dokploy/server/utils/traefik/reload")
	>()),
	reloadTraefikDynamicConfig: mocks.reloadTraefikDynamicConfig,
}));

vi.mock("@dokploy/server/utils/process/execAsync", async (importOriginal) => ({
	...(await importOriginal<object>()),
	execAsync: mocks.execAsync,
	execAsyncRemote: mocks.execAsyncRemote,
	execFileAsync: mocks.execFileAsync,
}));

vi.mock("@dokploy/server/utils/traefik/middleware", async (importOriginal) => ({
	...(await importOriginal<object>()),
	loadOrCreateMiddlewares: mocks.loadOrCreateMiddlewares,
	loadExistingMiddlewares: mocks.loadExistingMiddlewares,
	writeMiddleware: mocks.writeMiddleware,
}));

vi.mock(
	"@dokploy/server/utils/traefik/application",
	async (importOriginal) => ({
		...(await importOriginal<object>()),
		withTraefikConfigLock: async (
			_name: string,
			_serverId: string | null | undefined,
			fn: () => Promise<unknown>,
		) => fn(),
		loadOrCreateConfig: mocks.loadOrCreateConfig,
		writeAppTraefikConfig: mocks.writeAppTraefikConfig,
		writeTraefikConfigRemote: mocks.writeTraefikConfigRemote,
	}),
);

import {
	ai,
	aiApiKeySchema,
	apiCreateAi,
	apiCreateCertificate,
	apiCreateRegistry,
	apiCreateSecurity,
	apiEnableSelfHostedRegistry,
	apiSaveDockerProvider,
	apiTestRegistry,
	apiUpdateAi,
	apiUpdateApplication,
	apiUpdateCertificate,
	apiUpdateRegistry,
	apiUpdateSecurity,
	applications,
	certificates,
	registry,
	security,
} from "@dokploy/server/db/schema";
import { resolveAiApiKey } from "@dokploy/server/services/ai";
import {
	createCertificate,
	removeCertificateById,
	updateCertificate,
} from "@dokploy/server/services/certificate";
import { encryptStoredServiceSecrets } from "@dokploy/server/services/encrypt-stored-secrets";
import {
	getKnownSecretMatcher,
	resetKnownSecretMatcherCache,
} from "@dokploy/server/services/known-secrets";
import {
	dockerLogin,
	loginDockerSourceRegistry,
	loginRegistryById,
	removeRegistry,
	updateRegistry,
} from "@dokploy/server/services/registry";
import {
	createSecurity,
	deleteSecurityById,
	updateSecurityById,
} from "@dokploy/server/services/security";
import {
	getProviderHeaders,
	selectAIProvider,
} from "@dokploy/server/utils/ai/select-ai-provider";
import { getAuthConfig } from "@dokploy/server/utils/builders";
import { REDACTED_SECRET_VALUE } from "@dokploy/server/utils/security/redaction";
import {
	createSecurityMiddleware,
	removeSecurityMiddleware,
} from "@dokploy/server/utils/traefik/security";

const expectPreconditionFailed = (error: unknown) => {
	expect(error).toBeInstanceOf(TRPCError);
	expect((error as TRPCError).code).toBe("PRECONDITION_FAILED");
	expect((error as TRPCError).message).toContain("could not be decrypted");
	expect((error as TRPCError).message).not.toContain(UNREADABLE_CIPHERTEXT);
};

const expectRejectsPreconditionFailed = async (promise: Promise<unknown>) => {
	const error = await promise.then(
		() => null,
		(reason: unknown) => reason,
	);
	expectPreconditionFailed(error);
};

const baseApp = {
	applicationId: "app-1",
	appName: "demo-app",
	serverId: null,
	sourceType: "docker",
	registryUrl: "registry.example.com",
	username: "deploy",
	password: "plain-password",
	registry: null,
	buildRegistry: null,
};

describe("core service secrets encryption", () => {
	beforeEach(() => {
		vi.clearAllMocks();
		mocks.insertReturning.mockReset();
		mocks.updateReturning.mockReset();
		mocks.deleteReturning.mockReset();
		mocks.tableRows.clear();
		mocks.updateCalls = [];
		mocks.simulateConcurrentChange = false;
		resetKnownSecretMatcherCache();
		mocks.execAsync.mockResolvedValue({ stdout: "", stderr: "" });
		mocks.execAsyncRemote.mockResolvedValue({ stdout: "", stderr: "" });
		mocks.execFileAsync.mockResolvedValue({ stdout: "", stderr: "" });
		mocks.loadOrCreateMiddlewares.mockResolvedValue({
			http: { middlewares: {} },
		});
		mocks.loadExistingMiddlewares.mockResolvedValue({
			http: {
				middlewares: {
					"auth-demo-app": {
						basicAuth: {
							removeHeader: true,
							users: ["alice:$2b$10$existinghash"],
						},
					},
				},
			},
		});
		mocks.loadOrCreateConfig.mockReturnValue({
			http: { routers: {}, middlewares: {} },
		});
	});

	it("roundtrips all 5 columns through encryptedText and preserves empty string and legacy plaintext", () => {
		const targets = [
			[registry, "password"],
			[certificates, "privateKey"],
			[ai, "apiKey"],
			[applications, "password"],
			[security, "password"],
		] as const;

		for (const [table, field] of targets) {
			const cols = getTableColumns(table) as Record<
				string,
				{
					name: string;
					mapToDriverValue: (v: string) => string;
					mapFromDriverValue: (v: string) => string;
				}
			>;
			const column = cols[field]!;
			expect(column.name).toBe(field);

			const stored = column.mapToDriverValue("super-secret-value");
			expect(isEncrypted(stored)).toBe(true);
			expect(stored).not.toContain("super-secret-value");
			expect(column.mapFromDriverValue(stored)).toBe("super-secret-value");

			expect(column.mapFromDriverValue("legacy-plain")).toBe("legacy-plain");
			expect(column.mapToDriverValue("")).toBe("");
			expect(column.mapFromDriverValue("")).toBe("");
		}
	});

	it("rejects raw enc:v1: ciphertext (including leading whitespace) across all 5 Zod input schemas while preserving allowed values", () => {
		for (const candidate of [
			UNREADABLE_CIPHERTEXT,
			`  ${UNREADABLE_CIPHERTEXT}`,
		]) {
			// Registry schemas
			expect(
				apiCreateRegistry.safeParse({
					registryName: "r",
					username: "u",
					password: candidate,
					registryUrl: "ghcr.io",
					registryType: "cloud",
				}).success,
			).toBe(false);
			expect(
				apiTestRegistry.safeParse({
					username: "u",
					password: candidate,
					registryUrl: "ghcr.io",
					registryType: "cloud",
				}).success,
			).toBe(false);
			expect(
				apiUpdateRegistry.safeParse({
					registryId: "reg-1",
					password: candidate,
				}).success,
			).toBe(false);
			expect(
				apiEnableSelfHostedRegistry.safeParse({
					registryUrl: "registry.example.com",
					username: "u",
					password: candidate,
				}).success,
			).toBe(false);

			// Certificate schemas
			expect(
				apiCreateCertificate.safeParse({
					name: "cert",
					certificateData: "CERT",
					privateKey: candidate,
					organizationId: "org-1",
				}).success,
			).toBe(false);
			expect(
				apiUpdateCertificate.safeParse({
					certificateId: "cert-1",
					privateKey: candidate,
				}).success,
			).toBe(false);

			// AI schemas
			expect(aiApiKeySchema.safeParse(candidate).success).toBe(false);
			expect(
				apiCreateAi.safeParse({
					name: "OpenAI",
					apiUrl: "https://api.openai.com/v1",
					apiKey: candidate,
					model: "gpt-4o",
					isEnabled: true,
				}).success,
			).toBe(false);
			expect(
				apiUpdateAi.safeParse({
					aiId: "ai-1",
					apiKey: candidate,
				}).success,
			).toBe(false);

			// Application schemas
			expect(
				apiSaveDockerProvider.safeParse({
					applicationId: "app-1",
					dockerImage: "nginx:latest",
					username: "u",
					password: candidate,
					registryUrl: "ghcr.io",
				}).success,
			).toBe(false);
			expect(
				apiUpdateApplication.safeParse({
					applicationId: "app-1",
					password: candidate,
				}).success,
			).toBe(false);

			// Security schemas
			expect(
				apiCreateSecurity.safeParse({
					applicationId: "app-1",
					username: "alice",
					password: candidate,
				}).success,
			).toBe(false);
			expect(
				apiUpdateSecurity.safeParse({
					securityId: "sec-1",
					username: "alice",
					password: candidate,
				}).success,
			).toBe(false);
		}

		// Valid plaintext, REDACTED_SECRET_VALUE, empty/null/undefined where allowed
		expect(
			apiUpdateRegistry.safeParse({
				registryId: "reg-1",
				password: REDACTED_SECRET_VALUE,
			}).success,
		).toBe(true);
		expect(
			apiUpdateCertificate.safeParse({
				certificateId: "cert-1",
				privateKey: REDACTED_SECRET_VALUE,
			}).success,
		).toBe(true);
		expect(
			apiCreateAi.safeParse({
				name: "Ollama",
				apiUrl: "http://localhost:11434",
				apiKey: "",
				model: "llama3",
				isEnabled: true,
			}).success,
		).toBe(true);
		expect(
			apiUpdateAi.safeParse({
				aiId: "ai-1",
				apiKey: REDACTED_SECRET_VALUE,
			}).success,
		).toBe(true);
		expect(
			apiSaveDockerProvider.safeParse({
				applicationId: "app-1",
				dockerImage: "nginx:latest",
				username: null,
				password: null,
				registryUrl: null,
			}).success,
		).toBe(true);
		expect(
			apiSaveDockerProvider.safeParse({
				applicationId: "app-1",
				dockerImage: "nginx:latest",
				username: "u",
				password: "",
				registryUrl: "",
			}).success,
		).toBe(true);
		expect(
			apiSaveDockerProvider.safeParse({
				applicationId: "app-1",
				dockerImage: "nginx:latest",
				username: "u",
				password: REDACTED_SECRET_VALUE,
				registryUrl: "ghcr.io",
			}).success,
		).toBe(true);
		// apiCreateSecurity and apiUpdateSecurity reject whitespace-only passwords
		for (const blank of ["", "   ", "\t\n"]) {
			expect(
				apiCreateSecurity.safeParse({
					applicationId: "app-1",
					username: "alice",
					password: blank,
				}).success,
			).toBe(false);
			expect(
				apiUpdateSecurity.safeParse({
					securityId: "sec-1",
					username: "alice",
					password: blank,
				}).success,
			).toBe(false);
		}
		expect(
			apiCreateSecurity.safeParse({
				applicationId: "app-1",
				username: "alice",
				password: " my pass ",
			}).success,
		).toBe(true);

		// Allow apiUpdateSecurity to accept the placeholder so the edit form can
		// submit a username-only change back to updateSecurityById, which keeps
		// the stored password; createSecurity refuses it at the service layer.
		expect(
			apiUpdateSecurity.safeParse({
				securityId: "sec-1",
				username: "alice",
				password: REDACTED_SECRET_VALUE,
			}).success,
		).toBe(true);
	});

	it("encryptStoredServiceSecrets encrypts plaintext rows across all 5 tables with CAS predicate, skips empty/null/encrypted, and is idempotent", async () => {
		const registryPasswordCol = getTableColumns(registry)
			.password as unknown as {
			mapToDriverValue: (v: string) => string;
		};
		const alreadyEncrypted =
			registryPasswordCol.mapToDriverValue("already-encrypted");

		mocks.tableRows.set("registry", [
			{ registryId: "r-plain", password: "legacy-reg-password" },
			{ registryId: "r-empty", password: "" },
			{ registryId: "r-enc", password: alreadyEncrypted },
		]);
		mocks.tableRows.set("certificate", [
			{ certificateId: "c-plain", privateKey: "legacy-priv-key" },
			{ certificateId: "c-enc", privateKey: alreadyEncrypted },
		]);
		mocks.tableRows.set("ai", [
			{ aiId: "a-plain", apiKey: "sk-legacy-ai-key" },
			{ aiId: "a-empty", apiKey: "" },
		]);
		mocks.tableRows.set("application", [
			{ applicationId: "app-plain", password: "legacy-app-password" },
			{ applicationId: "app-null", password: null },
			{ applicationId: "app-empty", password: "" },
		]);
		mocks.tableRows.set("security", [
			{ securityId: "s-plain", password: "legacy-basic-auth-password" },
		]);

		await expect(encryptStoredServiceSecrets()).resolves.toBe(5);

		expect(mocks.updateCalls).toHaveLength(5);
		for (const call of mocks.updateCalls) {
			// Verify compare-and-swap WHERE compares both ID and previous raw value.
			expect(call.whereParams).toHaveLength(2);
			expect(call.whereSql).toContain("= $1");
			expect(call.whereSql).toContain("= $2");
		}

		expect(isEncrypted(mocks.tableRows.get("registry")![0]!.password!)).toBe(
			true,
		);
		expect(mocks.tableRows.get("registry")![1]!.password).toBe("");
		expect(mocks.tableRows.get("registry")![2]!.password).toBe(
			alreadyEncrypted,
		);
		expect(
			isEncrypted(mocks.tableRows.get("certificate")![0]!.privateKey!),
		).toBe(true);
		expect(isEncrypted(mocks.tableRows.get("ai")![0]!.apiKey!)).toBe(true);
		expect(mocks.tableRows.get("ai")![1]!.apiKey).toBe("");
		expect(isEncrypted(mocks.tableRows.get("application")![0]!.password!)).toBe(
			true,
		);
		expect(mocks.tableRows.get("application")![1]!.password).toBeNull();
		expect(mocks.tableRows.get("application")![2]!.password).toBe("");
		expect(isEncrypted(mocks.tableRows.get("security")![0]!.password!)).toBe(
			true,
		);

		// Second run must be a no-op.
		mocks.updateCalls = [];
		await expect(encryptStoredServiceSecrets()).resolves.toBe(0);
		expect(mocks.updateCalls).toEqual([]);

		// Concurrent update simulated: CAS returns 0 rows, so count is 0.
		mocks.tableRows.set("security", [
			{ securityId: "s-race", password: "stale-password" },
		]);
		mocks.simulateConcurrentChange = true;
		await expect(encryptStoredServiceSecrets()).resolves.toBe(0);
	});

	it("fails closed with PRECONDITION_FAILED on unreadable registry, application, certificate, AI, and security secrets", async () => {
		// Registry password
		await expectRejectsPreconditionFailed(
			dockerLogin("ghcr.io", "deploy", UNREADABLE_CIPHERTEXT),
		);
		mocks.findRegistryFirst.mockResolvedValue({
			registryId: "reg-1",
			registryName: "reg",
			registryUrl: "ghcr.io",
			username: "deploy",
			password: UNREADABLE_CIPHERTEXT,
			registryType: "cloud",
			imagePrefix: null,
			organizationId: "org-1",
			createdAt: "2026-01-01T00:00:00.000Z",
		});
		await expectRejectsPreconditionFailed(loginRegistryById("reg-1"));
		await expectRejectsPreconditionFailed(
			getAuthConfig({
				...baseApp,
				sourceType: "git",
				registry: { registryId: "reg-1" },
			} as never),
		);

		// Application registry password
		await expectRejectsPreconditionFailed(
			loginDockerSourceRegistry({
				...baseApp,
				password: UNREADABLE_CIPHERTEXT,
			}),
		);
		await expectRejectsPreconditionFailed(
			getAuthConfig({
				...baseApp,
				password: UNREADABLE_CIPHERTEXT,
			} as never),
		);

		// Certificate private key (local and remote)
		mocks.insertReturning.mockImplementation((values) => [
			{
				...values,
				certificateId: "cert-1",
				certificatePath: "certificate-abc123",
				privateKey: UNREADABLE_CIPHERTEXT,
			},
		]);
		await expectRejectsPreconditionFailed(
			createCertificate(
				{
					name: "cert",
					certificateData: "CERT",
					privateKey: "plain",
					organizationId: "org-1",
					serverId: null,
				},
				"org-1",
			),
		);
		expect(mocks.writeFileSync).not.toHaveBeenCalled();

		// AI API key
		mocks.findAiFirst.mockResolvedValue({
			aiId: "ai-1",
			name: "OpenAI",
			apiUrl: "https://api.openai.com/v1",
			apiKey: UNREADABLE_CIPHERTEXT,
			model: "gpt-4o",
			isEnabled: true,
			organizationId: "org-1",
			createdAt: "2026-01-01T00:00:00.000Z",
		});
		await expectRejectsPreconditionFailed(
			resolveAiApiKey({
				apiKey: REDACTED_SECRET_VALUE,
				apiUrl: "https://api.openai.com/v1",
				aiId: "ai-1",
				organizationId: "org-1",
				authorize: async () => true,
			}),
		);
		await expectRejectsPreconditionFailed(
			selectAIProvider({
				apiUrl: "https://api.openai.com/v1",
				apiKey: UNREADABLE_CIPHERTEXT,
			}),
		);
		expect(() =>
			getProviderHeaders("https://api.openai.com/v1", UNREADABLE_CIPHERTEXT),
		).toThrowError(TRPCError);

		// Security basic-auth password
		await expectRejectsPreconditionFailed(
			createSecurityMiddleware(
				baseApp as never,
				{
					securityId: "sec-1",
					username: "alice",
					password: UNREADABLE_CIPHERTEXT,
					applicationId: "app-1",
					createdAt: "2026-01-01T00:00:00.000Z",
				} as never,
			),
		);
		mocks.findApplicationFirst.mockResolvedValue(baseApp);
		mocks.insertReturning.mockImplementation(() => [
			{
				securityId: "sec-1",
				username: "alice",
				password: UNREADABLE_CIPHERTEXT,
				applicationId: "app-1",
				createdAt: "2026-01-01T00:00:00.000Z",
			},
		]);
		await expectRejectsPreconditionFailed(
			createSecurity({
				applicationId: "app-1",
				username: "alice",
				password: "plain",
			}),
		);

		expect(mocks.execFileAsync).not.toHaveBeenCalled();
		expect(mocks.execAsyncRemote).not.toHaveBeenCalled();
		expect(mocks.writeMiddleware).not.toHaveBeenCalled();
	});

	it("keeps delete, replace, and known-secrets working safely on unreadable ciphertext", async () => {
		// Certificate delete ignores privateKey
		mocks.findCertificateFirst.mockResolvedValue({
			certificateId: "cert-1",
			name: "cert",
			certificateData: "CERT",
			privateKey: UNREADABLE_CIPHERTEXT,
			certificatePath: "certificate-abc123",
			organizationId: "org-1",
			serverId: null,
		});
		mocks.deleteReturning.mockResolvedValue([{ certificateId: "cert-1" }]);
		await expect(removeCertificateById("cert-1")).resolves.toBeDefined();
		expect(mocks.removeDirectoryIfExistsContent).toHaveBeenCalled();

		// Registry delete ignores password
		mocks.deleteReturning.mockResolvedValue([
			{
				registryId: "reg-1",
				registryUrl: "ghcr.io",
				password: UNREADABLE_CIPHERTEXT,
			},
		]);
		await expect(removeRegistry("reg-1")).resolves.toMatchObject({
			password: REDACTED_SECRET_VALUE,
		});

		// Registry update replacing password with new plaintext succeeds
		mocks.tableRows.set("registry", [
			{
				registryId: "reg-1",
				registryUrl: "ghcr.io",
				username: "deploy",
				registryType: "cloud",
				password: UNREADABLE_CIPHERTEXT,
			},
		]);
		mocks.updateReturning.mockImplementation((values) => [
			{
				registryId: "reg-1",
				registryUrl: "ghcr.io",
				username: "deploy",
				registryType: "cloud",
				password: values.password,
			},
		]);
		await expect(
			updateRegistry("reg-1", { password: "new-plain-password" }),
		).resolves.toBeDefined();
		expect(mocks.execFileAsync).toHaveBeenCalledTimes(1);

		// Security remove and update (replacing password) work on unreadable ciphertext
		mocks.findApplicationFirst.mockResolvedValue(baseApp);
		mocks.deleteReturning.mockResolvedValue([
			{
				securityId: "sec-1",
				username: "alice",
				password: UNREADABLE_CIPHERTEXT,
				applicationId: "app-1",
			},
		]);
		await removeSecurityMiddleware(
			baseApp as never,
			{
				securityId: "sec-1",
				username: "alice",
				password: UNREADABLE_CIPHERTEXT,
				applicationId: "app-1",
			} as never,
		);
		expect(mocks.writeMiddleware).toHaveBeenCalledTimes(1);
		await expect(deleteSecurityById("sec-1")).resolves.toBeDefined();

		mocks.findSecurityFirst.mockResolvedValue({
			securityId: "sec-1",
			username: "alice",
			password: UNREADABLE_CIPHERTEXT,
			applicationId: "app-1",
		});
		mocks.updateReturning.mockImplementation((values) => [
			{
				securityId: "sec-1",
				username: "alice",
				password: values.password,
				applicationId: "app-1",
			},
		]);
		await expect(
			updateSecurityById("sec-1", {
				username: "alice",
				password: "new-basic-auth-password",
			}),
		).resolves.toBeUndefined();

		// known-secrets skips unreadable ciphertext values
		mocks.tableRows.set("application", [
			{ password: UNREADABLE_CIPHERTEXT, env: null },
		]);
		mocks.tableRows.set("registry", [
			{ password: UNREADABLE_CIPHERTEXT },
			{ password: "PlainRegistryPass123!" },
		]);
		const matcher = await getKnownSecretMatcher();
		expect(matcher.size).toBe(1);
	});

	it("handles redacted placeholder and unreadable stored passwords safely in security create/update", async () => {
		mocks.findApplicationFirst.mockResolvedValue(baseApp);

		// createSecurity refuses the placeholder before inserting or touching middleware
		await expect(
			createSecurity({
				applicationId: "app-1",
				username: "alice",
				password: REDACTED_SECRET_VALUE,
			}),
		).rejects.toMatchObject({ code: "BAD_REQUEST" });
		expect(mocks.insertReturning).not.toHaveBeenCalled();
		expect(mocks.writeMiddleware).not.toHaveBeenCalled();

		// username-only edit with placeholder keeps stored password in row and middleware
		mocks.loadOrCreateMiddlewares.mockResolvedValueOnce({
			http: {
				middlewares: {
					"auth-demo-app": {
						basicAuth: {
							removeHeader: true,
							users: ["alice:$2b$10$existinghash"],
						},
					},
				},
			},
		});
		mocks.tableRows.set("security", [
			{
				securityId: "sec-1",
				username: "alice",
				password: "stored-real-password",
				applicationId: "app-1",
			},
		]);
		mocks.findSecurityFirst.mockResolvedValue({
			securityId: "sec-1",
			username: "alice",
			password: "stored-real-password",
			applicationId: "app-1",
		});
		mocks.updateReturning.mockImplementation((values) => [
			{
				securityId: "sec-1",
				username: (values.username as string) ?? "alice",
				password: "stored-real-password",
				applicationId: "app-1",
			},
		]);

		await expect(
			updateSecurityById("sec-1", {
				securityId: "sec-1",
				username: "bob",
				password: REDACTED_SECRET_VALUE,
			}),
		).resolves.toBeUndefined();
		expect(mocks.updateCalls).toHaveLength(1);
		expect(mocks.updateCalls[0]?.values).toEqual({ username: "bob" });
		expect(mocks.updateCalls[0]?.values).not.toHaveProperty("password");
		expect(mocks.writeMiddleware).toHaveBeenCalledTimes(1);
		expect(mocks.writeAppTraefikConfig).not.toHaveBeenCalled();
		const writtenConfig = mocks.writeMiddleware.mock.calls[0]?.[0] as {
			http: { middlewares: Record<string, { basicAuth: { users: string[] } }> };
		};
		const createdEntry =
			writtenConfig.http.middlewares["auth-demo-app"]?.basicAuth.users[0] ?? "";
		expect(createdEntry).toMatch(/^bob:\$2[aby]\$/);
		const bcrypt = await import("bcrypt");
		const hash = createdEntry.slice("bob:".length);
		await expect(bcrypt.compare("stored-real-password", hash)).resolves.toBe(
			true,
		);
		await expect(bcrypt.compare(REDACTED_SECRET_VALUE, hash)).resolves.toBe(
			false,
		);

		// No-op update leaving no defined fields does not fail with "No values to set"
		vi.clearAllMocks();
		mocks.updateCalls = [];
		mocks.findApplicationFirst.mockResolvedValue(baseApp);
		mocks.findSecurityFirst.mockResolvedValue({
			securityId: "sec-1",
			username: "alice",
			password: "stored-real-password",
			applicationId: "app-1",
		});
		await expect(
			updateSecurityById("sec-1", {
				securityId: "sec-1",
				password: REDACTED_SECRET_VALUE,
			}),
		).resolves.toBeUndefined();
		await expect(updateSecurityById("sec-1", {})).resolves.toBeUndefined();
		expect(mocks.updateCalls).toEqual([]);
		expect(mocks.loadExistingMiddlewares).not.toHaveBeenCalled();

		// Unreadable stored password with placeholder or missing password fails closed BEFORE removeSecurityMiddleware
		vi.clearAllMocks();
		mocks.updateCalls = [];
		mocks.findApplicationFirst.mockResolvedValue(baseApp);
		mocks.findSecurityFirst.mockResolvedValue({
			securityId: "sec-1",
			username: "alice",
			password: UNREADABLE_CIPHERTEXT,
			applicationId: "app-1",
		});
		await expectRejectsPreconditionFailed(
			updateSecurityById("sec-1", {
				username: "bob",
				password: REDACTED_SECRET_VALUE,
			}),
		);
		await expectRejectsPreconditionFailed(
			updateSecurityById("sec-1", {
				username: "bob",
			}),
		);
		await expectRejectsPreconditionFailed(
			updateSecurityById("sec-1", {
				password: REDACTED_SECRET_VALUE,
			}),
		);
		expect(mocks.loadExistingMiddlewares).not.toHaveBeenCalled();
		expect(mocks.writeMiddleware).not.toHaveBeenCalled();
		expect(mocks.updateCalls).toEqual([]);

		// Incoming unreadable ciphertext is rejected before DB update or Traefik writes
		vi.clearAllMocks();
		mocks.updateCalls = [];
		mocks.findApplicationFirst.mockResolvedValue(baseApp);
		mocks.findSecurityFirst.mockResolvedValue({
			securityId: "sec-1",
			username: "alice",
			password: "stored-real-password",
			applicationId: "app-1",
		});
		await expectRejectsPreconditionFailed(
			updateSecurityById("sec-1", {
				username: "bob",
				password: UNREADABLE_CIPHERTEXT,
			}),
		);
		expect(mocks.updateCalls).toEqual([]);
		expect(mocks.loadExistingMiddlewares).not.toHaveBeenCalled();
		expect(mocks.writeMiddleware).not.toHaveBeenCalled();
	});

	it("checks updateCertificate and updateRegistry secrets before writing rows or files", async () => {
		// updateCertificate with unreadable stored privateKey and new certificateData fails before db.update or file writes
		mocks.findCertificateFirst.mockResolvedValue({
			certificateId: "cert-1",
			name: "cert",
			certificateData: "OLD_CERT",
			privateKey: UNREADABLE_CIPHERTEXT,
			certificatePath: "certificate-abc123",
			organizationId: "org-1",
			serverId: null,
		});
		await expectRejectsPreconditionFailed(
			updateCertificate("cert-1", { certificateData: "NEW_CERT" }),
		);
		expect(mocks.updateCalls).toEqual([]);
		expect(mocks.writeFileSync).not.toHaveBeenCalled();
		expect(mocks.renameSync).not.toHaveBeenCalled();
		expect(mocks.execAsyncRemote).not.toHaveBeenCalled();

		// Renaming a certificate with an unreadable privateKey still works
		mocks.updateReturning.mockImplementation((values) => [
			{
				certificateId: "cert-1",
				name: values.name,
				certificateData: "OLD_CERT",
				privateKey: UNREADABLE_CIPHERTEXT,
				certificatePath: "certificate-abc123",
				organizationId: "org-1",
				serverId: null,
			},
		]);
		await expect(
			updateCertificate("cert-1", { name: "renamed-cert" }),
		).resolves.toMatchObject({ name: "renamed-cert" });
		expect(mocks.updateCalls).toHaveLength(1);
		expect(mocks.writeFileSync).not.toHaveBeenCalled();

		// Replacing an unreadable privateKey with a new plaintext key succeeds and writes files
		mocks.updateCalls = [];
		mocks.updateReturning.mockImplementation((values) => [
			{
				certificateId: "cert-1",
				name: "cert",
				certificateData: "OLD_CERT",
				privateKey: values.privateKey,
				certificatePath: "certificate-abc123",
				organizationId: "org-1",
				serverId: null,
			},
		]);
		await expect(
			updateCertificate("cert-1", { privateKey: "NEW_PLAIN_KEY" }),
		).resolves.toBeDefined();
		expect(mocks.updateCalls).toHaveLength(1);
		expect(mocks.renameSync).toHaveBeenCalledTimes(1);

		// updateCertificate treats both REDACTED_SECRET_VALUE and [REDACTED] as "keep stored key"
		for (const placeholder of [REDACTED_SECRET_VALUE, "[REDACTED]"]) {
			mocks.updateCalls = [];
			mocks.writeFileSync.mockClear();
			mocks.renameSync.mockClear();
			mocks.findCertificateFirst.mockResolvedValue({
				certificateId: "cert-1",
				name: "cert",
				certificateData: "OLD_CERT",
				privateKey: "STORED_REAL_KEY",
				certificatePath: "certificate-abc123",
				organizationId: "org-1",
				serverId: null,
			});
			mocks.updateReturning.mockImplementation((values) => [
				{
					certificateId: "cert-1",
					name: "cert",
					certificateData: values.certificateData ?? "OLD_CERT",
					privateKey: values.privateKey ?? "STORED_REAL_KEY",
					certificatePath: "certificate-abc123",
					organizationId: "org-1",
					serverId: null,
				},
			]);

			// Placeholder with certificateData keeps stored key out of update set and files
			await expect(
				updateCertificate("cert-1", {
					certificateData: "NEW_CERT",
					privateKey: placeholder,
				}),
			).resolves.toBeDefined();
			expect(mocks.updateCalls).toHaveLength(1);
			expect(mocks.updateCalls[0]?.values).toEqual({
				certificateData: "NEW_CERT",
			});
			expect(mocks.updateCalls[0]?.values).not.toHaveProperty("privateKey");
			expect(mocks.writeFileSync).toHaveBeenCalledWith(42, "STORED_REAL_KEY");
			expect(mocks.renameSync).toHaveBeenCalledWith(
				expect.stringContaining(".privkey.key.tmp."),
				`${CERTIFICATES_PATH}/certificate-abc123/privkey.key`,
			);

			// Placeholder alone is a no-op
			mocks.updateCalls = [];
			mocks.writeFileSync.mockClear();
			mocks.renameSync.mockClear();
			await expect(
				updateCertificate("cert-1", { privateKey: placeholder }),
			).resolves.toMatchObject({ privateKey: "STORED_REAL_KEY" });
			expect(mocks.updateCalls).toEqual([]);
			expect(mocks.writeFileSync).not.toHaveBeenCalled();
			expect(mocks.renameSync).not.toHaveBeenCalled();

			// Placeholder with certificateData on unreadable stored key fails closed before db.update
			mocks.updateCalls = [];
			mocks.findCertificateFirst.mockResolvedValue({
				certificateId: "cert-1",
				name: "cert",
				certificateData: "OLD_CERT",
				privateKey: UNREADABLE_CIPHERTEXT,
				certificatePath: "certificate-abc123",
				organizationId: "org-1",
				serverId: null,
			});
			await expectRejectsPreconditionFailed(
				updateCertificate("cert-1", {
					certificateData: "NEW_CERT",
					privateKey: placeholder,
				}),
			);
			expect(mocks.updateCalls).toEqual([]);
		}

		// updateRegistry keeping an unreadable stored password fails BEFORE db.update or docker login
		mocks.updateCalls = [];
		mocks.findRegistryFirst.mockResolvedValue({
			registryId: "reg-1",
			registryName: "reg",
			registryUrl: "ghcr.io",
			username: "deploy",
			password: UNREADABLE_CIPHERTEXT,
			registryType: "cloud",
			imagePrefix: null,
			organizationId: "org-1",
			createdAt: "2026-01-01T00:00:00.000Z",
		});
		await expectRejectsPreconditionFailed(
			updateRegistry("reg-1", { registryName: "renamed" }),
		);
		await expectRejectsPreconditionFailed(
			updateRegistry("reg-1", {
				registryName: "renamed",
				password: REDACTED_SECRET_VALUE,
			}),
		);
		expect(mocks.updateCalls).toEqual([]);
		expect(mocks.execFileAsync).not.toHaveBeenCalled();
		expect(mocks.execAsyncRemote).not.toHaveBeenCalled();
	});
});
