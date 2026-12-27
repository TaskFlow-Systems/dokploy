import {
	chmodSync,
	cpSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { parse } from "shell-quote";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
	betterAuthSecret: "panel-current-auth-secret-for-restore-test",
	encryptionSecret: undefined as string | undefined,
	execAsync: vi.fn(),
	failEncryptionKeyWrite: null as Error | null,
	paths: vi.fn(),
	reloginAllRegistries: vi.fn(),
}));

vi.mock("node:fs/promises", async (importOriginal) => {
	const actual = await importOriginal<typeof import("node:fs/promises")>();
	return {
		...actual,
		writeFile: async (
			file: Parameters<typeof actual.writeFile>[0],
			data: Parameters<typeof actual.writeFile>[1],
			options?: Parameters<typeof actual.writeFile>[2],
		) => {
			if (
				mocks.failEncryptionKeyWrite &&
				typeof file === "string" &&
				file.includes(".encryption.key.")
			) {
				throw mocks.failEncryptionKeyWrite;
			}
			return actual.writeFile(file, data, options);
		},
	};
});

vi.mock("@dokploy/server/constants", () => ({
	IS_CLOUD: false,
	IS_DEMO: false,
	paths: mocks.paths,
}));

vi.mock("@dokploy/server/lib/auth-secret", () => ({
	get betterAuthSecret() {
		return mocks.betterAuthSecret;
	},
	HARDCODED_LEGACY_SECRET: "better-auth-secret-123456789",
}));

vi.mock("@dokploy/server/lib/encryption-secret", () => ({
	get encryptionSecret() {
		return mocks.encryptionSecret;
	},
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

const { exportEncryptionKeys, resetRestoredKeysCache } = await import(
	"@dokploy/server/lib/encryption"
);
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

let basePath = "";

beforeEach(() => {
	vi.clearAllMocks();
	basePath = mkdtempSync(path.join(tmpdir(), "dokploy-restore-base-"));
	mocks.paths.mockReturnValue({ BASE_PATH: basePath });
	mocks.betterAuthSecret = "panel-current-auth-secret-for-restore-test";
	mocks.encryptionSecret = undefined;
	mocks.failEncryptionKeyWrite = null;
	mocks.reloginAllRegistries.mockResolvedValue(undefined);
	resetRestoredKeysCache();
});

afterEach(() => {
	resetRestoredKeysCache();
	if (basePath) {
		rmSync(basePath, { recursive: true, force: true });
	}
});

type HarnessOptions = {
	archiveListing?: string;
	onUnzip: (tempDir: string) => void;
	onPgRestore?: (tempDir: string) => void;
	currentServerIp?: string;
	selectServerIpError?: Error;
	updateServerIpError?: Error;
	copyError?: Error;
};

const setupHarness = (options: HarnessOptions) => {
	const commands: string[] = [];
	let capturedTempDir = "";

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
				capturedTempDir = tempDir;
				options.onUnzip(tempDir);
			}
			return { stdout: "", stderr: "" };
		}
		if (command.startsWith("find ")) {
			return { stdout: "", stderr: "" };
		}
		if (command.includes("docker ps")) {
			return { stdout: "pg-container-1\n", stderr: "" };
		}
		if (command.includes('psql -U dokploy postgres -c "SELECT 1"')) {
			return { stdout: "1\n", stderr: "" };
		}
		if (command.startsWith("rm -rf ")) {
			for (const entry of readdirSync(basePath)) {
				rmSync(path.join(basePath, entry), { recursive: true, force: true });
			}
			return { stdout: "", stderr: "" };
		}
		if (command.startsWith("mkdir -p ")) {
			mkdirSync(basePath, { recursive: true });
			return { stdout: "", stderr: "" };
		}
		if (command.startsWith("cp -rp ")) {
			if (options.copyError) {
				throw options.copyError;
			}
			const srcDir = path.join(capturedTempDir, "filesystem");
			for (const entry of readdirSync(srcDir)) {
				if (entry.startsWith(".")) continue;
				cpSync(path.join(srcDir, entry), path.join(basePath, entry), {
					recursive: true,
				});
			}
			return { stdout: "", stderr: "" };
		}
		const sqlArg = args.at(-1) ?? "";
		if (sqlArg.includes('SELECT "serverIp" FROM "webServerSettings"')) {
			if (options.selectServerIpError) {
				throw options.selectServerIpError;
			}
			return {
				stdout: options.currentServerIp ? `${options.currentServerIp}\n` : "",
				stderr: "",
			};
		}
		if (command.includes("pg_restore -v -U dokploy -d dokploy ")) {
			options.onPgRestore?.(capturedTempDir);
			return { stdout: "", stderr: "" };
		}
		if (sqlArg.includes('UPDATE "webServerSettings"')) {
			if (options.updateServerIpError) {
				throw options.updateServerIpError;
			}
			return {
				stdout: options.currentServerIp ? `${options.currentServerIp}\n` : "",
				stderr: "",
			};
		}
		return { stdout: "", stderr: "" };
	});

	return { commands };
};

