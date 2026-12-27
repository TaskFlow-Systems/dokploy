import { ExecError } from "@dokploy/server/utils/process/ExecError";
import { TRPCError } from "@trpc/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
	composeFindFirst: vi.fn(),
	dbUpdate: vi.fn(),
	execAsync: vi.fn(),
	execAsyncRemote: vi.fn(),
	waitForStackRollout: vi.fn(),
	setValues: vi.fn(),
}));

vi.mock("@dokploy/server/constants", () => ({
	IS_DEMO: false,
	paths: () => ({ COMPOSE_PATH: "/srv/dokploy/compose" }),
}));

vi.mock("@dokploy/server/db", () => ({
	db: {
		query: {
			compose: { findFirst: mocks.composeFindFirst },
			patch: { findMany: vi.fn(async () => []) },
			network: { findMany: vi.fn(async () => []) },
		},
		update: mocks.dbUpdate,
	},
}));

vi.mock("@dokploy/server/utils/process/execAsync", () => ({
	ExecError,
	execAsync: mocks.execAsync,
	execAsyncRemote: mocks.execAsyncRemote,
}));

vi.mock("@dokploy/server/utils/docker/stack-rollout", () => ({
	waitForStackRollout: mocks.waitForStackRollout,
}));

const { startCompose, stopCompose } = await import(
	"@dokploy/server/services/compose"
);

const composeFixture = {
	appName: "service-pool-a1b2c3",
	composeId: "compose-1",
	composePath: "./deploy/docker-compose.prod.yml",
	composeType: "docker-compose" as const,
	sourceType: "github" as const,
	command:
		"compose -p service-pool-a1b2c3 --env-file .env --env-file ../files/images.env -f ./deploy/docker-compose.prod.yml up -d --build --pull always",
	isolatedDeployment: false,
	serverId: null as string | null,
	env: "TOKEN=secret",
	mounts: [],
	domains: [],
	environment: { env: "", project: { env: "" } },
};

