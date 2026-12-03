import { buildDockerComposeStartArgs } from "@dokploy/server/utils/builders/compose";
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
	ExecError: class ExecError extends Error {},
	execAsync: mocks.execAsync,
	execAsyncRemote: mocks.execAsyncRemote,
}));

vi.mock("@dokploy/server/utils/docker/stack-rollout", () => ({
	waitForStackRollout: mocks.waitForStackRollout,
}));

const { startCompose } = await import("@dokploy/server/services/compose");

const composeFixture = {
	appName: "service-pool-a1b2c3",
	composeId: "compose-1",
	composePath: "./docker-compose.yml",
	composeType: "docker-compose" as const,
	sourceType: "github" as const,
	command: "",
	isolatedDeployment: false,
	serverId: null as string | null,
	env: "",
	mounts: [],
	domains: [],
	environment: { env: "", project: { env: "" } },
};

describe("buildDockerComposeStartArgs", () => {
	it("returns default compose up args when custom command is empty or blank", () => {
		expect(
			buildDockerComposeStartArgs(
				{ appName: "my-app", command: "" },
				"docker-compose.yml",
			),
		).toEqual([
			"docker",
			"compose",
			"-p",
			"my-app",
			"-f",
			"docker-compose.yml",
			"up",
			"-d",
		]);

		expect(
			buildDockerComposeStartArgs(
				{ appName: "my-app", command: "   " },
				"deploy/compose.yml",
			),
		).toEqual([
			"docker",
			"compose",
			"-p",
			"my-app",
			"-f",
			"deploy/compose.yml",
			"up",
			"-d",
		]);
	});

	it("keeps --env-file and -f from a chained custom up command and drops subcommand flags and trailing segments", () => {
		const command =
			"compose -p service-pool-a1b2c3 --env-file .env --env-file ../files/images.env -f ./docker-compose.prod.yml up -d --build --pull always --remove-orphans && docker compose -p service-pool-a1b2c3 --env-file .env --env-file ../files/images.env -f ./docker-compose.prod.yml config --images";

		expect(
			buildDockerComposeStartArgs(
				{ appName: "service-pool-a1b2c3", command },
				"docker-compose.prod.yml",
			),
		).toEqual([
			"docker",
			"compose",
			"-p",
			"service-pool-a1b2c3",
			"--env-file",
			".env",
			"--env-file",
			"../files/images.env",
			"-f",
			"./docker-compose.prod.yml",
			"up",
			"-d",
		]);
	});

	it("extracts multiple -f and --env-file flags when the first chained segment is pull", () => {
		const command =
			"compose -p edge-gateway-d4e5f6 --env-file .env --env-file ../files/images.env -f ./docker-compose.edge.yml -f ./docker-compose.edge-guard.yml -f ./docker-compose.edge-node.yml pull && docker compose -p edge-gateway-d4e5f6 --env-file .env --env-file ../files/images.env -f ./docker-compose.edge.yml -f ./docker-compose.edge-guard.yml -f ./docker-compose.edge-node.yml rm -sf proxy engine && docker compose -p edge-gateway-d4e5f6 --env-file .env --env-file ../files/images.env -f ./docker-compose.edge.yml -f ./docker-compose.edge-guard.yml -f ./docker-compose.edge-node.yml up -d --no-build --remove-orphans && docker compose -p edge-gateway-d4e5f6 --env-file .env --env-file ../files/images.env -f ./docker-compose.edge.yml -f ./docker-compose.edge-guard.yml -f ./docker-compose.edge-node.yml config --images";

		expect(
			buildDockerComposeStartArgs(
				{ appName: "edge-gateway-d4e5f6", command },
				"docker-compose.edge.yml",
			),
		).toEqual([
			"docker",
			"compose",
			"-p",
			"edge-gateway-d4e5f6",
			"--env-file",
			".env",
			"--env-file",
			"../files/images.env",
			"-f",
			"./docker-compose.edge.yml",
			"-f",
			"./docker-compose.edge-guard.yml",
			"-f",
			"./docker-compose.edge-node.yml",
			"up",
			"-d",
		]);
	});

	it("supports --option=value forms and safe global flags", () => {
		const command =
			"compose --project-name=my-app --env-file=.env --env-file=../files/images.env --file=./deploy/compose.yml --project-directory=./deploy --profile=worker --ansi=never --progress=plain --parallel=4 --compatibility up -d --build";

		expect(
			buildDockerComposeStartArgs(
				{ appName: "my-app", command },
				"docker-compose.yml",
			),
		).toEqual([
			"docker",
			"compose",
			"--project-name",
			"my-app",
			"--env-file",
			".env",
			"--env-file",
			"../files/images.env",
			"--file",
			"./deploy/compose.yml",
			"--project-directory",
			"./deploy",
			"--profile",
			"worker",
			"--ansi",
			"never",
			"--progress",
			"plain",
			"--parallel",
			"4",
			"--compatibility",
			"up",
			"-d",
		]);
	});

	it("supports separate-argument forms of safe global flags", () => {
		const command =
			"compose -p my-app --ansi never --progress plain --parallel 2 --compatibility=true --project-directory ./deploy --profile worker -f ./compose.yml up -d";

		expect(
			buildDockerComposeStartArgs(
				{ appName: "my-app", command },
				"docker-compose.yml",
			),
		).toEqual([
			"docker",
			"compose",
			"-p",
			"my-app",
			"--ansi",
			"never",
			"--progress",
			"plain",
			"--parallel",
			"2",
			"--compatibility=true",
			"--project-directory",
			"./deploy",
			"--profile",
			"worker",
			"-f",
			"./compose.yml",
			"up",
			"-d",
		]);
	});

	it("adds normalizedComposePath when custom command omits -f/--file", () => {
		const command =
			"compose -p my-app --env-file .env --env-file ../files/images.env up -d --remove-orphans";

		expect(
			buildDockerComposeStartArgs(
				{ appName: "my-app", command },
				"deploy/docker-compose.yml",
			),
		).toEqual([
			"docker",
			"compose",
			"-p",
			"my-app",
			"--env-file",
			".env",
			"--env-file",
			"../files/images.env",
			"-f",
			"deploy/docker-compose.yml",
			"up",
			"-d",
		]);
	});

	it("adds -p and -f when a pull-first custom command omits them", () => {
		const command =
			"compose --env-file ../files/images.env pull && docker compose -p my-app up -d";

		expect(
			buildDockerComposeStartArgs(
				{ appName: "my-app", command },
				"docker-compose.yml",
			),
		).toEqual([
			"docker",
			"compose",
			"-p",
			"my-app",
			"--env-file",
			"../files/images.env",
			"-f",
			"docker-compose.yml",
			"up",
			"-d",
		]);
	});

	it("accepts legacy docker-compose prefix and quoted paths with spaces", () => {
		const command =
			'docker-compose -p my-app --env-file "../files/my images.env" -f "deploy/docker compose.yml" up -d';

		expect(
			buildDockerComposeStartArgs(
				{ appName: "my-app", command },
				"docker-compose.yml",
			),
		).toEqual([
			"docker",
			"compose",
			"-p",
			"my-app",
			"--env-file",
			"../files/my images.env",
			"-f",
			"deploy/docker compose.yml",
			"up",
			"-d",
		]);
	});

	it.each([
		["semicolon injection", "compose -p my-app up -d; touch /tmp/pwn"],
		["pipe injection", "compose -p my-app up -d | cat"],
		["command substitution", "compose -p my-app up -d $(id)"],
		["backtick injection", "compose -p my-app up -d `id`"],
		["single ampersand", "compose -p my-app up -d & sleep 1"],
		["triple ampersand", "compose -p my-app pull &&& docker compose up -d"],
		["non-compose chained command", "compose -p my-app pull && rm -rf /"],
		["missing -p on up", "compose -f docker-compose.yml up -d"],
		["foreign -p", "compose -p other-app -f docker-compose.yml up -d"],
		[
			"foreign --project-name",
			"compose --project-name other-app -f docker-compose.yml up -d",
		],
		[
			"foreign --project-name=",
			"compose --project-name=other-app -f docker-compose.yml up -d",
		],
		[
			"--host global option",
			"compose --host tcp://127.0.0.1:2375 -p my-app up -d",
		],
		[
			"--host= global option",
			"compose --host=tcp://127.0.0.1:2375 -p my-app up -d",
		],
		["-H global option", "compose -H unix:///tmp/other.sock -p my-app up -d"],
		["--context global option", "compose --context other -p my-app up -d"],
		["--context= global option", "compose --context=other -p my-app up -d"],
		["--tls global option", "compose --tls -p my-app up -d"],
		["--tlsverify global option", "compose --tlsverify -p my-app up -d"],
		[
			"--tlscacert global option",
			"compose --tlscacert=/tmp/ca.pem -p my-app up -d",
		],
		["unknown global flag", "compose --dry-run -p my-app up -d"],
		["stack command in docker-compose", "stack deploy -c compose.yml my-app"],
		["docker prefix", "docker compose -p my-app up -d"],
		["dangling --env-file", "compose -p my-app --env-file"],
		["empty --env-file=", "compose -p my-app --env-file= up -d"],
		["empty --file=", "compose -p my-app --file= up -d"],
	])("rejects %s", (_, badCommand) => {
		expect(() =>
			buildDockerComposeStartArgs(
				{ appName: "my-app", command: badCommand },
				"docker-compose.yml",
			),
		).toThrow("Invalid docker compose command");
	});
});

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
	});

	it("preserves HOME and runs default docker compose up -d without custom command", async () => {
		await expect(startCompose("compose-1")).resolves.toBe(true);

		expect(mocks.execAsyncRemote).not.toHaveBeenCalled();
		expect(mocks.execAsync).toHaveBeenCalledWith(
			'env -i PATH="$PATH" HOME="$HOME" docker compose -p service-pool-a1b2c3 -f docker-compose.yml up -d',
			{ cwd: "/srv/dokploy/compose/service-pool-a1b2c3/code" },
		);
		expect(mocks.setValues).toHaveBeenLastCalledWith({ composeStatus: "done" });
	});

	it("carries --env-file and -f from custom command and preserves HOME locally", async () => {
		mocks.composeFindFirst.mockResolvedValue({
			...composeFixture,
			command:
				"compose -p service-pool-a1b2c3 --env-file .env --env-file ../files/images.env -f ./docker-compose.prod.yml up -d --remove-orphans && docker compose -p service-pool-a1b2c3 --env-file .env --env-file ../files/images.env -f ./docker-compose.prod.yml config --images",
		});

		await expect(startCompose("compose-1")).resolves.toBe(true);

		expect(mocks.execAsync).toHaveBeenCalledWith(
			'env -i PATH="$PATH" HOME="$HOME" docker compose -p service-pool-a1b2c3 --env-file .env --env-file ../files/images.env -f ./docker-compose.prod.yml up -d',
			{ cwd: "/srv/dokploy/compose/service-pool-a1b2c3/code" },
		);
	});

	it("runs via execAsyncRemote with cd and HOME when serverId is set", async () => {
		mocks.composeFindFirst.mockResolvedValue({
			...composeFixture,
			appName: "edge-gateway-d4e5f6",
			serverId: "server-1",
			command:
				"compose -p edge-gateway-d4e5f6 --env-file .env --env-file ../files/images.env -f ./docker-compose.edge.yml -f ./docker-compose.edge-guard.yml -f ./docker-compose.edge-node.yml pull && docker compose -p edge-gateway-d4e5f6 --env-file .env --env-file ../files/images.env -f ./docker-compose.edge.yml -f ./docker-compose.edge-guard.yml -f ./docker-compose.edge-node.yml rm -sf proxy engine && docker compose -p edge-gateway-d4e5f6 --env-file .env --env-file ../files/images.env -f ./docker-compose.edge.yml -f ./docker-compose.edge-guard.yml -f ./docker-compose.edge-node.yml up -d --no-build --remove-orphans && docker compose -p edge-gateway-d4e5f6 --env-file .env --env-file ../files/images.env -f ./docker-compose.edge.yml -f ./docker-compose.edge-guard.yml -f ./docker-compose.edge-node.yml config --images",
		});

		await expect(startCompose("compose-1")).resolves.toBe(true);

		expect(mocks.execAsync).not.toHaveBeenCalled();
		expect(mocks.execAsyncRemote).toHaveBeenCalledWith(
			"server-1",
			'cd /srv/dokploy/compose/edge-gateway-d4e5f6/code && env -i PATH="$PATH" HOME="$HOME" docker compose -p edge-gateway-d4e5f6 --env-file .env --env-file ../files/images.env -f ./docker-compose.edge.yml -f ./docker-compose.edge-guard.yml -f ./docker-compose.edge-node.yml up -d',
		);
	});

	it("fails closed without executing docker and marks status idle on unsafe custom command", async () => {
		mocks.composeFindFirst.mockResolvedValue({
			...composeFixture,
			command:
				"compose --host tcp://127.0.0.1:2375 -p service-pool-a1b2c3 up -d",
		});

		await expect(startCompose("compose-1")).rejects.toThrow(
			"Invalid docker compose command",
		);

		expect(mocks.execAsync).not.toHaveBeenCalled();
		expect(mocks.execAsyncRemote).not.toHaveBeenCalled();
		expect(mocks.setValues).toHaveBeenLastCalledWith({ composeStatus: "idle" });
	});
});
