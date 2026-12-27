import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
	execAsync: vi.fn(),
	execAsyncRemote: vi.fn(),
}));

vi.mock("@dokploy/server/db", () => ({
	db: {},
}));

vi.mock("@dokploy/server/lib/auth", () => ({
	validateRequest: vi.fn(),
	validateApiRequest: vi.fn(),
}));

vi.mock("@dokploy/server/utils/process/execAsync", async (importOriginal) => ({
	...(await importOriginal<
		typeof import("@dokploy/server/utils/process/execAsync")
	>()),
	execAsync: mocks.execAsync,
	execAsyncRemote: mocks.execAsyncRemote,
}));

vi.mock("@/server/api/root", () => ({
	appRouter: {},
}));

vi.mock("@/server/api/utils/audit", () => ({
	audit: vi.fn(async () => undefined),
}));

vi.mock("@/server/api/utils/traefik-files-access", () => ({
	assertSettingsServerAccess: vi.fn(async () => undefined),
	assertTraefikFilesHostAccess: vi.fn(async () => undefined),
}));

vi.mock("@/server/queues/queueSetup", () => ({
	cleanAllDeploymentQueue: vi.fn(),
}));

vi.mock("@/server/utils/backup", () => ({
	removeJob: vi.fn(),
	schedule: vi.fn(),
}));

const { getDockerResourceType, readEnvironmentVariableList, readPorts } =
	await import("@dokploy/server/services/settings");
const { settingsRouter } = await import("@/server/api/routers/settings");

const caller = settingsRouter.createCaller({
	session: { activeOrganizationId: "org-1" },
	user: { id: "user-1", email: "owner@example.com", role: "owner" },
} as Parameters<typeof settingsRouter.createCaller>[0]);

describe("Docker resource detection and Traefik ports/env errors", () => {
	beforeEach(() => {
		vi.clearAllMocks();
	});

	it("checks docker info first and rejects when Docker is unavailable over SSH", async () => {
		mocks.execAsyncRemote.mockResolvedValueOnce({
			stdout: "docker-unavailable\n",
			stderr: "",
		});

		await expect(
			getDockerResourceType("dokploy-traefik", "server-1"),
		).rejects.toThrow(/Docker is not reachable/);

		const command = mocks.execAsyncRemote.mock.calls[0]?.[1];
		expect(command).toContain("docker info");
		expect(command.indexOf("docker info")).toBeLessThan(
			command.indexOf("docker service inspect"),
		);
	});

	it("propagates SSH failures from getDockerResourceType instead of returning unknown", async () => {
		mocks.execAsyncRemote.mockRejectedValueOnce(
			new Error("SSH connection error: ETIMEDOUT"),
		);

		await expect(
			getDockerResourceType("dokploy-traefik", "server-1"),
		).rejects.toThrow("SSH connection error: ETIMEDOUT");
	});

	it("throws NOT_FOUND from readPorts and readEnvironmentVariableList when Traefik is absent on healthy Docker", async () => {
		mocks.execAsyncRemote.mockResolvedValueOnce({
			stdout: "unknown\n",
			stderr: "",
		});
		await expect(
			readPorts("dokploy-traefik", "server-1"),
		).rejects.toMatchObject({
			code: "NOT_FOUND",
		});

		mocks.execAsyncRemote.mockResolvedValueOnce({
			stdout: "unknown\n",
			stderr: "",
		});
		await expect(
			readEnvironmentVariableList("dokploy-traefik", "server-1"),
		).rejects.toMatchObject({
			code: "NOT_FOUND",
		});
	});

	it("returns false from haveTraefikDashboardPortEnabled when Traefik is not installed", async () => {
		mocks.execAsyncRemote.mockResolvedValueOnce({
			stdout: "unknown\n",
			stderr: "",
		});

		await expect(
			caller.haveTraefikDashboardPortEnabled({ serverId: "server-1" }),
		).resolves.toBe(false);
	});

	it("returns PRECONDITION_FAILED from haveTraefikDashboardPortEnabled when Docker is down or SSH fails", async () => {
		mocks.execAsyncRemote.mockResolvedValueOnce({
			stdout: "docker-unavailable\n",
			stderr: "",
		});

		await expect(
			caller.haveTraefikDashboardPortEnabled({ serverId: "server-1" }),
		).rejects.toMatchObject({
			code: "PRECONDITION_FAILED",
			message: expect.stringContaining("Docker is not reachable"),
		});

		mocks.execAsyncRemote.mockRejectedValueOnce(
			new Error("SSH connection error: ECONNREFUSED"),
		);

		await expect(
			caller.haveTraefikDashboardPortEnabled({ serverId: "server-1" }),
		).rejects.toMatchObject({
			code: "PRECONDITION_FAILED",
			message: expect.stringContaining("ECONNREFUSED"),
		});
	});

	it("returns NOT_FOUND vs PRECONDITION_FAILED from getTraefikPorts and readTraefikEnv", async () => {
		mocks.execAsyncRemote.mockResolvedValueOnce({
			stdout: "unknown\n",
			stderr: "",
		});
		await expect(
			caller.getTraefikPorts({ serverId: "server-1" }),
		).rejects.toMatchObject({
			code: "NOT_FOUND",
		});

		mocks.execAsyncRemote.mockResolvedValueOnce({
			stdout: "docker-unavailable\n",
			stderr: "",
		});
		await expect(
			caller.getTraefikPorts({ serverId: "server-1" }),
		).rejects.toMatchObject({
			code: "PRECONDITION_FAILED",
		});

		mocks.execAsyncRemote.mockResolvedValueOnce({
			stdout: "unknown\n",
			stderr: "",
		});
		await expect(
			caller.readTraefikEnv({ serverId: "server-1" }),
		).rejects.toMatchObject({
			code: "NOT_FOUND",
		});

		mocks.execAsyncRemote.mockRejectedValueOnce(
			new Error("SSH connection error: EHOSTUNREACH"),
		);
		await expect(
			caller.readTraefikEnv({ serverId: "server-1" }),
		).rejects.toMatchObject({
			code: "PRECONDITION_FAILED",
			message: expect.stringContaining("EHOSTUNREACH"),
		});
	});

	it("returns PRECONDITION_FAILED from updateServer when local Docker is unavailable", async () => {
		mocks.execAsync.mockResolvedValueOnce({
			stdout: "docker-unavailable\n",
			stderr: "",
		});

		await expect(caller.updateServer()).rejects.toMatchObject({
			code: "PRECONDITION_FAILED",
			message: expect.stringContaining("Docker is not reachable"),
		});
	});
});
