import { TRPCError } from "@trpc/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const UNREADABLE_CIPHERTEXT = "enc:v1:dW5yZWFkYWJsZS1jaXBoZXJ0ZXh0LXRlc3Q=";

const mocks = vi.hoisted(() => ({
	findRollbackFirst: vi.fn(),
	findDeploymentById: vi.fn(),
	findApplicationById: vi.fn(),
	updateApplicationStatus: vi.fn(),
	dockerLogin: vi.fn(),
	getRemoteDocker: vi.fn(),
	createOrUpdateSwarmService: vi.fn(),
	waitForApplicationRollout: vi.fn(),
}));

vi.mock("@dokploy/server/db", () => ({
	db: {
		query: {
			rollbacks: { findFirst: mocks.findRollbackFirst },
		},
	},
}));

vi.mock("@dokploy/server/services/deployment", () => ({
	findDeploymentById: mocks.findDeploymentById,
}));

vi.mock("@dokploy/server/services/application", () => ({
	findApplicationById: mocks.findApplicationById,
	updateApplicationStatus: mocks.updateApplicationStatus,
}));

vi.mock("@dokploy/server/services/registry", () => ({
	dockerLogin: mocks.dockerLogin,
	findRegistryByIdWithCredentials: vi.fn(),
}));

vi.mock("@dokploy/server/services/network", () => ({
	resolveServiceNetworks: vi.fn(async () => []),
}));

vi.mock("@dokploy/server/services/resource-limit-profile", () => ({
	calculateServiceResources: vi.fn(async () => ({})),
}));

vi.mock("@dokploy/server/utils/vault", () => ({
	withResolvedVaultRefs: async <T>(value: T) => value,
}));

vi.mock("@dokploy/server/utils/servers/remote-docker", () => ({
	getRemoteDocker: mocks.getRemoteDocker,
}));

vi.mock("@dokploy/server/utils/docker/swarm-service", () => ({
	createOrUpdateSwarmService: mocks.createOrUpdateSwarmService,
}));

vi.mock("@dokploy/server/utils/builders", () => ({
	waitForApplicationRollout: mocks.waitForApplicationRollout,
}));

vi.mock("@dokploy/server/utils/docker/utils", () => ({
	generateBindMounts: vi.fn(() => []),
	generateConfigContainer: vi.fn(() => ({
		HealthCheck: undefined,
		RestartPolicy: undefined,
		Placement: undefined,
		Labels: {},
		Mode: undefined,
		RollbackConfig: undefined,
		UpdateConfig: undefined,
		Ulimits: undefined,
		LogDriver: undefined,
	})),
	generateVolumeMounts: vi.fn(() => []),
	prepareEnvironmentVariables: vi.fn(() => []),
}));

import { rollback } from "@dokploy/server/services/rollbacks";

describe("rollback registry secret fail-closed check", () => {
	beforeEach(() => {
		vi.clearAllMocks();
		mocks.dockerLogin.mockResolvedValue(undefined);
		mocks.getRemoteDocker.mockResolvedValue({});
		mocks.updateApplicationStatus.mockResolvedValue(undefined);
		mocks.findDeploymentById.mockResolvedValue({
			deploymentId: "dep-1",
			applicationId: "app-1",
		});
		mocks.findApplicationById.mockResolvedValue({
			applicationId: "app-1",
			appName: "demo-app",
			serverId: null,
			resourceLimitsOverride: false,
			memoryLimit: null,
			memoryReservation: null,
			cpuLimit: null,
			cpuReservation: null,
		});
		mocks.findRollbackFirst.mockResolvedValue({
			rollbackId: "rb-1",
			deploymentId: "dep-1",
			image: "demo-app:v1",
			deployment: { deploymentId: "dep-1" },
			fullContext: {
				appName: "demo-app",
				serverId: null,
				env: "",
				mounts: [],
				ports: [],
				command: null,
				resourceLimitsOverride: false,
				environment: {
					env: "",
					project: { env: "" },
				},
				rollbackRegistry: {
					registryId: "reg-1",
					registryUrl: "ghcr.io",
					username: "deploy",
					password: UNREADABLE_CIPHERTEXT,
					imagePrefix: null,
					registryType: "cloud",
				},
			},
		});
	});

	it("throws PRECONDITION_FAILED in authconfig before updating the swarm service when rollbackRegistry password cannot be decrypted", async () => {
		const error = await rollback("rb-1").then(
			() => null,
			(reason: unknown) => reason,
		);

		expect(error).toBeInstanceOf(TRPCError);
		expect((error as TRPCError).code).toBe("PRECONDITION_FAILED");
		expect((error as TRPCError).message).toContain("could not be decrypted");
		expect((error as TRPCError).message).not.toContain(UNREADABLE_CIPHERTEXT);
		expect(mocks.createOrUpdateSwarmService).not.toHaveBeenCalled();
	});
});
