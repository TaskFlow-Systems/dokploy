import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
	findComposeRow: vi.fn(),
	findComposeById: vi.fn(),
	createDeploymentCompose: vi.fn(),
	updateDeploymentStatus: vi.fn(),
	updateDeployment: vi.fn(),
	updateCompose: vi.fn(),
	runBuildCommand: vi.fn(),
	createBuildRunner: vi.fn(),
	getCreateComposeFileCommand: vi.fn(() => "true"),
	getBuildComposeCommand: vi.fn(async () => "docker compose up -d"),
	loginOrganizationRegistries: vi.fn(),
	assertComposeCommandAllowed: vi.fn(),
	getDokployUrl: vi.fn(async () => "https://panel.example.com"),
	recordBuildFailure: vi.fn(),
	getBuildErrorMessage: vi.fn(async () => ""),
	sendBuildSuccessNotifications: vi.fn(),
	sendBuildErrorNotifications: vi.fn(),
	waitForComposeContainers: vi.fn(),
	enforceComposeResourceLimits: vi.fn(async () => []),
	appendDeploymentLog: vi.fn(),
	generateApplyPatchesCommand: vi.fn(async () => "true"),
}));

vi.mock("@dokploy/server/db", () => ({
	db: {
		query: {
			compose: {
				findFirst: mocks.findComposeRow,
			},
		},
	},
}));

vi.mock("@dokploy/server/constants", () => ({
	IS_CLOUD: false,
	IS_DEMO: false,
	paths: () => ({ COMPOSE_PATH: "/tmp/compose" }),
}));

vi.mock("@dokploy/server/utils/process/build-process", () => ({
	appendToBuildLog: vi.fn(),
	createBuildRunner: mocks.createBuildRunner,
	recordBuildFailure: mocks.recordBuildFailure,
}));

vi.mock("@dokploy/server/utils/builders/compose", () => ({
	getBuildComposeCommand: mocks.getBuildComposeCommand,
	getStackStartCommand: vi.fn(),
}));

vi.mock("@dokploy/server/utils/providers/raw", () => ({
	getCreateComposeFileCommand: mocks.getCreateComposeFileCommand,
}));

vi.mock("@dokploy/server/utils/docker/registry", () => ({
	loginOrganizationRegistries: mocks.loginOrganizationRegistries,
}));

vi.mock("@dokploy/server/utils/docker/compose-containers", () => ({
	waitForComposeContainers: mocks.waitForComposeContainers,
}));

vi.mock("@dokploy/server/utils/docker/resource-limits", () => ({
	enforceComposeResourceLimits: mocks.enforceComposeResourceLimits,
}));

vi.mock("@dokploy/server/utils/notifications/build-success", () => ({
	sendBuildSuccessNotifications: mocks.sendBuildSuccessNotifications,
}));

vi.mock("@dokploy/server/utils/notifications/build-error", () => ({
	sendBuildErrorNotifications: mocks.sendBuildErrorNotifications,
}));

vi.mock("@dokploy/server/utils/notifications/build-error-message", () => ({
	getBuildErrorMessage: mocks.getBuildErrorMessage,
}));

vi.mock("@dokploy/server/services/admin", () => ({
	getDokployUrl: mocks.getDokployUrl,
}));

vi.mock("@dokploy/server/services/deployment", () => ({
	appendDeploymentLog: mocks.appendDeploymentLog,
	createDeploymentCompose: mocks.createDeploymentCompose,
	finalizeDeploymentOperation: vi.fn(),
	findComposeDeploymentOperation: vi.fn(),
	linkDeploymentOperation: vi.fn(),
	resolveDeploymentOperationRevision: vi.fn(),
	updateDeployment: mocks.updateDeployment,
	updateDeploymentStatus: mocks.updateDeploymentStatus,
}));

vi.mock("@dokploy/server/services/patch", () => ({
	generateApplyPatchesCommand: mocks.generateApplyPatchesCommand,
}));

vi.mock("@dokploy/server/services/compose-command-policy", () => ({
	assertComposeCommandAllowed: mocks.assertComposeCommandAllowed,
}));

const { deployCompose, rebuildCompose } = await import(
	"@dokploy/server/services/compose"
);

const composeFixture = {
	composeId: "compose-1",
	name: "stack",
	appName: "stack-abc123",
	serverId: null,
	sourceType: "raw",
	composeType: "docker-compose",
	composeFile: "services: {}",
	env: "",
	environmentId: "env-1",
	domains: [],
	environment: {
		projectId: "proj-1",
		name: "production",
		project: { projectId: "proj-1", name: "proj", organizationId: "org-1" },
	},
};

describe("compose deploy/rebuild skip starting containers after deletion", () => {
	beforeEach(() => {
		vi.clearAllMocks();
		mocks.createBuildRunner.mockResolvedValue(mocks.runBuildCommand);
		mocks.runBuildCommand.mockResolvedValue({ stdout: "", stderr: "" });
		mocks.createDeploymentCompose.mockResolvedValue({
			deploymentId: "dep-1",
			logPath: "/tmp/compose.log",
		});
		// findComposeById calls db.query.compose.findFirst first, then stillExists checks it.
		mocks.findComposeRow
			.mockResolvedValueOnce(composeFixture)
			.mockResolvedValueOnce(null);
	});

	it("deployCompose returns without down --volumes or starting containers when deleted", async () => {
		await deployCompose({
			composeId: "compose-1",
			titleLog: "Deploy",
			descriptionLog: "",
			freshVolumes: true,
		});

		expect(mocks.getBuildComposeCommand).not.toHaveBeenCalled();
		expect(mocks.waitForComposeContainers).not.toHaveBeenCalled();
		expect(mocks.sendBuildSuccessNotifications).not.toHaveBeenCalled();
		expect(mocks.runBuildCommand).toHaveBeenCalledTimes(1);
	});

	it("rebuildCompose returns without down --volumes or starting containers when deleted", async () => {
		const result = await rebuildCompose({
			composeId: "compose-1",
			titleLog: "Rebuild",
			descriptionLog: "",
			freshVolumes: true,
		});

		expect(result).toBe(true);
		expect(mocks.getBuildComposeCommand).not.toHaveBeenCalled();
		expect(mocks.waitForComposeContainers).not.toHaveBeenCalled();
		expect(mocks.runBuildCommand).toHaveBeenCalledTimes(1);
	});
});