describe("web-server restore encryption.key merge, root secrets, and serverIp preservation", () => {
	it("merges host and archive encryption.key (host first, deduplicated, valid hex only), enforces 0600, and resets cache before reloginAllRegistries", async () => {
		const hostKey = "a".repeat(64);
		const sharedKey = "b".repeat(64);
		const archiveKey = "c".repeat(64);
		const targetKeyPath = path.join(basePath, "encryption.key");

		writeFileSync(
			targetKeyPath,
			`${hostKey.toUpperCase()}\n${sharedKey}\n${"d".repeat(64)}garbage\nshort\n`,
			{ mode: 0o600 },
		);

		// Prime restored-keys cache before restore to ensure resetRestoredKeysCache runs.
		expect(exportEncryptionKeys()).toContain(hostKey);
		expect(exportEncryptionKeys()).not.toContain(archiveKey);

		let keysSeenInRelogin = "";
		mocks.reloginAllRegistries.mockImplementation(async () => {
			keysSeenInRelogin = exportEncryptionKeys();
		});

		setupHarness({
			archiveListing:
				"database.sql\nfilesystem/\nfilesystem/config.json\nfilesystem/encryption.key\n",
			onUnzip: (tempDir) => {
				mkdirSync(path.join(tempDir, "filesystem"), { recursive: true });
				writeFileSync(path.join(tempDir, "filesystem", "config.json"), "{}");
				const archiveKeyPath = path.join(
					tempDir,
					"filesystem",
					"encryption.key",
				);
				writeFileSync(
					archiveKeyPath,
					`${sharedKey.toUpperCase()}\n${archiveKey}\nnot-a-key\n`,
					{ mode: 0o644 },
				);
				chmodSync(archiveKeyPath, 0o644);
				writeFileSync(path.join(tempDir, "database.sql"), "PGDMP-VALID");
			},
		});

		await restoreWebServerBackup(destination as never, backupFile, vi.fn());

		expect(existsSync(targetKeyPath)).toBe(true);
		expect(statSync(targetKeyPath).mode & 0o777).toBe(0o600);
		expect(readFileSync(targetKeyPath, "utf8").split("\n")).toEqual([
			hostKey,
			sharedKey,
			archiveKey,
		]);
		expect(keysSeenInRelogin).toContain(archiveKey);
	});

	it("leaves no encryption.key file when neither host nor archive contains valid keys", async () => {
		const targetKeyPath = path.join(basePath, "encryption.key");

		setupHarness({
			archiveListing:
				"database.sql\nfilesystem/\nfilesystem/config.json\nfilesystem/encryption.key\n",
			onUnzip: (tempDir) => {
				mkdirSync(path.join(tempDir, "filesystem"), { recursive: true });
				writeFileSync(path.join(tempDir, "filesystem", "config.json"), "{}");
				writeFileSync(
					path.join(tempDir, "filesystem", "encryption.key"),
					"invalid-line\n\n",
					{ mode: 0o644 },
				);
				writeFileSync(path.join(tempDir, "database.sql"), "PGDMP-VALID");
			},
		});

		await restoreWebServerBackup(destination as never, backupFile, vi.fn());

		expect(existsSync(targetKeyPath)).toBe(false);
	});

	it("warns without leaking secret values when archive secrets mismatch, deletes them before pg_restore, and never copies them to BASE_PATH", async () => {
		mocks.encryptionSecret = "panel-current-enc-secret-value";
		const archiveAuthSecret = "archive-different-auth-secret-value";
		const archiveEncSecret = "archive-different-enc-secret-value";
		const logs: string[] = [];
		let secretsDeletedBeforePgRestore = false;

		setupHarness({
			archiveListing:
				"database.sql\nauth-secret\nencryption-secret\nfilesystem/\nfilesystem/config.json\n",
			onUnzip: (tempDir) => {
				mkdirSync(path.join(tempDir, "filesystem"), { recursive: true });
				writeFileSync(path.join(tempDir, "filesystem", "config.json"), "{}");
				writeFileSync(path.join(tempDir, "database.sql"), "PGDMP-VALID");
				writeFileSync(path.join(tempDir, "auth-secret"), archiveAuthSecret, {
					mode: 0o600,
				});
				writeFileSync(
					path.join(tempDir, "encryption-secret"),
					archiveEncSecret,
					{ mode: 0o600 },
				);
			},
			onPgRestore: (tempDir) => {
				secretsDeletedBeforePgRestore =
					!existsSync(path.join(tempDir, "auth-secret")) &&
					!existsSync(path.join(tempDir, "encryption-secret"));
			},
		});

		await restoreWebServerBackup(destination as never, backupFile, (log) =>
			logs.push(log),
		);

		expect(secretsDeletedBeforePgRestore).toBe(true);
		expect(existsSync(path.join(basePath, "auth-secret"))).toBe(false);
		expect(existsSync(path.join(basePath, "encryption-secret"))).toBe(false);

		const joined = logs.join("\n");
		expect(joined).toMatch(/Warning:.*auth-secret/i);
		expect(joined).toMatch(/Warning:.*encryption-secret/i);
		for (const secret of [
			mocks.betterAuthSecret,
			mocks.encryptionSecret,
			archiveAuthSecret,
			archiveEncSecret,
		]) {
			expect(joined).not.toContain(secret);
		}
	});

	it("does not emit secret mismatch warnings when archive secrets match current panel secrets", async () => {
		mocks.encryptionSecret = "matching-enc-secret-value";
		const logs: string[] = [];
		let secretsDeletedBeforePgRestore = false;

		setupHarness({
			archiveListing:
				"database.sql\nauth-secret\nencryption-secret\nfilesystem/\nfilesystem/config.json\n",
			onUnzip: (tempDir) => {
				mkdirSync(path.join(tempDir, "filesystem"), { recursive: true });
				writeFileSync(path.join(tempDir, "filesystem", "config.json"), "{}");
				writeFileSync(path.join(tempDir, "database.sql"), "PGDMP-VALID");
				writeFileSync(
					path.join(tempDir, "auth-secret"),
					`${mocks.betterAuthSecret}\n`,
					{ mode: 0o600 },
				);
				writeFileSync(
					path.join(tempDir, "encryption-secret"),
					`${mocks.encryptionSecret}\n`,
					{ mode: 0o600 },
				);
			},
			onPgRestore: (tempDir) => {
				secretsDeletedBeforePgRestore =
					!existsSync(path.join(tempDir, "auth-secret")) &&
					!existsSync(path.join(tempDir, "encryption-secret"));
			},
		});

		await restoreWebServerBackup(destination as never, backupFile, (log) =>
			logs.push(log),
		);

		expect(secretsDeletedBeforePgRestore).toBe(true);
		const joined = logs.join("\n");
		expect(joined).not.toMatch(/auth-secret/i);
		expect(joined).not.toMatch(/encryption-secret/i);
	});

	it("does not fail with EISDIR when archive root contains a directory named auth-secret", async () => {
		let dirRemovedBeforePgRestore = false;

		setupHarness({
			archiveListing:
				"database.sql\nauth-secret/\nfilesystem/\nfilesystem/config.json\n",
			onUnzip: (tempDir) => {
				mkdirSync(path.join(tempDir, "filesystem"), { recursive: true });
				writeFileSync(path.join(tempDir, "filesystem", "config.json"), "{}");
				writeFileSync(path.join(tempDir, "database.sql"), "PGDMP-VALID");
				mkdirSync(path.join(tempDir, "auth-secret"), { recursive: true });
			},
			onPgRestore: (tempDir) => {
				dirRemovedBeforePgRestore = !existsSync(
					path.join(tempDir, "auth-secret"),
				);
			},
		});

		await expect(
			restoreWebServerBackup(destination as never, backupFile, vi.fn()),
		).resolves.toBeUndefined();
		expect(dirRemovedBeforePgRestore).toBe(true);
	});

	it("preserves current webServerSettings.serverIp after pg_restore without touching host", async () => {
		const logs: string[] = [];
		const { commands } = setupHarness({
			currentServerIp: "198.51.100.20",
			onUnzip: (tempDir) => {
				mkdirSync(path.join(tempDir, "filesystem"), { recursive: true });
				writeFileSync(path.join(tempDir, "filesystem", "config.json"), "{}");
				writeFileSync(path.join(tempDir, "database.sql"), "PGDMP-VALID");
			},
		});

		await restoreWebServerBackup(destination as never, backupFile, (log) =>
			logs.push(log),
		);

		const selectIdx = commands.findIndex((c) =>
			(parseArgs(c).at(-1) ?? "").includes(
				'SELECT "serverIp" FROM "webServerSettings"',
			),
		);
		const dropIdx = commands.findIndex((c) => c.includes("DROP DATABASE"));
		const restoreIdx = commands.findIndex((c) =>
			c.includes("pg_restore -v -U dokploy -d dokploy "),
		);
		const updateIdx = commands.findIndex((c) =>
			(parseArgs(c).at(-1) ?? "").includes('UPDATE "webServerSettings"'),
		);

		expect(selectIdx).toBeGreaterThan(-1);
		expect(selectIdx).toBeLessThan(dropIdx);
		expect(updateIdx).toBeGreaterThan(restoreIdx);
		const updateSql = parseArgs(commands[updateIdx] ?? "").at(-1) ?? "";
		expect(updateSql).toContain("'198.51.100.20'");
		expect(updateSql).toContain("IS DISTINCT FROM");
		expect(updateSql).not.toContain('"host"');
	});

	it("warns instead of failing when webServerSettings table is missing before or after pg_restore", async () => {
		const afterLogs: string[] = [];
		setupHarness({
			currentServerIp: "198.51.100.20",
			updateServerIpError: new Error(
				'ERROR: relation "webServerSettings" does not exist',
			),
			onUnzip: (tempDir) => {
				mkdirSync(path.join(tempDir, "filesystem"), { recursive: true });
				writeFileSync(path.join(tempDir, "filesystem", "config.json"), "{}");
				writeFileSync(path.join(tempDir, "database.sql"), "PGDMP-VALID");
			},
		});

		await expect(
			restoreWebServerBackup(destination as never, backupFile, (log) =>
				afterLogs.push(log),
			),
		).resolves.toBeUndefined();
		expect(
			afterLogs.some((line) =>
				line.includes("Warning: could not restore current server IP"),
			),
		).toBe(true);

		const beforeLogs: string[] = [];
		setupHarness({
			selectServerIpError: new Error(
				'ERROR: relation "webServerSettings" does not exist',
			),
			onUnzip: (tempDir) => {
				mkdirSync(path.join(tempDir, "filesystem"), { recursive: true });
				writeFileSync(path.join(tempDir, "filesystem", "config.json"), "{}");
				writeFileSync(path.join(tempDir, "database.sql"), "PGDMP-VALID");
			},
		});

		await expect(
			restoreWebServerBackup(destination as never, backupFile, (log) =>
				beforeLogs.push(log),
			),
		).resolves.toBeUndefined();
		expect(
			beforeLogs.some((line) =>
				line.includes(
					"Warning: could not read current server IP before restore",
				),
			),
		).toBe(true);
	});

	it("warns and continues with pg_restore while keeping the archive encryption.key when writing the merged file fails", async () => {
		const hostKey = "a".repeat(64);
		const archiveKey = "c".repeat(64);
		const targetKeyPath = path.join(basePath, "encryption.key");
		const logs: string[] = [];

		writeFileSync(targetKeyPath, hostKey, { mode: 0o600 });
		mocks.failEncryptionKeyWrite = Object.assign(
			new Error("ENOSPC: no space left on device"),
			{ code: "ENOSPC" },
		);

		let keysSeenInRelogin = "";
		mocks.reloginAllRegistries.mockImplementation(async () => {
			keysSeenInRelogin = exportEncryptionKeys();
		});

		const { commands } = setupHarness({
			archiveListing:
				"database.sql\nfilesystem/\nfilesystem/config.json\nfilesystem/encryption.key\n",
			onUnzip: (tempDir) => {
				mkdirSync(path.join(tempDir, "filesystem"), { recursive: true });
				writeFileSync(path.join(tempDir, "filesystem", "config.json"), "{}");
				writeFileSync(
					path.join(tempDir, "filesystem", "encryption.key"),
					archiveKey,
					{ mode: 0o600 },
				);
				writeFileSync(path.join(tempDir, "database.sql"), "PGDMP-VALID");
			},
		});

		await expect(
			restoreWebServerBackup(destination as never, backupFile, (log) =>
				logs.push(log),
			),
		).resolves.toBeUndefined();

		expect(
			logs.some(
				(line) =>
					line.includes("Warning: could not update encryption.key:") &&
					line.includes("ENOSPC"),
			),
		).toBe(true);
		expect(
			commands.some((cmd) =>
				cmd.includes("pg_restore -v -U dokploy -d dokploy "),
			),
		).toBe(true);
		expect(existsSync(targetKeyPath)).toBe(true);
		expect(readFileSync(targetKeyPath, "utf8")).toBe(archiveKey);
		expect(
			readdirSync(basePath).some((name) => name.startsWith(".encryption.key.")),
		).toBe(false);
		expect(keysSeenInRelogin).toContain(archiveKey);
	});

	it("keeps the host's keys when the copy fails and the current database stays", async () => {
		const hostKey = "a".repeat(64);
		const targetKeyPath = path.join(basePath, "encryption.key");
		writeFileSync(targetKeyPath, hostKey, { mode: 0o600 });

		const { commands } = setupHarness({
			copyError: new Error("cp: No space left on device"),
			onUnzip: (tempDir) => {
				mkdirSync(path.join(tempDir, "filesystem"), { recursive: true });
				writeFileSync(path.join(tempDir, "filesystem", "config.json"), "{}");
				writeFileSync(path.join(tempDir, "database.sql"), "PGDMP-VALID");
			},
		});

		await expect(
			restoreWebServerBackup(destination as never, backupFile, () => {}),
		).rejects.toThrow("No space left on device");

		expect(commands.some((cmd) => cmd.includes("DROP DATABASE"))).toBe(false);
		expect(readFileSync(targetKeyPath, "utf8")).toBe(hostKey);
	});
});
