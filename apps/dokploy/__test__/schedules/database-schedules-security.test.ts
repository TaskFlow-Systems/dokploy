import { spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import {
	chmodSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { appendForcedFreezeNote } from "@dokploy/server/utils/deployments/deploy-freeze-shared";
import { getDeploymentLogServerId } from "@dokploy/server/utils/deployments/log-server";
import { quoteShellArg } from "@dokploy/server/utils/filesystem/safe-path";
import { quoteShellArgs } from "@dokploy/server/utils/shell";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
	appFindFirst: vi.fn(),
	cancelScheduleJobsByOwner: vi.fn(),
	cancelVolumeBackupJobsByOwner: vi.fn(),
	checkPermission: vi.fn(),
	checkServicePermissionAndAccess: vi.fn(),
	createDeploymentSchedule: vi.fn(),
	dbUpdate: vi.fn(),
	deploymentFindFirst: vi.fn(),
	execAsyncRemote: vi.fn(),
	findScheduleById: vi.fn(),
	getComposeContainer: vi.fn(),
	getServiceContainer: vi.fn(),
	removeServiceStrict: vi.fn(),
	spawnAsync: vi.fn(),
	updateDeployment: vi.fn(),
	updateDeploymentStatus: vi.fn(),
	writeStreamChunks: [] as string[],
}));

vi.mock("node:fs", async (importOriginal) => {
	const actual = await importOriginal<typeof import("node:fs")>();
	return {
		...actual,
		createWriteStream: () => {
			const stream = new EventEmitter() as EventEmitter & {
				writable: boolean;
				write: (chunk: string) => boolean;
				end: () => void;
			};
			stream.writable = true;
			stream.write = (chunk: string) => {
				mocks.writeStreamChunks.push(chunk);
				return true;
			};
			stream.end = () => {
				stream.writable = false;
			};
			return stream;
		},
	};
});

vi.mock("@dokploy/server/constants", () => ({
	IS_CLOUD: false,
	IS_DEMO: false,
	paths: (remote = false) => ({
		SCHEDULES_PATH: remote ? "/remote-schedules" : "/local-schedules",
	}),
}));

vi.mock("@dokploy/server/db", () => ({
	db: {
		query: {
			applications: { findFirst: mocks.appFindFirst },
			deployments: { findFirst: mocks.deploymentFindFirst },
		},
		update: mocks.dbUpdate,
	},
}));

vi.mock("@dokploy/server/services/permission", () => ({
	checkPermission: mocks.checkPermission,
	checkServicePermissionAndAccess: mocks.checkServicePermissionAndAccess,
	findMemberByUserId: vi.fn(),
}));

vi.mock("@dokploy/server/services/schedule", async (importOriginal) => {
	const actual =
		await importOriginal<typeof import("@dokploy/server/services/schedule")>();
	return {
		...actual,
		assertHostScheduleAccess: vi.fn(),
		findScheduleById: mocks.findScheduleById,
	};
});

vi.mock("@dokploy/server/services/deployment", async (importOriginal) => {
	const actual =
		await importOriginal<
			typeof import("@dokploy/server/services/deployment")
		>();
	return {
		...actual,
		createDeploymentSchedule: mocks.createDeploymentSchedule,
		updateDeployment: mocks.updateDeployment,
		updateDeploymentStatus: mocks.updateDeploymentStatus,
	};
});

vi.mock("@dokploy/server/utils/docker/utils", async (importOriginal) => {
	const actual =
		await importOriginal<typeof import("@dokploy/server/utils/docker/utils")>();
	return {
		...actual,
		getComposeContainer: mocks.getComposeContainer,
		getServiceContainer: mocks.getServiceContainer,
		removeServiceStrict: mocks.removeServiceStrict,
	};
});

vi.mock("@dokploy/server/utils/process/execAsync", () => ({
	ExecError: class ExecError extends Error {},
	execAsync: vi.fn(),
	execAsyncRemote: mocks.execAsyncRemote,
}));

vi.mock("@dokploy/server/utils/process/spawnAsync", () => ({
	spawnAsync: mocks.spawnAsync,
}));

vi.mock("node-schedule", () => ({
	scheduledJobs: {},
	scheduleJob: vi.fn(),
}));

vi.mock("@/server/api/utils/audit", () => ({
	audit: vi.fn(),
}));

