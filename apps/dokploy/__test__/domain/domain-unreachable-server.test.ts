import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { ApplicationNested, Domain } from "@dokploy/server";
import { ExecError } from "@dokploy/server/utils/process/ExecError";
import { createPathMiddlewares } from "@dokploy/server/utils/traefik/middleware";
import { TRPCError } from "@trpc/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { parse, stringify } from "yaml";

const remoteFiles = vi.hoisted(() => new Map<string, string>());
const callOrder = vi.hoisted(() => [] as string[]);

const mocks = vi.hoisted(() => ({
	execAsyncRemote: vi.fn(),
	writeFileRemote: vi.fn(),
	dbInsert: vi.fn(),
	dbDelete: vi.fn(),
	dbUpdate: vi.fn(),
	dbTransaction: vi.fn(),
	domainFindFirst: vi.fn(),
	previewFindFirst: vi.fn(),
	findApplicationById: vi.fn(),
	findPreviewDeploymentById: vi.fn(),
	checkServiceAccess: vi.fn(),
	getDomainRestriction: vi.fn(),
	assertDomainAllowed: vi.fn(),
	findDomainCertificateConflicts: vi.fn(),
	audit: vi.fn(),
}));

vi.mock("@/server/api/utils/audit-denied", () => ({
	auditDeniedProcedure: vi.fn(),
}));

vi.mock("@dokploy/server/utils/process/execAsync", async (importOriginal) => {
	const actual =
		await importOriginal<
			typeof import("@dokploy/server/utils/process/execAsync")
		>();
	return {
		...actual,
		execAsyncRemote: mocks.execAsyncRemote,
		writeFileRemote: mocks.writeFileRemote,
	};
});

vi.mock("@dokploy/server/services/cloud-server", () => ({
	isNotCloudServer: vi.fn(),
}));

vi.mock("@dokploy/server/db", async (importOriginal) => {
	const actual = await importOriginal<typeof import("@dokploy/server/db")>();
	return {
		...actual,
		db: {
			...actual.db,
			transaction: mocks.dbTransaction,
			insert: mocks.dbInsert,
			delete: mocks.dbDelete,
			update: mocks.dbUpdate,
			query: {
				...actual.db.query,
				domains: {
					findFirst: mocks.domainFindFirst,
				},
				previewDeployments: {
					findFirst: mocks.previewFindFirst,
				},
				forwardAuthSettings: {
					findFirst: vi.fn(async () => ({
						authDomain: "auth.example.com",
						https: true,
					})),
				},
			},
		},
	};
});

vi.mock("@dokploy/server/services/application", async (importOriginal) => ({
	...(await importOriginal<
		typeof import("@dokploy/server/services/application")
	>()),
	findApplicationById: mocks.findApplicationById,
}));

vi.mock(
	"@dokploy/server/services/preview-deployment",
	async (importOriginal) => ({
		...(await importOriginal<
			typeof import("@dokploy/server/services/preview-deployment")
		>()),
		findPreviewDeploymentById: mocks.findPreviewDeploymentById,
	}),
);

vi.mock("@dokploy/server/services/certificate-conflicts", () => ({
	findDomainCertificateConflicts: mocks.findDomainCertificateConflicts,
}));

vi.mock("@dokploy/server/services/permission", () => ({
	checkServicePermissionAndAccess: mocks.checkServiceAccess,
	checkPermission: vi.fn(async () => undefined),
	getDomainRestriction: mocks.getDomainRestriction,
	assertDomainAllowed: mocks.assertDomainAllowed,
}));

vi.mock("@/server/api/utils/audit", () => ({
	audit: mocks.audit,
}));

const { applyDomainPatch, createDomain, sanitizeDomainPatch } = await import(
	"@dokploy/server/services/domain"
);
const { removeSourceTraefikConfig } = await import(
	"@dokploy/server/services/transfer"
);
const { withTraefikConfigLock } = await import(
	"@dokploy/server/utils/traefik/application"
);
const { domainRouter } = await import("@/server/api/routers/domain");
const { applicationRouter } = await import("@/server/api/routers/application");

const makeDomain = (overrides: Partial<Domain> = {}): Domain => ({
	domainId: "domain-1",
	host: "app.example.com",
	https: false,
	port: 3000,
	customEntrypoint: "custom-ep",
	path: "/api",
	serviceName: null,
	domainType: "application",
	uniqueConfigKey: 7,
	createdAt: "2026-01-01T00:00:00.000Z",
	composeId: null,
	customCertResolver: "my-resolver",
	applicationId: "app-1",
	previewDeploymentId: null,
	certificateType: "none",
	internalPath: "/v2",
	stripPath: true,
	middlewares: null,
	forwardAuthEnabled: true,
	enabled: true,
	...overrides,
});

