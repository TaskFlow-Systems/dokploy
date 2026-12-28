import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import * as bcrypt from "bcrypt";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { parse, stringify } from "yaml";

type SecurityRow = {
	securityId: string;
	username: string;
	password: string;
	applicationId: string;
	createdAt: string;
};

const mocks = vi.hoisted(() => ({
	dynamicTraefikPath: "",
	row: {
		securityId: "sec-1",
		username: "alice",
		password: "old-password",
		applicationId: "app-1",
		createdAt: "2026-01-01T00:00:00.000Z",
	} as SecurityRow,
	rowMissing: false,
	rowLockChain: Promise.resolve(),
	updateCount: 0,
	forUpdateCount: 0,
	application: {
		applicationId: "app-1",
		appName: "demo-app",
		serverId: null as string | null,
	},
	failDbUpdate: null as Error | null,
	onLocalWrite: null as ((filePath: string, content: string) => void) | null,
	onRemoteWrite: null as ((filePath: string, content: string) => void) | null,
	onHash: null as ((password: string) => Promise<void> | void) | null,
	remoteFiles: new Map<string, string>(),
	remoteWrites: [] as Array<{ path: string; content: string }>,
	events: [] as string[],
}));

vi.mock("@dokploy/server/constants", async (importOriginal) => ({
	...(await importOriginal<object>()),
	paths: (isServer = false) => ({
		DYNAMIC_TRAEFIK_PATH: isServer
			? "/etc/dokploy/traefik/dynamic"
			: mocks.dynamicTraefikPath,
	}),
}));

vi.mock("@dokploy/server/services/application", () => ({
	findApplicationById: vi.fn(async () => mocks.application),
}));

vi.mock("@dokploy/server/db", async () => {
	const acquireRowLock = async () => {
		const prev = mocks.rowLockChain;
		let release!: () => void;
		mocks.rowLockChain = new Promise<void>((resolve) => {
			release = resolve;
		});
		await prev;
		return release;
	};

	const dbMock = {
		query: {
			security: {
				findFirst: vi.fn(async () =>
					mocks.rowMissing ? undefined : { ...mocks.row },
				),
			},
		},
		transaction: async <T>(fn: (tx: unknown) => Promise<T>): Promise<T> => {
			const state: {
				releaseLock: (() => void) | null;
				pendingRow: SecurityRow | null;
			} = {
				releaseLock: null,
				pendingRow: null,
			};

			const ensureRowLock = async () => {
				if (!state.releaseLock) {
					state.releaseLock = await acquireRowLock();
				}
			};

			const readCurrent = () =>
				mocks.rowMissing ? [] : [{ ...(state.pendingRow ?? mocks.row) }];

			const tx = {
				select: () => ({
					from: () => ({
						where: () => ({
							// biome-ignore lint/suspicious/noThenProperty: Drizzle query builders are lazy thenables
							then: (
								onFulfilled?: (v: SecurityRow[]) => unknown,
								onRejected?: (e: unknown) => unknown,
							) => Promise.resolve(readCurrent()).then(onFulfilled, onRejected),
							for: async (strength: string) => {
								if (strength === "update") {
									await ensureRowLock();
									mocks.forUpdateCount += 1;
								}
								return readCurrent();
							},
						}),
					}),
				}),
				update: () => ({
					set: (values: Record<string, unknown>) => ({
						where: () => ({
							returning: async () => {
								await ensureRowLock();
								mocks.updateCount += 1;
								if (mocks.failDbUpdate) {
									throw mocks.failDbUpdate;
								}
								if (mocks.rowMissing) {
									return [];
								}
								state.pendingRow = {
									...(state.pendingRow ?? mocks.row),
									...(values as Partial<SecurityRow>),
								};
								return [{ ...state.pendingRow }];
							},
						}),
					}),
				}),
			};

			try {
				const result = await fn(tx);
				if (state.pendingRow) {
					mocks.row = { ...state.pendingRow };
				}
				return result;
			} finally {
				state.releaseLock?.();
			}
		},
	};
	return { db: dbMock };
});

