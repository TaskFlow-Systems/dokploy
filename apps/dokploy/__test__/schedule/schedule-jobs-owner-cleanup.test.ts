import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
	isCloud: false,
	findSchedulesByOwner: vi.fn(),
	findVolumeBackupsByOwner: vi.fn(),
	removeScheduleJobsByOwner: vi.fn(),
	removeVolumeBackupJob: vi.fn(),
	removeJob: vi.fn(),
}));

vi.mock("@dokploy/server/constants", () => ({
	IS_DEMO: false,
	get IS_CLOUD() {
		return mocks.isCloud;
	},
}));
vi.mock("@dokploy/server/services/schedule", () => ({
	findSchedulesByOwner: mocks.findSchedulesByOwner,
}));
vi.mock("@dokploy/server/services/volume-backups", () => ({
	findVolumeBackupsByOwner: mocks.findVolumeBackupsByOwner,
}));
vi.mock("@dokploy/server/utils/schedules/utils", () => ({
	removeScheduleJobsByOwner: mocks.removeScheduleJobsByOwner,
}));
vi.mock("@dokploy/server/utils/volume-backups/utils", () => ({
	removeVolumeBackupJob: mocks.removeVolumeBackupJob,
}));
vi.mock("@/server/utils/backup", () => ({ removeJob: mocks.removeJob }));

const { cancelScheduleJobsByOwner, cancelVolumeBackupJobsByOwner } =
	await import("@/server/utils/schedule-jobs");

describe("cancelScheduleJobsByOwner", () => {
	beforeEach(() => {
		vi.clearAllMocks();
		mocks.isCloud = false;
	});

	it("cancels local jobs by owner", async () => {
		await cancelScheduleJobsByOwner({ composeId: "compose-1" });
		expect(mocks.removeScheduleJobsByOwner).toHaveBeenCalledWith({
			composeId: "compose-1",
		});
		expect(mocks.removeJob).not.toHaveBeenCalled();
	});

	it("removes the queued jobs in cloud mode", async () => {
		mocks.isCloud = true;
		mocks.findSchedulesByOwner.mockResolvedValue([
			{ scheduleId: "s1", cronExpression: "* * * * *", timezone: "UTC" },
		]);
		await cancelScheduleJobsByOwner({ serverId: "server-1" });
		expect(mocks.removeJob).toHaveBeenCalledWith({
			cronSchedule: "* * * * *",
			scheduleId: "s1",
			type: "schedule",
			timezone: "UTC",
		});
	});

	it("does not throw when cancelling fails", async () => {
		mocks.removeScheduleJobsByOwner.mockRejectedValue(new Error("db down"));
		const error = vi.spyOn(console, "error").mockImplementation(() => {});
		await expect(
			cancelScheduleJobsByOwner({ applicationId: "app-1" }),
		).resolves.toBeUndefined();
		error.mockRestore();
	});

	it("continues cancelling remaining cloud schedule jobs when one removal fails", async () => {
		mocks.isCloud = true;
		mocks.findSchedulesByOwner.mockResolvedValue([
			{ scheduleId: "s1", cronExpression: "* * * * *", timezone: "UTC" },
			{ scheduleId: "s2", cronExpression: "0 * * * *", timezone: "UTC" },
		]);
		mocks.removeJob
			.mockRejectedValueOnce(new Error("jobs service timeout"))
			.mockResolvedValueOnce(undefined);
		const error = vi.spyOn(console, "error").mockImplementation(() => {});

		await expect(
			cancelScheduleJobsByOwner({ applicationId: "app-1" }),
		).resolves.toBeUndefined();

		expect(mocks.removeJob).toHaveBeenCalledTimes(2);
		expect(mocks.removeJob).toHaveBeenNthCalledWith(1, {
			cronSchedule: "* * * * *",
			scheduleId: "s1",
			type: "schedule",
			timezone: "UTC",
		});
		expect(mocks.removeJob).toHaveBeenNthCalledWith(2, {
			cronSchedule: "0 * * * *",
			scheduleId: "s2",
			type: "schedule",
			timezone: "UTC",
		});
		expect(error).toHaveBeenCalledTimes(1);
		error.mockRestore();
	});
});

describe("cancelVolumeBackupJobsByOwner", () => {
	beforeEach(() => {
		vi.clearAllMocks();
		mocks.isCloud = false;
	});

	it("cancels local volume backup jobs by owner", async () => {
		mocks.findVolumeBackupsByOwner.mockResolvedValue([
			{ volumeBackupId: "vb-1", cronExpression: "0 * * * *" },
			{ volumeBackupId: "vb-2", cronExpression: "0 2 * * *" },
		]);

		await cancelVolumeBackupJobsByOwner({ postgresId: "pg-1" });

		expect(mocks.findVolumeBackupsByOwner).toHaveBeenCalledWith({
			postgresId: "pg-1",
		});
		expect(mocks.removeVolumeBackupJob).toHaveBeenCalledWith("vb-1");
		expect(mocks.removeVolumeBackupJob).toHaveBeenCalledWith("vb-2");
		expect(mocks.removeJob).not.toHaveBeenCalled();
	});

	it("removes queued volume backup jobs in cloud mode and keeps going on error", async () => {
		mocks.isCloud = true;
		mocks.findVolumeBackupsByOwner.mockResolvedValue([
			{ volumeBackupId: "vb-1", cronExpression: "0 * * * *" },
			{ volumeBackupId: "vb-2", cronExpression: "0 2 * * *" },
		]);
		mocks.removeJob
			.mockRejectedValueOnce(new Error("jobs service down"))
			.mockResolvedValueOnce(undefined);
		const error = vi.spyOn(console, "error").mockImplementation(() => {});

		await expect(
			cancelVolumeBackupJobsByOwner({ applicationId: "app-1" }),
		).resolves.toBeUndefined();

		expect(mocks.removeJob).toHaveBeenCalledTimes(2);
		expect(mocks.removeJob).toHaveBeenNthCalledWith(1, {
			cronSchedule: "0 * * * *",
			volumeBackupId: "vb-1",
			type: "volume-backup",
		});
		expect(mocks.removeJob).toHaveBeenNthCalledWith(2, {
			cronSchedule: "0 2 * * *",
			volumeBackupId: "vb-2",
			type: "volume-backup",
		});
		expect(mocks.removeVolumeBackupJob).not.toHaveBeenCalled();
		error.mockRestore();
	});

	it("does not throw when loading volume backups fails", async () => {
		mocks.findVolumeBackupsByOwner.mockRejectedValue(new Error("db down"));
		const error = vi.spyOn(console, "error").mockImplementation(() => {});

		await expect(
			cancelVolumeBackupJobsByOwner({ composeId: "compose-1" }),
		).resolves.toBeUndefined();

		expect(error).toHaveBeenCalledTimes(1);
		error.mockRestore();
	});
});
