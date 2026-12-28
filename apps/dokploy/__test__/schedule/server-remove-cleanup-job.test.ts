import { beforeEach, describe, expect, it, vi } from "vitest";

const order: string[] = [];

const mocks = vi.hoisted(() => ({
	findServerById: vi.fn(),
	findCloudServerByServerId: vi.fn(),
	haveActiveServices: vi.fn(),
	removeDeploymentsByServerId: vi.fn(),
	cancelScheduleJobsByOwner: vi.fn(),
	applyDockerCleanupSchedule: vi.fn(),
	deleteServer: vi.fn(),
	audit: vi.fn(),
}));

vi.mock("@dokploy/server/db", () => ({ db: {} }));
vi.mock("@dokploy/server", async (importOriginal) => ({
	...(await importOriginal<typeof import("@dokploy/server")>()),
	IS_CLOUD: false,
	createServer: vi.fn(),
	deleteServer: mocks.deleteServer,
	findCloudServerByServerId: mocks.findCloudServerByServerId,
	findServerById: mocks.findServerById,
	findServersByUserId: vi.fn(),
	findUserById: vi.fn(),
	getAccessibleServerIds: vi.fn(async () => new Set(["srv-1"])),
	haveActiveServices: mocks.haveActiveServices,
	redactServer: (v: unknown) => v,
	removeDeploymentsByServerId: mocks.removeDeploymentsByServerId,
	removeServerVectorAgent: vi.fn(async () => null),
}));
vi.mock("@dokploy/server/services/permission", () => ({
	checkPermission: vi.fn(),
	findMemberByUserId: vi.fn(async () => ({
		role: "owner",
		accessedServers: ["srv-1"],
	})),
	hasPermission: vi.fn(async () => true),
}));
vi.mock("@dokploy/server/services/sensitive-action", () => ({
	isSensitiveActionAllowed: vi.fn(async () => true),
	SENSITIVE_VERIFICATION_REQUIRED: "SENSITIVE_VERIFICATION_REQUIRED",
}));
vi.mock("@/server/api/utils/audit", () => ({ audit: mocks.audit }));
vi.mock("@/server/api/utils/audit-denied", () => ({
	auditDeniedProcedure: vi.fn(),
}));
vi.mock("@/server/routes/stripe/webhook", () => ({
	updateServersBasedOnQuantity: vi.fn(),
}));
vi.mock("@/server/queues/concurrency", () => ({
	assertBuildsConcurrencyAllowed: vi.fn(),
}));
vi.mock("@/server/utils/connect-server", () => ({
	canOwnerCreateMoreServers: vi.fn(),
	createServerWithSideEffects: vi.fn(),
	readServerSetupLog: vi.fn(),
}));
vi.mock("@/server/utils/docker-cleanup", () => ({
	applyDockerCleanupSchedule: mocks.applyDockerCleanupSchedule,
}));
vi.mock("@/server/utils/schedule-jobs", () => ({
	cancelScheduleJobsByOwner: mocks.cancelScheduleJobsByOwner,
}));

const { serverRouter } = await import("@/server/api/routers/server");

const caller = serverRouter.createCaller({
	user: { id: "user-1", role: "owner", ownerId: "user-1" },
	session: { activeOrganizationId: "org-1" },
	req: { headers: {} },
} as never);

describe("server.remove cancels docker cleanup job", () => {
	beforeEach(() => {
		vi.clearAllMocks();
		order.length = 0;
		mocks.findServerById.mockResolvedValue({
			serverId: "srv-1",
			name: "worker",
			organizationId: "org-1",
		});
		mocks.findCloudServerByServerId.mockResolvedValue(null);
		mocks.haveActiveServices.mockResolvedValue(false);
		mocks.removeDeploymentsByServerId.mockResolvedValue(undefined);
		mocks.cancelScheduleJobsByOwner.mockImplementation(async () => {
			order.push("cancelSchedules");
		});
		mocks.applyDockerCleanupSchedule.mockImplementation(async () => {
			order.push("cancelDockerCleanup");
		});
		mocks.deleteServer.mockImplementation(async () => {
			order.push("deleteServer");
		});
	});

	it("cancels the server docker cleanup job before deleting the server row", async () => {
		await caller.remove({ serverId: "srv-1" });

		expect(mocks.applyDockerCleanupSchedule).toHaveBeenCalledWith(
			"srv-1",
			"org-1",
			false,
		);
		expect(order).toEqual([
			"cancelSchedules",
			"cancelDockerCleanup",
			"deleteServer",
		]);
	});
});
