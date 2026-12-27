import { spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
	execAsync: vi.fn(),
	execAsyncRemote: vi.fn(),
	findServer: vi.fn(),
	getWebServerSettings: vi.fn(),
	updateWhere: vi.fn(),
	updateSet: vi.fn(),
}));

vi.mock("@dokploy/server/db", () => ({
	db: {
		query: { server: { findFirst: mocks.findServer } },
		update: vi.fn(() => ({
			set: (values: unknown) => {
				mocks.updateSet(values);
				return { where: mocks.updateWhere };
			},
		})),
	},
}));
vi.mock("@dokploy/server/services/web-server-settings", () => ({
	getWebServerSettings: mocks.getWebServerSettings,
}));
vi.mock("@dokploy/server/utils/process/execAsync", () => ({
	execAsync: mocks.execAsync,
	execAsyncRemote: mocks.execAsyncRemote,
}));

import {
	BUILD_SCRIPT_INCOMPLETE_EXIT_CODE,
	BUILD_SCRIPT_INCOMPLETE_MESSAGE,
	BuildTimeoutError,
	createBuildRunner,
	IncompleteBuildScriptError,
	killDockerBuild,
	recordBuildFailure,
	wrapBuildCommand,
} from "@dokploy/server/utils/process/build-process";
import { ExecError } from "@dokploy/server/utils/process/ExecError";

const runInShell = (script: string, input?: string, shell = "/bin/sh") =>
	spawnSync(shell, ["-c", script], {
		encoding: "utf8",
		input,
	});

const findShell = (name: string): string | null => {
	const result = spawnSync("/bin/sh", ["-c", `command -v ${name}`], {
		encoding: "utf8",
	});
	const resolved = result.stdout.trim();
	return result.status === 0 && resolved ? resolved : null;
};

const availableShells: Array<readonly [string, string]> = [
	["/bin/sh", "/bin/sh"] as const,
	...(findShell("dash") ? ([["dash", findShell("dash")!]] as const) : []),
	...(findShell("bash") ? ([["bash", findShell("bash")!]] as const) : []),
	...(findShell("zsh") ? ([["zsh", findShell("zsh")!]] as const) : []),
	...(findShell("ash") ? ([["ash", findShell("ash")!]] as const) : []),
].filter(
	(entry, index, list) =>
		list.findIndex(([name]) => name === entry[0]) === index,
);

const hasTimeout = runInShell("timeout -k 1 1 true").status === 0;

const isPkillCommand = ([, command]: unknown[]) =>
	String(command).startsWith("pkill");

const buildCalls = () =>
	mocks.execAsyncRemote.mock.calls.filter((call) => !isPkillCommand(call));

const uniqueAppName = () => `dk1-test-${randomBytes(4).toString("hex")}`;

beforeEach(() => {
	vi.clearAllMocks();
	mocks.execAsync.mockResolvedValue({ stdout: "", stderr: "" });
	mocks.execAsyncRemote.mockResolvedValue({ stdout: "", stderr: "" });
	mocks.findServer.mockResolvedValue({ buildTimeoutMinutes: 30 });
	mocks.getWebServerSettings.mockResolvedValue({ buildTimeoutMinutes: 45 });
});

afterEach(() => {
	vi.useRealTimers();
});

