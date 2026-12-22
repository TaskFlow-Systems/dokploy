import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
	isCloud: false,
	removeScheduleBackup: vi.fn(),
	signScheduledQueueJob: vi.fn(async (job: unknown) => job),
	fetch: vi.fn(),
}));

vi.mock("@dokploy/server/index", () => ({
	get IS_CLOUD() {
		return mocks.isCloud;
	},
	removeScheduleBackup: mocks.removeScheduleBackup,
}));

vi.mock("@dokploy/server/utils/schedules/signed-job", () => ({
	signScheduledQueueJob: mocks.signScheduledQueueJob,
}));

const { cancelJobs } = await import("@/server/utils/backup");

const makeBackup = (backupId: string, enabled = true) =>
	({
		backupId,
		schedule: "0 * * * *",
		enabled,
	}) as never;

describe("cancelJobs", () => {
	beforeEach(() => {
		vi.clearAllMocks();
		mocks.isCloud = false;
		vi.stubGlobal("fetch", mocks.fetch);
	});

	it("continues cancelling remaining local backup jobs when one throws", async () => {
		const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
		mocks.removeScheduleBackup
			.mockImplementationOnce(() => {
				throw new Error("cancel failed for b1");
			})
			.mockImplementationOnce(() => undefined);

		await expect(
			cancelJobs([
				makeBackup("b1", true),
				makeBackup("b-disabled", false),
				makeBackup("b2", true),
			]),
		).resolves.toBeUndefined();

		expect(mocks.removeScheduleBackup).toHaveBeenCalledTimes(2);
		expect(mocks.removeScheduleBackup).toHaveBeenNthCalledWith(1, "b1");
		expect(mocks.removeScheduleBackup).toHaveBeenNthCalledWith(2, "b2");
		expect(errorSpy).toHaveBeenCalledTimes(1);
		errorSpy.mockRestore();
	});

	it("continues cancelling remaining cloud backup jobs when one request fails", async () => {
		mocks.isCloud = true;
		const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
		mocks.fetch
			.mockRejectedValueOnce(new Error("jobs service down"))
			.mockResolvedValueOnce({
				ok: true,
				status: 200,
				json: async () => ({ ok: true }),
			});

		await expect(
			cancelJobs([makeBackup("b1", true), makeBackup("b2", true)]),
		).resolves.toBeUndefined();

		expect(mocks.fetch).toHaveBeenCalledTimes(2);
		expect(mocks.signScheduledQueueJob).toHaveBeenNthCalledWith(
			1,
			expect.objectContaining({ backupId: "b1", type: "backup" }),
			expect.anything(),
		);
		expect(mocks.signScheduledQueueJob).toHaveBeenNthCalledWith(
			2,
			expect.objectContaining({ backupId: "b2", type: "backup" }),
			expect.anything(),
		);
		expect(errorSpy).toHaveBeenCalledTimes(1);
		errorSpy.mockRestore();
	});
});