describe("startCompose for docker-compose", () => {
	beforeEach(() => {
		vi.clearAllMocks();
		mocks.composeFindFirst.mockResolvedValue(composeFixture);
		mocks.dbUpdate.mockReturnValue({
			set: mocks.setValues.mockReturnValue({
				where: () => ({ returning: async () => [composeFixture] }),
			}),
		});
		mocks.execAsync.mockResolvedValue({ stdout: "", stderr: "" });
		mocks.execAsyncRemote.mockResolvedValue({ stdout: "", stderr: "" });
		mocks.waitForStackRollout.mockResolvedValue(2);
	});

	it("runs docker compose -p <app> start locally in the same directory as stopCompose", async () => {
		await expect(stopCompose("compose-1")).resolves.toBe(true);
		const stopOptions = mocks.execAsync.mock.calls[0]?.[1];

		mocks.execAsync.mockClear();

		await expect(startCompose("compose-1")).resolves.toBe(true);

		expect(mocks.execAsyncRemote).not.toHaveBeenCalled();
		expect(mocks.execAsync).toHaveBeenCalledTimes(1);
		expect(mocks.execAsync).toHaveBeenCalledWith(
			'env -i PATH="$PATH" docker compose -p service-pool-a1b2c3 start',
			{ cwd: "/srv/dokploy/compose/service-pool-a1b2c3" },
		);
		expect(mocks.execAsync.mock.calls[0]?.[1]).toEqual(stopOptions);

		const command = mocks.execAsync.mock.calls[0]?.[0] as string;
		expect(command).not.toContain(" -f ");
		expect(command).not.toContain("--env-file");
		expect(command).not.toContain(" up");
		expect(mocks.setValues).toHaveBeenLastCalledWith({ composeStatus: "done" });
	});

	it("runs docker compose -p <app> start via execAsyncRemote in the same directory as stopCompose", async () => {
		mocks.composeFindFirst.mockResolvedValue({
			...composeFixture,
			appName: "edge-gateway-d4e5f6",
			serverId: "server-1",
		});

		await expect(stopCompose("compose-1")).resolves.toBe(true);
		const stopCommand = mocks.execAsyncRemote.mock.calls[0]?.[1] as string;

		mocks.execAsyncRemote.mockClear();

		await expect(startCompose("compose-1")).resolves.toBe(true);

		expect(mocks.execAsync).not.toHaveBeenCalled();
		expect(mocks.execAsyncRemote).toHaveBeenCalledTimes(1);
		expect(mocks.execAsyncRemote).toHaveBeenCalledWith(
			"server-1",
			'cd /srv/dokploy/compose/edge-gateway-d4e5f6 && env -i PATH="$PATH" docker compose -p edge-gateway-d4e5f6 start',
		);

		const startCommand = mocks.execAsyncRemote.mock.calls[0]?.[1] as string;
		expect(startCommand).toBe(stopCommand.replace(/ stop$/, " start"));
		expect(startCommand).not.toContain(" -f ");
		expect(startCommand).not.toContain("--env-file");
		expect(startCommand).not.toContain(" up");
		expect(mocks.setValues).toHaveBeenLastCalledWith({ composeStatus: "done" });
	});

	it("returns a clear error when local compose start finds no project containers", async () => {
		mocks.execAsync.mockRejectedValueOnce(
			new ExecError(
				'Command execution failed: Command failed: [command omitted]\nno container found for project "service-pool-a1b2c3": not found\n',
				{
					command:
						'env -i PATH="$PATH" docker compose -p service-pool-a1b2c3 start',
					stderr:
						'no container found for project "service-pool-a1b2c3": not found\n',
					stdout: "",
					exitCode: 1,
				},
			),
		);

		let caught: unknown;
		try {
			await startCompose("compose-1");
		} catch (error) {
			caught = error;
		}

		expect(caught).toBeInstanceOf(TRPCError);
		expect((caught as TRPCError).code).toBe("PRECONDITION_FAILED");
		expect((caught as TRPCError).message).toBe(
			"Контейнеры стека не найдены - нажмите Deploy",
		);
		expect(mocks.setValues).toHaveBeenLastCalledWith({ composeStatus: "idle" });
	});

	it("returns a clear error when remote compose start finds no project containers", async () => {
		mocks.composeFindFirst.mockResolvedValue({
			...composeFixture,
			serverId: "server-1",
		});
		mocks.execAsyncRemote.mockRejectedValueOnce(
			new ExecError("Remote command failed with exit code 1", {
				command:
					'cd /srv/dokploy/compose/service-pool-a1b2c3 && env -i PATH="$PATH" docker compose -p service-pool-a1b2c3 start',
				stderr:
					'no container found for project "service-pool-a1b2c3": not found\n',
				stdout: "",
				exitCode: 1,
				serverId: "server-1",
			}),
		);

		let caught: unknown;
		try {
			await startCompose("compose-1");
		} catch (error) {
			caught = error;
		}

		expect(caught).toBeInstanceOf(TRPCError);
		expect((caught as TRPCError).code).toBe("PRECONDITION_FAILED");
		expect((caught as TRPCError).message).toBe(
			"Контейнеры стека не найдены - нажмите Deploy",
		);
		expect(mocks.setValues).toHaveBeenLastCalledWith({ composeStatus: "idle" });
	});

	it("recognizes compose v2 no containers to start output", async () => {
		mocks.execAsync.mockRejectedValueOnce(
			new ExecError("Command execution failed", {
				command:
					'env -i PATH="$PATH" docker compose -p service-pool-a1b2c3 start',
				stderr: "no containers to start\n",
				stdout: "",
				exitCode: 1,
			}),
		);

		await expect(startCompose("compose-1")).rejects.toThrow(
			"Контейнеры стека не найдены - нажмите Deploy",
		);
		expect(mocks.setValues).toHaveBeenLastCalledWith({ composeStatus: "idle" });
	});

	it("preserves unrelated docker errors instead of masking them as missing containers", async () => {
		const daemonError = new ExecError(
			"Remote command failed with exit code 1",
			{
				command:
					'cd /srv/dokploy/compose/service-pool-a1b2c3 && env -i PATH="$PATH" docker compose -p service-pool-a1b2c3 start',
				stderr:
					"Cannot connect to the Docker daemon at unix:///var/run/docker.sock\n",
				stdout: "",
				exitCode: 1,
				serverId: "server-1",
			},
		);
		mocks.composeFindFirst.mockResolvedValue({
			...composeFixture,
			serverId: "server-1",
		});
		mocks.execAsyncRemote.mockRejectedValueOnce(daemonError);

		await expect(startCompose("compose-1")).rejects.toBe(daemonError);
		expect(mocks.setValues).toHaveBeenLastCalledWith({ composeStatus: "idle" });
	});

	it("keeps stack start behavior unchanged", async () => {
		mocks.composeFindFirst.mockResolvedValue({
			...composeFixture,
			appName: "stack-one",
			composeType: "stack",
			sourceType: "raw",
			composePath: "./docker-compose.yml",
		});

		await expect(startCompose("compose-1")).resolves.toBe(true);

		const command = mocks.execAsync.mock.calls[0]?.[0] as string;
		expect(command).toContain("docker stack deploy -c docker-compose.yml");
		expect(command).toContain("stack-one --prune --with-registry-auth");
		expect(mocks.waitForStackRollout).toHaveBeenCalledWith("stack-one", null);
		expect(mocks.setValues).toHaveBeenLastCalledWith({ composeStatus: "done" });
	});
});
