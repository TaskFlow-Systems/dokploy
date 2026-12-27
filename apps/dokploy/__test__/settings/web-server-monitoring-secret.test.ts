import { REDACTED_SECRET_VALUE } from "@dokploy/server/utils/security/redaction";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
	deployAgent: vi.fn(),
	findAgentSettings: vi.fn(),
	audit: vi.fn(),
}));

vi.mock("@dokploy/server", () => ({
	IS_CLOUD: false,
	deployAgent: mocks.deployAgent,
	findAgentSettings: mocks.findAgentSettings,
}));

vi.mock("../../server/api/utils/audit", () => ({
	audit: mocks.audit,
}));

const { adminRouter } = await import("../../server/api/routers/admin");

const createCaller = () =>
	adminRouter.createCaller({
		db: {},
		req: {},
		res: {},
		session: {
			userId: "admin-1",
			activeOrganizationId: "org-1",
		},
		user: {
			id: "admin-1",
			role: "admin",
		},
	} as never);

describe("web server agent monitoring secret redaction", () => {
	beforeEach(() => {
		vi.clearAllMocks();
		mocks.deployAgent.mockResolvedValue(undefined);
		mocks.findAgentSettings.mockResolvedValue({
			token: "stored-agent-token",
			interval: 60,
			retentionDays: 30,
			thresholds: { cpu: 80, memory: 80 },
		});
	});

	it("redacts the stored agent token in getAgentSettings", async () => {
		const result = await createCaller().getAgentSettings();

		expect(result.token).toBe(REDACTED_SECRET_VALUE);
		expect(result.interval).toBe(60);
	});

	it("forwards agentConfig updates to deployAgent for the local server", async () => {
		const agentConfig = {
			token: REDACTED_SECRET_VALUE,
			interval: 60,
			retentionDays: 30,
			thresholds: { cpu: 80, memory: 80 },
		};
		await expect(createCaller().setupMonitoring({ agentConfig })).resolves.toBe(
			true,
		);

		expect(mocks.deployAgent).toHaveBeenCalledWith(null, agentConfig);
	});
});
