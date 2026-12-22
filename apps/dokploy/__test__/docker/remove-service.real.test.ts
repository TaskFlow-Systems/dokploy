import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
	composePath: "",
}));

vi.mock("@dokploy/server/constants", async (importOriginal) => {
	const actual =
		await importOriginal<typeof import("@dokploy/server/constants")>();
	return {
		...actual,
		paths: (isServer = false) => ({
			...actual.paths(isServer),
			COMPOSE_PATH: state.composePath || actual.paths(isServer).COMPOSE_PATH,
		}),
	};
});

const { COMPOSE_STOP_TIMEOUT_MS, removeCompose, stopComposeStrict } =
	await import("@dokploy/server/services/compose");
const { removeServiceStrict } = await import(
	"@dokploy/server/utils/docker/utils"
);

const execFileAsync = promisify(execFile);

const IMAGE = "alpine:3.22";
const REAL_TEST_TIMEOUT = 120_000;

const CHECKOUT_ID = createHash("sha256")
	.update(process.cwd())
	.digest("hex")
	.slice(0, 8);
const RUN_ID = `${CHECKOUT_ID}-${Date.now()}`;

const services: string[] = [];
const stacks: string[] = [];
const composeProjects: string[] = [];
let directory = "";

const docker = async (...args: string[]) => {
	const { stdout } = await execFileAsync("docker", args, { timeout: 120_000 });
	return stdout.trim();
};

const newName = (kind: string) => `real-rm-${RUN_ID}-${kind}`;

const withDockerWrapper = async <T>(
	scriptBody: string,
	run: () => Promise<T>,
): Promise<T> => {
	const binDir = await mkdtemp(join(tmpdir(), "fake-docker-bin-"));
	const wrapperPath = join(binDir, "docker");
	await writeFile(wrapperPath, `#!/bin/sh\n${scriptBody}\n`);
	await chmod(wrapperPath, 0o755);
	const originalPath = process.env.PATH ?? "";
	process.env.PATH = `${binDir}:${originalPath}`;
	try {
		return await run();
	} finally {
		process.env.PATH = originalPath;
		await rm(binDir, { recursive: true, force: true });
	}
};

beforeAll(async () => {
	directory = await mkdtemp(join(tmpdir(), "remove-service-real-"));
	state.composePath = join(directory, "compose");
	await mkdir(state.composePath, { recursive: true });
	await docker("pull", "-q", IMAGE);
}, REAL_TEST_TIMEOUT);

afterAll(async () => {
	for (const name of services) {
		await docker("service", "rm", name).catch(() => undefined);
	}
	for (const stack of stacks) {
		await docker("stack", "rm", stack).catch(() => undefined);
	}
	for (const project of composeProjects) {
		await docker("compose", "-p", project, "down", "-t", "0", "-v").catch(
			() => undefined,
		);
	}
	await rm(directory, { recursive: true, force: true });
}, REAL_TEST_TIMEOUT);

describe("removeServiceStrict on real Docker", () => {
	it(
		"removes an existing Swarm service and treats a missing service (404) as success",
		async () => {
			const name = newName("svc");
			services.push(name);
			await docker(
				"service",
				"create",
				"--detach",
				"--replicas",
				"0",
				"--name",
				name,
				IMAGE,
				"sleep",
				"3600",
			);

			await expect(removeServiceStrict(name, null)).resolves.toBeUndefined();

			const remaining = await docker(
				"service",
				"ls",
				"--filter",
				`name=${name}`,
				"--format",
				"{{.Name}}",
			);
			expect(remaining.split("\n").filter(Boolean)).not.toContain(name);

			// Calling again hits Docker Engine HTTP 404 and still succeeds.
			await expect(removeServiceStrict(name, null)).resolves.toBeUndefined();
		},
		REAL_TEST_TIMEOUT,
	);
});

