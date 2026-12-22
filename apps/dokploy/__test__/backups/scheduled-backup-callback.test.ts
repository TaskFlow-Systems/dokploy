import { TRPCError } from "@trpc/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
	scheduleJob: vi.fn(),
	scheduledJobs: {} as Record<string, { cancel: ReturnType<typeof vi.fn> }>,
	findBackupById: vi.fn(),
	runPostgresBackup: vi.fn(),
	runMySqlBackup: vi.fn(),
	runMariadbBackup: vi.fn(),
	runMongoBackup: vi.fn(),
	runLibsqlBackup: vi.fn(),
	runComposeBackup: vi.fn(),
	runWebServerBackup: vi.fn(),
	keepLatestNBackups: vi.fn(),
	loggerError: vi.fn(),
	loggerWarn: vi.fn(),
}));

vi.mock("node-schedule", () => ({
	scheduleJob: mocks.scheduleJob,
	scheduledJobs: mocks.scheduledJobs,
}));
vi.mock("@dokploy/server/lib/logger", () => ({
	logger: { error: mocks.loggerError, warn: mocks.loggerWarn, info: vi.fn() },
}));
vi.mock("@dokploy/server/services/backup", () => ({
	findBackupById: mocks.findBackupById,
}));
vi.mock("@dokploy/server/utils/backups/postgres", () => ({
	runPostgresBackup: mocks.runPostgresBackup,
}));
vi.mock("@dokploy/server/utils/backups", () => ({
	keepLatestNBackups: mocks.keepLatestNBackups,
}));
vi.mock("@dokploy/server/utils/backups/mysql", () => ({
	runMySqlBackup: mocks.runMySqlBackup,
}));
vi.mock("@dokploy/server/utils/backups/mariadb", () => ({
	runMariadbBackup: mocks.runMariadbBackup,
}));
vi.mock("@dokploy/server/utils/backups/mongo", () => ({
	runMongoBackup: mocks.runMongoBackup,
}));
vi.mock("@dokploy/server/utils/backups/libsql", () => ({
	runLibsqlBackup: mocks.runLibsqlBackup,
}));
vi.mock("@dokploy/server/utils/backups/compose", () => ({
	runComposeBackup: mocks.runComposeBackup,
}));
vi.mock("@dokploy/server/utils/backups/web-server", () => ({
	runWebServerBackup: mocks.runWebServerBackup,
}));

import { scheduleBackup } from "@dokploy/server/utils/backups/utils";

const backup = {
	backupId: "backup-1",
	schedule: "* * * * *",
	enabled: true,
	backupType: "database",
	databaseType: "postgres",
	postgres: { serverId: null },
	postgresId: "pg-1",
	mysqlId: null,
	mariadbId: null,
	mongoId: null,
	libsqlId: null,
	composeId: null,
} as never;

