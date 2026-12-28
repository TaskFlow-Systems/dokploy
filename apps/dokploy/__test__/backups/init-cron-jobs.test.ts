import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
	findOwner: vi.fn(),
	findBackups: vi.fn(),
	findServerById: vi.fn(),
	getAllServers: vi.fn(),
	scheduledJobs: {} as Record<string, { cancel: ReturnType<typeof vi.fn> }>,
	scheduleJob: vi.fn(),
	scheduleBackup: vi.fn(),
	startLogCleanup: vi.fn(),
	cleanupAll: vi.fn(),
	sendDockerCleanupNotifications: vi.fn(),
}));

vi.mock("node-schedule", () => ({
	scheduledJobs: mocks.scheduledJobs,
	scheduleJob: mocks.scheduleJob,
}));

vi.mock("@dokploy/server/db", () => ({
	db: {
		query: {
			member: { findFirst: mocks.findOwner },
			backups: { findMany: mocks.findBackups },
		},
	},
}));

vi.mock("@dokploy/server/services/web-server-settings", () => ({
	getWebServerSettings: vi.fn(async () => ({
		enableDockerCleanup: true,
		logCleanupCron: "0 0 * * *",
	})),
}));

vi.mock("@dokploy/server/services/server", () => ({
	findServerById: mocks.findServerById,
	getAllServers: mocks.getAllServers,
}));

vi.mock("@dokploy/server/utils/access-log/handler", () => ({
	startLogCleanup: mocks.startLogCleanup,
}));

vi.mock("@dokploy/server/utils/backups/utils", async (importOriginal) => ({
	...(await importOriginal<
		typeof import("@dokploy/server/utils/backups/utils")
	>()),
	scheduleBackup: mocks.scheduleBackup,
}));

vi.mock("@dokploy/server/utils/docker/utils", () => ({
	cleanupAll: mocks.cleanupAll,
}));

vi.mock("@dokploy/server/utils/notifications/docker-cleanup", () => ({
	sendDockerCleanupNotifications: mocks.sendDockerCleanupNotifications,
}));

import {
	initDatabaseBackupCrons,
	initLogCleanupCron,
	initPanelDockerCleanupCron,
	initServerDockerCleanupCrons,
} from "@dokploy/server/utils/backups";

describe("cron initialization steps (#5403)", () => {
	beforeEach(() => {
		vi.clearAllMocks();
		mocks.findBackups.mockResolvedValue([]);
		mocks.getAllServers.mockResolvedValue([]);
		mocks.startLogCleanup.mockResolvedValue(true);
	});

	it("registers panel docker and log cleanup before the owner exists", async () => {
		mocks.findOwner.mockResolvedValue(undefined);

		await initPanelDockerCleanupCron();
		await initLogCleanupCron();

		expect(mocks.scheduleJob).toHaveBeenCalledWith(
			"docker-cleanup",
			expect.any(String),
			expect.any(Function),
		);
		expect(mocks.startLogCleanup).toHaveBeenCalledWith("0 0 * * *");
	});

	it("notifies the owner's organization when panel docker cleanup runs", async () => {
		mocks.findOwner.mockResolvedValue(undefined);
		await initPanelDockerCleanupCron();
		const job = mocks.scheduleJob.mock.calls[0]?.[2] as () => Promise<void>;

		mocks.findOwner.mockResolvedValue({ organizationId: "org-1" });
		await job();

		expect(mocks.cleanupAll).toHaveBeenCalled();
		expect(mocks.sendDockerCleanupNotifications).toHaveBeenCalledWith("org-1");
	});

	it("throws when startLogCleanup returns false", async () => {
		mocks.startLogCleanup.mockResolvedValueOnce(false);

		await expect(initLogCleanupCron()).rejects.toThrow(
			"Failed to start log cleanup cron (0 0 * * *)",
		);
	});

	it("schedules remaining servers and summarizes failures in initServerDockerCleanupCrons", async () => {
		vi.spyOn(console, "error").mockImplementation(() => {});
		mocks.getAllServers.mockResolvedValue([
			{
				serverId: "server-1",
				enableDockerCleanup: true,
				name: "Worker 1",
				organizationId: "org-1",
			},
			{
				serverId: "server-2",
				enableDockerCleanup: true,
				name: "Worker 2",
				organizationId: "org-1",
			},
			{
				serverId: "server-disabled",
				enableDockerCleanup: false,
				name: "Disabled",
				organizationId: "org-1",
			},
		]);
		mocks.scheduleJob
			.mockImplementationOnce(() => {
				throw new Error("bad schedule 1");
			})
			.mockImplementationOnce(() => undefined);

		await expect(initServerDockerCleanupCrons()).rejects.toThrow(
			"1 of 2 server docker cleanup crons failed; first: bad schedule 1",
		);
		expect(mocks.scheduleJob).toHaveBeenCalledTimes(2);
		expect(mocks.scheduleJob).toHaveBeenNthCalledWith(
			2,
			"server-2",
			expect.any(String),
			expect.any(Function),
		);
	});

	it("schedules remaining database backups and summarizes failures in initDatabaseBackupCrons", async () => {
		vi.spyOn(console, "error").mockImplementation(() => {});
		vi.spyOn(console, "log").mockImplementation(() => {});
		mocks.findBackups.mockResolvedValue([
			{ enabled: true, databaseType: "postgres", schedule: "bad" },
			{ enabled: true, databaseType: "mysql", schedule: "0 0 * * *" },
			{ enabled: true, databaseType: "mongo", schedule: "bad-2" },
			{ enabled: false, databaseType: "mariadb", schedule: "0 0 * * *" },
		]);
		mocks.scheduleBackup
			.mockImplementationOnce(() => {
				throw new Error("invalid postgres cron");
			})
			.mockImplementationOnce(() => undefined)
			.mockImplementationOnce(() => {
				throw new Error("invalid mongo cron");
			});

		await expect(initDatabaseBackupCrons()).rejects.toThrow(
			"2 of 3 database backup crons failed; first: invalid postgres cron",
		);
		expect(mocks.scheduleBackup).toHaveBeenCalledTimes(3);
	});

	it("keeps the first failure reason short and free of SQL in summary errors", async () => {
		vi.spyOn(console, "error").mockImplementation(() => {});
		vi.spyOn(console, "log").mockImplementation(() => {});
		mocks.findBackups.mockResolvedValue([
			{ enabled: true, databaseType: "postgres", schedule: "bad" },
		]);
		mocks.scheduleBackup.mockImplementationOnce(() => {
			throw new Error(
				'Failed query: select "backupId" from "backup"\nparams: secret-param',
				{ cause: new Error('relation "backup" does not exist') },
			);
		});

		await expect(initDatabaseBackupCrons()).rejects.toThrow(
			'1 of 1 database backup crons failed; first: relation "backup" does not exist',
		);

		mocks.getAllServers.mockResolvedValue([
			{
				serverId: "server-1",
				enableDockerCleanup: true,
				name: "Worker 1",
				organizationId: "org-1",
			},
		]);
		mocks.scheduleJob.mockImplementationOnce(() => {
			throw new Error(`cron error: ${"z".repeat(500)}`);
		});

		let serverError: unknown;
		try {
			await initServerDockerCleanupCrons();
		} catch (error) {
			serverError = error;
		}
		expect(serverError).toBeInstanceOf(Error);
		const msg = (serverError as Error).message;
		expect(msg).toMatch(
			/^1 of 1 server docker cleanup crons failed; first: cron error: z+…$/,
		);
		const firstPart = msg.split("first: ")[1] ?? "";
		expect(firstPart).toHaveLength(300);
	});
});