describe("stopComposeStrict and removeCompose on real Docker", () => {
	it(
		"stops a docker-compose project without removing its folder, and succeeds when absent",
		async () => {
			const project = newName("dc");
			composeProjects.push(project);
			const projectDir = join(state.composePath, project);
			await mkdir(projectDir, { recursive: true });
			const composeFile = join(projectDir, "docker-compose.yml");
			await writeFile(
				composeFile,
				`services:\n  web:\n    image: ${IMAGE}\n    command: ["sleep", "3600"]\n`,
			);
			await docker("compose", "-p", project, "-f", composeFile, "up", "-d");

			const compose = {
				appName: project,
				composeType: "docker-compose",
				serverId: null,
			} as never;

			await expect(stopComposeStrict(compose, false)).resolves.toBe(true);
			expect(existsSync(projectDir)).toBe(true);

			const containers = await docker(
				"ps",
				"-a",
				"-q",
				"--filter",
				`label=com.docker.compose.project=${project}`,
			);
			expect(containers).toBe("");

			// Missing project and missing network (docker network disconnect rc=1) succeed.
			await expect(removeCompose(compose, false)).resolves.toBe(true);
			expect(existsSync(projectDir)).toBe(false);
		},
		REAL_TEST_TIMEOUT,
	);

	it(
		"stops a stack without removing its folder, and succeeds when absent",
		async () => {
			const stack = newName("stk");
			stacks.push(stack);
			const projectDir = join(state.composePath, stack);
			await mkdir(projectDir, { recursive: true });
			const composeFile = join(projectDir, "docker-compose.yml");
			await writeFile(
				composeFile,
				`services:\n  web:\n    image: ${IMAGE}\n    command: ["sleep", "3600"]\n`,
			);
			await docker(
				"stack",
				"deploy",
				"--resolve-image",
				"never",
				"-c",
				composeFile,
				stack,
			);

			const compose = {
				appName: stack,
				composeType: "stack",
				serverId: null,
			} as never;

			await expect(stopComposeStrict(compose, false)).resolves.toBe(true);
			expect(existsSync(projectDir)).toBe(true);

			// Use a distinct absent stack so we don't race against Swarm's async
			// overlay network teardown from the stack rm above.
			const missingStack = newName("stk-missing");
			const missingDir = join(state.composePath, missingStack);
			await mkdir(missingDir, { recursive: true });
			await expect(
				removeCompose(
					{
						appName: missingStack,
						composeType: "stack",
						serverId: null,
					} as never,
					false,
				),
			).resolves.toBe(true);
			expect(existsSync(missingDir)).toBe(false);
		},
		REAL_TEST_TIMEOUT,
	);

	it(
		"fails before rm -rf when Docker daemon is unavailable",
		async () => {
			const realDockerBin = (
				await execFileAsync("which", ["docker"])
			).stdout.trim();
			const deadSocket = join(directory, "nonexistent-docker.sock");

			for (const composeType of ["stack", "docker-compose"] as const) {
				const appName = newName(`dead-${composeType}`);
				const projectDir = join(state.composePath, appName);
				const markerFile = join(projectDir, "keep.txt");
				await mkdir(projectDir, { recursive: true });
				await writeFile(markerFile, "intact");

				await withDockerWrapper(
					`exec "${realDockerBin}" -H "unix://${deadSocket}" "$@"`,
					async () => {
						await expect(
							removeCompose(
								{
									appName,
									composeType,
									serverId: null,
								} as never,
								false,
							),
						).rejects.toThrow();
					},
				);

				expect(existsSync(markerFile)).toBe(true);
			}
		},
		REAL_TEST_TIMEOUT,
	);

	it(
		"fails before rm -rf when removing a stack on a non-Swarm node",
		async () => {
			const appName = newName("noswarm");
			const projectDir = join(state.composePath, appName);
			const markerFile = join(projectDir, "keep.txt");
			await mkdir(projectDir, { recursive: true });
			await writeFile(markerFile, "intact");

			await withDockerWrapper(
				'if [ "$1" = "info" ]; then exit 0; fi\n' +
					'if [ "$1" = "network" ]; then echo "Error response from daemon: network not found" >&2; exit 1; fi\n' +
					'echo "Error response from daemon: This node is not a swarm manager." >&2; exit 1',
				async () => {
					await expect(
						removeCompose(
							{
								appName,
								composeType: "stack",
								serverId: null,
							} as never,
							false,
						),
					).rejects.toThrow();
				},
			);

			expect(existsSync(markerFile)).toBe(true);
		},
		REAL_TEST_TIMEOUT,
	);

	it(
		"allows a compose stop slower than 20s with default timeouts while failing fast when docker info hangs",
		async () => {
			expect(COMPOSE_STOP_TIMEOUT_MS).toBeGreaterThan(20_000);

			const slowApp = newName("slow-stop");
			await withDockerWrapper(
				'if [ "$1" = "info" ]; then exit 0; fi\n' +
					'if [ "$1" = "compose" ]; then sleep 21; exit 0; fi\n' +
					"exit 0",
				async () => {
					await expect(
						stopComposeStrict(
							{
								appName: slowApp,
								composeType: "docker-compose",
								serverId: null,
							} as never,
							false,
						),
					).resolves.toBe(true);
				},
			);

			const hungApp = newName("hung-probe");
			const projectDir = join(state.composePath, hungApp);
			const markerFile = join(projectDir, "keep.txt");
			await mkdir(projectDir, { recursive: true });
			await writeFile(markerFile, "intact");

			await withDockerWrapper(
				'if [ "$1" = "info" ]; then sleep 5; exit 0; fi\nexit 0',
				async () => {
					const startedAt = Date.now();
					await expect(
						removeCompose(
							{
								appName: hungApp,
								composeType: "docker-compose",
								serverId: null,
							} as never,
							false,
							{ probeTimeoutMs: 200, timeoutMs: 5_000 },
						),
					).rejects.toThrow(/timed out/i);
					expect(Date.now() - startedAt).toBeLessThan(2_000);
				},
			);

			expect(existsSync(markerFile)).toBe(true);
		},
		REAL_TEST_TIMEOUT,
	);
});
