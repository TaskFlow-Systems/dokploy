import { execFile } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";

const root = path.resolve(__dirname, "../../../..");
const read = (file: string) => readFileSync(path.join(root, file), "utf8");

describe("the panel's server runs on Bun", () => {
	it("starts the server, the migration and the Postgres wait with bun in the image", () => {
		const cmd = read("Dockerfile").match(/^\s*CMD (\[.*\])\s*$/m)?.[1];
		expect(cmd).toBeDefined();
		const script = (JSON.parse(cmd ?? "[]") as string[]).at(-1) ?? "";
		expect(script).toMatch(/\bbun dist-server\/wait-for-postgres\.mjs\b/);
		expect(script).toMatch(/\bbun dist-server\/migration\.mjs\b/);
		expect(script).toMatch(/\bexec bun --smol dist-server\/server\.mjs\b/);
		expect(script).not.toMatch(/\bnode\b/);
	});

	it("keeps the start scripts on bun", () => {
		const { scripts } = JSON.parse(read("apps/dokploy/package.json")) as {
			scripts: Record<string, string>;
		};
		expect(scripts.start).toMatch(/bun dist-server\/migration\.mjs/);
		expect(scripts.start).toMatch(/bun --smol dist-server\/server\.mjs/);
		expect(scripts.start).not.toMatch(/\bnode\b/);
		expect(scripts["wait-for-postgres"]).toMatch(
			/^bun dist-server\/wait-for-postgres\.mjs$/,
		);
		for (const name of [
			"reset-password",
			"reset-2fa",
			"transfer-ownership",
			"migrate-auth-secret",
		]) {
			expect(scripts[name]).toBe(`bun dist-server/${name}.mjs`);
		}
	});

	// Bun answers an import of some packages with a built-in module, which
	// can lack what the package does: Bun's undici ignores `dispatcher`, and
	// that skipped the address checks of outbound requests. A package that
	// joins this list, after a Bun update or a new dependency, needs the same
	// check before the list here changes.
	it("meets no built-in replacement beyond the ones checked", async () => {
		const { stdout } = await promisify(execFile)(
			"bun",
			[path.join(__dirname, "fixtures", "bun-replaced-packages.ts")],
			{ timeout: 60_000 },
		);
		const replaced = JSON.parse(stdout.trim().split("\n").at(-1) ?? "[]");
		expect(replaced).toEqual(expect.arrayContaining(["undici"]));
		for (const name of replaced) {
			expect([
				"buffer",
				"node-fetch",
				"string_decoder",
				"undici",
				"ws",
			]).toContain(name);
		}
	}, 70_000);
});

// The maintenance commands (reset-password, reset-2fa, transfer-ownership) and
// the emergency start run on Node. Node finds only `Client` among the named
// exports of ssh2, a CommonJS module, so any other name stops the whole bundle
// with a SyntaxError that neither Bun nor vitest shows.
describe("the bundles also load on Node", () => {
	it("imports nothing but Client by name from ssh2", () => {
		const offenders: string[] = [];
		for (const dir of ["packages/server/src", "apps/dokploy/server"]) {
			for (const file of readdirSync(path.join(root, dir), {
				recursive: true,
				encoding: "utf8",
			})) {
				if (!file.endsWith(".ts")) continue;
				const source = read(path.join(dir, file));
				for (const [, names] of source.matchAll(
					/import (?!type)[^;{]*\{([^}]*)\}\s*from "ssh2"/g,
				)) {
					const values = (names ?? "")
						.split(",")
						.map((name) => name.trim())
						.filter((name) => name && !name.startsWith("type "));
					if (values.some((name) => name !== "Client")) {
						offenders.push(path.join(dir, file));
					}
				}
			}
		}
		expect(offenders).toEqual([]);
	});
});
