import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
	findShadowedLetsEncryptHosts: vi.fn(),
	removeShadowedLetsEncryptCertificates: vi.fn(),
}));

vi.mock("@dokploy/server", async (importOriginal) => ({
	...(await importOriginal<typeof import("@dokploy/server")>()),
	IS_CLOUD: false,
	...mocks,
}));

vi.mock("@dokploy/server/lib/auth", () => ({
	validateRequest: vi.fn(),
	validateApiRequest: vi.fn(),
}));

vi.mock("@/server/api/utils/audit", () => ({
	audit: vi.fn(async () => undefined),
}));

vi.mock("@/server/queues/queueSetup", () => ({
	cleanAllDeploymentQueue: vi.fn(),
}));

vi.mock("@/server/utils/backup", () => ({
	removeJob: vi.fn(),
	schedule: vi.fn(),
}));

const { settingsRouter } = await import("@/server/api/routers/settings");

const caller = settingsRouter.createCaller({
	session: { activeOrganizationId: "org-a" },
	user: { id: "user-1", email: "owner@example.com", role: "owner" },
} as Parameters<typeof settingsRouter.createCaller>[0]);

describe("certificate conflict fix", () => {
	beforeEach(() => {
		vi.clearAllMocks();
		mocks.findShadowedLetsEncryptHosts.mockResolvedValue(["app.example.com"]);
		mocks.removeShadowedLetsEncryptCertificates.mockResolvedValue([
			"app.example.com",
		]);
	});

	it("refuses for an owner without touching acme.json or Traefik", async () => {
		await expect(
			caller.fixCertificateConflicts({ hosts: ["app.example.com"] }),
		).rejects.toMatchObject({
			code: "PRECONDITION_FAILED",
			message:
				"Fixing certificate conflicts is not available in this build yet. Remove the old certificate in Domains instead.",
		});
		expect(mocks.removeShadowedLetsEncryptCertificates).not.toHaveBeenCalled();
	});

	it("still reports the conflicts", async () => {
		await expect(caller.certificateConflicts({})).resolves.toEqual([
			"app.example.com",
		]);
		expect(mocks.findShadowedLetsEncryptHosts).toHaveBeenCalledWith(
			null,
			"org-a",
		);
	});
});
