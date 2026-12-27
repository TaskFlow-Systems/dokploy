import { once } from "node:events";
import { mkdtempSync, rmSync, type WriteStream } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
	defaultCommand,
	serverSetup,
} from "@dokploy/server/setup/server-setup";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
	exit: { code: 0 as number | null, sendCode: true },
	connection: "ok" as "ok" | "refused" | "lostDuringSetup",
	connectConfig: undefined as Record<string, unknown> | undefined,
	serverType: "deploy" as "deploy" | "build",
	updateDeploymentStatus: vi.fn(),
	deployAgent: vi.fn(),
	clientEnd: vi.fn(),
	logDir: "",
	logFiles: [] as WriteStream[],
}));

vi.mock("node:fs", async (importOriginal) => {
	const fs = await importOriginal<typeof import("node:fs")>();
	const createWriteStream = (
		...args: Parameters<typeof fs.createWriteStream>
	) => {
		const file = fs.createWriteStream(...args);
		mocks.logFiles.push(file);
		return file;
	};
	return { ...fs, createWriteStream, default: { ...fs, createWriteStream } };
});

const socketError = (message: string) =>
	Object.assign(new Error(message), { level: "client-socket" });

vi.mock("ssh2", async () => {
	const { EventEmitter } = await import("node:events");
	class Client extends EventEmitter {
		end = mocks.clientEnd;
		connect(config: Record<string, unknown>) {
			mocks.connectConfig = config;
			setImmediate(() => {
				if (mocks.connection === "refused") {
					this.emit("error", socketError("connect ECONNREFUSED"));
					return;
				}
				this.emit("ready");
			});
			return this;
		}
		exec(
			_command: string,
			callback: (
				err: Error | undefined,
				stream: InstanceType<typeof EventEmitter>,
			) => void,
		) {
			const stream = Object.assign(new EventEmitter(), {
				stderr: new EventEmitter(),
			});
			callback(undefined, stream);
			setImmediate(() => {
				stream.emit("data", Buffer.from("step output\n"));
				if (mocks.connection === "lostDuringSetup") {
					// ssh2 reports a reset socket on the client, then closes its channels.
					this.emit("error", socketError("read ECONNRESET"));
					stream.emit("close");
					return;
				}
				if (mocks.exit.sendCode) {
					stream.emit("close", mocks.exit.code);
				} else {
					stream.emit("close");
				}
			});
		}
	}
	return { Client };
});

vi.mock("@dokploy/server/services/server", async (importOriginal) => ({
	...(await importOriginal<object>()),
	findServerById: vi.fn(async () => ({
		serverId: "srv_1",
		name: "edge",
		serverType: mocks.serverType,
		sshKeyId: "key_1",
		sshKey: { privateKey: "fake-private-key" },
		port: 22,
		username: "root",
		command: "",
		metricsConfig: { server: {}, containers: {} },
	})),
	updateServerById: vi.fn(),
}));

vi.mock("@dokploy/server/services/deployment", async (importOriginal) => ({
	...(await importOriginal<object>()),
	createServerDeployment: vi.fn(async () => ({
		deploymentId: "dep_1",
		logPath: path.join(mocks.logDir, "setup.log"),
	})),
	updateDeploymentStatus: mocks.updateDeploymentStatus,
}));

vi.mock(
	"@dokploy/server/utils/filesystem/directory",
	async (importOriginal) => ({
		...(await importOriginal<object>()),
		recreateDirectory: vi.fn(),
	}),
);

vi.mock("@dokploy/server/setup/monitoring-setup", async (importOriginal) => ({
	...(await importOriginal<object>()),
	deployAgent: mocks.deployAgent,
	setupMonitoring: vi.fn(),
}));

vi.mock(
	"@dokploy/server/utils/servers/destination",
	async (importOriginal) => ({
		...(await importOriginal<object>()),
		assertServerDestinationAllowed: vi.fn(),
		resolveServerDestinationHost: vi.fn(async () => "203.0.113.10"),
	}),
);

const runSetup = async () => {
	const output: string[] = [];
	const error = await serverSetup("srv_1", (data) =>
		output.push(String(data)),
	).then(
		() => null,
		(err: unknown) => err as Error,
	);
	return { error, log: output.join("") };
};