describe("wrapBuildCommand", () => {
	it("leaves the script unchanged for the shell", () => {
		const script = `set -e; if ! false; then echo 'a "b" $HOME \\ c!'; fi
printf '%s\\n' second-line`;

		const wrapped = wrapBuildCommand(script, "app", 60);
		const result = runInShell(wrapped.command, wrapped.input);

		expect(wrapped.command.length).toBeLessThan(1024);
		expect(wrapped.command).not.toContain("second-line");
		expect(result.status).toBe(0);
		expect(result.stdout).toBe(runInShell(script).stdout);
	});

	it("uses the login shell over ssh and /bin/sh locally", async () => {
		const remote = await createBuildRunner(
			"application",
			"build-server",
			"app",
		);
		await remote("build");
		const local = await createBuildRunner("application", null, "app");
		await local("build");

		expect(buildCalls()[0]?.[1]).toContain('"${SHELL:-sh}" -c ');
		expect(
			mocks.execAsync.mock.calls.find(
				([command]) => !String(command).startsWith("pkill"),
			)?.[0],
		).toContain('"$@" /bin/sh -c ');
	});

	it("keeps the exit code of the build", () => {
		const wrapped = wrapBuildCommand("exit 7", "app", 60);
		expect(runInShell(wrapped.command, wrapped.input).status).toBe(7);
	});

	it("still builds on a server without a usable timeout", () => {
		const wrapped = wrapBuildCommand("echo built", "app", 60);
		const result = runInShell(
			`timeout() { return 127; }; ${wrapped.command}`,
			wrapped.input,
		);

		expect(result.status).toBe(0);
		expect(result.stdout).toBe("built\n");
	});

	it.skipIf(!hasTimeout)("stops a build that runs too long", () => {
		const startedAt = Date.now();
		const wrapped = wrapBuildCommand("sleep 30", "app", 1);

		const result = runInShell(wrapped.command, wrapped.input);

		expect(result.status).toBe(124);
		expect(Date.now() - startedAt).toBeLessThan(15_000);
	});

	describe.each(availableShells)("in real shell %s", (_name, shellPath) => {
		it.each([
			["200 KB", 200 * 1024],
			["2 MB", 2 * 1024 * 1024],
		])("runs a %s script through stdin", (_label, size) => {
			const script = `# ${"a".repeat(size)}\nprintf '%s\\n' ok-after-${size}\n`;
			const wrapped = wrapBuildCommand(script, "app", 60, shellPath);

			expect(wrapped.command.length).toBeLessThan(1024);
			expect(wrapped.command).not.toContain(`ok-after-${size}`);

			const result = runInShell(wrapped.command, wrapped.input, shellPath);

			expect(result.error).toBeUndefined();
			expect(result.status).toBe(0);
			expect(result.stdout).toBe(`ok-after-${size}\n`);
		});

		it("preserves quotes, $, backticks, backslashes, !, newlines and Cyrillic", () => {
			const script = [
				"set -e",
				"val='single '\"'\"'double\" $HOME `echo no` \\\\ bang! привет мир",
				"строка2'",
				'printf "%s\\n" "$val"',
				"if ! false; then printf '%s\\n' 'bang-ok'; fi",
			].join("\n");
			const wrapped = wrapBuildCommand(script, "app", 60, shellPath);

			expect(wrapped.command).not.toContain("привет");
			expect(wrapped.command).not.toContain("bang!");

			const result = runInShell(wrapped.command, wrapped.input, shellPath);

			expect(result.status).toBe(0);
			expect(result.stdout).toBe(
				runInShell(script, undefined, shellPath).stdout,
			);
		});

		it("keeps exit code and stops on a failing command in the middle", () => {
			const script = "set -e; echo before; (exit 42); echo after";
			const wrapped = wrapBuildCommand(script, "app", 60, shellPath);

			const result = runInShell(wrapped.command, wrapped.input, shellPath);

			expect(result.status).toBe(42);
			expect(result.stdout).toBe("before\n");
			expect(result.stdout).not.toContain("after");
		});

		it("does not let commands reading stdin consume the rest of the script", () => {
			const script = [
				"set -e",
				"echo start",
				"stdin_data=$(cat)",
				'printf "cat=[%s]\\n" "$stdin_data"',
				'if read -r line; then printf "read=[%s]\\n" "$line"; else echo read=eof; fi',
				"echo end",
			].join("\n");
			const wrapped = wrapBuildCommand(script, "app", 60, shellPath);

			const result = runInShell(wrapped.command, wrapped.input, shellPath);

			expect(result.status).toBe(0);
			expect(result.stdout).toBe("start\ncat=[]\nread=eof\nend\n");
		});

		it("runs nothing when stdin is cut before the end marker", () => {
			const markerFile = path.join(
				os.tmpdir(),
				`dk-cut-${randomBytes(4).toString("hex")}`,
			);
			try {
				const script = `echo ran > '${markerFile}'\necho should-not-run\n`;
				const wrapped = wrapBuildCommand(script, "app", 60, shellPath);
				const truncated = wrapped.input.slice(0, script.length);

				const result = runInShell(wrapped.command, truncated, shellPath);

				expect(result.status).toBe(BUILD_SCRIPT_INCOMPLETE_EXIT_CODE);
				expect(result.stdout).toBe("");
				expect(result.stderr).toContain(BUILD_SCRIPT_INCOMPLETE_MESSAGE);
				expect(fs.existsSync(markerFile)).toBe(false);
			} finally {
				fs.rmSync(markerFile, { force: true });
			}
		});

		it("keeps log redirection and exit code with ( ... ) >> log 2>&1", () => {
			const logFile = path.join(
				os.tmpdir(),
				`dk-log-${randomBytes(4).toString("hex")}`,
			);
			try {
				const script = `(set -e; echo out; echo err >&2; exit 13) >> '${logFile}' 2>&1`;
				const wrapped = wrapBuildCommand(script, "app", 60, shellPath);

				const result = runInShell(wrapped.command, wrapped.input, shellPath);

				expect(result.status).toBe(13);
				expect(fs.readFileSync(logFile, "utf8")).toBe("out\nerr\n");
			} finally {
				fs.rmSync(logFile, { force: true });
			}
		});

		it("unsets the reader variables so set shows no script text", () => {
			const secret = "LEAK_CHECK_SECRET_VALUE";
			const script = `# ${secret}\nset\n`;
			const wrapped = wrapBuildCommand(script, "app", 60, shellPath);

			const result = runInShell(wrapped.command, wrapped.input, shellPath);

			expect(result.status).toBe(0);
			// In bash, BASH_EXECUTION_STRING still names the short reader, and `_`
			// holds the last arg of `unset`, so assert the variables themselves are
			// gone and the script text is absent.
			expect(result.stdout).not.toMatch(/^_dokploy_s=/m);
			expect(result.stdout).not.toMatch(/^_dokploy_nl=/m);
			expect(result.stdout).not.toContain(secret);
		});

		it("runs a script that starts with a hyphen", () => {
			const binDir = fs.mkdtempSync(path.join(os.tmpdir(), "dk-dash-"));
			const cmdPath = path.join(binDir, "-dkdash");
			try {
				fs.writeFileSync(cmdPath, "#!/bin/sh\nprintf '%s\\n' dash-ok\n", {
					mode: 0o755,
				});
				const dashWrapped = wrapBuildCommand("-dkdash\n", "app", 60, shellPath);
				const result = spawnSync(shellPath, ["-c", dashWrapped.command], {
					encoding: "utf8",
					input: dashWrapped.input,
					env: { ...process.env, PATH: `${binDir}:${process.env.PATH ?? ""}` },
				});

				expect(result.status).toBe(0);
				expect(result.stdout).toBe("dash-ok\n");
			} finally {
				fs.rmSync(binDir, { recursive: true, force: true });
			}
		});
	});
});

