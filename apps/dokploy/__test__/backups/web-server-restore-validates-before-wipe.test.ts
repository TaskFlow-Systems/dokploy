import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
	execAsync: vi.fn(),
	reloginAllRegistries: vi.fn(),
}));

vi.mock("@dokploy/server/constants", () => ({
	IS_CLOUD: false,
	IS_DEMO: false,
	paths: () => ({ BASE_PATH: "/etc/dokploy" }),
}));

vi.mock("@dokploy/server/services/registry", () => ({
	reloginAllRegistries: mocks.reloginAllRegistries,
}));

vi.mock("@dokploy/server/utils/process/execAsync", () => ({
	execAsync: mocks.execAsync,
}));

import { restoreWebServerBackup } from "@dokploy/server/utils/restore/web-server";

const destination = {
	bucket: "bucket",
	accessKey: "key",
	secretAccessKey: "secret",
	region: "us-east-1",
	endpoint: "https://s3.example.com",
	provider: "AWS",
	encryptionEnabled: false,
	encryptionKey: null,
	additionalFlags: [],
} as never;

const isDestructive = (command: string) =>
	(command.startsWith("rm -rf ") && command.includes("/etc/dokploy/")) ||
	command.includes("DROP DATABASE");

interface ArchiveFixture {
	databaseSql?: boolean;
	filesystem?: "dir" | "file" | "none";
	dockerPs?: string;
	pgRestoreListFails?: boolean;
}

const runRestore = async (fixture: ArchiveFixture) => {
	const commands: string[] = [];
	let tempDir = "";
	mocks.execAsync.mockImplementation(async (command: string) => {
		commands.push(command);
		const mkdirMatch = command.match(/^mkdir -p ['"]?([^'"]+)['"]?$/);
		if (mkdirMatch?.[1]) {
			tempDir = mkdirMatch[1];
			return { stdout: "", stderr: "" };
		}
		if (command.startsWith("unzip -Z1 ")) {
			const entries: string[] = [];
			if (fixture.databaseSql) entries.push("database.sql");
			if (fixture.filesystem === "dir")
				entries.push("filesystem/", "filesystem/config.json");
			if (fixture.filesystem === "file") entries.push("filesystem");
			return { stdout: entries.join("\n"), stderr: "" };
		}
		if (command.includes("&& unzip ") && tempDir) {
			if (fixture.databaseSql) {
				writeFileSync(join(tempDir, "database.sql"), "PGDMP-stub");
			}
			if (fixture.filesystem === "dir") {
				mkdirSync(join(tempDir, "filesystem"), { recursive: true });
				writeFileSync(join(tempDir, "filesystem", "config.json"), "{}");
			} else if (fixture.filesystem === "file") {
				writeFileSync(join(tempDir, "filesystem"), "not-a-dir");
			}
			return { stdout: "", stderr: "" };
		}
		if (command.startsWith("docker ps")) {
			return { stdout: fixture.dockerPs ?? "", stderr: "" };
		}
		if (command.includes("pg_restore ") && fixture.pgRestoreListFails) {
			throw new Error(
				"pg_restore: error: input file does not appear to be a valid archive",
			);
		}
		return { stdout: "", stderr: "" };
	});
	const outcome = await restoreWebServerBackup(
		destination,
		"some-other-archive.zip",
		() => {},
	).then(
		() => "restored",
		() => "rejected",
	);
	return { commands, outcome };
};

describe("web-server restore validates before it wipes", () => {
	beforeEach(() => {
		mocks.execAsync.mockReset();
	});

	it("does not wipe BASE_PATH when the archive has no database dump", async () => {
		const { commands, outcome } = await runRestore({
			dockerPs: "abc123\n",
			databaseSql: false,
			filesystem: "dir",
		});

		expect(outcome).toBe("rejected");
		expect(commands.filter(isDestructive)).toEqual([]);
	});

	it("does not wipe BASE_PATH when the dokploy postgres container is not running", async () => {
		const { commands, outcome } = await runRestore({
			dockerPs: "",
			databaseSql: true,
			filesystem: "dir",
		});

		expect(outcome).toBe("rejected");
		expect(commands.some((command) => command.startsWith("docker ps"))).toBe(
			true,
		);
		expect(commands.filter(isDestructive)).toEqual([]);
	});

	it("does not wipe BASE_PATH when the database dump is not a valid backup", async () => {
		const { commands, outcome } = await runRestore({
			dockerPs: "abc123\n",
			databaseSql: true,
			filesystem: "dir",
			pgRestoreListFails: true,
		});

		expect(outcome).toBe("rejected");
		expect(commands.filter(isDestructive)).toEqual([]);
	});

	it("does not wipe BASE_PATH when the archive has no filesystem backup", async () => {
		const { commands, outcome } = await runRestore({
			dockerPs: "abc123\n",
			databaseSql: true,
			filesystem: "none",
		});

		expect(outcome).toBe("rejected");
		expect(commands.filter(isDestructive)).toEqual([]);
	});

	it("does not wipe BASE_PATH when filesystem is a file, not a directory", async () => {
		const { commands, outcome } = await runRestore({
			dockerPs: "abc123\n",
			databaseSql: true,
			filesystem: "file",
		});

		expect(outcome).toBe("rejected");
		expect(commands.filter(isDestructive)).toEqual([]);
	});

	it("still restores a valid archive (control case)", async () => {
		const { commands, outcome } = await runRestore({
			dockerPs: "abc123\n",
			databaseSql: true,
			filesystem: "dir",
		});

		expect(outcome).toBe("restored");
		expect(commands.filter(isDestructive)).toEqual([
			expect.stringMatching(/^rm -rf ['"]?\/etc\/dokploy\/['"]?\*$/),
			expect.stringContaining("DROP DATABASE"),
		]);
	});
});