const makeApp = (
	overrides: Partial<ApplicationNested> & { domains?: Domain[] } = {},
) =>
	({
		applicationId: "app-1",
		appName: "my-app",
		name: "My App",
		serverId: "server-1",
		redirects: [],
		security: [],
		domains: [],
		ssoAllowedEmails: null,
		ssoAllowedGroups: null,
		ssoAllowedEmailDomains: null,
		...overrides,
	}) as unknown as ApplicationNested;

const caller = domainRouter.createCaller({
	user: { id: "u1", ownerId: "u1", role: "owner" },
	session: { activeOrganizationId: "org-1" },
} as never);

const appCaller = applicationRouter.createCaller({
	user: { id: "u1", ownerId: "u1", role: "owner" },
	session: { activeOrganizationId: "org-1" },
} as never);

const sshDown = () =>
	new ExecError("SSH connection error: connect ETIMEDOUT", {
		command: "cat",
		serverId: "server-1",
	});

const installRemoteFsMocks = () => {
	mocks.execAsyncRemote.mockImplementation(
		async (_serverId: string, command: string) => {
			if (command.startsWith("rm -f ")) {
				const target = command.replace(/^rm -f /, "").replace(/^'|'$/g, "");
				callOrder.push(`rm:${path.basename(target)}`);
				remoteFiles.delete(target);
				return { stdout: "", stderr: "" };
			}
			const file = command.match(/cat '?([^';\s]+)/)?.[1];
			callOrder.push(`read:${file ? path.basename(file) : "unknown"}`);
			return { stdout: (file && remoteFiles.get(file)) || "", stderr: "" };
		},
	);
	mocks.writeFileRemote.mockImplementation(
		async (_serverId: string, filePath: string, content: string) => {
			callOrder.push(`write:${path.basename(filePath)}`);
			remoteFiles.set(filePath, content);
		},
	);
};

describe("domain patch helpers", () => {
	it("sanitizeDomainPatch drops undefined, immutable fields and relations, keeps null, and trims host", () => {
		const input = {
			domainId: "hacked-id",
			uniqueConfigKey: 999,
			createdAt: "1999-01-01",
			applicationId: "other-app",
			composeId: "other-compose",
			previewDeploymentId: "other-preview",
			application: { applicationId: "app-1", appName: "my-app", name: "App" },
			host: "  new.example.com  ",
			path: undefined,
			customEntrypoint: null,
			customCertResolver: null,
			https: true,
			stripPath: false,
		} as unknown as Partial<Domain>;

		const sanitized = sanitizeDomainPatch(input);
		expect(sanitized).toEqual({
			host: "new.example.com",
			customEntrypoint: null,
			customCertResolver: null,
			https: true,
			stripPath: false,
		});
		expect("path" in sanitized).toBe(false);
		expect("domainId" in sanitized).toBe(false);
		expect("uniqueConfigKey" in sanitized).toBe(false);
		expect("applicationId" in sanitized).toBe(false);
		expect("application" in sanitized).toBe(false);
	});

	it("applyDomainPatch overlays only sanitized fields onto the current domain", () => {
		const current = makeDomain();
		const patched = applyDomainPatch(current, {
			domainId: "ignored",
			uniqueConfigKey: 42,
			host: "  updated.example.com ",
			customEntrypoint: null,
			path: undefined,
		});

		expect(patched.domainId).toBe(current.domainId);
		expect(patched.uniqueConfigKey).toBe(current.uniqueConfigKey);
		expect(patched.host).toBe("updated.example.com");
		expect(patched.customEntrypoint).toBeNull();
		expect(patched.path).toBe("/api");
		expect(patched.forwardAuthEnabled).toBe(true);
	});
});

