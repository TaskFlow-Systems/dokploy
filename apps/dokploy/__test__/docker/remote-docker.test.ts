import type { AddressInfo } from "node:net";
import { Server } from "ssh2";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { generateSshTestKey } from "../helpers/ssh-test-key";
import { clientKey, startDockerOverSsh } from "./fixtures/docker-over-ssh";

const mocks = vi.hoisted(() => ({
	server: {} as Record<string, unknown>,
	host: "127.0.0.1",
}));

vi.mock("@dokploy/server/constants", () => ({
	IS_DEMO: false,
	docker: {},
}));
vi.mock("@dokploy/server/services/server", () => ({
	findServerById: vi.fn(async () => mocks.server),
}));
vi.mock("@dokploy/server/utils/servers/destination", () => ({
	resolveServerDestinationHost: vi.fn(async () => mocks.host),
}));

const { getRemoteDocker } = await import(
	"@dokploy/server/utils/servers/remote-docker"
);
const { removeServiceStrict } = await import(
	"@dokploy/server/utils/docker/utils"
);

// The suite runs on Node, where docker-modem's own ssh address ("ssh:<host>:
// <port><host>") is rejected with "Invalid port in url"; `REMOTE_DOCKER_SSH_*`
// points the same calls at a real host.
const real = process.env.REMOTE_DOCKER_SSH_HOST
	? {
			host: process.env.REMOTE_DOCKER_SSH_HOST,
			port: Number(process.env.REMOTE_DOCKER_SSH_PORT ?? 22),
			privateKey: `${(process.env.REMOTE_DOCKER_SSH_KEY ?? "").trim()}\n`,
		}
	: undefined;

