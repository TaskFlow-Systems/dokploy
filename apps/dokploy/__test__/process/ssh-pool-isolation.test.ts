import { EventEmitter } from "node:events";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
	findServerById: vi.fn(),
	openSshChannel: vi.fn(),
	connect: vi.fn(),
	createdClients: 0,
	lastStream: null as
		| (EventEmitter & {
				stderr: EventEmitter;
				end: ReturnType<typeof vi.fn>;
		  })
		| null,
	exitCode: 0 as number | null,
	emitEpipeOnEnd: false,
	findFirstServer: vi.fn(),
	getWebServerSettings: vi.fn(),
}));

vi.mock("@dokploy/server/db", () => ({
	db: {
		query: {
			server: {
				findFirst: mocks.findFirstServer,
			},
		},
	},
}));

vi.mock("@dokploy/server/services/web-server-settings", () => ({
	getWebServerSettings: mocks.getWebServerSettings,
}));

vi.mock("@dokploy/server/lib/encryption", () => ({
	assertDecrypted: (value: string) => value,
}));

vi.mock("@dokploy/server/services/server", () => ({
	findServerById: mocks.findServerById,
}));

vi.mock("@dokploy/server/utils/servers/destination", () => ({
	resolveServerDestinationHost: vi.fn(async () => "203.0.113.20"),
}));

vi.mock("@dokploy/server/utils/process/sshPool", () => ({
	openSshChannel: mocks.openSshChannel,
	retireSshConnections: vi.fn(),
}));

vi.mock("ssh2", async () => {
	const { EventEmitter: EE } = await import("node:events");
	class Client extends EE {
		destroy = vi.fn();
		end = vi.fn();
		constructor() {
			super();
			mocks.createdClients += 1;
		}
		exec(
			_command: string,
			cb: (err: Error | null, stream: EventEmitter) => void,
		) {
			const stream = Object.assign(new EE(), {
				stderr: new EE(),
				end: vi.fn((_input?: string | Buffer) => {
					if (mocks.emitEpipeOnEnd) {
						const err = Object.assign(new Error("write EPIPE"), {
							code: "EPIPE",
						});
						stream.emit("error", err);
					}
					queueMicrotask(() => {
						if (mocks.exitCode !== 0) {
							stream.stderr.emit("data", Buffer.from("early failure"));
						} else {
							stream.emit("data", Buffer.from("ok\n"));
						}
						stream.emit("close", mocks.exitCode, "");
					});
				}),
			});
			mocks.lastStream = stream;
			cb(null, stream);
			if (stream.end.mock.calls.length === 0) {
				queueMicrotask(() => {
					stream.emit("data", Buffer.from("ok\n"));
					stream.emit("close", mocks.exitCode, "");
				});
			}
		}
		connect(config: unknown) {
			mocks.connect(config);
			queueMicrotask(() => this.emit("ready"));
			return this;
		}
	}
	return { default: { utils: { sftp: { STATUS_CODE: {} } } }, Client };
});

const { execAsyncRemote } = await import(
	"@dokploy/server/utils/process/execAsync"
);
const { createBuildRunner } = await import(
	"@dokploy/server/utils/process/build-process"
);

const REMOTE_SERVER = {
	serverId: "srv-1",
	port: 22,
	username: "root",
	sshKeyId: "key-1",
	sshKey: { privateKey: "test-private-key" },
};

describe("sshPool isolation for builds, stdin and timed commands", () => {
	beforeEach(() => {
		vi.clearAllMocks();
		mocks.createdClients = 0;
		mocks.lastStream = null;
		mocks.exitCode = 0;
		mocks.emitEpipeOnEnd = false;
		mocks.findServerById.mockResolvedValue(REMOTE_SERVER);
		mocks.findFirstServer.mockResolvedValue({ buildTimeoutMinutes: 5 });
	});

	it("routes short control-plane calls without input or timeoutMs through openSshChannel", async () => {
		const channel = Object.assign(new EventEmitter(), {
			stderr: new EventEmitter(),
		});
		const client = new EventEmitter();
		mocks.openSshChannel.mockImplementation(async () => {
			setTimeout(() => {
				channel.emit("data", Buffer.from("pong"));
				channel.emit("close", 0);
			}, 0);
			return { client, channel };
		});

		const result = await execAsyncRemote("srv-1", "echo pong");

		expect(mocks.openSshChannel).toHaveBeenCalledTimes(1);
		expect(mocks.createdClients).toBe(0);
		expect(result.stdout).toBe("pong");
	});

	it("bypasses sshPool when options.input is provided and suppresses EPIPE so exit code is preserved", async () => {
		mocks.exitCode = 7;
		mocks.emitEpipeOnEnd = true;

		await expect(
			execAsyncRemote("srv-1", "false", undefined, {
				input: "secret-payload",
			}),
		).rejects.toMatchObject({
			name: "ExecError",
			exitCode: 7,
			stderr: "early failure",
		});

		expect(mocks.openSshChannel).not.toHaveBeenCalled();
		expect(mocks.createdClients).toBe(1);
		expect(mocks.lastStream?.end).toHaveBeenCalledWith("secret-payload");
	});

	it("bypasses sshPool when options.timeoutMs is provided", async () => {
		const result = await execAsyncRemote("srv-1", "echo timed", undefined, {
			timeoutMs: 5_000,
		});

		expect(mocks.openSshChannel).not.toHaveBeenCalled();
		expect(mocks.createdClients).toBe(1);
		expect(result.stdout).toBe("ok\n");
	});

	it("runs createBuildRunner build commands over dedicated ssh2 clients, never sshPool", async () => {
		// Cleanup call (pkill) uses control-plane; build command uses input+timeoutMs
		const channel = Object.assign(new EventEmitter(), {
			stderr: new EventEmitter(),
		});
		const client = new EventEmitter();
		mocks.openSshChannel.mockImplementation(async () => {
			setTimeout(() => channel.emit("close", 0), 0);
			return { client, channel };
		});

		const run = await createBuildRunner("application", "srv-1", "my-app");
		mocks.openSshChannel.mockClear();

		await run("echo building");

		expect(mocks.openSshChannel).not.toHaveBeenCalled();
		expect(mocks.createdClients).toBe(1);
		expect(mocks.lastStream?.end).toHaveBeenCalledWith(
			expect.stringContaining("echo building"),
		);
	});
});