describe("createBuildRunner", () => {
	it("runs on the build server with the timeout of that server", async () => {
		vi.useFakeTimers({ toFake: ["Date"], now: 1_000_000 });

		const run = await createBuildRunner("application", "build-server", "app");
		await run("(docker build .) >> /log 2>&1");

		const [[serverId, command, onData, options]] = buildCalls() as [
			[string, string, undefined, { timeoutMs: number; input: string }],
		];
		expect(serverId).toBe("build-server");
		expect(onData).toBeUndefined();
		expect(command).toContain("timeout -k 30 1800;");
		expect(command).toContain(": dokploy-build:app;");
		expect(command).not.toContain("docker build");
		expect(options.input).toContain("(docker build .) >> /log 2>&1");
		expect(options.input).toMatch(/\n__DOKPLOY_END_[0-9a-f]{32}__\n$/);
		expect(options.timeoutMs).toBe(30 * 60_000 + 60_000);
		expect(mocks.execAsync).not.toHaveBeenCalled();
	});

	it("uses the web server setting for a local build", async () => {
		const run = await createBuildRunner("application", null, "app");
		await run("build");

		const [, options] = mocks.execAsync.mock.calls.find(
			([command]) => !String(command).startsWith("pkill"),
		) as [string, { timeoutMs: number }];
		expect(options.timeoutMs).toBeGreaterThan(45 * 60_000);
		expect(mocks.execAsyncRemote).not.toHaveBeenCalled();
	});

	it("falls back to 60 minutes when the setting cannot be read", async () => {
		mocks.findServer.mockRejectedValue(new Error("db down"));
		vi.spyOn(console, "error").mockImplementationOnce(() => {});

		const run = await createBuildRunner("application", "build-server", "app");
		await run("build");

		expect(buildCalls()[0]?.[1]).toContain("timeout -k 30 3600;");
	});

	it("stops a build the panel lost before starting a new one", async () => {
		const run = await createBuildRunner("application", "build-server", "app");
		await run("build");

		const [first, second] = mocks.execAsyncRemote.mock.calls;
		expect(first?.[1]).toBe("pkill -f '[:] dokploy-build:app;' || true");
		expect(second?.[1]).toContain(": dokploy-build:app;");
	});

	it("starts the build even when the orphan cannot be stopped", async () => {
		mocks.execAsyncRemote.mockRejectedValueOnce(new Error("no route"));
		vi.spyOn(console, "error").mockImplementationOnce(() => {});

		const run = await createBuildRunner("application", "build-server", "app");

		await expect(run("build")).resolves.toBeDefined();
	});

	it("shares one budget between the steps of a build", async () => {
		vi.useFakeTimers({ toFake: ["Date"], now: 1_000_000 });
		const run = await createBuildRunner("compose", "build-server", "app");

		await run("clone");
		vi.setSystemTime(1_000_000 + 10 * 60_000);
		await run("build");

		expect(buildCalls()[1]?.[1]).toContain("timeout -k 30 1200;");
	});

	it("does not start a step after the budget is spent", async () => {
		vi.useFakeTimers({ toFake: ["Date"], now: 1_000_000 });
		const run = await createBuildRunner("compose", "build-server", "app");
		vi.setSystemTime(1_000_000 + 31 * 60_000);

		await expect(run("build")).rejects.toBeInstanceOf(BuildTimeoutError);
		expect(buildCalls()).toHaveLength(0);
	});

	it("reports a failure past the deadline as a timeout", async () => {
		vi.useFakeTimers({ toFake: ["Date"], now: 1_000_000 });
		const run = await createBuildRunner("application", "build-server", "app");
		mocks.execAsyncRemote.mockImplementationOnce(async () => {
			vi.setSystemTime(1_000_000 + 30 * 60_000 + 1);
			throw new ExecError("Remote command failed with exit code 124", {
				command: "build",
				exitCode: 124,
			});
		});

		await expect(run("build")).rejects.toThrow(
			"Build timed out after 30 minutes",
		);
		expect(mocks.execAsyncRemote).toHaveBeenLastCalledWith(
			"build-server",
			"pkill -2 -f 'docker (buildx )?build .*(-t |,name=)app( |$)|[:] dokploy-build:app;'",
		);
	});

	it("passes through a failure before the deadline", async () => {
		const lost = new ExecError("SSH connection error: Keepalive timeout", {
			command: "build",
		});
		const run = await createBuildRunner("application", "build-server", "app");
		mocks.execAsyncRemote.mockRejectedValueOnce(lost);

		await expect(run("build")).rejects.toBe(lost);
	});

	it("reports an incomplete script transfer with its own exit code and message", async () => {
		const run = await createBuildRunner("application", "build-server", "app");
		mocks.execAsyncRemote.mockRejectedValueOnce(
			new ExecError("Remote command failed with exit code 97", {
				command: "wrapped",
				stderr: `${BUILD_SCRIPT_INCOMPLETE_MESSAGE}\n`,
				exitCode: BUILD_SCRIPT_INCOMPLETE_EXIT_CODE,
				serverId: "build-server",
			}),
		);

		const error = await run("echo SECRET_VALUE").catch((err) => err);

		expect(error).toBeInstanceOf(IncompleteBuildScriptError);
		expect(error).toBeInstanceOf(ExecError);
		expect(error.message).toBe(BUILD_SCRIPT_INCOMPLETE_MESSAGE);
		expect(error.exitCode).toBe(BUILD_SCRIPT_INCOMPLETE_EXIT_CODE);
		expect(error.didCommandFinish()).toBe(false);
		expect(error.command).not.toContain("SECRET_VALUE");
	});
});