describe("getRemoteDocker", () => {
	let remote: Awaited<ReturnType<typeof startDockerOverSsh>>;

	beforeEach(async () => {
		remote = await startDockerOverSsh();
		mocks.host = real?.host ?? "127.0.0.1";
		mocks.server = {
			serverId: "remote-1",
			sshKeyId: "key",
			port: real?.port ?? remote.sshPort,
			username: "root",
			sshKey: { privateKey: real?.privateKey ?? clientKey },
		};
	});

	afterEach(async () => {
		await remote.close();
	});

	it("lists containers through docker system dial-stdio", async () => {
		const docker = await getRemoteDocker("remote-1");

		const containers = await docker.listContainers();

		expect(Array.isArray(containers)).toBe(true);
		if (!real) {
			expect(containers).toMatchObject([{ Id: "abc", State: "running" }]);
			expect(remote.commands).toEqual(["docker system dial-stdio"]);
		}
	});

	it("answers several calls, each over its own connection", async () => {
		const docker = await getRemoteDocker("remote-1");

		const version = await docker.version();
		const again = await docker.listContainers({ all: true });

		expect(version).toHaveProperty("Version");
		expect(Array.isArray(again)).toBe(true);
		if (!real) {
			expect(remote.requests).toEqual([
				"GET /version",
				"GET /containers/json?all=true",
			]);
		}
	});

	it("passes an error from the daemon on", async () => {
		const docker = await getRemoteDocker("remote-1");

		await expect(docker.getContainer("missing").inspect()).rejects.toThrow(
			/404/,
		);
	});

	it("completes a call with timeoutMs without uncaught exceptions", async () => {
		const uncaught: unknown[] = [];
		const unhandled: unknown[] = [];
		const onUncaught = (error: unknown) => uncaught.push(error);
		const onUnhandled = (reason: unknown) => unhandled.push(reason);
		process.on("uncaughtException", onUncaught);
		process.on("unhandledRejection", onUnhandled);
		try {
			const docker = await getRemoteDocker("remote-1", { timeoutMs: 2_000 });

			const version = await docker.version();
			expect(version).toHaveProperty("Version");
			if (!real) {
				expect(version).toMatchObject({ Version: "29.9.3" });
			}
			await new Promise((resolve) => setTimeout(resolve, 100));
			expect(uncaught).toEqual([]);
			expect(unhandled).toEqual([]);
		} finally {
			process.off("uncaughtException", onUncaught);
			process.off("unhandledRejection", onUnhandled);
		}
	}, 5_000);

	it("times out and closes the SSH connection when the server opens the channel and never responds", async () => {
		const silent = await startDockerOverSsh({ hangResponse: true });
		const uncaught: unknown[] = [];
		const unhandled: unknown[] = [];
		const onUncaught = (error: unknown) => uncaught.push(error);
		const onUnhandled = (reason: unknown) => unhandled.push(reason);
		process.on("uncaughtException", onUncaught);
		process.on("unhandledRejection", onUnhandled);
		try {
			mocks.host = "127.0.0.1";
			mocks.server = {
				serverId: "remote-silent",
				sshKeyId: "key",
				port: silent.sshPort,
				username: "root",
				sshKey: { privateKey: clientKey },
			};

			const docker = await getRemoteDocker("remote-silent", { timeoutMs: 300 });
			const startedAt = Date.now();
			await expect(docker.version()).rejects.toThrow();
			expect(Date.now() - startedAt).toBeLessThan(2_000);
			expect(silent.requestReceived).toBe(true);
			await expect(
				Promise.race([
					silent.clientClosed.then(() => "closed"),
					new Promise((resolve) => setTimeout(() => resolve("open"), 1_000)),
				]),
			).resolves.toBe("closed");
			expect(uncaught).toEqual([]);
			expect(unhandled).toEqual([]);
		} finally {
			process.off("uncaughtException", onUncaught);
			process.off("unhandledRejection", onUnhandled);
			await silent.close();
		}
	}, 5_000);

	it("times out when the network goes silent after the channel opens", async () => {
		const blackhole = await startDockerOverSsh({ blackholeAfterOpen: true });
		const uncaught: unknown[] = [];
		const unhandled: unknown[] = [];
		const onUncaught = (error: unknown) => uncaught.push(error);
		const onUnhandled = (reason: unknown) => unhandled.push(reason);
		process.on("uncaughtException", onUncaught);
		process.on("unhandledRejection", onUnhandled);
		try {
			mocks.host = "127.0.0.1";
			mocks.server = {
				serverId: "remote-blackhole",
				sshKeyId: "key",
				port: blackhole.sshPort,
				username: "root",
				sshKey: { privateKey: clientKey },
			};

			const docker = await getRemoteDocker("remote-blackhole", {
				timeoutMs: 300,
			});
			const startedAt = Date.now();
			await expect(docker.version()).rejects.toThrow();
			expect(Date.now() - startedAt).toBeLessThan(2_000);
			expect(blackhole.requestReceived).toBe(true);
			expect(blackhole.blackholed).toBe(true);
			await expect(
				Promise.race([
					blackhole.proxyClientClosed.then(() => "closed"),
					new Promise((resolve) => setTimeout(() => resolve("open"), 1_000)),
				]),
			).resolves.toBe("closed");
			expect(uncaught).toEqual([]);
			expect(unhandled).toEqual([]);
		} finally {
			process.off("uncaughtException", onUncaught);
			process.off("unhandledRejection", onUnhandled);
			await blackhole.close();
		}
	}, 5_000);

	it("times out and closes the SSH connection when exec hangs after auth", async () => {
		const hostKey = generateSshTestKey();
		let execReached = false;
		let clientClosed!: () => void;
		const closedPromise = new Promise<void>((resolve) => {
			clientClosed = resolve;
		});
		const hungSsh = new Server({ hostKeys: [hostKey] }, (client) => {
			client.on("error", () => {});
			client.on("close", () => clientClosed());
			client.on("authentication", (ctx) => ctx.accept());
			client.on("ready", () => {
				client.on("session", (accept) => {
					accept().on("exec", () => {
						execReached = true;
						// Deliberately hang after SSH auth without opening the exec channel.
					});
				});
			});
		});
		await new Promise<void>((resolve) =>
			hungSsh.listen(0, "127.0.0.1", () => resolve()),
		);
		try {
			mocks.host = "127.0.0.1";
			mocks.server = {
				serverId: "remote-hung",
				sshKeyId: "key",
				port: (hungSsh.address() as AddressInfo).port,
				username: "root",
				sshKey: { privateKey: clientKey },
			};

			const docker = await getRemoteDocker("remote-hung", { timeoutMs: 500 });
			await expect(docker.version()).rejects.toThrow(
				/Timed out after 500ms waiting for Docker SSH channel/,
			);
			expect(execReached).toBe(true);
			await expect(
				Promise.race([
					closedPromise.then(() => "closed"),
					new Promise((resolve) => setTimeout(() => resolve("open"), 1_000)),
				]),
			).resolves.toBe("closed");
		} finally {
			await new Promise((resolve) => hungSsh.close(() => resolve(null)));
		}
	}, 10_000);

	it("does not fire the channel timeout after connect throws on an invalid private key", async () => {
		const uncaught: unknown[] = [];
		const unhandled: unknown[] = [];
		const onUncaught = (error: unknown) => uncaught.push(error);
		const onUnhandled = (reason: unknown) => unhandled.push(reason);
		process.on("uncaughtException", onUncaught);
		process.on("unhandledRejection", onUnhandled);
		try {
			mocks.host = "127.0.0.1";
			mocks.server = {
				serverId: "remote-bad-key",
				sshKeyId: "key",
				port: remote.sshPort,
				username: "root",
				sshKey: { privateKey: "not-a-valid-private-key" },
			};

			const docker = await getRemoteDocker("remote-bad-key", {
				timeoutMs: 100,
			});
			await expect(docker.version()).rejects.toThrow(/Cannot parse privateKey/);

			await new Promise((resolve) => setTimeout(resolve, 250));
			expect(uncaught).toEqual([]);
			expect(unhandled).toEqual([]);
		} finally {
			process.off("uncaughtException", onUncaught);
			process.off("unhandledRejection", onUnhandled);
		}
	}, 10_000);

	it("removeServiceStrict succeeds on 200 and 404, throws on 503, and enforces timeoutMs", async () => {
		if (real) return;

		await expect(
			removeServiceStrict("existing-service", "remote-1"),
		).resolves.toBeUndefined();
		await expect(
			removeServiceStrict("missing-service", "remote-1"),
		).resolves.toBeUndefined();
		await expect(removeServiceStrict("not-swarm", "remote-1")).rejects.toThrow(
			/503/,
		);

		const silent = await startDockerOverSsh({ hangResponse: true });
		try {
			mocks.host = "127.0.0.1";
			mocks.server = {
				serverId: "remote-silent-rm",
				sshKeyId: "key",
				port: silent.sshPort,
				username: "root",
				sshKey: { privateKey: clientKey },
			};
			const startedAt = Date.now();
			await expect(
				removeServiceStrict("existing-service", "remote-silent-rm", {
					timeoutMs: 300,
				}),
			).rejects.toThrow();
			expect(Date.now() - startedAt).toBeLessThan(2_000);
		} finally {
			await silent.close();
		}
	}, 10_000);
});