describe("domain mutations with unreachable servers and lock ordering", () => {
	let currentRow: Domain;
	let insertedRows: Domain[];
	let deletedIds: string[];
	let lastUpdateSet: Record<string, unknown> | null;
	let cwd: string;

	beforeEach(() => {
		vi.clearAllMocks();
		remoteFiles.clear();
		callOrder.length = 0;
		cwd = fs.mkdtempSync(path.join(os.tmpdir(), "dokploy-domain-test-"));
		fs.mkdirSync(path.join(cwd, ".docker/traefik/dynamic"), {
			recursive: true,
		});
		vi.spyOn(process, "cwd").mockReturnValue(cwd);

		currentRow = makeDomain();
		insertedRows = [];
		deletedIds = [];
		lastUpdateSet = null;

		mocks.dbTransaction.mockImplementation(() => {
			throw new Error("db.transaction must not be held across SSH");
		});
		mocks.dbInsert.mockImplementation(() => ({
			values: (vals: Partial<Domain>) => ({
				returning: async () => {
					callOrder.push("db:insert");
					const row = makeDomain({
						...vals,
						domainId: "created-domain-1",
						uniqueConfigKey: 11,
					});
					insertedRows.push(row);
					return [row];
				},
			}),
		}));
		mocks.dbDelete.mockImplementation(() => ({
			where: () => {
				callOrder.push("db:delete");
				deletedIds.push("deleted");
				const promise = Promise.resolve([currentRow]);
				return Object.assign(promise, {
					returning: async () => [currentRow],
				});
			},
		}));
		mocks.dbUpdate.mockImplementation(() => ({
			set: (values: Record<string, unknown>) => {
				lastUpdateSet = values;
				return {
					where: () => ({
						returning: async () => {
							callOrder.push("db:update");
							currentRow = { ...currentRow, ...values };
							return [currentRow];
						},
					}),
				};
			},
		}));
		mocks.domainFindFirst.mockImplementation(async () => ({
			...currentRow,
			application: {
				applicationId: "app-1",
				appName: "my-app",
				name: "My App",
			},
		}));
		mocks.findApplicationById.mockResolvedValue(makeApp());
		mocks.findPreviewDeploymentById.mockResolvedValue({
			previewDeploymentId: "prev-1",
			applicationId: "app-1",
			appName: "preview-my-app-abc123",
		});
		mocks.previewFindFirst.mockResolvedValue({
			previewDeploymentId: "prev-1",
			applicationId: "app-1",
			appName: "preview-my-app-abc123",
		});
		mocks.checkServiceAccess.mockResolvedValue(undefined);
		mocks.getDomainRestriction.mockResolvedValue(null);
		mocks.assertDomainAllowed.mockReturnValue(undefined);
		mocks.findDomainCertificateConflicts.mockResolvedValue([]);
		mocks.audit.mockResolvedValue(undefined);
		installRemoteFsMocks();
	});

	afterEach(() => {
		vi.restoreAllMocks();
		fs.rmSync(cwd, { recursive: true, force: true });
	});

	it("domain.create on unreachable server uses no transaction, rolls back the row, and returns PRECONDITION_FAILED", async () => {
		mocks.execAsyncRemote.mockRejectedValue(sshDown());

		await expect(
			caller.create({
				host: "new.example.com",
				applicationId: "app-1",
				domainType: "application",
				customCertResolver: "",
			} as never),
		).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });

		expect(mocks.dbTransaction).not.toHaveBeenCalled();
		expect(insertedRows).toHaveLength(1);
		expect(deletedIds).toHaveLength(1);
		expect(mocks.audit).not.toHaveBeenCalled();
	});

	it("domain.create with previewDeploymentId writes the route to the preview file and rolls back the row on failure", async () => {
		const created = await caller.create({
			host: "pr-42.example.com",
			previewDeploymentId: "prev-1",
			domainType: "preview",
			customCertResolver: "",
		} as never);

		expect(created.host).toBe("pr-42.example.com");
		expect(
			remoteFiles.get("/etc/dokploy/traefik/dynamic/preview-my-app-abc123.yml"),
		).toContain("Host(`pr-42.example.com`)");
		expect(remoteFiles.has("/etc/dokploy/traefik/dynamic/my-app.yml")).toBe(
			false,
		);
		expect(deletedIds).toHaveLength(0);
		expect(mocks.audit).toHaveBeenCalledTimes(1);

		// On route write failure, the inserted preview domain row is removed.
		insertedRows.length = 0;
		deletedIds.length = 0;
		mocks.audit.mockClear();
		mocks.writeFileRemote.mockRejectedValueOnce(sshDown());

		await expect(
			caller.create({
				host: "pr-43.example.com",
				previewDeploymentId: "prev-1",
				domainType: "preview",
				customCertResolver: "",
			} as never),
		).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });

		expect(mocks.dbTransaction).not.toHaveBeenCalled();
		expect(insertedRows).toHaveLength(1);
		expect(deletedIds).toHaveLength(1);
		expect(mocks.audit).not.toHaveBeenCalled();
	});

	it("domain.update and toggleEnable re-check role domain restriction on the fresh row inside the lock", async () => {
		const restriction = {
			allowedDomains: ["*.allowed.example.com"],
			requireHttps: true,
		};
		mocks.getDomainRestriction.mockResolvedValue(restriction);
		mocks.assertDomainAllowed.mockImplementation(
			(_restriction: unknown, domain: { host: string; https?: boolean }) => {
				if (!domain.host.endsWith(".allowed.example.com")) {
					throw new TRPCError({
						code: "FORBIDDEN",
						message: "Host is not allowed for your role",
					});
				}
			},
		);

		// 1. domain.update: outside the lock the domain is already enabled, so
		// keeping host unchanged and enabled: true passes the pre-lock check.
		// While waiting for the lock, the row is disabled, making this update
		// re-enable a disallowed host.
		currentRow = makeDomain({
			host: "legacy.other.com",
			https: true,
			enabled: true,
		});
		let releaseUpdateLock!: () => void;
		const updateLockHeld = new Promise<void>((resolve) => {
			releaseUpdateLock = resolve;
		});
		const updateHolder = withTraefikConfigLock(
			"my-app",
			"server-1",
			() => updateLockHeld,
		);

		const updatePromise = caller.update({
			domainId: "domain-1",
			host: "legacy.other.com",
			https: true,
			enabled: true,
		} as never);

		await vi.waitFor(() =>
			expect(mocks.domainFindFirst).toHaveBeenCalledTimes(1),
		);
		currentRow = makeDomain({
			host: "legacy.other.com",
			https: true,
			enabled: false,
		});
		releaseUpdateLock();
		await updateHolder;

		await expect(updatePromise).rejects.toMatchObject({ code: "FORBIDDEN" });
		expect(mocks.writeFileRemote).not.toHaveBeenCalled();
		expect(mocks.dbUpdate).not.toHaveBeenCalled();
		expect(mocks.audit).not.toHaveBeenCalled();

		// 2. domain.toggleEnable: outside the lock the domain is enabled, so it
		// looks like a disable (allowed). While waiting for the lock, another
		// request disables it, turning this toggle into an enable of a forbidden host.
		mocks.domainFindFirst.mockClear();
		mocks.assertDomainAllowed.mockClear();
		currentRow = makeDomain({
			host: "legacy.other.com",
			https: true,
			enabled: true,
		});
		let releaseToggleLock!: () => void;
		const toggleLockHeld = new Promise<void>((resolve) => {
			releaseToggleLock = resolve;
		});
		const toggleHolder = withTraefikConfigLock(
			"my-app",
			"server-1",
			() => toggleLockHeld,
		);

		const togglePromise = caller.toggleEnable({ domainId: "domain-1" });

		await vi.waitFor(() =>
			expect(mocks.domainFindFirst).toHaveBeenCalledTimes(1),
		);
		currentRow = makeDomain({
			host: "legacy.other.com",
			https: true,
			enabled: false,
		});
		releaseToggleLock();
		await toggleHolder;

		await expect(togglePromise).rejects.toMatchObject({ code: "FORBIDDEN" });
		expect(mocks.assertDomainAllowed).toHaveBeenCalledWith(
			restriction,
			expect.objectContaining({ host: "legacy.other.com", enabled: false }),
		);
		expect(mocks.writeFileRemote).not.toHaveBeenCalled();
		expect(mocks.dbUpdate).not.toHaveBeenCalled();
		expect(mocks.audit).not.toHaveBeenCalled();
	});

	it("createDomain for compose skips lock and SSH", async () => {
		mocks.execAsyncRemote.mockRejectedValue(new Error("SSH must not run"));

		const created = await createDomain({
			host: "compose.example.com",
			composeId: "compose-1",
			domainType: "compose",
			serviceName: "web",
		} as never);

		expect(created.host).toBe("compose.example.com");
		expect(mocks.execAsyncRemote).not.toHaveBeenCalled();
		expect(mocks.writeFileRemote).not.toHaveBeenCalled();
		expect(mocks.dbTransaction).not.toHaveBeenCalled();
	});

	it("domain.update runs SSH before DB write, leaves DB untouched on failure, and writes only sanitized fields on success", async () => {
		mocks.execAsyncRemote.mockRejectedValueOnce(sshDown());

		await expect(
			caller.update({
				domainId: "domain-1",
				host: "changed.example.com",
				customEntrypoint: "",
			} as never),
		).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });

		expect(mocks.dbUpdate).not.toHaveBeenCalled();
		expect(mocks.audit).not.toHaveBeenCalled();

		installRemoteFsMocks();
		callOrder.length = 0;

		await caller.update({
			domainId: "domain-1",
			host: "changed.example.com",
			customEntrypoint: "",
		} as never);

		const writeIdx = callOrder.indexOf("write:my-app.yml");
		const dbUpdateIdx = callOrder.indexOf("db:update");
		expect(writeIdx).toBeGreaterThanOrEqual(0);
		expect(dbUpdateIdx).toBeGreaterThan(writeIdx);
		expect(lastUpdateSet).toEqual({
			host: "changed.example.com",
			customEntrypoint: null,
		});
		expect(mocks.audit).toHaveBeenCalledTimes(1);
	});

	it("domain.update removes orphaned stripPath/internalPath/forwardAuth middlewares strictly after writing app config", async () => {
		remoteFiles.set(
			"/etc/dokploy/traefik/dynamic/middlewares.yml",
			stringify({
				http: {
					middlewares: {
						"addprefix-my-app-7": { addPrefix: { prefix: "/v2" } },
						"stripprefix-my-app-7": { stripPrefix: { prefixes: ["/api"] } },
						"forward-auth-my-app-7": {
							forwardAuth: { address: "https://auth.example.com/oauth2/auth" },
						},
						"forward-auth-my-app-7-errors": {
							errors: { status: ["401-403"], service: "forward-auth-proxy" },
						},
						"other-app-middleware": { addPrefix: { prefix: "/keep" } },
					},
				},
			}),
		);

		// First: disable stripPath only — keep addprefix and forward-auth.
		await caller.update({
			domainId: "domain-1",
			host: "app.example.com",
			path: "/api",
			stripPath: false,
			internalPath: "/v2",
			forwardAuthEnabled: true,
		} as never);

		const appWriteIdx = callOrder.indexOf("write:my-app.yml");
		const mwCleanupIdx = callOrder.lastIndexOf("write:middlewares.yml");
		expect(appWriteIdx).toBeGreaterThanOrEqual(0);
		expect(mwCleanupIdx).toBeGreaterThan(appWriteIdx);

		let mw = parse(
			remoteFiles.get("/etc/dokploy/traefik/dynamic/middlewares.yml") ?? "",
		) as { http?: { middlewares?: Record<string, unknown> } };
		expect(mw.http?.middlewares?.["stripprefix-my-app-7"]).toBeUndefined();
		expect(mw.http?.middlewares?.["addprefix-my-app-7"]).toBeDefined();
		expect(mw.http?.middlewares?.["forward-auth-my-app-7"]).toBeDefined();
		expect(mw.http?.middlewares?.["other-app-middleware"]).toBeDefined();

		// Second: reset internalPath and disable forwardAuth — remove remaining orphans after writing app config.
		callOrder.length = 0;
		await caller.update({
			domainId: "domain-1",
			host: "app.example.com",
			path: "/api",
			stripPath: false,
			internalPath: "/",
			forwardAuthEnabled: false,
		} as never);

		expect(callOrder.lastIndexOf("write:middlewares.yml")).toBeGreaterThan(
			callOrder.indexOf("write:my-app.yml"),
		);

		mw = parse(
			remoteFiles.get("/etc/dokploy/traefik/dynamic/middlewares.yml") ?? "",
		) as { http?: { middlewares?: Record<string, unknown> } };
		expect(mw.http?.middlewares?.["addprefix-my-app-7"]).toBeUndefined();
		expect(mw.http?.middlewares?.["forward-auth-my-app-7"]).toBeUndefined();
		expect(
			mw.http?.middlewares?.["forward-auth-my-app-7-errors"],
		).toBeUndefined();
		expect(mw.http?.middlewares?.["other-app-middleware"]).toBeDefined();
	});

	it("domain.update keeps existing middlewares intact if writing app config fails", async () => {
		const initialMw = stringify({
			http: {
				middlewares: {
					"stripprefix-my-app-7": { stripPrefix: { prefixes: ["/api"] } },
				},
			},
		});
		remoteFiles.set("/etc/dokploy/traefik/dynamic/middlewares.yml", initialMw);
		mocks.writeFileRemote.mockImplementation(
			async (_serverId: string, filePath: string, content: string) => {
				if (filePath.endsWith("my-app.yml")) {
					throw sshDown();
				}
				remoteFiles.set(filePath, content);
			},
		);

		await expect(
			caller.update({
				domainId: "domain-1",
				host: "app.example.com",
				path: "/api",
				stripPath: false,
				internalPath: "/",
				forwardAuthEnabled: false,
			} as never),
		).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });

		expect(
			remoteFiles.get("/etc/dokploy/traefik/dynamic/middlewares.yml"),
		).toBe(initialMw);
		expect(mocks.dbUpdate).not.toHaveBeenCalled();
	});

	it("domain.toggleEnable fails with PRECONDITION_FAILED without mutating DB when server is unreachable", async () => {
		mocks.execAsyncRemote.mockRejectedValue(sshDown());

		await expect(
			caller.toggleEnable({ domainId: "domain-1" }),
		).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });

		expect(mocks.dbUpdate).not.toHaveBeenCalled();
		expect(mocks.audit).not.toHaveBeenCalled();
	});

	it("domain.delete for previewDeploymentId removes preview route before deleting DB row", async () => {
		currentRow = makeDomain({
			applicationId: null,
			previewDeploymentId: "prev-1",
			domainType: "preview",
			uniqueConfigKey: 9,
		});
		remoteFiles.set(
			"/etc/dokploy/traefik/dynamic/preview-my-app-abc123.yml",
			stringify({
				http: {
					routers: {
						"preview-my-app-abc123-router-9": {
							rule: "Host(`preview.example.com`)",
							service: "preview-my-app-abc123-service-9",
						},
					},
					services: {
						"preview-my-app-abc123-service-9": {
							loadBalancer: { servers: [{ url: "http://p:3000" }] },
						},
					},
				},
			}),
		);

		await caller.delete({ domainId: "domain-1" });

		expect(
			remoteFiles.has("/etc/dokploy/traefik/dynamic/preview-my-app-abc123.yml"),
		).toBe(false);
		const rmIdx = callOrder.indexOf("rm:preview-my-app-abc123.yml");
		const dbDelIdx = callOrder.indexOf("db:delete");
		expect(rmIdx).toBeGreaterThanOrEqual(0);
		expect(dbDelIdx).toBeGreaterThan(rmIdx);
		expect(mocks.audit).toHaveBeenCalledTimes(1);
	});

	it("domain.delete keeps DB row and skips audit when server is unreachable", async () => {
		mocks.execAsyncRemote.mockRejectedValue(sshDown());

		await expect(caller.delete({ domainId: "domain-1" })).rejects.toMatchObject(
			{ code: "PRECONDITION_FAILED" },
		);

		expect(mocks.dbDelete).not.toHaveBeenCalled();
		expect(mocks.audit).not.toHaveBeenCalled();
	});

	it("succeeds and keeps DB in sync with the route file when unused middleware cleanup fails on create and update", async () => {
		const consoleErrorSpy = vi
			.spyOn(console, "error")
			.mockImplementation(() => undefined);

		let routeWritten = false;
		mocks.writeFileRemote.mockImplementation(
			async (_serverId: string, filePath: string, content: string) => {
				if (filePath.endsWith("my-app.yml")) {
					routeWritten = true;
				}
				remoteFiles.set(filePath, content);
			},
		);
		mocks.execAsyncRemote.mockImplementation(
			async (_serverId: string, command: string) => {
				if (routeWritten && command.includes("middlewares.yml")) {
					throw sshDown();
				}
				const file = command.match(/cat '?([^';\s]+)/)?.[1];
				return { stdout: (file && remoteFiles.get(file)) || "", stderr: "" };
			},
		);

		// Create: route write succeeds, post-write unused middleware cleanup fails.
		const created = await caller.create({
			host: "created.example.com",
			applicationId: "app-1",
			domainType: "application",
			path: "/",
			internalPath: "/",
			stripPath: false,
			forwardAuthEnabled: false,
			customCertResolver: "",
		} as never);

		expect(created.host).toBe("created.example.com");
		expect(deletedIds).toHaveLength(0);
		expect(
			remoteFiles.get("/etc/dokploy/traefik/dynamic/my-app.yml"),
		).toContain("Host(`created.example.com`)");
		expect(mocks.audit).toHaveBeenCalledTimes(1);
		expect(consoleErrorSpy).toHaveBeenCalled();

		// Update: route write succeeds, post-write unused middleware cleanup fails.
		routeWritten = false;
		consoleErrorSpy.mockClear();
		mocks.audit.mockClear();

		await caller.update({
			domainId: "domain-1",
			host: "updated-ok.example.com",
			path: "/api",
			stripPath: false,
			internalPath: "/",
			forwardAuthEnabled: false,
		} as never);

		expect(currentRow.host).toBe("updated-ok.example.com");
		expect(
			remoteFiles.get("/etc/dokploy/traefik/dynamic/my-app.yml"),
		).toContain("Host(`updated-ok.example.com`)");
		expect(mocks.dbUpdate).toHaveBeenCalledTimes(1);
		expect(mocks.audit).toHaveBeenCalledTimes(1);
		expect(consoleErrorSpy).toHaveBeenCalled();

		consoleErrorSpy.mockRestore();
	});

	it.each([
		{
			label: "SSH error",
			setup: (mwPath: string) => {
				remoteFiles.set(mwPath, "http: {}\n");
				return true;
			},
		},
		{
			label: "broken YAML",
			setup: (mwPath: string) => {
				remoteFiles.set(mwPath, "http: [unclosed\n");
				return false;
			},
		},
		{
			label: "Go template syntax ({{)",
			setup: (mwPath: string) => {
				remoteFiles.set(
					mwPath,
					"http:\n  middlewares:\n    custom:\n      rule: {{ .Host }}\n",
				);
				return false;
			},
		},
	])(
		"domain.delete and toggleEnable succeed once the route is removed even when middlewares.yml fails ($label), using one middleware read",
		async ({ setup }) => {
			const mwPath = "/etc/dokploy/traefik/dynamic/middlewares.yml";
			const appPath = "/etc/dokploy/traefik/dynamic/my-app.yml";
			const initialRoute = stringify({
				http: {
					routers: {
						"my-app-router-7": {
							rule: "Host(`app.example.com`)",
							service: "my-app-service-7",
						},
					},
					services: {
						"my-app-service-7": {
							loadBalancer: { servers: [{ url: "http://my-app:3000" }] },
						},
					},
				},
			});
			const failSshOnMw = setup(mwPath);
			const consoleErrorSpy = vi
				.spyOn(console, "error")
				.mockImplementation(() => undefined);

			let mwReads = 0;
			mocks.execAsyncRemote.mockImplementation(
				async (_serverId: string, command: string) => {
					if (command.startsWith("rm -f ")) {
						const target = command.replace(/^rm -f /, "").replace(/^'|'$/g, "");
						remoteFiles.delete(target);
						return { stdout: "", stderr: "" };
					}
					if (command.includes("middlewares.yml")) {
						mwReads += 1;
						if (failSshOnMw) {
							throw sshDown();
						}
					}
					const file = command.match(/cat '?([^';\s]+)/)?.[1];
					return { stdout: (file && remoteFiles.get(file)) || "", stderr: "" };
				},
			);

			// 1. Disabling via toggleEnable removes the route and succeeds despite middleware failure.
			remoteFiles.set(appPath, initialRoute);
			currentRow = makeDomain({ enabled: true });
			await caller.toggleEnable({ domainId: "domain-1" });

			expect(remoteFiles.has(appPath)).toBe(false);
			expect(currentRow.enabled).toBe(false);
			expect(mwReads).toBe(1);
			expect(consoleErrorSpy).toHaveBeenCalledTimes(1);
			expect(mocks.audit).toHaveBeenCalledTimes(1);

			// 2. Deleting removes the route and succeeds despite middleware failure, with one read.
			mwReads = 0;
			consoleErrorSpy.mockClear();
			mocks.audit.mockClear();
			remoteFiles.set(appPath, initialRoute);
			currentRow = makeDomain({ enabled: true });

			await caller.delete({ domainId: "domain-1" });

			expect(remoteFiles.has(appPath)).toBe(false);
			expect(mwReads).toBe(1);
			expect(mocks.dbDelete).toHaveBeenCalledTimes(1);
			expect(mocks.audit).toHaveBeenCalledTimes(1);
			expect(consoleErrorSpy).toHaveBeenCalledTimes(1);

			consoleErrorSpy.mockRestore();
		},
	);

	it("domain.delete still rejects when writing the updated route file fails", async () => {
		const appPath = "/etc/dokploy/traefik/dynamic/my-app.yml";
		remoteFiles.set(
			appPath,
			stringify({
				http: {
					routers: {
						"my-app-router-7": {
							rule: "Host(`app.example.com`)",
							service: "my-app-service-7",
						},
						"my-app-router-8": {
							rule: "Host(`other.example.com`)",
							service: "my-app-service-8",
						},
					},
					services: {
						"my-app-service-7": {
							loadBalancer: { servers: [{ url: "http://my-app:3000" }] },
						},
						"my-app-service-8": {
							loadBalancer: { servers: [{ url: "http://my-app:3000" }] },
						},
					},
				},
			}),
		);
		mocks.writeFileRemote.mockRejectedValueOnce(sshDown());

		await expect(caller.delete({ domainId: "domain-1" })).rejects.toMatchObject(
			{ code: "PRECONDITION_FAILED" },
		);
		expect(mocks.dbDelete).not.toHaveBeenCalled();
		expect(mocks.audit).not.toHaveBeenCalled();
	});

	it("createPathMiddlewares still rejects on broken middlewares.yml without corrupting the file", async () => {
		const broken = "http: [unclosed\n";
		const mwPath = "/etc/dokploy/traefik/dynamic/middlewares.yml";
		remoteFiles.set(mwPath, broken);

		await expect(
			createPathMiddlewares(
				makeApp(),
				makeDomain({ path: "/api", stripPath: true, internalPath: "/v2" }),
			),
		).rejects.toThrow();

		expect(remoteFiles.get(mwPath)).toBe(broken);
		expect(mocks.writeFileRemote).not.toHaveBeenCalled();
	});

	it("createPathMiddlewares keeps a quoted Go template and refuses a bare one", async () => {
		const mwPath = "/etc/dokploy/traefik/dynamic/middlewares.yml";
		const add = () =>
			createPathMiddlewares(
				makeApp(),
				makeDomain({ path: "/api", stripPath: true }),
			);
		const file = (value: string) =>
			`http:\n  middlewares:\n    custom:\n      headers:\n        customRequestHeaders:\n          X-Env: ${value}\n`;

		remoteFiles.set(mwPath, file(`'{{ env "REGION" }}'`));
		await add();
		const written = remoteFiles.get(mwPath) ?? "";
		expect(written).toContain('{{ env "REGION" }}');
		expect(written).toContain("stripprefix-my-app-");

		const bare = file("{{ .Region }}");
		remoteFiles.set(mwPath, bare);
		await expect(add()).rejects.toThrow("Go template");
		expect(remoteFiles.get(mwPath)).toBe(bare);
	});

	it("compose domains skip Traefik lock and SSH on update, toggleEnable, and delete", async () => {
		currentRow = makeDomain({
			applicationId: null,
			composeId: "compose-1",
			domainType: "compose",
			serviceName: "web",
		});
		mocks.execAsyncRemote.mockRejectedValue(new Error("SSH must not run"));

		await caller.update({
			domainId: "domain-1",
			host: "compose-2.example.com",
		} as never);
		const toggled = await caller.toggleEnable({ domainId: "domain-1" });
		expect(toggled.requiresRedeploy).toBe(true);
		await caller.delete({ domainId: "domain-1" });

		expect(mocks.execAsyncRemote).not.toHaveBeenCalled();
		expect(mocks.writeFileRemote).not.toHaveBeenCalled();
	});

	it("application.updateTraefikConfig waits for withTraefikConfigLock", async () => {
		const order: string[] = [];
		let releaseLock!: () => void;
		const lockHeld = new Promise<void>((resolve) => {
			releaseLock = resolve;
		});

		const holder = withTraefikConfigLock("my-app", "server-1", async () => {
			order.push("holder:start");
			await lockHeld;
			order.push("holder:end");
		});

		const updatePromise = appCaller.updateTraefikConfig({
			applicationId: "app-1",
			traefikConfig: "http: {}\n",
		});

		await new Promise((r) => setTimeout(r, 15));
		expect(mocks.writeFileRemote).not.toHaveBeenCalled();

		releaseLock();
		await Promise.all([holder, updatePromise]);

		expect(order).toEqual(["holder:start", "holder:end"]);
		expect(mocks.writeFileRemote).toHaveBeenCalledTimes(1);
	});

	it("removeSourceTraefikConfig removes the source route file even if middlewares.yml fails", async () => {
		remoteFiles.set(
			"/etc/dokploy/traefik/dynamic/my-app.yml",
			"http:\n  routers: {}\n",
		);
		mocks.execAsyncRemote.mockImplementation(
			async (_serverId: string, command: string) => {
				if (command.includes("middlewares.yml")) {
					throw new Error("corrupt middlewares.yml");
				}
				if (command.startsWith("rm -f ")) {
					const target = command.replace(/^rm -f /, "").replace(/^'|'$/g, "");
					remoteFiles.delete(target);
					return { stdout: "", stderr: "" };
				}
				return { stdout: "", stderr: "" };
			},
		);

		const sourceApp = makeApp({
			domains: [makeDomain({ uniqueConfigKey: 7 })],
		});

		const warnings: string[] = [];
		await removeSourceTraefikConfig(sourceApp as never, (msg) =>
			warnings.push(msg),
		);

		expect(remoteFiles.has("/etc/dokploy/traefik/dynamic/my-app.yml")).toBe(
			false,
		);
		expect(warnings.some((w) => w.includes("corrupt middlewares.yml"))).toBe(
			true,
		);
	});
});
