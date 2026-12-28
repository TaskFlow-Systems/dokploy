import { scheduledJobs } from "node-schedule";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
	cloud: false,
	backups: vi.fn(),
	findBackupById: vi.fn(),
	postSignedJob: vi.fn(),
	signScheduledQueueJob: vi.fn(),
	runPostgresBackup: vi.fn(),
	loggerError: vi.fn(),
	loggerWarn: vi.fn(),
}));

vi.mock("@dokploy/server/constants", async (importOriginal) => ({
	...(await importOriginal<typeof import("@dokploy/server/constants")>()),
	get IS_CLOUD() {
		return mocks.cloud;
	},
}));
vi.mock("@dokploy/server/lib/logger", () => ({
	logger: { error: mocks.loggerError, warn: mocks.loggerWarn, info: vi.fn() },
}));
vi.mock("@dokploy/server/services/backup", async (importOriginal) => ({
	...(await importOriginal<typeof import("@dokploy/server/services/backup")>()),
	findBackupsByDbId: mocks.backups,
	findBackupById: mocks.findBackupById,
}));
vi.mock("@dokploy/server/utils/backups/jobs-service", () => ({
	postSignedJob: mocks.postSignedJob,
}));
vi.mock("@dokploy/server/utils/schedules/signed-job", () => ({
	signScheduledQueueJob: mocks.signScheduledQueueJob,
}));
vi.mock("@dokploy/server/utils/backups/postgres", () => ({
	runPostgresBackup: mocks.runPostgresBackup,
}));

const { startBackupSchedules } = await import(
	"@dokploy/server/utils/backups/utils"
);

const makeBackup = (overrides: Record<string, unknown> = {}) => ({
	backupId: "on",
	schedule: "0 3 * * *",
	enabled: true,
	backupType: "database",
	databaseType: "postgres",
	postgresId: "db",
	postgres: { postgresId: "db", serverId: "srv-1" },
	mysqlId: null,
	mysql: null,
	mariadbId: null,
	mariadb: null,
	mongoId: null,
	mongo: null,
	libsqlId: null,
	libsql: null,
	composeId: null,
	compose: null,
	...overrides,
});

const enabled = makeBackup();
const disabled = makeBackup({
	backupId: "off",
	schedule: "0 4 * * *",
	enabled: false,
});

