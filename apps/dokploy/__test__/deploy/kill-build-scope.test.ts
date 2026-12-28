import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
	execAsync: vi.fn(),
	execAsyncRemote: vi.fn(),
}));

vi.mock("@dokploy/server/utils/process/execAsync", () => ({
	execAsync: mocks.execAsync,
	execAsyncRemote: mocks.execAsyncRemote,
}));

vi.mock("../../../../packages/server/src/utils/process/execAsync", () => ({
	execAsync: mocks.execAsync,
	execAsyncRemote: mocks.execAsyncRemote,
}));

import { ExecError } from "@dokploy/server/utils/process/ExecError";
import { killDockerBuild } from "@/server/queues/queueSetup";

const signalledBy = (command: string, processCommandLine: string) => {
	const pattern = command.match(/pkill\s+-2\s+-f\s+'([^']+)'/)?.[1];
	if (!pattern) return false;
	return new RegExp(pattern).test(processCommandLine);
};

const lastCommand = () => mocks.execAsync.mock.calls.at(-1)?.[0] as string;

describe("killDockerBuild", () => {
	beforeEach(() => {
		vi.clearAllMocks();
		mocks.execAsync.mockResolvedValue({ stdout: "", stderr: "" } as never);
	});

	it("only signals the build of the given application", async () => {
		await killDockerBuild("application", null, "my-app-a1b2c3");

		expect(
			signalledBy(
				lastCommand(),
				"docker build -t my-app-a1b2c3 -f Dockerfile .",
			),
		).toBe(true);
		expect(
			signalledBy(
				lastCommand(),
				"docker build -t my-app-a1b2c34 -f Dockerfile .",
			),
		).toBe(false);
		expect(
			signalledBy(
				lastCommand(),
				"docker build -t other-team-app-x1y2z3 -f Dockerfile .",
			),
		).toBe(false);
		expect(
			signalledBy(
				lastCommand(),
				"docker build -t worker-d4e5f6 -f Dockerfile . --build-arg UPSTREAM=my-app-a1b2c3",
			),
		).toBe(false);
		expect(
			signalledBy(
				lastCommand(),
				"docker buildx build --builder railpack-my-app-a1b2c3-k9j8h7 -f /plan.json --output type=docker,name=my-app-a1b2c3 /code",
			),
		).toBe(true);
	});

	it("only signals the deployment of the given compose stack", async () => {
		await killDockerBuild("compose", null, "my-stack-a1b2c3");

		expect(
			signalledBy(
				lastCommand(),
				"docker compose -p my-stack-a1b2c3 up -d --build --remove-orphans",
			),
		).toBe(true);
		expect(
			signalledBy(
				lastCommand(),
				"docker compose -p other-team-stack-a1b2c3 up -d --build --remove-orphans",
			),
		).toBe(false);
		expect(
			signalledBy(
				lastCommand(),
				"docker compose --project-name my-stack-a1b2c3 up --build",
			),
		).toBe(true);
		expect(
			signalledBy(
				lastCommand(),
				"docker compose --project-name=my-stack-a1b2c3 up --build",
			),
		).toBe(true);
	});

	it("passes timeoutMs when provided and omits it for default callers", async () => {
		mocks.execAsyncRemote.mockResolvedValue({
			stdout: "",
			stderr: "",
		} as never);

		await killDockerBuild("application", "srv-1", "my-app-a1b2c3", {
			timeoutMs: 20_000,
		});
		expect(mocks.execAsyncRemote).toHaveBeenLastCalledWith(
			"srv-1",
			expect.stringContaining("pkill -2 -f"),
			undefined,
			{ timeoutMs: 20_000 },
		);

		await killDockerBuild("application", "srv-1", "my-app-a1b2c3");
		expect(mocks.execAsyncRemote).toHaveBeenLastCalledWith(
			"srv-1",
			expect.stringContaining("pkill -2 -f"),
		);
	});

	it("does not log an error when pkill exits 1 (no running build), locally or over SSH", async () => {
		const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
		mocks.execAsync.mockRejectedValueOnce(
			new ExecError("Command execution failed: exit code 1", {
				command: "pkill",
				exitCode: 1,
			}),
		);
		mocks.execAsyncRemote.mockRejectedValueOnce(
			new ExecError("Remote command failed with exit code 1", {
				command: "pkill",
				exitCode: 1,
				serverId: "srv-1",
			}),
		);

		await killDockerBuild("application", null, "my-app-a1b2c3");
		await killDockerBuild("compose", "srv-1", "my-stack-a1b2c3", {
			timeoutMs: 20_000,
		});

		expect(errorSpy).not.toHaveBeenCalled();

		mocks.execAsyncRemote.mockRejectedValueOnce(
			new ExecError("Remote command failed with exit code 2", {
				command: "pkill",
				exitCode: 2,
				serverId: "srv-1",
			}),
		);
		await killDockerBuild("compose", "srv-1", "my-stack-a1b2c3", {
			timeoutMs: 20_000,
		});
		expect(errorSpy).toHaveBeenCalledTimes(1);
		errorSpy.mockRestore();
	});
});