describe("killDockerBuild", () => {
	const startBuild = (appName: string, sleepSeconds: string) => {
		const wrapped = wrapBuildCommand(`sleep ${sleepSeconds}`, appName, 60);
		const child = spawn("/bin/sh", ["-c", wrapped.command], {
			stdio: ["pipe", "ignore", "ignore"],
		});
		child.stdin?.end(wrapped.input);
		const exited = new Promise<void>((resolve) =>
			child.once("close", () => resolve()),
		);
		return { child, exited };
	};

	const isRunning = (pattern: string) =>
		runInShell(`pgrep -f '${pattern}'`).status === 0;

	it("targets the given server", async () => {
		await killDockerBuild("application", "build-server", "my.app");

		expect(mocks.execAsyncRemote).toHaveBeenCalledWith(
			"build-server",
			"pkill -2 -f 'docker (buildx )?build .*(-t |,name=)my\\.app( |$)|[:] dokploy-build:my\\.app;'",
		);
		expect(mocks.execAsync).not.toHaveBeenCalled();
	});

	it("looks for docker compose in a compose build", async () => {
		await killDockerBuild("compose", null, "app");

		expect(mocks.execAsync).toHaveBeenCalledWith(
			"pkill -2 -f 'docker compose .*(-p |--project-name[ =])app( |$)|[:] dokploy-build:app;'",
		);
	});

	it("does not fail when no build is running", async () => {
		mocks.execAsyncRemote.mockRejectedValueOnce(new Error("exit code 1"));
		vi.spyOn(console, "error").mockImplementationOnce(() => {});

		await expect(
			killDockerBuild("application", "build-server", "app"),
		).resolves.toBeUndefined();
	});

	it.skipIf(!hasTimeout)(
		"stops the whole build of that application and no other",
		async () => {
			const appName = uniqueAppName();
			const targetSleep = `3${randomBytes(2).readUInt16BE()}.1`;
			const neighbourSleep = `3${randomBytes(2).readUInt16BE()}.2`;
			const target = startBuild(appName, targetSleep);
			const neighbour = startBuild(`${appName}-2`, neighbourSleep);
			await vi.waitFor(() => {
				expect(isRunning(`^sleep ${targetSleep}`)).toBe(true);
				expect(isRunning(`^sleep ${neighbourSleep}`)).toBe(true);
			});
			mocks.execAsync.mockImplementationOnce(async (command: string) => {
				runInShell(command);
				return { stdout: "", stderr: "" };
			});

			await killDockerBuild("application", null, appName);
			await target.exited;

			await vi.waitFor(() => {
				expect(isRunning(`^sleep ${targetSleep}`)).toBe(false);
			});
			expect(neighbour.child.exitCode).toBeNull();
			expect(isRunning(`^sleep ${neighbourSleep}`)).toBe(true);

			runInShell(`pkill -f '[:] dokploy-build:${appName}-2;'`);
			await neighbour.exited;
		},
	);
	it.skipIf(!hasTimeout)(
		"stops an orphaned 200 KB build before starting a new one",
		async () => {
			const appName = uniqueAppName();
			const orphanSleep = `3${randomBytes(2).readUInt16BE()}.3`;
			const wrapped = wrapBuildCommand(
				`# ${"x".repeat(200 * 1024)}\nsleep ${orphanSleep}`,
				appName,
				60,
			);
			const orphan = spawn("/bin/sh", ["-c", wrapped.command], {
				stdio: ["pipe", "ignore", "ignore"],
			});
			orphan.stdin?.end(wrapped.input);
			const exited = new Promise<void>((resolve) =>
				orphan.once("close", () => resolve()),
			);
			await vi.waitFor(() => {
				expect(isRunning(`^sleep ${orphanSleep}`)).toBe(true);
			});

			mocks.execAsync.mockImplementationOnce(async (command: string) => {
				runInShell(command);
				return { stdout: "", stderr: "" };
			});
			mocks.execAsync.mockResolvedValueOnce({ stdout: "", stderr: "" });

			const run = await createBuildRunner("application", null, appName);
			await run("echo fresh");
			await exited;

			await vi.waitFor(() => {
				expect(isRunning(`^sleep ${orphanSleep}`)).toBe(false);
			});
		},
	);
});

