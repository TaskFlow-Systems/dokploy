import { writeFileSync } from "node:fs";
import { chmod, mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
	schedulesPath: "",
	logPath: "",
	findScheduleById: vi.fn(),
	createDeploymentSchedule: vi.fn(),
	updateDeployment: vi.fn(),
	updateDeploymentStatus: vi.fn(),
}));

vi.mock("@dokploy/server/constants", () => ({
	IS_CLOUD: false,
	IS_DEMO: false,
	paths: () => ({ SCHEDULES_PATH: mocks.schedulesPath }),
}));

vi.mock("@dokploy/server/services/schedule", async (importOriginal) => {
	const actual =
		await importOriginal<typeof import("@dokploy/server/services/schedule")>();
	return {
		...actual,
		findScheduleById: mocks.findScheduleById,
	};
});

vi.mock("@dokploy/server/services/deployment", () => ({
	createDeploymentSchedule: mocks.createDeploymentSchedule,
	updateDeployment: mocks.updateDeployment,
	updateDeploymentStatus: mocks.updateDeploymentStatus,
}));

const { runCommand } = await import("@dokploy/server/utils/schedules/utils");

describe("dokploy-server schedule log stream", () => {
	let tempDir = "";

	beforeEach(async () => {
		vi.clearAllMocks();
		tempDir = await mkdtemp(path.join(os.tmpdir(), "dokploy-sched-log-"));
		mocks.schedulesPath = path.join(tempDir, "schedules");
		mocks.logPath = path.join(tempDir, "run.log");
		const appName = "short-job";
		const scriptDir = path.join(mocks.schedulesPath, appName);
		await import("node:fs/promises").then((fs) =>
			fs.mkdir(scriptDir, { recursive: true }),
		);
		const scriptPath = path.join(scriptDir, "script.sh");
		writeFileSync(
			scriptPath,
			'#!/usr/bin/env bash\necho "PID: 4242 | Schedule ID: s1"\necho "line-2"\necho "line-3"\n',
		);
		await chmod(scriptPath, 0o755);

		mocks.findScheduleById.mockResolvedValue({
			scheduleId: "s1",
			scheduleType: "dokploy-server",
			appName,
			command: "",
			shellType: "bash",
			serverId: null,
			serviceName: null,
			applicationId: null,
			composeId: null,
			application: null,
			compose: null,
		});
		mocks.createDeploymentSchedule.mockResolvedValue({
			deploymentId: "dep-1",
			logPath: mocks.logPath,
			status: "running",
		});
	});

	afterEach(async () => {
		if (tempDir) {
			await rm(tempDir, { recursive: true, force: true });
		}
	});

	it("keeps all output in order without write-after-end when PID update is slow", async () => {
		let pidResolved = false;
		const unhandled: unknown[] = [];
		const onUnhandled = (reason: unknown) => unhandled.push(reason);
		process.on("unhandledRejection", onUnhandled);

		mocks.updateDeployment.mockImplementation(async () => {
			await new Promise((resolve) => setTimeout(resolve, 60));
			pidResolved = true;
		});

		try {
			const result = await runCommand("s1");
			expect(result.status).toBe("done");
			expect(pidResolved).toBe(true);
			expect(mocks.updateDeployment).toHaveBeenCalledWith("dep-1", {
				pid: "4242",
			});
			await new Promise((resolve) => setTimeout(resolve, 80));
			expect(unhandled).toEqual([]);
			const logContent = await readFile(mocks.logPath, "utf8");
			expect(logContent).toBe("PID: 4242 | Schedule ID: s1\nline-2\nline-3\n");
		} finally {
			process.off("unhandledRejection", onUnhandled);
		}
	});

	it("keeps status done and logs the error without unhandled rejection when PID update rejects mid-run", async () => {
		const scriptPath = path.join(mocks.schedulesPath, "short-job", "script.sh");
		writeFileSync(
			scriptPath,
			'#!/usr/bin/env bash\necho "PID: 4242 | Schedule ID: s1"\nsleep 0.08\necho "line-2"\n',
		);
		await chmod(scriptPath, 0o755);

		const unhandled: unknown[] = [];
		const onUnhandled = (reason: unknown) => unhandled.push(reason);
		process.on("unhandledRejection", onUnhandled);
		const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

		mocks.updateDeployment.mockImplementation(async () => {
			await new Promise((resolve) => setTimeout(resolve, 5));
			throw new Error("db write failed");
		});

		try {
			const result = await runCommand("s1");
			expect(result.status).toBe("done");
			expect(mocks.updateDeploymentStatus).toHaveBeenCalledWith(
				"dep-1",
				"done",
			);
			expect(unhandled).toEqual([]);
			expect(errorSpy).toHaveBeenCalledWith(
				expect.stringContaining("Failed to record PID"),
				expect.any(Error),
			);
			const logContent = await readFile(mocks.logPath, "utf8");
			expect(logContent).toBe("PID: 4242 | Schedule ID: s1\nline-2\n");
		} finally {
			errorSpy.mockRestore();
			process.off("unhandledRejection", onUnhandled);
		}
	});
});