describe("server setup and the exit code of its script", () => {
	beforeEach(() => {
		vi.clearAllMocks();
		mocks.logDir = mkdtempSync(path.join(tmpdir(), "server-setup-exit-"));
		vi.spyOn(console, "log").mockImplementation(() => {});
		mocks.exit.code = 0;
		mocks.exit.sendCode = true;
		mocks.connection = "ok";
		mocks.connectConfig = undefined;
		mocks.serverType = "deploy";
	});

	afterEach(async () => {
		// serverSetup ends its log without waiting for it, and a log still being
		// written makes the removal fail with ENOTEMPTY.
		await Promise.all(
			mocks.logFiles
				.splice(0)
				.map((file) => file.closed || once(file, "close")),
		);
		rmSync(mocks.logDir, { recursive: true, force: true });
	});

	it("reports success only after the script exits with 0", async () => {
		const { error, log } = await runSetup();

		expect(error).toBeNull();
		expect(mocks.updateDeploymentStatus).toHaveBeenCalledWith("dep_1", "done");
		expect(mocks.updateDeploymentStatus).not.toHaveBeenCalledWith(
			"dep_1",
			"error",
		);
		expect(log).toContain("Installing Server Dependencies: 🔄");
		expect(log.indexOf("step output")).toBeGreaterThan(-1);
		expect(log.indexOf("Installing Server Dependencies: ✅")).toBeGreaterThan(
			log.indexOf("step output"),
		);
		expect(log).toContain("Setup Server: ✅");
		expect(mocks.deployAgent).not.toHaveBeenCalled();
		expect(mocks.clientEnd).toHaveBeenCalled();
	});

	it("sends keepalives, so a dead network ends the setup", async () => {
		await runSetup();

		expect(mocks.connectConfig).toMatchObject({
			keepaliveInterval: expect.any(Number),
			keepaliveCountMax: expect.any(Number),
		});
	});

	it("labels a build server's dependencies the same way", async () => {
		mocks.serverType = "build";

		const { error, log } = await runSetup();

		expect(error).toBeNull();
		expect(log).toContain("Installing Build Server Dependencies: 🔄");
		expect(log).toContain("Installing Build Server Dependencies: ✅");
	});

	it.each([1, 127])(
		"fails the setup when the script exits with %i",
		async (code) => {
			mocks.exit.code = code;

			const { error, log } = await runSetup();

			expect(error?.message).toContain(`exit code ${code}`);
			expect(mocks.updateDeploymentStatus).toHaveBeenCalledWith(
				"dep_1",
				"error",
			);
			expect(mocks.updateDeploymentStatus).not.toHaveBeenCalledWith(
				"dep_1",
				"done",
			);
			expect(log).toContain("step output");
			expect(log).toContain("❌");
			expect(log).not.toContain("✅");
			expect(mocks.clientEnd).toHaveBeenCalled();
		},
	);

	it.each([
		["without an exit code", false, 0],
		["with a null exit code", true, null],
	] as const)(
		"fails the setup when the channel closes %s",
		async (_label, sendCode, code) => {
			mocks.exit.sendCode = sendCode;
			mocks.exit.code = code;

			const { error, log } = await runSetup();

			expect(error?.message).toContain("without an exit code");
			expect(mocks.updateDeploymentStatus).toHaveBeenCalledWith(
				"dep_1",
				"error",
			);
			expect(log).not.toContain("✅");
			expect(mocks.clientEnd).toHaveBeenCalled();
		},
	);

	it("says the connection was lost when it drops while the script runs", async () => {
		mocks.connection = "lostDuringSetup";

		const { error, log } = await runSetup();

		expect(error?.message).toContain("SSH connection lost during setup");
		expect(log).toContain("step output");
		expect(log).toContain("while setup was running");
		expect(log).not.toContain("failed before setup could run");
		expect(log).not.toContain("✅");
		expect(mocks.updateDeploymentStatus).toHaveBeenCalledWith("dep_1", "error");
	});

	it("keeps the connection hints when it fails before the script starts", async () => {
		mocks.connection = "refused";

		const { error, log } = await runSetup();

		expect(error?.message).toContain("SSH connection error");
		expect(log).toContain("failed before setup could run");
		expect(log).not.toContain("✅");
	});
});

describe("default setup script", () => {
	// A bare `exit` returns the status of the last command, an `echo`, so an
	// unsupported system would end the script with 0 and pass the exit check.
	it.each([false, true])(
		"never stops with a bare exit (build server: %s)",
		(isBuildServer) => {
			const script = defaultCommand(isBuildServer);

			expect(script).toContain("only supports");
			expect(script).not.toMatch(/^\s*exit\s*;?\s*$/m);
		},
	);
});
