import { spawnSync } from "node:child_process";
import {
	chmodSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { buildHostStackUpdateScript } from "@dokploy/server/setup/host-stack";
import type { HostStackUiComponent } from "@dokploy/server/setup/host-stack-rows";
import {
	buildComponentUpdateSteps,
	COMPONENTS_UPDATE_DONE,
} from "@dokploy/server/setup/server-components";
import { TRAEFIK_VERSION } from "@dokploy/server/setup/traefik-setup";
import { describe, expect, it } from "vitest";

const SPAWN_TEST_TIMEOUT_MS = 30_000;

const FAKE_DOCKER = `#!/bin/sh
printf 'docker %s\\n' "$*" >> "$CALL_LOG"
case "$1" in
	inspect)
		case "$*" in
			*Config.Image*) cat "$STATE_DIR/traefik_image" ;;
			*RestartCount*) echo "true 0" ;;
		esac
		;;
	pull) [ "$FAKE_PULL_FAILS" = 1 ] && exit 1 ;;
esac
exit 0
`;

const FAKE_SUDO = `#!/bin/sh
exec "$@"
`;

const FAKE_SLEEP = `#!/bin/sh
exit 0
`;

type HostFixture = {
	traefikImage?: string;
	env?: Record<string, string>;
};

const runHostScript = (
	components: HostStackUiComponent[],
	fixture: HostFixture = {},
) => {
	const dir = mkdtempSync(path.join(tmpdir(), "host-stack-"));
	try {
		const callLog = path.join(dir, "calls.log");
		writeFileSync(callLog, "");
		writeFileSync(
			path.join(dir, "traefik_image"),
			`${fixture.traefikImage ?? "traefik:v1.0.0"}\n`,
		);
		for (const [name, body] of Object.entries({
			docker: FAKE_DOCKER,
			sudo: FAKE_SUDO,
			sleep: FAKE_SLEEP,
		})) {
			writeFileSync(path.join(dir, name), body);
			chmodSync(path.join(dir, name), 0o755);
		}
		const result = spawnSync("bash", [], {
			input: buildHostStackUpdateScript(components),
			encoding: "utf8",
			env: {
				...process.env,
				PATH: `${dir}:${process.env.PATH}`,
				CALL_LOG: callLog,
				STATE_DIR: dir,
				...fixture.env,
			},
		});
		return {
			status: result.status,
			stdout: result.stdout,
			stderr: result.stderr,
			calls: readFileSync(callLog, "utf8").split("\n").filter(Boolean),
		};
	} finally {
		rmSync(dir, { force: true, recursive: true });
	}
};

describe("buildHostStackUpdateScript", () => {
	it("reuses the component update steps for Traefik unchanged", () => {
		expect(buildHostStackUpdateScript(["traefik"])).toContain(
			buildComponentUpdateSteps(["traefik"]),
		);
	});

	it("prints the done marker once, as the last line", () => {
		const script = buildHostStackUpdateScript(["traefik"]);

		expect(script.split(COMPONENTS_UPDATE_DONE)).toHaveLength(2);
		expect(script.trimEnd().endsWith(`echo "${COMPONENTS_UPDATE_DONE}"`)).toBe(
			true,
		);
	});

	it("does not touch the Postgres, Redis or panel services", () => {
		const script = buildHostStackUpdateScript(["traefik"]);

		expect(script).not.toContain("dokploy-postgres");
		expect(script).not.toContain("dokploy-redis");
		expect(script).not.toMatch(/service update [^\n]* dokploy\n/);
	});
});

describe("Traefik update run", () => {
	it(
		"leaves Traefik alone when its container already runs the target image, digest aside",
		() => {
			const run = runHostScript(["traefik"], {
				traefikImage: `traefik:v${TRAEFIK_VERSION}@sha256:0123abcd`,
			});

			expect(run.status).toBe(0);
			expect(
				run.calls.filter((call) =>
					/^docker (stop|create|start) |^docker rm dokploy-traefik$/.test(call),
				),
			).toEqual([]);
			expect(run.stdout).toContain(
				`Traefik already runs traefik:v${TRAEFIK_VERSION}`,
			);
			expect(run.stdout).toContain(COMPONENTS_UPDATE_DONE);
		},
		SPAWN_TEST_TIMEOUT_MS,
	);

	it(
		"replaces the Traefik container when it runs another image",
		() => {
			const run = runHostScript(["traefik"], {
				traefikImage: "traefik:v1.0.0",
			});

			expect(run.status).toBe(0);
			expect(run.calls).toContain("docker stop dokploy-traefik");
			expect(
				run.calls.some(
					(call) =>
						call.startsWith("docker create ") &&
						call.includes(`traefik:v${TRAEFIK_VERSION}`),
				),
			).toBe(true);
			expect(run.stdout).toContain(
				`Traefik version ${TRAEFIK_VERSION} installed`,
			);
		},
		SPAWN_TEST_TIMEOUT_MS,
	);
});
