import { describe, expect, it, vi } from "vitest";

const sshMocks = vi.hoisted(() => ({
	findServerById: vi.fn(),
	resolveServerDestinationHost: vi.fn(),
	lastWritten: null as string | Buffer | null,
	triggerEpipe: false,
	exitCode: 0,
	stderrData: "",
}));

vi.mock("@dokploy/server/services/server", () => ({
	findServerById: sshMocks.findServerById,
}));

vi.mock("@dokploy/server/utils/servers/destination", () => ({
	resolveServerDestinationHost: sshMocks.resolveServerDestinationHost,
}));

vi.mock("ssh2", async () => {
	const { EventEmitter } = await import("node:events");
	class MockStream extends EventEmitter {
		stderr = new EventEmitter();
		end(data?: string | Buffer) {
			sshMocks.lastWritten = data ?? null;
			if (sshMocks.triggerEpipe) {
				const err = Object.assign(new Error("write EPIPE"), { code: "EPIPE" });
				this.emit("error", err);
			}
			if (sshMocks.stderrData) {
				this.stderr.emit("data", Buffer.from(sshMocks.stderrData));
			}
			this.emit("close", sshMocks.exitCode, "");
		}
	}

	class MockClient extends EventEmitter {
		connect() {
			queueMicrotask(() => this.emit("ready"));
			return this;
		}
		exec(
			_cmd: string,
			cb: (err: Error | undefined, stream: MockStream) => void,
		) {
			cb(undefined, new MockStream());
		}
		end() {}
		destroy() {}
	}

	return { Client: MockClient };
});

const {
	ExecError,
	execAsync,
	execAsyncRemote,
	execAsyncStream,
	execFileAsync,
} = await import("@dokploy/server/utils/process/execAsync");

describe("process stdin input (string & Buffer) and EPIPE handling", () => {
	it("passes string and Buffer stdin cleanly in execAsync", async () => {
		const strResult = await execAsync("cat", { input: "hello-secret\n" });
		expect(strResult.stdout).toBe("hello-secret\n");

		const buf = Buffer.from([0x00, 0x01, 0x7f, 0xff, 0x41, 0x42]);
		const bufResult = await execAsync("wc -c | tr -d ' '", { input: buf });
		expect(bufResult.stdout.trim()).toBe(String(buf.length));
	});

	it("passes string and Buffer stdin cleanly in execAsyncStream", async () => {
		const chunks: string[] = [];
		const result = await execAsyncStream("cat", (chunk) => chunks.push(chunk), {
			input: "streamed-secret\n",
		});
		expect(result.stdout).toBe("streamed-secret\n");
		expect(chunks.join("")).toBe("streamed-secret\n");

		const buf = Buffer.from("buffer-payload");
		const bufResult = await execAsyncStream("cat", undefined, { input: buf });
		expect(bufResult.stdout).toBe("buffer-payload");
	});

	it("passes string and Buffer stdin cleanly in execFileAsync", async () => {
		const result = await execFileAsync("/bin/sh", ["-c", "cat"], {
			input: Buffer.from("execfile-payload"),
		});
		expect(result.stdout).toBe("execfile-payload");
	});

	it("ignores EPIPE when a local command exits early and surfaces its real exit code and stderr", async () => {
		// Large payload written to a process that exits immediately with code 42.
		const bigInput = Buffer.alloc(512 * 1024, 0x61);

		const err1 = await execAsync("echo real-failure >&2; exit 42", {
			input: bigInput,
		}).catch((e) => e);
		expect(err1).toBeInstanceOf(ExecError);
		expect(err1.exitCode).toBe(42);
		expect(err1.stderr).toContain("real-failure");

		const err2 = await execAsyncStream(
			"echo stream-failure >&2; exit 17",
			undefined,
			{ input: bigInput },
		).catch((e) => e);
		expect(err2).toBeInstanceOf(ExecError);
		expect(err2.exitCode).toBe(17);
		expect(err2.stderr).toContain("stream-failure");
	});

	it("passes Buffer input in execAsyncRemote and ignores EPIPE in favor of remote exit code", async () => {
		sshMocks.findServerById.mockResolvedValue({
			serverId: "srv-1",
			sshKeyId: "key-1",
			port: 22,
			username: "root",
			sshKey: { privateKey: "test-key" },
		});
		sshMocks.resolveServerDestinationHost.mockResolvedValue("127.0.0.1");
		sshMocks.triggerEpipe = false;
		sshMocks.exitCode = 0;
		sshMocks.stderrData = "";

		const payload = Buffer.from([1, 2, 3, 4]);
		await execAsyncRemote("srv-1", "cat > /dev/null", undefined, {
			input: payload,
		});
		expect(sshMocks.lastWritten).toEqual(payload);

		sshMocks.triggerEpipe = true;
		sshMocks.exitCode = 1;
		sshMocks.stderrData = "age: error: no identity matched\n";
		const remoteErr = await execAsyncRemote("srv-1", "age -d", undefined, {
			input: "AGE-SECRET-KEY-PQ-1TEST",
		}).catch((e) => e);
		expect(remoteErr).toBeInstanceOf(ExecError);
		expect(remoteErr.exitCode).toBe(1);
		expect(remoteErr.stderr).toContain("no identity matched");
	});
});
