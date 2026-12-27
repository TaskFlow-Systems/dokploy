import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { parse } from "shell-quote";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
	execAsync: vi.fn(),
	paths: vi.fn(),
	reloginAllRegistries: vi.fn(),
}));

vi.mock("@dokploy/server/constants", () => ({
	IS_CLOUD: false,
	IS_DEMO: false,
	paths: mocks.paths,
}));

vi.mock("@dokploy/server/services/registry", () => ({
	reloginAllRegistries: mocks.reloginAllRegistries,
}));

vi.mock("@dokploy/server/utils/backups/utils", async () => {
	const { quote } = await import("shell-quote");
	return {
		assertRcloneS3DestinationAllowed: async <T>(destination: T) => destination,
		getS3CredentialsOptions: async (serverId?: string | null) => ({
			serverId,
		}),
		buildRcloneS3Command: (
			command: string,
			_destination: { bucket: string },
			args: string[],
		) => quote(["rclone", command, "--s3-provider", "AWS", ...args]),
		getRcloneS3Destination: (destination: { bucket: string }, p?: string) =>
			`:s3:${destination.bucket}${p ? `/${p}` : ""}`,
	};
});

vi.mock("@dokploy/server/utils/process/execAsync", async (importOriginal) => ({
	...(await importOriginal<object>()),
	execAsync: mocks.execAsync,
}));

const { restoreWebServerBackup } = await import(
	"@dokploy/server/utils/restore/web-server"
);

const destination = {
	accessKey: "ak",
	additionalFlags: [],
	bucket: "dokploy-backups",
	endpoint: "https://s3.example.test",
	organizationId: "org-1",
	provider: "AWS",
	region: "us-east-1",
	secretAccessKey: "sk",
};

const backupFile = "dokploy/prefix/webserver-backup-2026-12-22.zip";

const parseArgs = (command: string) =>
	parse(command).filter((part): part is string => typeof part === "string");