describe("scheduled backup callback", () => {
	const rejections: unknown[] = [];
	const onRejection = (reason: unknown) => rejections.push(reason);
	beforeEach(() => {
		vi.clearAllMocks();
		for (const key of Object.keys(mocks.scheduledJobs)) {
			delete mocks.scheduledJobs[key];
		}
		mocks.findBackupById.mockResolvedValue(backup);
		rejections.length = 0;
		process.on("unhandledRejection", onRejection);
	});
	afterEach(() => {
		process.off("unhandledRejection", onRejection);
	});

	it("logs a failing run and leaves no unhandled rejection", async () => {
		mocks.runPostgresBackup.mockRejectedValue(
			new Error("Remote command failed with exit code 1"),
		);
		scheduleBackup(backup);
		const callback = mocks.scheduleJob.mock
			.calls[0]?.[2] as () => Promise<void>;

		await expect(callback()).resolves.toBeUndefined();
		await new Promise((resolve) => setTimeout(resolve, 20));

		expect(rejections).toEqual([]);
		expect(mocks.keepLatestNBackups).not.toHaveBeenCalled();
		expect(mocks.loggerError).toHaveBeenCalledTimes(1);
		expect(mocks.loggerError.mock.calls[0]?.[0]).toMatchObject({
			jobId: "backup-1",
			error: "Remote command failed with exit code 1",
		});
	});

	it("still applies retention after a good run", async () => {
		mocks.runPostgresBackup.mockResolvedValue(undefined);
		scheduleBackup(backup);
		const callback = mocks.scheduleJob.mock
			.calls[0]?.[2] as () => Promise<void>;

		await callback();

		expect(mocks.keepLatestNBackups).toHaveBeenCalledTimes(1);
		expect(mocks.loggerError).not.toHaveBeenCalled();
	});

	it("uses updated database credentials from the fresh backup record", async () => {
		const staleBackup = {
			backupId: "backup-mysql-1",
			schedule: "0 * * * *",
			enabled: true,
			backupType: "database",
			databaseType: "mysql",
			mysql: { serverId: "srv-1", databaseRootPassword: "old-password" },
			mysqlId: "mysql-1",
			postgresId: null,
			mariadbId: null,
			mongoId: null,
			libsqlId: null,
			composeId: null,
		} as never;
		const freshBackup = {
			backupId: "backup-mysql-1",
			schedule: "0 * * * *",
			enabled: true,
			backupType: "database",
			databaseType: "mysql",
			mysql: { serverId: "srv-1", databaseRootPassword: "new-password" },
			mysqlId: "mysql-1",
			postgresId: null,
			mariadbId: null,
			mongoId: null,
			libsqlId: null,
			composeId: null,
		} as never;
		mocks.findBackupById.mockResolvedValue(freshBackup);
		mocks.runMySqlBackup.mockResolvedValue(undefined);

		scheduleBackup(staleBackup);
		const callback = mocks.scheduleJob.mock
			.calls[0]?.[2] as () => Promise<void>;

		await callback();

		expect(mocks.findBackupById).toHaveBeenCalledWith("backup-mysql-1");
		expect(mocks.runMySqlBackup).toHaveBeenCalledWith(
			expect.objectContaining({ databaseRootPassword: "new-password" }),
			freshBackup,
		);
		expect(mocks.keepLatestNBackups).toHaveBeenCalledWith(freshBackup, "srv-1");
	});

	it("uses updated serverId for both backup execution and retention", async () => {
		const staleBackup = {
			backupId: "backup-pg-move",
			schedule: "0 * * * *",
			enabled: true,
			backupType: "database",
			databaseType: "postgres",
			postgres: { serverId: "server-old" },
			postgresId: "pg-1",
			mysqlId: null,
			mariadbId: null,
			mongoId: null,
			libsqlId: null,
			composeId: null,
		} as never;
		const freshBackup = {
			backupId: "backup-pg-move",
			schedule: "0 * * * *",
			enabled: true,
			backupType: "database",
			databaseType: "postgres",
			postgres: { serverId: "server-new" },
			postgresId: "pg-1",
			mysqlId: null,
			mariadbId: null,
			mongoId: null,
			libsqlId: null,
			composeId: null,
		} as never;
		mocks.findBackupById.mockResolvedValue(freshBackup);
		mocks.runPostgresBackup.mockResolvedValue(undefined);

		scheduleBackup(staleBackup);
		const callback = mocks.scheduleJob.mock
			.calls[0]?.[2] as () => Promise<void>;

		await callback();

		expect(mocks.runPostgresBackup).toHaveBeenCalledWith(
			expect.objectContaining({ serverId: "server-new" }),
			freshBackup,
		);
		expect(mocks.keepLatestNBackups).toHaveBeenCalledWith(
			freshBackup,
			"server-new",
		);
	});

	it("uses updated compose serverId and metadata from the fresh record", async () => {
		const staleBackup = {
			backupId: "backup-compose-1",
			schedule: "0 * * * *",
			enabled: true,
			backupType: "compose",
			databaseType: "mysql",
			compose: { serverId: "server-old", appName: "stack-1" },
			composeId: "compose-1",
			metadata: { mysql: { databaseRootPassword: "old-password" } },
			postgresId: null,
			mysqlId: null,
			mariadbId: null,
			mongoId: null,
			libsqlId: null,
		} as never;
		const freshBackup = {
			backupId: "backup-compose-1",
			schedule: "0 * * * *",
			enabled: true,
			backupType: "compose",
			databaseType: "mysql",
			compose: { serverId: "server-new", appName: "stack-1" },
			composeId: "compose-1",
			metadata: { mysql: { databaseRootPassword: "new-password" } },
			postgresId: null,
			mysqlId: null,
			mariadbId: null,
			mongoId: null,
			libsqlId: null,
		} as never;
		mocks.findBackupById.mockResolvedValue(freshBackup);
		mocks.runComposeBackup.mockResolvedValue(undefined);

		scheduleBackup(staleBackup);
		const callback = mocks.scheduleJob.mock
			.calls[0]?.[2] as () => Promise<void>;

		await callback();

		expect(mocks.runComposeBackup).toHaveBeenCalledWith(
			expect.objectContaining({ serverId: "server-new" }),
			freshBackup,
		);
		expect(mocks.keepLatestNBackups).toHaveBeenCalledWith(
			freshBackup,
			"server-new",
		);
	});

	it("reads databaseType from the fresh record instead of the scheduling closure", async () => {
		const staleBackup = {
			backupId: "backup-type-1",
			schedule: "0 * * * *",
			enabled: true,
			backupType: "database",
			databaseType: "postgres",
			postgres: { serverId: "srv-pg" },
			postgresId: "pg-1",
			mysqlId: null,
			mariadbId: null,
			mongoId: null,
			libsqlId: null,
			composeId: null,
		} as never;
		const freshBackup = {
			backupId: "backup-type-1",
			schedule: "0 * * * *",
			enabled: true,
			backupType: "database",
			databaseType: "mysql",
			postgres: null,
			postgresId: null,
			mysql: { serverId: "srv-my", databaseRootPassword: "pw" },
			mysqlId: "mysql-1",
			mariadbId: null,
			mongoId: null,
			libsqlId: null,
			composeId: null,
		} as never;
		mocks.findBackupById.mockResolvedValue(freshBackup);
		mocks.runMySqlBackup.mockResolvedValue(undefined);

		scheduleBackup(staleBackup);
		const callback = mocks.scheduleJob.mock
			.calls[0]?.[2] as () => Promise<void>;

		await callback();

		expect(mocks.runPostgresBackup).not.toHaveBeenCalled();
		expect(mocks.runMySqlBackup).toHaveBeenCalledWith(
			expect.objectContaining({ serverId: "srv-my" }),
			freshBackup,
		);
		expect(mocks.keepLatestNBackups).toHaveBeenCalledWith(
			freshBackup,
			"srv-my",
		);
	});

	it("cancels the scheduled job and exits cleanly when the backup is deleted", async () => {
		const cancel = vi.fn();
		mocks.scheduledJobs["backup-1"] = { cancel };
		mocks.findBackupById.mockRejectedValue(
			new TRPCError({ code: "NOT_FOUND", message: "Backup not found" }),
		);

		scheduleBackup(backup);
		const callback = mocks.scheduleJob.mock
			.calls[0]?.[2] as () => Promise<void>;

		await expect(callback()).resolves.toBeUndefined();

		expect(cancel).toHaveBeenCalledTimes(1);
		expect(mocks.runPostgresBackup).not.toHaveBeenCalled();
		expect(mocks.keepLatestNBackups).not.toHaveBeenCalled();
		expect(mocks.loggerError).not.toHaveBeenCalled();
	});

	it("does not run when the fresh backup is disabled", async () => {
		const cancel = vi.fn();
		mocks.scheduledJobs["backup-1"] = { cancel };
		mocks.findBackupById.mockResolvedValue({
			...(backup as object),
			enabled: false,
		});

		scheduleBackup(backup);
		const callback = mocks.scheduleJob.mock
			.calls[0]?.[2] as () => Promise<void>;

		await expect(callback()).resolves.toBeUndefined();

		expect(mocks.runPostgresBackup).not.toHaveBeenCalled();
		expect(mocks.keepLatestNBackups).not.toHaveBeenCalled();
		expect(cancel).not.toHaveBeenCalled();
		expect(mocks.loggerError).not.toHaveBeenCalled();
	});

	it("skips execution and warns when the fresh backup target binding is mismatched", async () => {
		mocks.findBackupById.mockResolvedValue({
			...(backup as object),
			postgres: null,
		});

		scheduleBackup(backup);
		const callback = mocks.scheduleJob.mock
			.calls[0]?.[2] as () => Promise<void>;

		await expect(callback()).resolves.toBeUndefined();

		expect(mocks.loggerWarn).toHaveBeenCalledTimes(1);
		expect(mocks.runPostgresBackup).not.toHaveBeenCalled();
		expect(mocks.keepLatestNBackups).not.toHaveBeenCalled();
		expect(mocks.loggerError).not.toHaveBeenCalled();
	});

	it("logs transient findBackupById errors without cancelling the job", async () => {
		const cancel = vi.fn();
		mocks.scheduledJobs["backup-1"] = { cancel };
		mocks.findBackupById.mockRejectedValue(new Error("database unavailable"));

		scheduleBackup(backup);
		const callback = mocks.scheduleJob.mock
			.calls[0]?.[2] as () => Promise<void>;

		await expect(callback()).resolves.toBeUndefined();
		await new Promise((resolve) => setTimeout(resolve, 20));

		expect(rejections).toEqual([]);
		expect(cancel).not.toHaveBeenCalled();
		expect(mocks.runPostgresBackup).not.toHaveBeenCalled();
		expect(mocks.loggerError).toHaveBeenCalledTimes(1);
		expect(mocks.loggerError.mock.calls[0]?.[0]).toMatchObject({
			jobId: "backup-1",
			error: "database unavailable",
		});
	});
});