describe("startBackupSchedules", () => {
	const rejections: unknown[] = [];
	const onRejection = (reason: unknown) => rejections.push(reason);

	beforeEach(() => {
		rejections.length = 0;
		process.on("unhandledRejection", onRejection);
		mocks.signScheduledQueueJob.mockImplementation(async (job, options) => ({
			...job,
			scope: {
				version: 1,
				operation: options.operation,
				type: job.type,
				objectId: job.backupId,
				cronSchedule: job.cronSchedule,
				timezone: null,
				serverId: "srv-1",
				organizationId: "org-1",
				expiresAt: Date.now() + 60_000,
			},
			signature: "signed-sig",
		}));
	});

	afterEach(() => {
		process.off("unhandledRejection", onRejection);
		for (const job of Object.values(scheduledJobs)) job.cancel();
		mocks.cloud = false;
		vi.clearAllMocks();
	});

	it("starts only the enabled backups", async () => {
		mocks.backups.mockResolvedValue([enabled, disabled]);

		await startBackupSchedules("db", "postgres");

		expect(mocks.backups).toHaveBeenCalledWith("db", "postgres");
		expect(Object.keys(scheduledJobs)).toEqual(["on"]);
	});

	it("keeps a backup that is already scheduled", async () => {
		mocks.backups.mockResolvedValue([enabled]);
		await startBackupSchedules("db", "postgres");
		const job = scheduledJobs.on;

		await startBackupSchedules("db", "postgres");

		expect(scheduledJobs.on).toBe(job);
		expect(Object.keys(scheduledJobs)).toEqual(["on"]);
	});

	it("skips a backup with a mismatched service binding", async () => {
		mocks.backups.mockResolvedValue([
			makeBackup({ backupId: "unbound", postgres: null }),
			makeBackup({ backupId: "valid" }),
		]);

		await startBackupSchedules("db", "postgres");

		expect(Object.keys(scheduledJobs)).toEqual(["valid"]);
		expect(mocks.loggerWarn).toHaveBeenCalledTimes(1);
	});

	it("guards the scheduled callback against unhandled rejections", async () => {
		mocks.backups.mockResolvedValue([enabled]);
		mocks.findBackupById.mockResolvedValue(enabled);
		mocks.runPostgresBackup.mockRejectedValue(new Error("dump failed"));

		await startBackupSchedules("db", "postgres");
		const job = scheduledJobs.on;
		expect(job).toBeDefined();

		await expect(job?.invoke()).resolves.toBeUndefined();
		await new Promise((resolve) => setTimeout(resolve, 20));

		expect(rejections).toEqual([]);
		expect(mocks.loggerError).toHaveBeenCalledTimes(1);
		expect(mocks.loggerError.mock.calls[0]?.[0]).toMatchObject({
			jobId: "on",
			error: "dump failed",
		});
	});

	it("signs and posts jobs to the jobs service on Cloud", async () => {
		mocks.cloud = true;
		mocks.backups.mockResolvedValue([
			makeBackup({
				databaseType: "mysql",
				postgresId: null,
				postgres: null,
				mysqlId: "db",
				mysql: { mysqlId: "db", serverId: "srv-1" },
			}),
			disabled,
		]);

		await startBackupSchedules("db", "mysql");

		expect(mocks.signScheduledQueueJob).toHaveBeenCalledExactlyOnceWith(
			{
				type: "backup",
				cronSchedule: "0 3 * * *",
				backupId: "on",
			},
			{ operation: "create" },
		);
		expect(mocks.postSignedJob).toHaveBeenCalledExactlyOnceWith(
			"/create-backup",
			expect.objectContaining({
				type: "backup",
				cronSchedule: "0 3 * * *",
				backupId: "on",
				signature: "signed-sig",
				scope: expect.objectContaining({
					operation: "create",
					objectId: "on",
				}),
			}),
		);
		expect(Object.keys(scheduledJobs)).toEqual([]);
	});

	it("still starts the other backups when one fails on Cloud", async () => {
		vi.spyOn(console, "error").mockImplementation(() => {});
		mocks.cloud = true;
		mocks.backups.mockResolvedValue([
			makeBackup({ backupId: "first" }),
			makeBackup({ backupId: "second" }),
		]);
		mocks.postSignedJob.mockRejectedValueOnce(new Error("boom"));
		const onData = vi.fn();

		await startBackupSchedules("db", "postgres", onData);

		expect(
			mocks.postSignedJob.mock.calls.map(([, job]) => job.backupId),
		).toEqual(["first", "second"]);
		expect(onData).toHaveBeenCalledExactlyOnceWith(
			"Could not start the backup schedules",
		);
	});

	it("still starts the other backups when one throws in self-hosted mode", async () => {
		vi.spyOn(console, "error").mockImplementation(() => {});
		mocks.backups.mockResolvedValue([
			makeBackup({ backupId: "bad", schedule: null }),
			makeBackup({ backupId: "good" }),
		]);
		const onData = vi.fn();

		await startBackupSchedules("db", "postgres", onData);

		expect(Object.keys(scheduledJobs)).toEqual(["good"]);
		expect(onData).toHaveBeenCalledExactlyOnceWith(
			"Could not start the backup schedules",
		);
	});

	it("does not fail the deploy when scheduling fails", async () => {
		vi.spyOn(console, "error").mockImplementation(() => {});
		mocks.backups.mockRejectedValue(new Error("boom"));
		const onData = vi.fn();

		await expect(
			startBackupSchedules("db", "mongo", onData),
		).resolves.toBeUndefined();
		expect(onData).toHaveBeenCalledWith("Could not start the backup schedules");
	});
});
