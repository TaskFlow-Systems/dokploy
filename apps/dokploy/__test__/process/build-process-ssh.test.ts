import { spawn } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import ssh2 from "ssh2";
import {
	afterAll,
	beforeAll,
	beforeEach,
	describe,
	expect,
	it,
	vi,
} from "vitest";

const sshState = vi.hoisted(() => ({
	port: 0,
	privateKey: "",
	truncateBeforeBytes: null as number | null,
	lastExecCommand: "",
}));

vi.mock("@dokploy/server/db", () => ({
	db: {
		query: {
			server: {
				findFirst: vi.fn(async () => ({ buildTimeoutMinutes: 5 })),
			},
		},
		update: vi.fn(() => ({
			set: () => ({ where: vi.fn() }),
		})),
	},
}));
vi.mock("@dokploy/server/services/web-server-settings", () => ({
	getWebServerSettings: vi.fn(async () => ({ buildTimeoutMinutes: 5 })),
}));
vi.mock("@dokploy/server/services/server", () => ({
	findServerById: vi.fn(async () => ({
		serverId: "ssh-test-server",
		sshKeyId: "ssh-key-1",
		sshKey: { privateKey: sshState.privateKey },
		ipAddress: "127.0.0.1",
		port: sshState.port,
		username: "root",
	})),
}));
vi.mock("@dokploy/server/lib/encryption", () => ({
	assertDecrypted: (value: string) => value,
}));
vi.mock("@dokploy/server/utils/servers/destination", () => ({
	resolveServerDestinationHost: vi.fn(async () => "127.0.0.1"),
}));

import {
	BUILD_SCRIPT_INCOMPLETE_EXIT_CODE,
	BUILD_SCRIPT_INCOMPLETE_MESSAGE,
	createBuildRunner,
	IncompleteBuildScriptError,
	wrapBuildCommand,
} from "@dokploy/server/utils/process/build-process";
import { ExecError } from "@dokploy/server/utils/process/ExecError";
import { execAsync } from "@dokploy/server/utils/process/execAsync";

const activeClients = new Set<ssh2.Connection>();

let server: ssh2.Server;

beforeAll(async () => {
	const hostKey = generateKeyPairSync("rsa", {
		modulusLength: 2048,
	}).privateKey.export({
		type: "pkcs1",
		format: "pem",
	});
	const clientKey = generateKeyPairSync("rsa", {
		modulusLength: 2048,
	}).privateKey.export({
		type: "pkcs1",
		format: "pem",
	});
	sshState.privateKey = String(clientKey);

	server = new ssh2.Server({ hostKeys: [hostKey] }, (client) => {
		activeClients.add(client);
		client.on("close", () => activeClients.delete(client));
		client.on("authentication", (ctx) => ctx.accept());
		client.on("ready", () => {
			client.on("session", (accept) => {
				const session = accept();
				session.on("exec", (acceptExec, _rejectExec, info) => {
					sshState.lastExecCommand = info.command;
					const stream = acceptExec();
					const child = spawn("/bin/sh", ["-c", info.command], {
						stdio: ["pipe", "pipe", "pipe"],
					});
					let forwarded = 0;
					stream.on("data", (chunk: Buffer) => {
						const limit = sshState.truncateBeforeBytes;
						if (limit === null) {
							child.stdin.write(chunk);
							return;
						}
						const remaining = limit - forwarded;
						if (remaining > 0) {
							child.stdin.write(chunk.subarray(0, remaining));
							forwarded += Math.min(remaining, chunk.length);
						}
						if (forwarded >= limit) {
							child.stdin.end();
						}
					});
					stream.on("end", () => {
						if (!child.stdin.writableEnded) {
							child.stdin.end();
						}
					});
					child.stdin.on("error", () => {});
					child.stdout.pipe(stream, { end: false });
					child.stderr.pipe(stream.stderr, { end: false });
					child.on("close", (code) => {
						stream.exit(code ?? 1);
						stream.end();
					});
				});
			});
		});
	});

	await new Promise<void>((resolve) => {
		server.listen(0, "127.0.0.1", () => {
			const addr = server.address();
			if (addr && typeof addr !== "string") {
				sshState.port = addr.port;
			}
			resolve();
		});
	});
});

afterAll(async () => {
	for (const client of activeClients) {
		client.end();
	}
	activeClients.clear();
	if (!server) return;
	await new Promise<void>((resolve) => server.close(() => resolve()));
});

beforeEach(() => {
	sshState.truncateBeforeBytes = null;
	sshState.lastExecCommand = "";
});