describe("recordBuildFailure", () => {
	const failure = {
		deploymentId: "dep-1",
		logPath: "/logs/app.log",
		serverId: "build-server",
	};

	it("writes the reason of a timeout to the build log", async () => {
		const error = new BuildTimeoutError(60);

		await recordBuildFailure({ ...failure, error });

		const command = String(mocks.execAsyncRemote.mock.calls[0]?.[1]);
		const encoded = Buffer.from(error.message).toString("base64");
		expect(command).toContain(`echo "${encoded}" | base64 -d`);
		expect(command).toContain("Error occurred");
		expect(mocks.updateSet).not.toHaveBeenCalled();
	});

	it("keeps the build output out of the message for a failed command", async () => {
		await recordBuildFailure({
			...failure,
			error: new ExecError("Remote command failed with exit code 1", {
				command: "build",
				exitCode: 1,
			}),
		});

		expect(String(mocks.execAsyncRemote.mock.calls[0]?.[1])).not.toContain(
			"base64",
		);
	});

	it("writes the reason of a lost connection to the build log", async () => {
		const error = new ExecError("SSH connection error: Keepalive timeout", {
			command: "build",
			serverId: "build-server",
			originalError: new Error("Keepalive timeout"),
		});

		await recordBuildFailure({ ...failure, error });

		const command = String(mocks.execAsyncRemote.mock.calls[0]?.[1]);
		const encoded = Buffer.from(error.message).toString("base64");
		expect(command).toContain(`echo "${encoded}" | base64 -d`);
		expect(command).toContain("Error occurred");
		expect(mocks.updateSet).not.toHaveBeenCalled();
	});

	it("writes the reason of an incomplete script transfer to the build log", async () => {
		const error = new IncompleteBuildScriptError({
			command: "wrapped",
			stderr: `${BUILD_SCRIPT_INCOMPLETE_MESSAGE}\n`,
		});

		await recordBuildFailure({ ...failure, error });

		const command = String(mocks.execAsyncRemote.mock.calls[0]?.[1]);
		const encoded = Buffer.from(error.message).toString("base64");
		expect(command).toContain(`echo "${encoded}" | base64 -d`);
		expect(command).toContain("Error occurred");
	});

	it("keeps the reason on the deployment when the server is out of reach", async () => {
		mocks.execAsyncRemote.mockRejectedValueOnce(new Error("no route"));
		vi.spyOn(console, "error").mockImplementationOnce(() => {});

		await expect(
			recordBuildFailure({
				...failure,
				error: new ExecError("SSH connection error: Keepalive timeout", {
					command: "build",
				}),
			}),
		).resolves.toBeUndefined();

		expect(mocks.updateSet).toHaveBeenCalledWith({
			errorMessage: "SSH connection error: Keepalive timeout",
		});
	});
});