vi.mock("@/server/utils/schedule-jobs", () => ({
	cancelScheduleJobsByOwner: mocks.cancelScheduleJobsByOwner,
	cancelVolumeBackupJobsByOwner: mocks.cancelVolumeBackupJobsByOwner,
}));

const { runCommand } = await import("@dokploy/server/utils/schedules/utils");
const { checkDeploymentLogOwnerAccess } = await import(
	"@dokploy/server/services/deployment-log-access"
);
const { findDeploymentById } = await import(
	"@dokploy/server/services/deployment"
);
const { updateApplication } = await import(
	"@dokploy/server/services/application"
);
const { removeDatabaseService } = await import(
	"@/server/api/utils/remove-database-service"
);

const databaseTypes = [
	"postgres",
	"mysql",
	"mariadb",
	"mongo",
	"redis",
	"libsql",
] as const;

describe("database schedule security & lifecycle", () => {
	beforeEach(() => {
		vi.clearAllMocks();
		mocks.writeStreamChunks.length = 0;
		mocks.createDeploymentSchedule.mockResolvedValue({
			deploymentId: "dep-1",
			logPath: "/tmp/schedule-1.log",
		});
		mocks.getServiceContainer.mockResolvedValue({ Id: "ctr-1" });
		mocks.getComposeContainer.mockResolvedValue({ Id: "ctr-cmp-1" });
		mocks.execAsyncRemote.mockResolvedValue({ stdout: "", stderr: "" });
		mocks.spawnAsync.mockResolvedValue(undefined);
		mocks.checkServicePermissionAndAccess.mockResolvedValue(undefined);
	});

	it("writes local schedule command and output directly without redacting on write", async () => {
		mocks.findScheduleById.mockResolvedValue({
			appName: "schedule-pg",
			postgresId: "pg-1",
			postgres: { name: "main-pg", appName: "pg-app", serverId: null },
			command: "echo TOKEN=raw-owner-value",
			shellType: "sh",
			scheduleType: "postgres",
		});
		mocks.spawnAsync.mockImplementationOnce(
			async (
				_cmd: string,
				_args: string[],
				onData: (chunk: string) => void,
			) => {
				onData("TOKEN=raw-owner-value\n");
			},
		);

		const result = await runCommand("schedule-1");
		expect(result.status).toBe("done");

		const log = mocks.writeStreamChunks.join("");
		expect(log).toContain("docker exec ctr-1 sh -c echo TOKEN=raw-owner-value");
		expect(log).toContain("TOKEN=raw-owner-value\n");
		expect(log).toContain("✅ Command executed successfully");
	});

	it.each([
		{
			type: "application" as const,
			containerId: "ctr-1",
			row: {
				appName: "schedule-app",
				applicationId: "app-1",
				application: { appName: "my-app", serverId: "srv-1" },
				command: "echo hello",
				shellType: "sh" as const,
				scheduleType: "application" as const,
			},
		},
		{
			type: "compose" as const,
			containerId: "ctr-cmp-1",
			row: {
				appName: "schedule-cmp",
				composeId: "cmp-1",
				compose: { name: "my-stack", appName: "my-stack", serverId: "srv-1" },
				serviceName: "web",
				command: "echo hello",
				shellType: "bash" as const,
				scheduleType: "compose" as const,
			},
		},
	])(
		"sends the exact aa74f8810 remote script for $type schedules",
		async ({ type, containerId, row }) => {
			mocks.findScheduleById.mockResolvedValue(row);

			const result = await runCommand("schedule-1");
			expect(result.status).toBe("done");
			expect(mocks.execAsyncRemote).toHaveBeenCalledTimes(1);

			const expectedDockerExec = quoteShellArgs([
				"docker",
				"exec",
				containerId,
				row.shellType,
				"-c",
				row.command,
			]);
			const expectedQuotedLogPath = quoteShellArg("/tmp/schedule-1.log");
			const expectedScript = `
					set -e
					echo ${quoteShellArg(
						`Running schedule command for ${type} container ${containerId}`,
					)} >> ${expectedQuotedLogPath};
					${expectedDockerExec} >> ${expectedQuotedLogPath} 2>> ${expectedQuotedLogPath} || { 
						echo "❌ Command failed" >> ${expectedQuotedLogPath};
						exit 1;
					}
					echo "✅ Command executed successfully" >> ${expectedQuotedLogPath};
					`;

			expect(mocks.execAsyncRemote).toHaveBeenCalledWith(
				"srv-1",
				expectedScript,
			);
		},
	);

	it("streams remote database schedule output to the log file while the job is still running", async () => {
		const dir = mkdtempSync(join(tmpdir(), "dokploy-sched-stream-"));
		const logPath = join(dir, "schedule.log");
		const releaseFile = join(dir, "release");
		const fakeDocker = join(dir, "docker");

		writeFileSync(
			fakeDocker,
			`#!/bin/sh
echo "LIVE_CHUNK_WHILE_RUNNING"
while [ ! -f ${quoteShellArg(releaseFile)} ]; do
  sleep 0.05
done
echo "FINAL_CHUNK_AFTER_RELEASE"
`,
		);
		chmodSync(fakeDocker, 0o755);

		try {
			mocks.createDeploymentSchedule.mockResolvedValue({
				deploymentId: "dep-live",
				logPath,
			});
			mocks.findScheduleById.mockResolvedValue({
				appName: "schedule-pg",
				postgresId: "pg-1",
				postgres: { name: "main-pg", appName: "pg-app", serverId: "srv-1" },
				command: "pg_isready",
				shellType: "sh",
				scheduleType: "postgres",
			});

			let sawLiveOutputBeforeExit = false;
			mocks.execAsyncRemote.mockImplementationOnce(
				async (_serverId: string, script: string) => {
					await new Promise<void>((resolve, reject) => {
						const child = spawn("/bin/sh", ["-c", script], {
							env: {
								...process.env,
								PATH: `${dir}:${process.env.PATH ?? ""}`,
							},
						});
						const poll = setInterval(() => {
							try {
								const content = readFileSync(logPath, "utf8");
								if (
									content.includes("LIVE_CHUNK_WHILE_RUNNING") &&
									child.exitCode === null
								) {
									sawLiveOutputBeforeExit = true;
									writeFileSync(releaseFile, "go");
									clearInterval(poll);
								}
							} catch {
								// log file not created yet
							}
						}, 30);
						child.on("error", (err) => {
							clearInterval(poll);
							reject(err);
						});
						child.on("close", (code) => {
							clearInterval(poll);
							if (code === 0) {
								resolve();
							} else {
								reject(new Error(`script exited with ${code}`));
							}
						});
					});
					return { stdout: "", stderr: "" };
				},
			);

			const result = await runCommand("schedule-1");
			expect(result.status).toBe("done");
			expect(mocks.execAsyncRemote).toHaveBeenCalledTimes(1);
			expect(sawLiveOutputBeforeExit).toBe(true);

			const finalLog = readFileSync(logPath, "utf8");
			expect(finalLog).toContain(
				"Running schedule command for postgres container ctr-1",
			);
			expect(finalLog).toContain("LIVE_CHUNK_WHILE_RUNNING");
			expect(finalLog).toContain("FINAL_CHUNK_AFTER_RELEASE");
			expect(finalLog).toContain("✅ Command executed successfully");
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it.each(databaseTypes)(
		"checks member deployment read access for %s schedule logs",
		async (type) => {
			const idKey = `${type}Id`;
			const ctx = {
				user: { id: "user-1" },
				session: { activeOrganizationId: "org-1" },
			};
			const allowed = await checkDeploymentLogOwnerAccess(ctx, {
				schedule: {
					scheduleType: type,
					[idKey]: `${type}-1`,
					applicationId: "stray-app",
				},
			});
			expect(allowed).toBe(true);
			expect(mocks.checkServicePermissionAndAccess).toHaveBeenCalledWith(
				ctx,
				`${type}-1`,
				{ deployment: ["read"] },
			);

			mocks.checkServicePermissionAndAccess.mockRejectedValueOnce(
				new Error("forbidden"),
			);
			await expect(
				checkDeploymentLogOwnerAccess(ctx, {
					schedule: { scheduleType: type, [idKey]: `${type}-1` },
				}),
			).rejects.toThrow("forbidden");
		},
	);

	it("returns false for server schedule logs even if a database id is present", async () => {
		const allowed = await checkDeploymentLogOwnerAccess(
			{
				user: { id: "user-1" },
				session: { activeOrganizationId: "org-1" },
			},
			{
				schedule: {
					scheduleType: "server",
					serverId: "srv-1",
					postgresId: "pg-1",
				},
			},
		);
		expect(allowed).toBe(false);
		expect(mocks.checkServicePermissionAndAccess).not.toHaveBeenCalled();
	});

	it.each(databaseTypes)(
		"resolves remote log serverId for %s schedule deployments",
		async (type) => {
			mocks.deploymentFindFirst.mockResolvedValue({
				deploymentId: "dep-1",
				serverId: null,
				buildServerId: null,
				application: null,
				compose: null,
				previewDeployment: null,
				backup: null,
				volumeBackup: null,
				schedule: {
					scheduleType: type,
					serverId: null,
					[type]: { serverId: `srv-${type}` },
				},
			});

			const deployment = await findDeploymentById("dep-1");
			expect(mocks.deploymentFindFirst).toHaveBeenCalledWith(
				expect.objectContaining({
					with: expect.objectContaining({
						schedule: {
							with: expect.objectContaining({
								[type]: { columns: { serverId: true } },
							}),
						},
					}),
				}),
			);
			expect(getDeploymentLogServerId(deployment)).toBe(`srv-${type}`);
		},
	);

	it.each(
		databaseTypes.flatMap((type) => [
			{ type, panelOnly: false },
			{ type, panelOnly: true },
		]),
	)(
		"cancels schedules on removeDatabaseService for $type (panelOnly=$panelOnly)",
		async ({ type, panelOnly }) => {
			const removeRecord = vi.fn().mockResolvedValue(undefined);
			await removeDatabaseService({
				ctx: { session: { activeOrganizationId: "org-1" } } as never,
				service: {
					appName: `${type}-app`,
					serverId: "srv-1",
					environment: { project: { organizationId: "org-1" } },
				},
				serviceId: `${type}-1`,
				serviceType: type,
				label: type,
				panelOnly,
				removeRecord,
			});

			expect(mocks.cancelScheduleJobsByOwner).toHaveBeenCalledWith({
				[`${type}Id`]: `${type}-1`,
			});
			expect(mocks.cancelVolumeBackupJobsByOwner).toHaveBeenCalledWith({
				[`${type}Id`]: `${type}-1`,
			});
			expect(removeRecord).toHaveBeenCalledTimes(1);
		},
	);
});

describe("tag description with forced freeze note", () => {
	it("keeps the Tag: prefix intact when appendForcedFreezeNote appends a note", () => {
		const noted = appendForcedFreezeNote("Tag: v1.2.3", {
			scopeType: "application",
			scopeId: "app-1",
			reason: "release window",
		} as never);
		expect(noted.startsWith("Tag: ")).toBe(true);
		expect(noted).toContain("Tag: v1.2.3");
		expect(noted).toContain("[forced during");
		expect(`${noted}\nCommit: abc1234`).toContain("Tag: v1.2.3");
		expect(`${noted}\nCommit: abc1234`).toContain("\nCommit: abc1234");
	});
});

describe("updateApplication empty set guard", () => {
	beforeEach(() => {
		vi.clearAllMocks();
	});

	it("returns the existing application without calling db.update when no updatable fields are provided", async () => {
		const existing = { applicationId: "app-1", appName: "web", name: "Web" };
		mocks.appFindFirst.mockResolvedValue(existing);

		const result = await updateApplication("app-1", {
			appName: "ignored",
			name: undefined,
		});

		expect(result).toEqual(existing);
		expect(mocks.appFindFirst).toHaveBeenCalledTimes(1);
		expect(mocks.dbUpdate).not.toHaveBeenCalled();
	});

	it("calls db.update normally when at least one updatable field is provided", async () => {
		const updated = { applicationId: "app-1", appName: "web", name: "New" };
		const returning = vi.fn().mockResolvedValue([updated]);
		const where = vi.fn(() => ({ returning }));
		const set = vi.fn(() => ({ where }));
		mocks.dbUpdate.mockReturnValue({ set });

		const result = await updateApplication("app-1", { name: "New" });

		expect(result).toEqual(updated);
		expect(mocks.dbUpdate).toHaveBeenCalledTimes(1);
		expect(set).toHaveBeenCalledWith({ name: "New" });
		expect(mocks.appFindFirst).not.toHaveBeenCalled();
	});
});
