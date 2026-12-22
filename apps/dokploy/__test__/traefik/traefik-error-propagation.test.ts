import { execSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { db } from "@dokploy/server/db";
import type { Domain } from "@dokploy/server/services/domain";
import type { ApplicationNested } from "@dokploy/server/utils/builders";
import { ExecError } from "@dokploy/server/utils/process/ExecError";
import { SERVER_ACTION_TIMEOUT_MS } from "@dokploy/server/utils/servers/action-error";
import {
	loadOrCreateConfigRemote,
	removeTraefikConfigRemote,
	writeConfigRemote,
	writeTraefikConfig,
	writeTraefikConfigRemote,
} from "@dokploy/server/utils/traefik/application";
import { removeDomain } from "@dokploy/server/utils/traefik/domain";
import {
	createForwardAuthMiddleware,
	removeForwardAuthMiddleware,
} from "@dokploy/server/utils/traefik/forward-auth";
import {
	createPathMiddlewares,
	loadRemoteMiddlewares,
	removePathMiddlewares,
} from "@dokploy/server/utils/traefik/middleware";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { parse, stringify } from "yaml";

const mocks = vi.hoisted(() => ({
	execAsyncRemote: vi.fn(),
	writeFileRemote: vi.fn(),
}));

vi.mock("@dokploy/server/utils/process/execAsync", () => ({
	execAsync: vi.fn(),
	execAsyncRemote: mocks.execAsyncRemote,
	writeFileRemote: mocks.writeFileRemote,
}));

describe("traefik config error propagation", () => {
	let cwd: string;
	const sampleConfig = {
		http: {
			routers: {
				"app-router-1": {
					rule: "Host(`app.example.com`)",
					service: "app-service-1",
				},
			},
			services: {},
		},
	};

	beforeEach(() => {
		cwd = fs.mkdtempSync(path.join(os.tmpdir(), "dokploy-traefik-err-"));
		vi.spyOn(process, "cwd").mockReturnValue(cwd);
		vi.clearAllMocks();
	});

	afterEach(() => {
		vi.restoreAllMocks();
		fs.rmSync(cwd, { recursive: true, force: true });
	});

	it("propagates remote write failures from writeTraefikConfigRemote", async () => {
		const remoteError = new Error("SSH connection error");
		mocks.writeFileRemote.mockRejectedValue(remoteError);
		const consoleErrorSpy = vi
			.spyOn(console, "error")
			.mockImplementation(() => undefined);

		await expect(
			writeTraefikConfigRemote(sampleConfig, "my-app", "server-1"),
		).rejects.toThrow("SSH connection error");

		consoleErrorSpy.mockRestore();
	});

	it("propagates local write failures from writeTraefikConfig", () => {
		// `.docker/traefik/dynamic` directory does not exist in tmp cwd, so writeFileSync throws ENOENT.
		const consoleErrorSpy = vi
			.spyOn(console, "error")
			.mockImplementation(() => undefined);

		expect(() => writeTraefikConfig(sampleConfig, "my-app")).toThrow();

		consoleErrorSpy.mockRestore();
	});

	describe("remote reads", () => {
		let remoteDir: string;
		// Runs the real remote command against a local folder, like the server would.
		const runOnServer = async (_serverId: string, command: string) => ({
			stdout: execSync(
				command.replaceAll("/etc/dokploy/traefik/dynamic", remoteDir),
				{ encoding: "utf8", env: { ...process.env, LANG: "de_DE.UTF-8" } },
			),
			stderr: "",
		});
		const sshDown = new ExecError("SSH connection error: connect ETIMEDOUT", {
			command: "cat",
			serverId: "server-1",
		});

		beforeEach(() => {
			remoteDir = fs.mkdtempSync(path.join(os.tmpdir(), "dokploy-remote-"));
			mocks.execAsyncRemote.mockImplementation(runOnServer);
		});

		afterEach(() => {
			fs.rmSync(remoteDir, { recursive: true, force: true });
		});

		it("returns an empty app config when the file does not exist yet", async () => {
			await expect(
				loadOrCreateConfigRemote("server-1", "missing-app"),
			).resolves.toEqual({ http: { routers: {}, services: {} } });
		});

		it("reads an existing app config", async () => {
			fs.writeFileSync(
				path.join(remoteDir, "my-app.yml"),
				stringify(sampleConfig),
			);
			await expect(
				loadOrCreateConfigRemote("server-1", "my-app"),
			).resolves.toEqual(sampleConfig);
		});

		it("returns empty middlewares when middlewares.yml does not exist", async () => {
			await expect(loadRemoteMiddlewares("server-1")).resolves.toEqual({
				http: { middlewares: {} },
			});
		});

		it("fails instead of returning an empty config when the read fails", async () => {
			mocks.execAsyncRemote.mockRejectedValue(sshDown);
			await expect(
				loadOrCreateConfigRemote("server-1", "my-app"),
			).rejects.toThrow("SSH connection error");
			await expect(loadRemoteMiddlewares("server-1")).rejects.toThrow(
				"SSH connection error",
			);
		});

		it("keeps the app config when a domain is removed during a failed read", async () => {
			mocks.execAsyncRemote.mockRejectedValue(sshDown);
			const app = { appName: "my-app", serverId: "server-1" };

			await expect(
				removeDomain(app as unknown as ApplicationNested, 1),
			).rejects.toThrow("SSH connection error");

			expect(mocks.execAsyncRemote).toHaveBeenCalledTimes(1);
			expect(mocks.writeFileRemote).not.toHaveBeenCalled();
		});

		it("keeps other apps' middlewares when a path middleware is added during a failed read", async () => {
			mocks.execAsyncRemote.mockRejectedValue(sshDown);
			const app = { appName: "my-app", serverId: "server-1" };
			const domain = {
				uniqueConfigKey: 1,
				internalPath: "/api",
				stripPath: false,
				path: "/",
			};

			await expect(
				createPathMiddlewares(
					app as unknown as ApplicationNested,
					domain as unknown as Domain,
				),
			).rejects.toThrow("SSH connection error");

			expect(mocks.writeFileRemote).not.toHaveBeenCalled();
		});

		it("keeps other apps' middlewares when SSO is turned on during a failed read", async () => {
			mocks.execAsyncRemote.mockRejectedValue(sshDown);
			vi.mocked(db.query.forwardAuthSettings.findFirst).mockResolvedValueOnce({
				authDomain: "auth.example.com",
				https: true,
			} as never);
			const app = { appName: "my-app", serverId: "server-1" };
			const domain = { uniqueConfigKey: 1, forwardAuthEnabled: true };

			await expect(
				createForwardAuthMiddleware(
					app as unknown as ApplicationNested,
					domain as unknown as Domain,
				),
			).rejects.toThrow("SSH connection error");

			expect(mocks.writeFileRemote).not.toHaveBeenCalled();
		});

		it("propagates SSH errors from removeTraefikConfigRemote, removePathMiddlewares, and removeForwardAuthMiddleware", async () => {
			mocks.execAsyncRemote.mockRejectedValue(sshDown);
			const app = { appName: "my-app", serverId: "server-1" };

			await expect(
				removeTraefikConfigRemote("my-app", "server-1"),
			).rejects.toThrow("SSH connection error");
			await expect(
				removePathMiddlewares(app as unknown as ApplicationNested, 1),
			).rejects.toThrow("SSH connection error");
			await expect(
				removeForwardAuthMiddleware(app as unknown as ApplicationNested, 1),
			).rejects.toThrow("SSH connection error");
		});

		it("skips writing middlewares.yml when path middlewares are absent, ignores missing local file, and throws on broken local YAML", async () => {
			const dynamicDir = path.join(cwd, ".docker", "traefik", "dynamic");
			fs.mkdirSync(dynamicDir, { recursive: true });
			const localMwPath = path.join(dynamicDir, "middlewares.yml");
			const localApp = { appName: "my-app", serverId: null };

			// Local missing file is not an error and does not create the file.
			await expect(
				removePathMiddlewares(localApp as unknown as ApplicationNested, 1),
			).resolves.toBeUndefined();
			expect(fs.existsSync(localMwPath)).toBe(false);
			await expect(
				removeForwardAuthMiddleware(
					localApp as unknown as ApplicationNested,
					1,
				),
			).resolves.toBeUndefined();

			// Local malformed YAML throws.
			fs.writeFileSync(localMwPath, "http: [unclosed", "utf8");
			await expect(
				removePathMiddlewares(localApp as unknown as ApplicationNested, 1),
			).rejects.toThrow();
			await expect(
				removeForwardAuthMiddleware(
					localApp as unknown as ApplicationNested,
					1,
				),
			).rejects.toThrow();

			// Remote middlewares without matching keys do not rewrite the file.
			fs.writeFileSync(
				path.join(remoteDir, "middlewares.yml"),
				stringify({
					http: {
						middlewares: { "other-mw": { addPrefix: { prefix: "/a" } } },
					},
				}),
			);
			const remoteApp = { appName: "my-app", serverId: "server-1" };
			await removePathMiddlewares(remoteApp as unknown as ApplicationNested, 9);
			expect(mocks.writeFileRemote).not.toHaveBeenCalled();
		});

		it("removes the route file before middlewares in removeDomain and keeps middlewares if route removal fails", async () => {
			const order: string[] = [];
			const myAppConfig = {
				http: {
					routers: {
						"my-app-router-1": {
							rule: "Host(`app.example.com`)",
							service: "my-app-service-1",
						},
					},
					services: {
						"my-app-service-1": {
							loadBalancer: { servers: [{ url: "http://my-app:3000" }] },
						},
					},
				},
			};
			const mwConfig = {
				http: {
					middlewares: {
						"stripprefix-my-app-1": { stripPrefix: { prefixes: ["/api"] } },
					},
				},
			};
			fs.writeFileSync(
				path.join(remoteDir, "my-app.yml"),
				stringify(myAppConfig),
			);
			fs.writeFileSync(
				path.join(remoteDir, "middlewares.yml"),
				stringify(mwConfig),
			);

			mocks.execAsyncRemote.mockImplementation(
				async (_serverId: string, command: string) => {
					if (command.startsWith("rm -f ")) {
						order.push("rm-route");
					} else if (command.includes("middlewares.yml")) {
						order.push("read-middlewares");
					} else {
						order.push("read-route");
					}
					return runOnServer(_serverId, command);
				},
			);
			mocks.writeFileRemote.mockImplementation(
				async (_serverId: string, filePath: string, content: string) => {
					order.push(`write:${path.basename(filePath)}`);
					fs.writeFileSync(
						filePath.replace("/etc/dokploy/traefik/dynamic", remoteDir),
						content,
					);
				},
			);

			const app = { appName: "my-app", serverId: "server-1" };
			await removeDomain(app as unknown as ApplicationNested, 1);

			expect(order.indexOf("rm-route")).toBeGreaterThan(-1);
			expect(order.indexOf("read-middlewares")).toBeGreaterThan(
				order.indexOf("rm-route"),
			);
			expect(fs.existsSync(path.join(remoteDir, "my-app.yml"))).toBe(false);

			// If removing the route file fails, middlewares must remain untouched.
			fs.writeFileSync(
				path.join(remoteDir, "my-app.yml"),
				stringify(myAppConfig),
			);
			fs.writeFileSync(
				path.join(remoteDir, "middlewares.yml"),
				stringify(mwConfig),
			);
			mocks.writeFileRemote.mockClear();
			mocks.execAsyncRemote.mockImplementation(
				async (_serverId: string, command: string) => {
					if (command.startsWith("rm -f ")) {
						throw sshDown;
					}
					return runOnServer(_serverId, command);
				},
			);

			await expect(
				removeDomain(app as unknown as ApplicationNested, 1),
			).rejects.toThrow("SSH connection error");
			expect(mocks.writeFileRemote).not.toHaveBeenCalled();
		});

		it("keeps the app file when removing the last HTTP domain if tcp, udp, or tls sections are present", async () => {
			const dynamicDir = path.join(cwd, ".docker", "traefik", "dynamic");
			fs.mkdirSync(dynamicDir, { recursive: true });
			const configPath = path.join(dynamicDir, "my-app.yml");
			fs.writeFileSync(
				configPath,
				stringify({
					http: {
						routers: {
							"my-app-router-1": {
								rule: "Host(`app.example.com`)",
								service: "my-app-service-1",
							},
						},
						services: {
							"my-app-service-1": {
								loadBalancer: { servers: [{ url: "http://my-app:3000" }] },
							},
						},
					},
					tcp: {
						routers: {
							"my-tcp": { rule: "HostSNI(`*`)", service: "my-tcp-svc" },
						},
					},
				}),
			);

			await removeDomain(
				{ appName: "my-app", serverId: null } as unknown as ApplicationNested,
				1,
			);

			expect(fs.existsSync(configPath)).toBe(true);
			const remaining = parse(fs.readFileSync(configPath, "utf8")) as Record<
				string,
				unknown
			>;
			expect(remaining.http).toBeUndefined();
			expect(remaining.tcp).toBeDefined();
		});

		it("passes SERVER_ACTION_TIMEOUT_MS to remote Traefik commands", async () => {
			mocks.execAsyncRemote.mockResolvedValue({ stdout: "", stderr: "" });
			mocks.writeFileRemote.mockResolvedValue(undefined);

			await loadOrCreateConfigRemote("server-1", "my-app");
			await loadRemoteMiddlewares("server-1");
			await removeTraefikConfigRemote("my-app", "server-1");
			await writeTraefikConfigRemote(sampleConfig, "my-app", "server-1");
			await writeConfigRemote("server-1", "my-app", "http: {}\n");

			for (const call of mocks.execAsyncRemote.mock.calls) {
				expect(call[3]).toMatchObject({ timeoutMs: SERVER_ACTION_TIMEOUT_MS });
			}
			for (const call of mocks.writeFileRemote.mock.calls) {
				expect(call[3]).toMatchObject({ timeoutMs: SERVER_ACTION_TIMEOUT_MS });
			}
		});
	});
});
