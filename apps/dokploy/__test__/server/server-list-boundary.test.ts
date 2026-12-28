import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
	checkPermission: vi.fn(),
	findMemberByUserId: vi.fn(),
	findServers: vi.fn(),
	getAccessibleServerIds: vi.fn(),
	hasPermission: vi.fn(),
	redactServer: vi.fn((record) => record),
}));

vi.mock("@dokploy/server", () => ({
	COMPONENTS_UPDATE_FAILED: "Components update failed",
	CONNECT_TOKEN_TTL_SECONDS: 3600,
	IS_CLOUD: false,
	SERVER_HARDENING_FAILED: "Security hardening failed",
	SERVER_HARDENING_ITEMS: ["ufw", "ssh", "fail2ban"],
	UPDATABLE_COMPONENTS: ["docker", "traefik"],
	checkAgentMetricsAccess: vi.fn(),
	checkServerConnection: vi.fn(),
	createConnectToken: vi.fn(),
	createSshKey: vi.fn(),
	defaultCommand: vi.fn(),
	deleteServer: vi.fn(),
	deployAgent: vi.fn(),
	findAgentSettings: vi.fn(),
	findCloudServerByServerId: vi.fn(async () => undefined),
	findCloudServerIds: vi.fn(async () => new Set()),
	findPlanServersByUserId: vi.fn(async () => []),
	findServerById: vi.fn(),
	findUserById: vi.fn(),
	generateSSHKey: vi.fn(),
	getAccessibleServerIds: mocks.getAccessibleServerIds,
	getAgentContainerMetrics: vi.fn(),
	getAgentHostMetrics: vi.fn(),
	getAgentLatestContainers: vi.fn(),
	getAgentSendError: vi.fn(),
	getAllContainerStats: vi.fn(),
	getContainerProcesses: vi.fn(),
	getPostHogSessionId: vi.fn(),
	getPublicIpWithFallback: vi.fn(),
	getServicesByServerId: vi.fn(),
	hardenServer: vi.fn(),
	haveActiveServices: vi.fn(),
	redactServer: mocks.redactServer,
	redactServers: vi.fn((servers) => servers.map(mocks.redactServer)),
	removeDeploymentsByServerId: vi.fn(),
	removeServerVectorAgent: vi.fn(),
	serverAudit: vi.fn(),
	serverComponentsStatus: vi.fn(),
	serverSetup: vi.fn(),
	serverValidate: vi.fn(),
	updateServerById: vi.fn(),
	updateServerComponents: vi.fn(),
	updateUser: vi.fn(),
}));

vi.mock("@dokploy/server/db", () => ({
	db: {
		query: {
			server: {
				findMany: mocks.findServers,
			},
		},
	},
}));

vi.mock("@dokploy/server/services/permission", () => ({
	checkPermission: mocks.checkPermission,
	findMemberByUserId: mocks.findMemberByUserId,
	hasPermission: mocks.hasPermission,
}));

vi.mock("@dokploy/server/services/proprietary/license-key", () => ({
	hasValidLicense: vi.fn(async () => false),
}));

vi.mock("@dokploy/server/services/ssh-key", () => ({
	assertSshKeyAccess: vi.fn(),
	findSSHKeyById: vi.fn(),
}));

vi.mock("@dokploy/server/utils/servers/destination", () => ({
	assertServerDestinationAllowed: vi.fn(),
}));

vi.mock("@/server/api/utils/audit", () => ({
	audit: vi.fn(),
}));

vi.mock("@/server/api/utils/audit-denied", () => ({
	auditDeniedProcedure: vi.fn(),
}));

vi.mock("@/server/queues/concurrency", () => ({
	assertBuildsConcurrencyAllowed: vi.fn(),
}));

vi.mock("@/server/routes/stripe/webhook", () => ({
	updateServersBasedOnQuantity: vi.fn(),
}));

vi.mock("@/server/utils/connect-server", () => ({
	canOwnerCreateMoreServers: vi.fn(),
	createServerWithSideEffects: vi.fn(),
	readServerSetupLog: vi.fn(),
}));

vi.mock("@/server/utils/docker-cleanup", () => ({
	applyDockerCleanupSchedule: vi.fn(),
}));

vi.mock("@/server/utils/schedule-jobs", () => ({
	cancelScheduleJobsByOwner: vi.fn(),
}));

const { serverRouter } = await import("../../server/api/routers/server");

const createCaller = (role: "owner" | "admin" | "member" = "member") =>
	serverRouter.createCaller({
		db: {},
		req: {},
		res: {},
		session: {
			userId: "user-1",
			activeOrganizationId: "org-1",
		},
		user: {
			id: "user-1",
			email: "member@example.com",
			role,
			ownerId: "owner-1",
		},
	} as never);

const sampleServer = {
	serverId: "server-1",
	name: "Remote Node",
	ipAddress: "203.0.113.20",
	port: 22,
	username: "root",
	serverType: "deploy",
	organizationId: "org-1",
	sshKeyId: "ssh-1",
};

describe("server picker list authorization boundary", () => {
	beforeEach(() => {
		vi.clearAllMocks();
		mocks.findMemberByUserId.mockResolvedValue({
			id: "member-1",
			role: "member",
			organizationId: "org-1",
		});
		mocks.getAccessibleServerIds.mockResolvedValue(new Set(["server-1"]));
		mocks.findServers.mockResolvedValue([sampleServer]);
		mocks.hasPermission.mockResolvedValue(false);
	});

	it("denies withSSHKey and buildServers to members without infrastructure or picker permissions", async () => {
		await expect(createCaller("member").withSSHKey()).rejects.toMatchObject({
			code: "UNAUTHORIZED",
		});
		await expect(createCaller("member").buildServers()).rejects.toMatchObject({
			code: "UNAUTHORIZED",
		});

		expect(mocks.findServers).not.toHaveBeenCalled();
	});

	it("returns minimal picker fields for members with service.create but without server.read", async () => {
		mocks.hasPermission.mockImplementation(
			async (_ctx, permission) =>
				Array.isArray(permission.service) &&
				permission.service.includes("create"),
		);

		const deployServers = await createCaller("member").withSSHKey();
		const buildServers = await createCaller("member").buildServers();

		expect(deployServers).toEqual([
			{
				serverId: "server-1",
				name: "Remote Node",
				ipAddress: "203.0.113.20",
			},
		]);
		expect(buildServers).toEqual([
			{
				serverId: "server-1",
				name: "Remote Node",
				ipAddress: "203.0.113.20",
			},
		]);
	});

	it("returns full redacted server records when caller has server.read", async () => {
		mocks.hasPermission.mockImplementation(
			async (_ctx, permission) =>
				Array.isArray(permission.server) && permission.server.includes("read"),
		);

		const servers = await createCaller("member").withSSHKey();

		expect(servers).toEqual([sampleServer]);
	});
});