vi.mock("@dokploy/server/utils/process/execAsync", () => ({
	execAsync: vi.fn(async () => ({ stdout: "", stderr: "" })),
	execFileAsync: vi.fn(async () => ({ stdout: "", stderr: "" })),
	execAsyncRemote: vi.fn(async (_serverId: string, command: string) => {
		const catMatch = command.match(/cat\s+'?([^';\s]+)'?/);
		if (catMatch) {
			return { stdout: mocks.remoteFiles.get(catMatch[1]!) ?? "", stderr: "" };
		}
		return { stdout: "", stderr: "" };
	}),
	writeFileRemote: vi.fn(
		async (_serverId: string, filePath: string, content: string) => {
			mocks.remoteWrites.push({ path: filePath, content });
			mocks.onRemoteWrite?.(filePath, content);
			mocks.remoteFiles.set(filePath, content);
		},
	),
}));

vi.mock("@dokploy/server/utils/filesystem/secret-file", async (original) => {
	const actual =
		await original<
			typeof import("@dokploy/server/utils/filesystem/secret-file")
		>();
	return {
		...actual,
		writeSecretFileSync: (filePath: string, content: string) => {
			mocks.onLocalWrite?.(filePath, content);
			mocks.events.push(`write:${path.basename(filePath)}`);
			return actual.writeSecretFileSync(filePath, content);
		},
	};
});

vi.mock("bcrypt", async (original) => {
	const actual = await original<typeof import("bcrypt")>();
	return {
		...actual,
		hash: async (data: string, rounds: number) => {
			mocks.events.push("bcrypt:hash");
			await mocks.onHash?.(data);
			return actual.hash(data, rounds);
		},
	};
});

import { updateSecurityById } from "@dokploy/server/services/security";
import { REDACTED_SECRET_VALUE } from "@dokploy/server/utils/security/redaction";

const REMOTE_MW_PATH = "/etc/dokploy/traefik/dynamic/middlewares.yml";
const REMOTE_APP_PATH = "/etc/dokploy/traefik/dynamic/demo-app.yml";

const writeLocalYaml = (filename: string, doc: unknown) => {
	fs.writeFileSync(
		path.join(mocks.dynamicTraefikPath, filename),
		stringify(doc),
	);
};

const readLocalText = (filename: string) =>
	fs.readFileSync(path.join(mocks.dynamicTraefikPath, filename), "utf8");

const readLocalYaml = (filename: string) => parse(readLocalText(filename));

const makeAppConfig = (middlewares: string[]) => ({
	http: {
		routers: {
			"demo-app-router": {
				rule: "Host(`demo.example.com`)",
				service: "demo-app-service",
				middlewares,
			},
		},
	},
});

const makeMultiRouterAppConfig = (
	router1Middlewares: string[],
	router2Middlewares: string[],
) => ({
	http: {
		routers: {
			"demo-app-router-1": {
				rule: "Host(`a.example.com`)",
				service: "demo-app-service-1",
				middlewares: router1Middlewares,
			},
			"demo-app-router-2": {
				rule: "Host(`b.example.com`)",
				service: "demo-app-service-2",
				middlewares: router2Middlewares,
			},
		},
	},
});

const makeMiddlewaresDoc = (users: string[]) => ({
	http: {
		middlewares: {
			"auth-demo-app": {
				basicAuth: {
					removeHeader: true,
					users,
				},
			},
		},
	},
});