const isWipeBasePathCommand = (command: string) =>
	/rm -rf\s+['"]?\/etc\/dokploy\/['"]?\*/.test(command);

const DESTRUCTIVE_CHECKS: Array<[string, (cmd: string) => boolean]> = [
	["rm -rf /etc/dokploy/*", isWipeBasePathCommand],
	["cp -rp", (cmd) => cmd.startsWith("cp -rp ")],
	["pg_terminate_backend", (cmd) => cmd.includes("pg_terminate_backend")],
	["DROP DATABASE", (cmd) => cmd.includes("DROP DATABASE")],
	["CREATE DATABASE", (cmd) => cmd.includes("CREATE DATABASE")],
	[
		"pg_restore apply",
		(cmd) => cmd.includes("pg_restore -v -U dokploy -d dokploy"),
	],
];

const expectNoDestructiveCommands = (commands: string[]) => {
	for (const [label, predicate] of DESTRUCTIVE_CHECKS) {
		expect(
			commands.some(predicate),
			`unexpected destructive command (${label}) in:\n${commands.join("\n")}`,
		).toBe(false);
	}
};

const extractContainerDumpPath = (cpCommand: string | undefined) => {
	if (!cpCommand) return undefined;
	const args = parseArgs(cpCommand);
	const target = args.at(-1);
	if (!target) return undefined;
	const colonIdx = target.indexOf(":");
	return colonIdx === -1 ? undefined : target.slice(colonIdx + 1);
};

const isContainerRmCommand = (command: string, dumpPath?: string) => {
	const args = parseArgs(command);
	if (
		args[0] !== "docker" ||
		args[1] !== "exec" ||
		args[2] !== "pg-container-1"
	) {
		return false;
	}
	if (args[3] !== "rm" || args[4] !== "-f") {
		return false;
	}
	return dumpPath
		? args[5] === dumpPath
		: Boolean(args[5]?.startsWith("/tmp/"));
};

type SetupOptions = {
	archiveListing?: string;
	onUnzip?: (tempDir: string) => void;
	onGunzip?: (tempDir: string) => void;
	postgresContainer?: string;
	psqlSelectError?: Error;
	dockerCpError?: Error;
	pgRestoreValidateError?: Error;
	pgRestoreApplyError?: Error;
	containerRmError?: Error;
};

const setupExecMock = (options: SetupOptions = {}) => {
	const commands: string[] = [];
	const tempDirs: string[] = [];

	mocks.execAsync.mockImplementation(async (command: string) => {
		commands.push(command);
		const args = parseArgs(command);

		if (command.startsWith("ls -la ")) {
			return { stdout: "webserver-backup-2026-12-22.zip\n", stderr: "" };
		}
		if (command.startsWith("unzip -Z1 ")) {
			return {
				stdout:
					options.archiveListing ??
					"database.sql\nfilesystem/\nfilesystem/config.json\n",
				stderr: "",
			};
		}
		if (command.startsWith("unzip -Z -l ")) {
			return { stdout: "", stderr: "" };
		}
		if (command.includes("&& unzip ")) {
			const tempDir = args[0] === "cd" ? args[1] : undefined;
			if (tempDir) {
				tempDirs.push(tempDir);
				if (options.onUnzip) {
					options.onUnzip(tempDir);
				} else {
					mkdirSync(path.join(tempDir, "filesystem"), { recursive: true });
					writeFileSync(
						path.join(tempDir, "filesystem", "config.json"),
						'{"ok":true}',
					);
					writeFileSync(path.join(tempDir, "database.sql"), "PGDMP-VALID");
				}
			}
			return { stdout: "", stderr: "" };
		}
		if (command.startsWith("find ")) {
			return { stdout: "", stderr: "" };
		}
		if (command.includes("&& gunzip ")) {
			const tempDir = args[0] === "cd" ? args[1] : undefined;
			if (options.onGunzip && tempDir) {
				options.onGunzip(tempDir);
			}
			return { stdout: "", stderr: "" };
		}
		if (args[0] === "ls" && args[1]?.endsWith("database.sql.gz")) {
			return {
				stdout: existsSync(args[1]) ? `${args[1]}\n` : "",
				stderr: "",
			};
		}
		if (args[0] === "ls" && args[1]?.endsWith("database.sql")) {
			return {
				stdout: existsSync(args[1]) ? `${args[1]}\n` : "",
				stderr: "",
			};
		}
		if (command.includes("docker ps")) {
			return {
				stdout:
					options.postgresContainer !== undefined
						? options.postgresContainer
						: "pg-container-1\n",
				stderr: "",
			};
		}
		if (command.includes('psql -U dokploy postgres -c "SELECT 1"')) {
			if (options.psqlSelectError) {
				throw options.psqlSelectError;
			}
			return { stdout: "1\n", stderr: "" };
		}
		if (command.startsWith("docker cp ")) {
			if (options.dockerCpError) {
				throw options.dockerCpError;
			}
			return { stdout: "", stderr: "" };
		}
		if (command.includes("pg_restore -f /dev/null ")) {
			if (options.pgRestoreValidateError) {
				throw options.pgRestoreValidateError;
			}
			return { stdout: "", stderr: "" };
		}
		if (command.includes("pg_restore -v -U dokploy -d dokploy ")) {
			if (options.pgRestoreApplyError) {
				throw options.pgRestoreApplyError;
			}
			return { stdout: "", stderr: "" };
		}
		if (args[0] === "docker" && args[1] === "exec" && args[3] === "rm") {
			if (options.containerRmError) {
				throw options.containerRmError;
			}
			return { stdout: "", stderr: "" };
		}
		return { stdout: "", stderr: "" };
	});

	return {
		commands,
		cleanup: () => {
			for (const dir of tempDirs) {
				rmSync(dir, { recursive: true, force: true });
			}
		},
	};
};

describe("web-server restore preflight validation and temp dump cleanup", () => {
	beforeEach(() => {
		vi.clearAllMocks();
		mocks.paths.mockReturnValue({ BASE_PATH: "/etc/dokploy" });
		mocks.reloginAllRegistries.mockResolvedValue(undefined);
	});

	it("fails without wiping data when database.sql is missing", async () => {
		const { commands, cleanup } = setupExecMock({
			archiveListing: "filesystem/\nfilesystem/config.json\n",
			onUnzip: (tempDir) => {
				mkdirSync(path.join(tempDir, "filesystem"), { recursive: true });
				writeFileSync(path.join(tempDir, "filesystem", "config.json"), "{}");
			},
		});
		try {
			await expect(
				restoreWebServerBackup(destination as never, backupFile, vi.fn()),
			).rejects.toThrow("Database file not found after extraction");
			expectNoDestructiveCommands(commands);
			expect(mocks.reloginAllRegistries).not.toHaveBeenCalled();
		} finally {
			cleanup();
		}
	});

	it("fails without wiping data when database.sql is empty", async () => {
		const { commands, cleanup } = setupExecMock({
			onUnzip: (tempDir) => {
				mkdirSync(path.join(tempDir, "filesystem"), { recursive: true });
				writeFileSync(path.join(tempDir, "filesystem", "config.json"), "{}");
				writeFileSync(path.join(tempDir, "database.sql"), "");
			},
		});
		try {
			await expect(
				restoreWebServerBackup(destination as never, backupFile, vi.fn()),
			).rejects.toThrow("Database file is empty");
			expectNoDestructiveCommands(commands);
		} finally {
			cleanup();
		}
	});

	it("fails without wiping data when database.sql is not a regular file", async () => {
		const { commands, cleanup } = setupExecMock({
			onUnzip: (tempDir) => {
				mkdirSync(path.join(tempDir, "filesystem"), { recursive: true });
				writeFileSync(path.join(tempDir, "filesystem", "config.json"), "{}");
				mkdirSync(path.join(tempDir, "database.sql"), { recursive: true });
			},
		});
		try {
			await expect(
				restoreWebServerBackup(destination as never, backupFile, vi.fn()),
			).rejects.toThrow("Database file is not a regular file");
			expectNoDestructiveCommands(commands);
		} finally {
			cleanup();
		}
	});

	it("fails without wiping data when database.sql.gz is corrupt", async () => {
		const { commands, cleanup } = setupExecMock({
			archiveListing: "database.sql.gz\nfilesystem/\nfilesystem/config.json\n",
			onUnzip: (tempDir) => {
				mkdirSync(path.join(tempDir, "filesystem"), { recursive: true });
				writeFileSync(path.join(tempDir, "filesystem", "config.json"), "{}");
				writeFileSync(path.join(tempDir, "database.sql.gz"), "corrupt-gz");
			},
			onGunzip: () => {
				throw new Error("gzip: database.sql.gz: not in gzip format");
			},
		});
		try {
			await expect(
				restoreWebServerBackup(destination as never, backupFile, vi.fn()),
			).rejects.toThrow("not in gzip format");
			expectNoDestructiveCommands(commands);
		} finally {
			cleanup();
		}
	});

	it("fails without wiping data when filesystem/ directory is missing", async () => {
		const { commands, cleanup } = setupExecMock({
			archiveListing: "database.sql\n",
			onUnzip: (tempDir) => {
				writeFileSync(path.join(tempDir, "database.sql"), "PGDMP-VALID");
			},
		});
		try {
			await expect(
				restoreWebServerBackup(destination as never, backupFile, vi.fn()),
			).rejects.toThrow("Filesystem directory not found in backup archive");
			expectNoDestructiveCommands(commands);
		} finally {
			cleanup();
		}
	});

	it("fails without wiping data when filesystem is a regular file", async () => {
		const { commands, cleanup } = setupExecMock({
			archiveListing: "database.sql\nfilesystem\n",
			onUnzip: (tempDir) => {
				writeFileSync(path.join(tempDir, "filesystem"), "not-a-directory");
				writeFileSync(path.join(tempDir, "database.sql"), "PGDMP-VALID");
			},
		});
		try {
			await expect(
				restoreWebServerBackup(destination as never, backupFile, vi.fn()),
			).rejects.toThrow("Backup filesystem entry is not a directory");
			expectNoDestructiveCommands(commands);
		} finally {
			cleanup();
		}
	});

	it("fails without wiping data when filesystem/ contains only dotfiles", async () => {
		const { commands, cleanup } = setupExecMock({
			archiveListing: "database.sql\nfilesystem/\nfilesystem/.keep\n",
			onUnzip: (tempDir) => {
				mkdirSync(path.join(tempDir, "filesystem"), { recursive: true });
				writeFileSync(path.join(tempDir, "filesystem", ".keep"), "");
				writeFileSync(path.join(tempDir, "database.sql"), "PGDMP-VALID");
			},
		});
		try {
			await expect(
				restoreWebServerBackup(destination as never, backupFile, vi.fn()),
			).rejects.toThrow("Backup filesystem directory is empty");
			expectNoDestructiveCommands(commands);
		} finally {
			cleanup();
		}
	});

	it("fails without wiping data when Postgres container is not found", async () => {
		const { commands, cleanup } = setupExecMock({
			postgresContainer: "\n",
		});
		try {
			await expect(
				restoreWebServerBackup(destination as never, backupFile, vi.fn()),
			).rejects.toThrow("Dokploy Postgres container not found");
			expectNoDestructiveCommands(commands);
		} finally {
			cleanup();
		}
	});

	it("fails without wiping data when Postgres does not answer SELECT 1", async () => {
		const { commands, cleanup } = setupExecMock({
			psqlSelectError: new Error("psql: error: connection to server failed"),
		});
		try {
			await expect(
				restoreWebServerBackup(destination as never, backupFile, vi.fn()),
			).rejects.toThrow("connection to server failed");
			expectNoDestructiveCommands(commands);
		} finally {
			cleanup();
		}
	});

	it("fails without wiping data and deletes container temp file when pg_restore validation fails", async () => {
		const { commands, cleanup } = setupExecMock({
			pgRestoreValidateError: new Error(
				"pg_restore: error: could not read from input file: end of file",
			),
		});
		try {
			await expect(
				restoreWebServerBackup(destination as never, backupFile, vi.fn()),
			).rejects.toThrow("end of file");
			expectNoDestructiveCommands(commands);

			const cpCmd = commands.find((c) => c.startsWith("docker cp "));
			const dumpPath = extractContainerDumpPath(cpCmd);
			expect(dumpPath).toMatch(/^\/tmp\/dokploy-restore-[0-9a-f-]+\.sql$/);
			expect(dumpPath).not.toBe("/tmp/database.sql");
			expect(commands.some((c) => isContainerRmCommand(c, dumpPath))).toBe(
				true,
			);
		} finally {
			cleanup();
		}
	});

	it("validates before wiping, uses unique container dump paths, and cleans up in finally", async () => {
		const dumpPaths: string[] = [];

		for (let run = 0; run < 2; run += 1) {
			const { commands, cleanup } = setupExecMock();
			try {
				await restoreWebServerBackup(destination as never, backupFile, vi.fn());

				const psqlCheckIdx = commands.findIndex((c) =>
					c.includes('psql -U dokploy postgres -c "SELECT 1"'),
				);
				const cpIdx = commands.findIndex((c) => c.startsWith("docker cp "));
				const validateIdx = commands.findIndex((c) =>
					c.includes("pg_restore -f /dev/null "),
				);
				const rmBaseIdx = commands.findIndex(isWipeBasePathCommand);
				const cpFilesIdx = commands.findIndex((c) => c.startsWith("cp -rp "));
				const dropIdx = commands.findIndex((c) => c.includes("DROP DATABASE"));
				const restoreIdx = commands.findIndex((c) =>
					c.includes("pg_restore -v -U dokploy -d dokploy "),
				);

				const dumpPath = extractContainerDumpPath(commands[cpIdx]);
				const rmContainerIdx = commands.findIndex((c) =>
					isContainerRmCommand(c, dumpPath),
				);

				expect(psqlCheckIdx).toBeGreaterThan(-1);
				expect(cpIdx).toBeGreaterThan(psqlCheckIdx);
				expect(validateIdx).toBeGreaterThan(cpIdx);
				expect(rmBaseIdx).toBeGreaterThan(validateIdx);
				expect(cpFilesIdx).toBeGreaterThan(rmBaseIdx);
				expect(dropIdx).toBeGreaterThan(cpFilesIdx);
				expect(restoreIdx).toBeGreaterThan(dropIdx);
				expect(rmContainerIdx).toBeGreaterThan(restoreIdx);

				expect(dumpPath).toMatch(/^\/tmp\/dokploy-restore-[0-9a-f-]+\.sql$/);
				expect(dumpPath).not.toBe("/tmp/database.sql");
				expect(commands[validateIdx]).toContain(dumpPath ?? "missing");
				expect(commands[restoreIdx]).toContain(dumpPath ?? "missing");
				dumpPaths.push(dumpPath ?? "");
			} finally {
				cleanup();
			}
		}

		expect(dumpPaths[0]).not.toBe(dumpPaths[1]);
	});

	it("preserves the original error when container temp file cleanup also fails", async () => {
		const logs: string[] = [];
		const { commands, cleanup } = setupExecMock({
			pgRestoreApplyError: new Error("pg_restore failed during apply"),
			containerRmError: new Error("container disappeared during rm"),
		});
		try {
			await expect(
				restoreWebServerBackup(destination as never, backupFile, (msg) =>
					logs.push(msg),
				),
			).rejects.toThrow("pg_restore failed during apply");

			expect(commands.some((c) => isContainerRmCommand(c))).toBe(true);
			expect(
				logs.some((line) => line.includes("container disappeared during rm")),
			).toBe(true);
		} finally {
			cleanup();
		}
	});

	it("decompresses database.sql.gz before wiping /etc/dokploy", async () => {
		const { commands, cleanup } = setupExecMock({
			archiveListing: "database.sql.gz\nfilesystem/\nfilesystem/config.json\n",
			onUnzip: (tempDir) => {
				mkdirSync(path.join(tempDir, "filesystem"), { recursive: true });
				writeFileSync(path.join(tempDir, "filesystem", "config.json"), "{}");
				writeFileSync(path.join(tempDir, "database.sql.gz"), "fake-gz");
			},
			onGunzip: (tempDir) => {
				rmSync(path.join(tempDir, "database.sql.gz"), { force: true });
				writeFileSync(path.join(tempDir, "database.sql"), "PGDMP-VALID");
			},
		});
		try {
			await restoreWebServerBackup(destination as never, backupFile, vi.fn());

			const gunzipIdx = commands.findIndex((c) => c.includes("&& gunzip "));
			const rmBaseIdx = commands.findIndex(isWipeBasePathCommand);
			expect(gunzipIdx).toBeGreaterThan(-1);
			expect(rmBaseIdx).toBeGreaterThan(gunzipIdx);
		} finally {
			cleanup();
		}
	});
});