// dokploy-tests has no OpenSSH sshd binary, so this exercises execAsyncRemote
// over real SSH2 loopback transport backed by ssh2.Server and /bin/sh -c.
describe("createBuildRunner over real SSH2 transport", () => {
	it.each([
		["200 KB", 200 * 1024],
		["2 MB", 2 * 1024 * 1024],
	])(
		"runs a %s script over SSH2 without hitting MAX_ARG_STRLEN",
		async (_label, size) => {
			const run = await createBuildRunner(
				"compose",
				"ssh-test-server",
				"ssh-app",
			);
			const secret = `SECRET_${size}_VALUE`;
			const script = `set -e; # ${"x".repeat(size)}\nprintf '%s\\n' '${secret}'\n`;

			const result = await run(script);

			expect(result.stdout).toBe(`${secret}\n`);
			expect(sshState.lastExecCommand.length).toBeLessThan(1024);
			expect(sshState.lastExecCommand).not.toContain(secret);
		},
	);

	it("preserves special characters, exit codes and hides the script from ExecError", async () => {
		const run = await createBuildRunner(
			"application",
			"ssh-test-server",
			"ssh-app",
		);
		const secret = "TOP_SECRET_!$'\"`\\привет\nстрока2";
		const quotedSecret = `'${secret.replaceAll("'", "'\\''")}'`;
		const script = [
			"set -e",
			`printf '%s\\n' before-${quotedSecret}`,
			"cat",
			"exit 19",
		].join("\n");

		const error = await run(script).catch((err) => err);

		expect(error).toBeInstanceOf(ExecError);
		expect(error.exitCode).toBe(19);
		expect(error.stdout).toBe(`before-${secret}\n`);
		expect(error.command).not.toContain("TOP_SECRET");
		expect(error.message).not.toContain("TOP_SECRET");
	});

	it("runs nothing when SSH stdin is cut before the end marker", async () => {
		const markerFile = path.join(os.tmpdir(), `dk-ssh-cut-${Date.now()}`);
		try {
			const run = await createBuildRunner(
				"compose",
				"ssh-test-server",
				"ssh-app",
			);
			sshState.truncateBeforeBytes = 40;
			const script = `echo ran > '${markerFile}'\necho after\n`;

			const error = await run(script).catch((err) => err);

			expect(error).toBeInstanceOf(IncompleteBuildScriptError);
			expect(error).toBeInstanceOf(ExecError);
			expect(error.exitCode).toBe(BUILD_SCRIPT_INCOMPLETE_EXIT_CODE);
			expect(error.didCommandFinish()).toBe(false);
			expect(error.message).toBe(BUILD_SCRIPT_INCOMPLETE_MESSAGE);
			expect(fs.existsSync(markerFile)).toBe(false);
		} finally {
			fs.rmSync(markerFile, { force: true });
		}
	});
});

describe("createBuildRunner local execution (unmocked execAsync)", () => {
	it.each([
		["200 KB", 200 * 1024],
		["2 MB", 2 * 1024 * 1024],
	])("runs a %s script locally through execWithSpawn", async (_label, size) => {
		const run = await createBuildRunner("application", null, "local-app");
		const secret = `LOCAL_SECRET_${size}`;
		const script = `set -e; # ${"y".repeat(size)}\nprintf '%s\\n' '${secret}'\n`;

		const result = await run(script);

		expect(result.stdout).toBe(`${secret}\n`);
	});

	it("returns exit 97 and runs nothing when local stdin is cut", async () => {
		const markerFile = path.join(os.tmpdir(), `dk-local-cut-${Date.now()}`);
		try {
			const script = `echo ran > '${markerFile}'\necho after\n`;
			const wrapped = wrapBuildCommand(script, "local-app", 30, "/bin/sh");
			const error = await execAsync(wrapped.command, {
				timeoutMs: 30_000,
				input: wrapped.input.slice(0, script.length),
			}).catch((err) => err);

			expect(error).toBeInstanceOf(ExecError);
			expect(error.exitCode).toBe(BUILD_SCRIPT_INCOMPLETE_EXIT_CODE);
			expect(error.stderr).toContain(BUILD_SCRIPT_INCOMPLETE_MESSAGE);
			expect(fs.existsSync(markerFile)).toBe(false);
		} finally {
			fs.rmSync(markerFile, { force: true });
		}
	});

	it("keeps the child exit code on early exit despite a 2 MB stdin pipe", async () => {
		const error = await execAsync("exit 7", {
			timeoutMs: 30_000,
			input: "z".repeat(2 * 1024 * 1024),
		}).catch((err) => err);

		expect(error).toBeInstanceOf(ExecError);
		expect(error.exitCode).toBe(7);
	});

	it("does not leak reader variables or script text in local set output", async () => {
		const run = await createBuildRunner("compose", null, "local-app");
		const secret = "LOCAL_SET_LEAK_GUARD";
		const result = await run(`# ${secret}\nset\n`);

		expect(result.stdout).not.toContain("_dokploy_s");
		expect(result.stdout).not.toContain("_dokploy_nl");
		expect(result.stdout).not.toContain(secret);
	});
});