describe("atomic basic-auth updateSecurityById", () => {
	let tmpDir: string;
	let aliceHash: string;
	let carolHash: string;
	let staleBobHash: string;

	beforeEach(async () => {
		tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "dokploy-sec-atomic-"));
		mocks.dynamicTraefikPath = tmpDir;
		mocks.row = {
			securityId: "sec-1",
			username: "alice",
			password: "old-password",
			applicationId: "app-1",
			createdAt: "2026-01-01T00:00:00.000Z",
		};
		mocks.rowMissing = false;
		mocks.rowLockChain = Promise.resolve();
		mocks.updateCount = 0;
		mocks.forUpdateCount = 0;
		mocks.application = {
			applicationId: "app-1",
			appName: "demo-app",
			serverId: null,
		};
		mocks.failDbUpdate = null;
		mocks.onLocalWrite = null;
		mocks.onRemoteWrite = null;
		mocks.onHash = null;
		mocks.remoteFiles.clear();
		mocks.remoteWrites = [];
		mocks.events = [];

		aliceHash = await bcrypt.hash("old-password", 4);
		carolHash = await bcrypt.hash("carol-password", 4);
		staleBobHash = await bcrypt.hash("stale-bob-password", 4);
		mocks.events = [];

		writeLocalYaml(
			"middlewares.yml",
			makeMiddlewaresDoc([`alice:${aliceHash}`, `carol:${carolHash}`]),
		);
		writeLocalYaml("demo-app.yml", makeAppConfig(["auth-demo-app"]));
	});

	afterEach(() => {
		fs.rmSync(tmpDir, { recursive: true, force: true });
		vi.restoreAllMocks();
		vi.clearAllMocks();
	});

	it("leaves middlewares.yml and app file byte-for-byte unchanged on duplicate username DB error", async () => {
		const mwBefore = readLocalText("middlewares.yml");
		const appBefore = readLocalText("demo-app.yml");
		mocks.failDbUpdate = new Error(
			'duplicate key value violates unique constraint "security_username_applicationId_unique"',
		);

		await expect(
			updateSecurityById("sec-1", {
				username: "carol",
				password: REDACTED_SECRET_VALUE,
			}),
		).rejects.toMatchObject({ code: "BAD_REQUEST" });

		expect(readLocalText("middlewares.yml")).toBe(mwBefore);
		expect(readLocalText("demo-app.yml")).toBe(appBefore);
		expect(mocks.row.username).toBe("alice");
	});

	it("rolls back the DB row and keeps auth middleware attached on local write failure with a single user", async () => {
		writeLocalYaml(
			"middlewares.yml",
			makeMiddlewaresDoc([`alice:${aliceHash}`]),
		);
		writeLocalYaml("demo-app.yml", makeAppConfig(["auth-demo-app"]));
		const mwBefore = readLocalText("middlewares.yml");
		const appBefore = readLocalText("demo-app.yml");
		mocks.onLocalWrite = (filePath) => {
			if (filePath.endsWith("middlewares.yml")) {
				throw new Error("disk full");
			}
		};

		await expect(
			updateSecurityById("sec-1", {
				username: "bob",
				password: "new-password",
			}),
		).rejects.toMatchObject({ code: "BAD_REQUEST", message: "disk full" });

		expect(mocks.updateCount).toBe(1);
		expect(mocks.row).toMatchObject({
			username: "alice",
			password: "old-password",
		});
		expect(readLocalText("middlewares.yml")).toBe(mwBefore);
		expect(readLocalText("demo-app.yml")).toBe(appBefore);
		expect(
			readLocalYaml("demo-app.yml").http.routers["demo-app-router"].middlewares,
		).toContain("auth-demo-app");
	});

	it("rolls back the DB row and keeps auth middleware attached on remote write failure with a single user", async () => {
		const initialMw = stringify(makeMiddlewaresDoc([`alice:${aliceHash}`]));
		const initialApp = stringify(makeAppConfig(["auth-demo-app"]));
		mocks.application = {
			applicationId: "app-1",
			appName: "demo-app",
			serverId: "remote-1",
		};
		mocks.remoteFiles.set(REMOTE_MW_PATH, initialMw);
		mocks.remoteFiles.set(REMOTE_APP_PATH, initialApp);
		mocks.onRemoteWrite = (filePath) => {
			if (filePath.endsWith("middlewares.yml")) {
				throw new Error("remote write failed");
			}
		};

		await expect(
			updateSecurityById("sec-1", {
				username: "bob",
				password: "new-password",
			}),
		).rejects.toMatchObject({
			code: "BAD_REQUEST",
			message: "remote write failed",
		});

		expect(mocks.updateCount).toBe(1);
		expect(mocks.row).toMatchObject({
			username: "alice",
			password: "old-password",
		});
		expect(mocks.remoteFiles.get(REMOTE_MW_PATH)).toBe(initialMw);
		expect(mocks.remoteFiles.get(REMOTE_APP_PATH)).toBe(initialApp);
		expect(
			parse(mocks.remoteFiles.get(REMOTE_APP_PATH)!).http.routers[
				"demo-app-router"
			].middlewares,
		).toContain("auth-demo-app");
	});

	it("updates username only in a single middlewares write while keeping other users and stored password", async () => {
		const appBefore = readLocalText("demo-app.yml");

		await updateSecurityById("sec-1", {
			username: "bob",
			password: REDACTED_SECRET_VALUE,
		});

		expect(mocks.events).toEqual(["bcrypt:hash", "write:middlewares.yml"]);
		expect(readLocalText("demo-app.yml")).toBe(appBefore);
		const users = readLocalYaml("middlewares.yml").http.middlewares[
			"auth-demo-app"
		].basicAuth.users as string[];
		expect(users).toHaveLength(2);
		expect(users[1]).toBe(`carol:${carolHash}`);
		expect(users[0]).toMatch(/^bob:\$2[aby]\$/);
		await expect(
			bcrypt.compare("old-password", users[0]!.slice("bob:".length)),
		).resolves.toBe(true);
		expect(mocks.row).toMatchObject({
			username: "bob",
			password: "old-password",
		});
	});

	it("updates password only in a single middlewares write while keeping other users", async () => {
		const appBefore = readLocalText("demo-app.yml");

		await updateSecurityById("sec-1", {
			username: "alice",
			password: "new-password",
		});

		expect(mocks.events).toEqual(["bcrypt:hash", "write:middlewares.yml"]);
		expect(readLocalText("demo-app.yml")).toBe(appBefore);
		const users = readLocalYaml("middlewares.yml").http.middlewares[
			"auth-demo-app"
		].basicAuth.users as string[];
		expect(users).toHaveLength(2);
		expect(users[1]).toBe(`carol:${carolHash}`);
		expect(users[0]).toMatch(/^alice:\$2[aby]\$/);
		await expect(
			bcrypt.compare("new-password", users[0]!.slice("alice:".length)),
		).resolves.toBe(true);
		await expect(
			bcrypt.compare("old-password", users[0]!.slice("alice:".length)),
		).resolves.toBe(false);
	});

	it("updates both username and password in a single middlewares write while keeping other users", async () => {
		const appBefore = readLocalText("demo-app.yml");

		await updateSecurityById("sec-1", {
			username: "bob",
			password: "brand-new-password",
		});

		expect(mocks.events).toEqual(["bcrypt:hash", "write:middlewares.yml"]);
		expect(readLocalText("demo-app.yml")).toBe(appBefore);
		const users = readLocalYaml("middlewares.yml").http.middlewares[
			"auth-demo-app"
		].basicAuth.users as string[];
		expect(users).toHaveLength(2);
		expect(users[1]).toBe(`carol:${carolHash}`);
		expect(users[0]).toMatch(/^bob:\$2[aby]\$/);
		await expect(
			bcrypt.compare("brand-new-password", users[0]!.slice("bob:".length)),
		).resolves.toBe(true);
	});

	it("drops stale entries for the new username when the old user is present", async () => {
		writeLocalYaml(
			"middlewares.yml",
			makeMiddlewaresDoc([
				`alice:${aliceHash}`,
				`carol:${carolHash}`,
				`bob:${staleBobHash}`,
			]),
		);

		await updateSecurityById("sec-1", {
			username: "bob",
			password: "fresh-bob-password",
		});

		const users = readLocalYaml("middlewares.yml").http.middlewares[
			"auth-demo-app"
		].basicAuth.users as string[];
		expect(users).toHaveLength(2);
		expect(users[0]).toMatch(/^bob:\$2[aby]\$/);
		expect(users[1]).toBe(`carol:${carolHash}`);
		await expect(
			bcrypt.compare("fresh-bob-password", users[0]!.slice("bob:".length)),
		).resolves.toBe(true);
		await expect(
			bcrypt.compare("stale-bob-password", users[0]!.slice("bob:".length)),
		).resolves.toBe(false);

		// Also verify placement when the stale entry comes before the old user.
		mocks.row = {
			...mocks.row,
			username: "alice",
			password: "old-password",
		};
		writeLocalYaml(
			"middlewares.yml",
			makeMiddlewaresDoc([
				`bob:${staleBobHash}`,
				`carol:${carolHash}`,
				`alice:${aliceHash}`,
			]),
		);

		await updateSecurityById("sec-1", {
			username: "bob",
			password: "second-bob-password",
		});

		const usersAfterSecond = readLocalYaml("middlewares.yml").http.middlewares[
			"auth-demo-app"
		].basicAuth.users as string[];
		expect(usersAfterSecond).toHaveLength(2);
		expect(usersAfterSecond[0]).toMatch(/^bob:\$2[aby]\$/);
		expect(usersAfterSecond[1]).toBe(`carol:${carolHash}`);
		await expect(
			bcrypt.compare(
				"second-bob-password",
				usersAfterSecond[0]!.slice("bob:".length),
			),
		).resolves.toBe(true);
	});

	it("drops stale entries for the new username when the old user is absent", async () => {
		writeLocalYaml(
			"middlewares.yml",
			makeMiddlewaresDoc([
				`carol:${carolHash}`,
				`bob:${staleBobHash}`,
				`bob:${aliceHash}`,
			]),
		);

		await updateSecurityById("sec-1", {
			username: "bob",
			password: "fresh-bob-password",
		});

		const users = readLocalYaml("middlewares.yml").http.middlewares[
			"auth-demo-app"
		].basicAuth.users as string[];
		expect(users).toHaveLength(2);
		expect(users[0]).toBe(`carol:${carolHash}`);
		expect(users[1]).toMatch(/^bob:\$2[aby]\$/);
		await expect(
			bcrypt.compare("fresh-bob-password", users[1]!.slice("bob:".length)),
		).resolves.toBe(true);
		await expect(
			bcrypt.compare("stale-bob-password", users[1]!.slice("bob:".length)),
		).resolves.toBe(false);
	});

	it("creates and attaches auth middleware when it is missing from middlewares.yml locally", async () => {
		writeLocalYaml("middlewares.yml", { http: { middlewares: {} } });
		writeLocalYaml("demo-app.yml", makeAppConfig([]));

		await updateSecurityById("sec-1", {
			username: "bob",
			password: "new-password",
		});

		expect(mocks.events).toEqual([
			"bcrypt:hash",
			"write:middlewares.yml",
			"write:demo-app.yml",
		]);
		const mw =
			readLocalYaml("middlewares.yml").http.middlewares["auth-demo-app"];
		expect(mw.basicAuth.removeHeader).toBe(true);
		expect(mw.basicAuth.users).toHaveLength(1);
		expect(mw.basicAuth.users[0]).toMatch(/^bob:\$2[aby]\$/);
		expect(
			readLocalYaml("demo-app.yml").http.routers["demo-app-router"].middlewares,
		).toContain("auth-demo-app");
	});

	it("creates and attaches auth middleware when it is missing from remote middlewares.yml", async () => {
		mocks.application = {
			applicationId: "app-1",
			appName: "demo-app",
			serverId: "remote-1",
		};
		mocks.remoteFiles.set(
			REMOTE_MW_PATH,
			stringify({ http: { middlewares: {} } }),
		);
		mocks.remoteFiles.set(REMOTE_APP_PATH, stringify(makeAppConfig([])));

		await updateSecurityById("sec-1", {
			username: "bob",
			password: "new-password",
		});

		expect(mocks.remoteWrites.map((w) => w.path)).toEqual([
			REMOTE_MW_PATH,
			REMOTE_APP_PATH,
		]);
		const mw = parse(mocks.remoteFiles.get(REMOTE_MW_PATH)!).http.middlewares[
			"auth-demo-app"
		];
		expect(mw.basicAuth.removeHeader).toBe(true);
		expect(mw.basicAuth.users).toHaveLength(1);
		expect(mw.basicAuth.users[0]).toMatch(/^bob:\$2[aby]\$/);
		expect(
			parse(mocks.remoteFiles.get(REMOTE_APP_PATH)!).http.routers[
				"demo-app-router"
			].middlewares,
		).toContain("auth-demo-app");
	});

	it("adds the new user and reattaches middleware when the old user is missing from the file", async () => {
		writeLocalYaml(
			"middlewares.yml",
			makeMiddlewaresDoc([`carol:${carolHash}`]),
		);
		writeLocalYaml("demo-app.yml", makeAppConfig([]));

		await updateSecurityById("sec-1", {
			username: "bob",
			password: "new-password",
		});

		const users = readLocalYaml("middlewares.yml").http.middlewares[
			"auth-demo-app"
		].basicAuth.users as string[];
		expect(users).toHaveLength(2);
		expect(users[0]).toBe(`carol:${carolHash}`);
		expect(users[1]).toMatch(/^bob:\$2[aby]\$/);
		expect(
			readLocalYaml("demo-app.yml").http.routers["demo-app-router"].middlewares,
		).toContain("auth-demo-app");
	});

	it("reattaches detached auth middleware to every router locally even when the old user is present", async () => {
		writeLocalYaml(
			"demo-app.yml",
			makeMultiRouterAppConfig(["auth-demo-app"], []),
		);

		await updateSecurityById("sec-1", {
			username: "bob",
			password: "new-password",
		});

		expect(mocks.events).toEqual([
			"bcrypt:hash",
			"write:middlewares.yml",
			"write:demo-app.yml",
		]);
		const routers = readLocalYaml("demo-app.yml").http.routers;
		expect(routers["demo-app-router-1"].middlewares).toEqual(["auth-demo-app"]);
		expect(routers["demo-app-router-2"].middlewares).toEqual(["auth-demo-app"]);
	});

	it("reattaches detached auth middleware to every router remotely even when the old user is present", async () => {
		mocks.application = {
			applicationId: "app-1",
			appName: "demo-app",
			serverId: "remote-1",
		};
		mocks.remoteFiles.set(
			REMOTE_MW_PATH,
			stringify(
				makeMiddlewaresDoc([`alice:${aliceHash}`, `carol:${carolHash}`]),
			),
		);
		mocks.remoteFiles.set(
			REMOTE_APP_PATH,
			stringify(makeMultiRouterAppConfig(["auth-demo-app"], [])),
		);

		await updateSecurityById("sec-1", {
			username: "bob",
			password: "new-password",
		});

		expect(mocks.remoteWrites.map((w) => w.path)).toEqual([
			REMOTE_MW_PATH,
			REMOTE_APP_PATH,
		]);
		const routers = parse(mocks.remoteFiles.get(REMOTE_APP_PATH)!).http.routers;
		expect(routers["demo-app-router-1"].middlewares).toEqual(["auth-demo-app"]);
		expect(routers["demo-app-router-2"].middlewares).toEqual(["auth-demo-app"]);
	});

	it("restores middlewares.yml and rolls back the DB row when local attach fails", async () => {
		// Case 1: old user absent (triggers attach on every version) — attach failure must restore middlewares.yml.
		writeLocalYaml(
			"middlewares.yml",
			makeMiddlewaresDoc([`carol:${carolHash}`]),
		);
		writeLocalYaml("demo-app.yml", makeAppConfig([]));
		const mwBeforeAbsent = readLocalText("middlewares.yml");
		const appBeforeAbsent = readLocalText("demo-app.yml");
		mocks.onLocalWrite = (filePath) => {
			if (filePath.endsWith("demo-app.yml")) {
				throw new Error("app config write failed");
			}
		};

		await expect(
			updateSecurityById("sec-1", {
				username: "bob",
				password: "new-password",
			}),
		).rejects.toMatchObject({
			code: "BAD_REQUEST",
			message: "app config write failed",
		});

		expect(mocks.updateCount).toBe(1);
		expect(mocks.row).toMatchObject({
			username: "alice",
			password: "old-password",
		});
		expect(readLocalText("middlewares.yml")).toBe(mwBeforeAbsent);
		expect(readLocalText("demo-app.yml")).toBe(appBeforeAbsent);

		// Case 2: old user present but router detached — attach failure must also restore middlewares.yml.
		mocks.updateCount = 0;
		writeLocalYaml(
			"middlewares.yml",
			makeMiddlewaresDoc([`alice:${aliceHash}`, `carol:${carolHash}`]),
		);
		const mwBefore = readLocalText("middlewares.yml");
		await expect(
			updateSecurityById("sec-1", {
				username: "bob",
				password: "new-password",
			}),
		).rejects.toMatchObject({
			code: "BAD_REQUEST",
			message: "app config write failed",
		});
		expect(mocks.updateCount).toBe(1);
		expect(mocks.row).toMatchObject({
			username: "alice",
			password: "old-password",
		});
		expect(readLocalText("middlewares.yml")).toBe(mwBefore);
		expect(readLocalText("demo-app.yml")).toBe(appBeforeAbsent);

		// If restoring middlewares.yml also fails, log without secrets and rethrow the first error.
		const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
		let mwWriteCount = 0;
		mocks.onLocalWrite = (filePath) => {
			if (filePath.endsWith("demo-app.yml")) {
				throw new Error("attach failed first");
			}
			if (filePath.endsWith("middlewares.yml")) {
				mwWriteCount += 1;
				if (mwWriteCount === 2) {
					throw new Error("restore failed with password=super-secret-value");
				}
			}
		};

		await expect(
			updateSecurityById("sec-1", {
				username: "bob",
				password: "super-secret-value",
			}),
		).rejects.toMatchObject({
			code: "BAD_REQUEST",
			message: "attach failed first",
		});
		const restoreLogs = errorSpy.mock.calls.filter((call) =>
			String(call[0]).includes("Failed to restore Traefik middlewares"),
		);
		expect(restoreLogs).toHaveLength(1);
		for (const call of errorSpy.mock.calls) {
			expect(call.map(String).join(" ")).not.toContain("super-secret-value");
		}
	});

	it("restores middlewares.yml and rolls back the DB row when remote attach fails", async () => {
		// Case 1: old user absent (triggers attach on every version) — remote attach failure restores middlewares.yml.
		const initialMwAbsent = stringify(
			makeMiddlewaresDoc([`carol:${carolHash}`]),
		);
		const initialApp = stringify(makeAppConfig([]));
		mocks.application = {
			applicationId: "app-1",
			appName: "demo-app",
			serverId: "remote-1",
		};
		mocks.remoteFiles.set(REMOTE_MW_PATH, initialMwAbsent);
		mocks.remoteFiles.set(REMOTE_APP_PATH, initialApp);
		mocks.onRemoteWrite = (filePath) => {
			if (filePath.endsWith("demo-app.yml")) {
				throw new Error("remote app write failed");
			}
		};

		await expect(
			updateSecurityById("sec-1", {
				username: "bob",
				password: "new-password",
			}),
		).rejects.toMatchObject({
			code: "BAD_REQUEST",
			message: "remote app write failed",
		});

		expect(mocks.updateCount).toBe(1);
		expect(mocks.row).toMatchObject({
			username: "alice",
			password: "old-password",
		});
		expect(mocks.remoteFiles.get(REMOTE_MW_PATH)).toBe(initialMwAbsent);
		expect(mocks.remoteFiles.get(REMOTE_APP_PATH)).toBe(initialApp);
		expect(mocks.remoteWrites.map((w) => w.path)).toEqual([
			REMOTE_MW_PATH,
			REMOTE_APP_PATH,
			REMOTE_MW_PATH,
		]);

		// Case 2: old user present and router detached remotely.
		mocks.updateCount = 0;
		mocks.remoteWrites = [];
		const initialMw = stringify(
			makeMiddlewaresDoc([`alice:${aliceHash}`, `carol:${carolHash}`]),
		);
		mocks.remoteFiles.set(REMOTE_MW_PATH, initialMw);
		await expect(
			updateSecurityById("sec-1", {
				username: "bob",
				password: "new-password",
			}),
		).rejects.toMatchObject({
			code: "BAD_REQUEST",
			message: "remote app write failed",
		});
		expect(mocks.updateCount).toBe(1);
		expect(mocks.row).toMatchObject({
			username: "alice",
			password: "old-password",
		});
		expect(mocks.remoteFiles.get(REMOTE_MW_PATH)).toBe(initialMw);
		expect(mocks.remoteFiles.get(REMOTE_APP_PATH)).toBe(initialApp);
		expect(mocks.remoteWrites.map((w) => w.path)).toEqual([
			REMOTE_MW_PATH,
			REMOTE_APP_PATH,
			REMOTE_MW_PATH,
		]);
	});

	it("replaces user atomically on remote servers in one middlewares write when attached", async () => {
		const initialMw = stringify(
			makeMiddlewaresDoc([`alice:${aliceHash}`, `carol:${carolHash}`]),
		);
		const initialApp = stringify(makeAppConfig(["auth-demo-app"]));
		mocks.application = {
			applicationId: "app-1",
			appName: "demo-app",
			serverId: "remote-1",
		};
		mocks.remoteFiles.set(REMOTE_MW_PATH, initialMw);
		mocks.remoteFiles.set(REMOTE_APP_PATH, initialApp);

		await updateSecurityById("sec-1", {
			username: "bob",
			password: "new-password",
		});

		expect(mocks.remoteWrites).toHaveLength(1);
		expect(mocks.remoteWrites[0]?.path).toBe(REMOTE_MW_PATH);
		const users = parse(mocks.remoteFiles.get(REMOTE_MW_PATH)!).http
			.middlewares["auth-demo-app"].basicAuth.users as string[];
		expect(users).toHaveLength(2);
		expect(users[1]).toBe(`carol:${carolHash}`);
		expect(users[0]).toMatch(/^bob:\$2[aby]\$/);
		await expect(
			bcrypt.compare("new-password", users[0]!.slice("bob:".length)),
		).resolves.toBe(true);
		expect(mocks.remoteFiles.get(REMOTE_APP_PATH)).toBe(initialApp);
	});

	it("serializes two concurrent updates so DB row and middlewares.yml stay in agreement", async () => {
		// 1) Concurrent renames must not leave a ghost user in middlewares.yml.
		mocks.onHash = async () => {
			await new Promise((resolve) => setTimeout(resolve, 15));
		};

		await Promise.all([
			updateSecurityById("sec-1", {
				username: "bob",
				password: "bob-password",
			}),
			updateSecurityById("sec-1", {
				username: "dave",
				password: "dave-password",
			}),
		]);

		const usersAfterRenames = readLocalYaml("middlewares.yml").http.middlewares[
			"auth-demo-app"
		].basicAuth.users as string[];
		expect(usersAfterRenames).toHaveLength(2);
		expect(usersAfterRenames[1]).toBe(`carol:${carolHash}`);
		const renamedEntry = usersAfterRenames[0]!;
		expect(renamedEntry.startsWith(`${mocks.row.username}:`)).toBe(true);
		await expect(
			bcrypt.compare(
				mocks.row.password,
				renamedEntry.slice(`${mocks.row.username}:`.length),
			),
		).resolves.toBe(true);
		expect(mocks.forUpdateCount).toBe(2);

		// 2) Concurrent password change + username-only change with redacted placeholder
		// must end with the same password in both DB and middlewares.yml.
		mocks.forUpdateCount = 0;
		const currentUsername = mocks.row.username;
		await Promise.all([
			updateSecurityById("sec-1", {
				username: currentUsername,
				password: "rotated-password",
			}),
			updateSecurityById("sec-1", {
				username: "erin",
				password: REDACTED_SECRET_VALUE,
			}),
		]);

		const usersAfterMixed = readLocalYaml("middlewares.yml").http.middlewares[
			"auth-demo-app"
		].basicAuth.users as string[];
		expect(usersAfterMixed).toHaveLength(2);
		expect(usersAfterMixed[1]).toBe(`carol:${carolHash}`);
		const mixedEntry = usersAfterMixed[0]!;
		expect(mixedEntry.startsWith(`${mocks.row.username}:`)).toBe(true);
		await expect(
			bcrypt.compare(
				mocks.row.password,
				mixedEntry.slice(`${mocks.row.username}:`.length),
			),
		).resolves.toBe(true);
		expect(mocks.row).toMatchObject({
			username: "erin",
			password: "rotated-password",
		});
		expect(mocks.forUpdateCount).toBe(2);
	});
});
