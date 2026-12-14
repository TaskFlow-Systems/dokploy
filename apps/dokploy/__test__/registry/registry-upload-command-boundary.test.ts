import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
	createRollback: vi.fn(),
	findAllDeploymentsByApplicationId: vi.fn(),
	loginRegistryById: vi.fn(),
}));

vi.mock("@dokploy/server/services/deployment", () => ({
	findAllDeploymentsByApplicationId: mocks.findAllDeploymentsByApplicationId,
}));

vi.mock("@dokploy/server/services/registry", () => ({
	loginRegistryById: mocks.loginRegistryById,
}));

vi.mock("@dokploy/server/services/rollbacks", () => ({
	createRollback: mocks.createRollback,
}));

const { uploadApplicationImages } = await import(
	"@dokploy/server/utils/cluster/upload"
);

const REGISTRY_PASSWORD = "s3cr3t'\"$(id)\npass";

describe("registry upload command boundary", () => {
	beforeEach(() => {
		vi.clearAllMocks();
		mocks.loginRegistryById.mockImplementation(async (registryId: string) => ({
			registryId,
			registryType: "cloud",
			registryUrl: "registry.example.com",
			imagePrefix: "team",
			username: "user",
			password: REGISTRY_PASSWORD,
		}));
		mocks.findAllDeploymentsByApplicationId.mockResolvedValue([
			{ deploymentId: "dep-1" },
		]);
		mocks.createRollback.mockResolvedValue({
			image: "my-app:rollback-1",
		});
	});

	it("quotes docker tag and push image references, calls loginRegistryById, and omits login and password from commands", async () => {
		const runBuildCommand = Object.assign(
			vi.fn(async (_command: string) => ({ stdout: "", stderr: "" })),
			{ getRemainingMs: () => 45_000 },
		);

		await uploadApplicationImages({
			application: {
				appName: "my-app",
				applicationId: "app-1",
				dockerImage: "evil image; touch-pwn:latest",
				registry: { registryId: "registry-swarm" },
				buildRegistry: { registryId: "registry-build" },
				rollbackRegistry: { registryId: "registry-rollback" },
				rollbackActive: true,
				sourceType: "docker",
			} as never,
			serverId: "build-server",
			logPath: "/etc/dokploy/logs/my-app/dep-1.log",
			runBuildCommand,
		});

		expect(mocks.loginRegistryById).toHaveBeenNthCalledWith(
			1,
			"registry-swarm",
			"build-server",
			45_000,
		);
		expect(mocks.loginRegistryById).toHaveBeenNthCalledWith(
			2,
			"registry-build",
			"build-server",
			45_000,
		);
		expect(mocks.loginRegistryById).toHaveBeenNthCalledWith(
			3,
			"registry-rollback",
			"build-server",
			45_000,
		);

		expect(runBuildCommand).toHaveBeenCalledTimes(3);
		const commands = runBuildCommand.mock.calls.map(([cmd]) => String(cmd));
		const joined = commands.join("\n");

		expect(joined).toContain(
			"docker tag 'evil image; touch-pwn:latest' 'registry.example.com/team/evil image; touch-pwn:latest'",
		);
		expect(joined).toContain(
			"docker push 'registry.example.com/team/evil image; touch-pwn:latest'",
		);
		expect(joined).not.toContain("docker tag evil image; touch-pwn:latest");
		expect(joined).not.toContain(
			"docker push registry.example.com/team/evil image; touch-pwn:latest",
		);
		for (const command of commands) {
			expect(command).not.toContain("docker login");
			expect(command).not.toContain(REGISTRY_PASSWORD);
		}
	});
});
