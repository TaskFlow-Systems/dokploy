import { TRPCError } from "@trpc/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const order: string[] = [];

const mocks = vi.hoisted(() => ({
	scheduledJobs: {} as Record<string, { cancel: ReturnType<typeof vi.fn> }>,
	callbacks: {} as Record<string, () => Promise<void>>,
	getAllServers: vi.fn(),
	findServerById: vi.fn(),
	cleanupAll: vi.fn(),
	sendDockerCleanupNotifications: vi.fn(),
	removeServiceStrict: vi.fn(),
	cancelScheduleJobsByOwner: vi.fn(),
	cancelVolumeBackupJobsByOwner: vi.fn(),
	audit: vi.fn(),
}));

vi.mock("node-schedule", () => ({
	scheduledJobs: mocks.scheduledJobs,
	scheduleJob: (
		name: string,
		_spec: unknown,
		callback: () => Promise<void>,
	) => {
		mocks.callbacks[name] = callback;
		mocks.scheduledJobs[name] = { cancel: vi.fn() };
	},
}));

vi.mock("@dokploy/server/db", () => ({
	db: {
		query: {
			member: { findFirst: vi.fn() },
			backups: { findMany: vi.fn(async () => []) },
		},
	},
}));

vi.mock("@dokploy/server/services/server", () => ({
	findServerById: mocks.findServerById,
	getAllServers: mocks.getAllServers,
}));

vi.mock("@dokploy/server/services/web-server-settings", () => ({
	getWebServerSettings: vi.fn(async () => ({ enableDockerCleanup: false })),
}));

vi.mock("@dokploy/server/utils/docker/utils", () => ({
	cleanupAll: mocks.cleanupAll,
	removeServiceStrict: mocks.removeServiceStrict,
}));

vi.mock("@dokploy/server/utils/notifications/docker-cleanup", () => ({
	sendDockerCleanupNotifications: mocks.sendDockerCleanupNotifications,
}));

vi.mock("@dokploy/server/utils/access-log/handler", () => ({
	startLogCleanup: vi.fn(),
}));

vi.mock("@/server/api/utils/audit", () => ({
	audit: mocks.audit,
}));

vi.mock("@/server/utils/schedule-jobs", () => ({
	cancelScheduleJobsByOwner: mocks.cancelScheduleJobsByOwner,
	cancelVolumeBackupJobsByOwner: mocks.cancelVolumeBackupJobsByOwner,
}));

const { initServerDockerCleanupCrons } = await import(
	"@dokploy/server/utils/backups"
);
const { settleBackgroundNotifications } = await import(
	"@dokploy/server/utils/notifications/background"
);
const { removeDatabaseService } = await import(
	"@/server/api/utils/remove-database-service"
);

describe("service lifecycle jobs", () => {
	beforeEach(() => {
		vi.clearAllMocks();
		order.length = 0;
		for (const key of Object.keys(mocks.scheduledJobs)) {
			delete mocks.scheduledJobs[key];
		}
		for (const key of Object.keys(mocks.callbacks)) {
			delete mocks.callbacks[key];
		}
	});

	it("reads the current server name and organization inside the cleanup callback", async () => {
		const log = vi.spyOn(console, "log").mockImplementation(() => {});
		mocks.getAllServers.mockResolvedValue([
			{
				serverId: "srv-1",
				name: "old-name",
				organizationId: "org-old",
				enableDockerCleanup: true,
			},
		]);
		mocks.findServerById.mockResolvedValue({
			serverId: "srv-1",
			name: "new-name",
			organizationId: "org-new",
			enableDockerCleanup: true,
		});
		mocks.cleanupAll.mockResolvedValue(undefined);

		await initServerDockerCleanupCrons();
		await mocks.callbacks["srv-1"]?.();
		await settleBackgroundNotifications();

		expect(mocks.findServerById).toHaveBeenCalledWith("srv-1");
		expect(mocks.cleanupAll).toHaveBeenCalledWith("srv-1");
		expect(mocks.sendDockerCleanupNotifications).toHaveBeenCalledWith(
			"org-new",
			"Docker cleanup for Server new-name (srv-1)",
		);
		expect(log).toHaveBeenCalledWith(expect.stringContaining("new-name"));
		log.mockRestore();
	});

	it("cancels its own docker cleanup job when the server no longer exists", async () => {
		mocks.getAllServers.mockResolvedValue([
			{
				serverId: "srv-gone",
				name: "old",
				organizationId: "org-1",
				enableDockerCleanup: true,
			},
		]);
		mocks.findServerById.mockRejectedValue(
			new TRPCError({ code: "NOT_FOUND", message: "Server not found" }),
		);

		await initServerDockerCleanupCrons();
		await mocks.callbacks["srv-gone"]?.();

		expect(mocks.scheduledJobs["srv-gone"]?.cancel).toHaveBeenCalledTimes(1);
		expect(mocks.cleanupAll).not.toHaveBeenCalled();
		expect(mocks.sendDockerCleanupNotifications).not.toHaveBeenCalled();
	});

	it("cancels its own docker cleanup job when cleanup was disabled", async () => {
		mocks.getAllServers.mockResolvedValue([
			{
				serverId: "srv-off",
				name: "worker",
				organizationId: "org-1",
				enableDockerCleanup: true,
			},
		]);
		mocks.findServerById.mockResolvedValue({
			serverId: "srv-off",
			name: "worker",
			organizationId: "org-1",
			enableDockerCleanup: false,
		});

		await initServerDockerCleanupCrons();
		await mocks.callbacks["srv-off"]?.();

		expect(mocks.scheduledJobs["srv-off"]?.cancel).toHaveBeenCalledTimes(1);
		expect(mocks.cleanupAll).not.toHaveBeenCalled();
	});

	it.each([false, true])(
		"cancels schedule and volume backup jobs before removing a database row (panelOnly=%s)",
		async (panelOnly) => {
			mocks.removeServiceStrict.mockImplementation(async () => {
				order.push("removeServiceStrict");
			});
			mocks.cancelScheduleJobsByOwner.mockImplementation(async () => {
				order.push("cancelSchedules");
			});
			mocks.cancelVolumeBackupJobsByOwner.mockImplementation(async () => {
				order.push("cancelVolumeBackups");
			});
			const cancelBackups = vi.fn(async () => {
				order.push("cancelBackups");
			});
			const removeRecord = vi.fn(async () => {
				order.push("removeRecord");
			});

			await removeDatabaseService({
				ctx: { session: { activeOrganizationId: "org-1" } } as never,
				service: {
					appName: "redis-1",
					serverId: "srv-1",
					environment: { project: { organizationId: "org-1" } },
				},
				serviceId: "redis-id",
				serviceType: "redis",
				label: "Redis",
				panelOnly,
				cancelBackups,
				removeRecord,
			});

			expect(mocks.cancelScheduleJobsByOwner).toHaveBeenCalledWith({
				redisId: "redis-id",
			});
			expect(mocks.cancelVolumeBackupJobsByOwner).toHaveBeenCalledWith({
				redisId: "redis-id",
			});
			expect(order).toEqual(
				panelOnly
					? [
							"cancelBackups",
							"cancelSchedules",
							"cancelVolumeBackups",
							"removeRecord",
						]
					: [
							"removeServiceStrict",
							"cancelBackups",
							"cancelSchedules",
							"cancelVolumeBackups",
							"removeRecord",
						],
			);
		},
	);
});
