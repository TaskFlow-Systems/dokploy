import { beforeEach, describe, expect, it, vi } from "vitest";

const mockUpdateCompose = vi.hoisted(() => vi.fn());

vi.mock("@dokploy/server/services/permission", () => ({
	checkServicePermissionAndAccess: vi.fn(async () => undefined),
}));

vi.mock("@dokploy/server", () => ({
	IS_CLOUD: true,
	findApplicationById: vi.fn(),
	findComposeById: vi.fn(async () => ({
		composeId: "compose-1",
		name: "example-compose",
	})),
	findLibsqlById: vi.fn(),
	findMariadbById: vi.fn(),
	findMongoById: vi.fn(),
	findMySqlById: vi.fn(),
	findPostgresById: vi.fn(),
	findRedisById: vi.fn(),
	updateCompose: mockUpdateCompose,
}));

vi.mock("@dokploy/server/lib/auth", () => ({
	validateRequest: vi.fn(),
	validateApiRequest: vi.fn(),
}));

vi.mock("@/server/api/utils/audit", () => ({
	audit: vi.fn(async () => undefined),
}));

vi.mock("@/server/queues/queueSetup", () => ({
	cleanQueuesByCompose: vi.fn(),
	killDockerBuild: vi.fn(),
	myQueue: {
		add: vi.fn(),
	},
}));

const { composeRouter } = await import("@/server/api/routers/compose");

const caller = composeRouter.createCaller({
	session: { activeOrganizationId: "org-1" },
	user: { id: "user-1", email: "user@example.com", role: "owner" },
} as Parameters<typeof composeRouter.createCaller>[0]);

describe("saving a compose provider", () => {
	beforeEach(() => {
		vi.clearAllMocks();
	});

	it.each(["done", "running"])(
		"keeps the %s status when disconnecting a Git provider",
		async (status) => {
			let savedStatus = status;
			mockUpdateCompose.mockImplementation(async (_id, update) => {
				if (update.composeStatus !== undefined) {
					savedStatus = update.composeStatus;
				}
			});

			await caller.disconnectGitProvider({ composeId: "compose-1" });

			expect(savedStatus).toBe(status);
			expect(mockUpdateCompose).toHaveBeenCalledTimes(1);
			expect(mockUpdateCompose).toHaveBeenCalledWith(
				"compose-1",
				expect.objectContaining({ sourceType: "github" }),
			);
		},
	);
});
