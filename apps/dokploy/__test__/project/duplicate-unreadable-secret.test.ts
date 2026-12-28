import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
	findApplicationById: vi.fn(),
	createProject: vi.fn(),
	createApplication: vi.fn(),
	createSecurity: vi.fn(),
}));

vi.mock("@dokploy/server/db", () => ({ db: {} }));
vi.mock("@dokploy/server", async (importOriginal) => ({
	...(await importOriginal<typeof import("@dokploy/server")>()),
	assertServiceRepositoryAllowed: vi.fn(),
	findEnvironmentById: async () => ({
		environmentId: "env-1",
		project: { projectId: "project-1", organizationId: "org-1", env: "" },
	}),
	findApplicationById: mocks.findApplicationById,
	createProject: mocks.createProject,
	createApplication: mocks.createApplication,
	createSecurity: mocks.createSecurity,
}));
vi.mock("@dokploy/server/services/permission", async (importOriginal) => ({
	...(await importOriginal<
		typeof import("@dokploy/server/services/permission")
	>()),
	addNewEnvironment: vi.fn(),
	addNewProject: vi.fn(),
	addNewService: vi.fn(),
	checkPermission: vi.fn(),
	checkProjectAccess: vi.fn(),
	checkServicePermissionAndAccess: vi.fn(),
	findMemberByUserId: vi.fn(async () => ({
		role: "owner",
		accessedProjects: [],
		accessedEnvironments: [],
		accessedServices: [],
		accessedServers: [],
	})),
	getDomainRestriction: async () => null,
	hasPermission: async () => true,
}));
vi.mock("@/server/api/utils/audit", async (importOriginal) => ({
	...(await importOriginal<typeof import("@/server/api/utils/audit")>()),
	audit: vi.fn(),
}));

const { projectRouter } = await import("@/server/api/routers/project");

const caller = projectRouter.createCaller({
	user: { id: "user-1", role: "owner" },
	session: { activeOrganizationId: "org-1" },
	req: { headers: {} },
} as never);

const unreadableSecret = "enc:v1:dW5yZWFkYWJsZWNpcGhlcnRleHQ=";

describe("project.duplicate checks source secrets before creating anything", () => {
	beforeEach(() => {
		vi.clearAllMocks();
	});

	it.each([false, true])(
		"fails with PRECONDITION_FAILED before creating project/app (duplicateInSameProject=%s)",
		async (duplicateInSameProject) => {
			mocks.findApplicationById.mockResolvedValue({
				applicationId: "app-src",
				environmentId: "env-1",
				environment: {
					environmentId: "env-1",
					project: { projectId: "project-1", organizationId: "org-1" },
				},
				name: "web",
				appName: "web-abc123",
				domains: [],
				security: [
					{
						securityId: "sec-1",
						username: "admin",
						password: unreadableSecret,
					},
				],
				ports: [],
				redirects: [],
				mounts: [],
				previewDeployments: [],
			});

			await expect(
				caller.duplicate({
					sourceEnvironmentId: "env-1",
					name: "copy",
					duplicateInSameProject,
					selectedServices: [{ id: "app-src", type: "application" }],
				}),
			).rejects.toMatchObject({
				code: "PRECONDITION_FAILED",
			});

			expect(mocks.createProject).not.toHaveBeenCalled();
			expect(mocks.createApplication).not.toHaveBeenCalled();
			expect(mocks.createSecurity).not.toHaveBeenCalled();
		},
	);

	it("still copies when basic auth passwords are readable", async () => {
		mocks.findApplicationById.mockResolvedValue({
			applicationId: "app-src",
			environmentId: "env-1",
			environment: {
				environmentId: "env-1",
				project: { projectId: "project-1", organizationId: "org-1" },
			},
			name: "web",
			appName: "web-abc123",
			domains: [],
			security: [
				{
					securityId: "sec-1",
					username: "admin",
					password: "readable-password",
				},
			],
			ports: [],
			redirects: [],
			mounts: [],
			previewDeployments: [],
		});
		mocks.createApplication.mockResolvedValue({
			applicationId: "app-copy",
			appName: "web-xyz789",
		});

		await caller.duplicate({
			sourceEnvironmentId: "env-1",
			name: "copy",
			duplicateInSameProject: true,
			selectedServices: [{ id: "app-src", type: "application" }],
		});

		expect(mocks.createApplication).toHaveBeenCalledTimes(1);
		expect(mocks.createSecurity).toHaveBeenCalledWith({
			username: "admin",
			password: "readable-password",
			applicationId: "app-copy",
		});
	});
});
