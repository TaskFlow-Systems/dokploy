import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import * as bcrypt from "bcrypt";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { parse, stringify } from "yaml";

const mocks = vi.hoisted(() => ({
	dynamicTraefikPath: "",
	row: {
		securityId: "sec-1",
		username: "alice",
		password: "old-password",
		applicationId: "app-1",
		createdAt: "2026-01-01T00:00:00.000Z",
	},
	application: {
		applicationId: "app-1",
		appName: "demo-app",
		serverId: null as string | null,
	},
	failDbUpdate: null as Error | null,
	failLocalWrite: false,
	failRemoteWrite: false,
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
	const dbMock: {
		query: { security: { findFirst: ReturnType<typeof vi.fn> } };
		transaction: <T>(fn: (tx: typeof dbMock) => Promise<T>) => Promise<T>;
		update: () => {
			set: (values: Record<string, unknown>) => {
				where: () => {
					returning: () => Promise<Array<typeof mocks.row>>;
				};
			};
		};
	} = {
		query: {
			security: {
				findFirst: vi.fn(async () => ({ ...mocks.row })),
			},
		},
		transaction: async <T>(
			fn: (tx: typeof dbMock) => Promise<T>,
		): Promise<T> => {
			const snapshot = { ...mocks.row };
			try {
				return await fn(dbMock);
			} catch (error) {
				mocks.row = snapshot;
				throw error;
			}
		},
		update: () => ({
			set: (values: Record<string, unknown>) => ({
				where: () => ({
					returning: async () => {
						if (mocks.failDbUpdate) {
							throw mocks.failDbUpdate;
						}
						mocks.row = {
							...mocks.row,
							...(values as Partial<typeof mocks.row>),
						};
						return [{ ...mocks.row }];
					},
				}),
			}),
		}),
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
			if (mocks.failRemoteWrite && filePath.endsWith("middlewares.yml")) {
				throw new Error("remote write failed");
			}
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
			if (mocks.failLocalWrite && filePath.endsWith("middlewares.yml")) {
				throw new Error("disk full");
			}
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
			return actual.hash(data, rounds);
		},
	};
});

import { updateSecurityById } from "@dokploy/server/services/security";
import { REDACTED_SECRET_VALUE } from "@dokploy/server/utils/security/redaction";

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

describe("atomic basic-auth updateSecurityById", () => {
	let tmpDir: string;
	let aliceHash: string;
	let carolHash: string;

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
		mocks.application = {
			applicationId: "app-1",
			appName: "demo-app",
			serverId: null,
		};
		mocks.failDbUpdate = null;
		mocks.failLocalWrite = false;
		mocks.failRemoteWrite = false;
		mocks.remoteFiles.clear();
		mocks.remoteWrites = [];
		mocks.events = [];

		aliceHash = await bcrypt.hash("old-password", 4);
		carolHash = await bcrypt.hash("carol-password", 4);
		mocks.events = [];

		writeLocalYaml("middlewares.yml", {
			http: {
				middlewares: {
					"auth-demo-app": {
						basicAuth: {
							removeHeader: true,
							users: [`alice:${aliceHash}`, `carol:${carolHash}`],
						},
					},
				},
			},
		});
		writeLocalYaml("demo-app.yml", makeAppConfig(["auth-demo-app"]));
	});

	afterEach(() => {
		fs.rmSync(tmpDir, { recursive: true, force: true });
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

	it("rolls back the DB row and keeps the old user guarding the route when the Traefik write fails", async () => {
		const mwBefore = readLocalText("middlewares.yml");
		const appBefore = readLocalText("demo-app.yml");
		mocks.failLocalWrite = true;

		await expect(
			updateSecurityById("sec-1", {
				username: "bob",
				password: "new-password",
			}),
		).rejects.toMatchObject({ code: "BAD_REQUEST", message: "disk full" });

		expect(mocks.row).toMatchObject({
			username: "alice",
			password: "old-password",
		});
		expect(readLocalText("middlewares.yml")).toBe(mwBefore);
		expect(readLocalText("demo-app.yml")).toBe(appBefore);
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

	it("creates and attaches auth middleware when it is missing from middlewares.yml", async () => {
		writeLocalYaml("middlewares.yml", { http: { middlewares: {} } });
		writeLocalYaml("demo-app.yml", makeAppConfig([]));

		await updateSecurityById("sec-1", {
			username: "bob",
			password: "new-password",
		});

		const mw =
			readLocalYaml("middlewares.yml").http.middlewares["auth-demo-app"];
		expect(mw.basicAuth.removeHeader).toBe(true);
		expect(mw.basicAuth.users).toHaveLength(1);
		expect(mw.basicAuth.users[0]).toMatch(/^bob:\$2[aby]\$/);
		expect(
			readLocalYaml("demo-app.yml").http.routers["demo-app-router"].middlewares,
		).toContain("auth-demo-app");
	});

	it("adds the new user and reattaches middleware when the old user is missing from the file", async () => {
		writeLocalYaml("middlewares.yml", {
			http: {
				middlewares: {
					"auth-demo-app": {
						basicAuth: {
							removeHeader: true,
							users: [`carol:${carolHash}`],
						},
					},
				},
			},
		});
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

	it("replaces user atomically on remote servers and rolls back DB row if remote write fails", async () => {
		const remoteMwPath = "/etc/dokploy/traefik/dynamic/middlewares.yml";
		const remoteAppPath = "/etc/dokploy/traefik/dynamic/demo-app.yml";
		const initialMw = stringify({
			http: {
				middlewares: {
					"auth-demo-app": {
						basicAuth: {
							removeHeader: true,
							users: [`alice:${aliceHash}`, `carol:${carolHash}`],
						},
					},
				},
			},
		});
		const initialApp = stringify(makeAppConfig(["auth-demo-app"]));

		mocks.application = {
			applicationId: "app-1",
			appName: "demo-app",
			serverId: "remote-1",
		};
		mocks.remoteFiles.set(remoteMwPath, initialMw);
		mocks.remoteFiles.set(remoteAppPath, initialApp);

		// Failed remote write rolls back row and keeps remote files untouched.
		mocks.failRemoteWrite = true;
		await expect(
			updateSecurityById("sec-1", {
				username: "bob",
				password: "new-password",
			}),
		).rejects.toMatchObject({
			code: "BAD_REQUEST",
			message: "remote write failed",
		});
		expect(mocks.row).toMatchObject({
			username: "alice",
			password: "old-password",
		});
		expect(mocks.remoteFiles.get(remoteMwPath)).toBe(initialMw);
		expect(mocks.remoteFiles.get(remoteAppPath)).toBe(initialApp);

		// Successful remote replace does a single middlewares write and preserves carol.
		mocks.failRemoteWrite = false;
		mocks.remoteWrites = [];
		await updateSecurityById("sec-1", {
			username: "bob",
			password: "new-password",
		});
		expect(mocks.remoteWrites).toHaveLength(1);
		expect(mocks.remoteWrites[0]?.path).toBe(remoteMwPath);
		const users = parse(mocks.remoteFiles.get(remoteMwPath)!).http.middlewares[
			"auth-demo-app"
		].basicAuth.users as string[];
		expect(users).toHaveLength(2);
		expect(users[1]).toBe(`carol:${carolHash}`);
		expect(users[0]).toMatch(/^bob:\$2[aby]\$/);
		await expect(
			bcrypt.compare("new-password", users[0]!.slice("bob:".length)),
		).resolves.toBe(true);
		expect(mocks.remoteFiles.get(remoteAppPath)).toBe(initialApp);
	});
});
