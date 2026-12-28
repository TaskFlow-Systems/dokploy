import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const PQ_RECIPIENT =
	"age1pq1qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqq";

const mocks = vi.hoisted(() => ({
	betterAuthSecret: "mock-auth-secret-value-for-backup-test",
	createDeploymentBackup: vi.fn(),
	encryptFileWithAge: vi.fn(),
	encryptionSecret: undefined as string | undefined,
	execAsync: vi.fn(),
	exportEncryptionKeys: vi.fn(),
	findDestinationById: vi.fn(),
	paths: vi.fn(),
	sendDokployBackupNotifications: vi.fn(),
	updateDeploymentStatus: vi.fn(),
}));

vi.mock("@dokploy/server/constants", () => ({
	IS_CLOUD: false,
	IS_DEMO: false,
	paths: mocks.paths,
}));

vi.mock("@dokploy/server/lib/auth-secret", () => ({
	get betterAuthSecret() {
		return mocks.betterAuthSecret;
	},
}));

vi.mock("@dokploy/server/lib/encryption-secret", () => ({
	get encryptionSecret() {
		return mocks.encryptionSecret;
	},
}));

vi.mock("@dokploy/server/lib/encryption", () => ({
	ENCRYPTION_KEY_BACKUP_FILE: "encryption.key",
	assertDecrypted: (value: string) => value,
	exportEncryptionKeys: mocks.exportEncryptionKeys,
}));

vi.mock("@dokploy/server/services/deployment", () => ({
	createDeploymentBackup: mocks.createDeploymentBackup,
	updateDeploymentStatus: mocks.updateDeploymentStatus,
}));

vi.mock("@dokploy/server/services/destination", () => ({
	findDestinationById: mocks.findDestinationById,
}));

vi.mock("@dokploy/server/utils/process/execAsync", () => ({
	execAsync: mocks.execAsync,
}));

vi.mock("@dokploy/server/utils/backups/age", async (importOriginal) => ({
	...(await importOriginal<
		typeof import("@dokploy/server/utils/backups/age")
	>()),
	encryptFileWithAge: mocks.encryptFileWithAge,
}));

vi.mock("@dokploy/server/utils/notifications/dokploy-backup", () => ({
	sendDokployBackupNotifications: mocks.sendDokployBackupNotifications,
}));

const { runWebServerBackup } = await import(
	"@dokploy/server/utils/backups/web-server"
);

let logDir = "";
let logPath = "";

const baseDestination = {
	destinationId: "dest-1",
	name: "S3",
	provider: "AWS",
	accessKey: "ak",
	secretAccessKey: "sk",
	bucket: "backups",
	region: "us-east-1",
	endpoint: "https://s3.example.com",
	additionalFlags: [],
	ageRecipients: PQ_RECIPIENT,
	organizationId: "org-1",
};

const baseBackup = {
	backupId: "bk-ws-1",
	appName: "web-backup",
	customName: null,
	destinationId: "dest-1",
	prefix: "panel",
	databaseType: "web-server",
	backupType: "database",
	includeEncryptionKey: true,
};

beforeEach(() => {
	vi.clearAllMocks();
	mocks.betterAuthSecret = "mock-auth-secret-value-for-backup-test";
	mocks.encryptionSecret = undefined;
	logDir = mkdtempSync(path.join(tmpdir(), "ws-backup-key-test-"));
	logPath = path.join(logDir, "backup.log");
	mocks.createDeploymentBackup.mockResolvedValue({
		deploymentId: "dep-1",
		logPath,
	});
	mocks.updateDeploymentStatus.mockResolvedValue(undefined);
	mocks.exportEncryptionKeys.mockReturnValue("deadbeef".repeat(8));
	mocks.paths.mockReturnValue({ BASE_PATH: "/etc/dokploy" });
	mocks.findDestinationById.mockResolvedValue(baseDestination);
});

afterEach(() => {
	if (logDir) {
		rmSync(logDir, { recursive: true, force: true });
	}
});

describe("web-server backup encryption key policy and plaintext cleanup", () => {
	it("includes encryption.key, encrypts zip to .zip.age, and removes plaintext files before rclone copyto", async () => {
		const { existsSync, mkdirSync } = await import("node:fs");
		let capturedTempDir = "";
		let keyExistedAtZipTime = false;
		let plaintextRemovedBeforeUpload = false;

		mocks.execAsync.mockImplementation(async (command: string) => {
			if (command.startsWith("mkdir -p ")) {
				const fsDir = command.slice("mkdir -p ".length).trim();
				capturedTempDir = path.dirname(fsDir);
				mkdirSync(fsDir, { recursive: true });
				return { stdout: "", stderr: "" };
			}
			if (command.includes("docker ps")) {
				return { stdout: "pg-container-1\n", stderr: "" };
			}
			if (command.startsWith("docker cp ")) {
				writeFileSync(path.join(capturedTempDir, "database.sql"), "SQLDUMP");
				return { stdout: "", stderr: "" };
			}
			if (command.includes("zip -r ")) {
				keyExistedAtZipTime = existsSync(
					path.join(capturedTempDir, "filesystem", "encryption.key"),
				);
				const match = command.match(/zip -r (\S+)/);
				if (match?.[1]) {
					writeFileSync(path.join(capturedTempDir, match[1]), "ZIPDATA");
				}
				return { stdout: "", stderr: "" };
			}
			if (command.includes("rclone copyto")) {
				plaintextRemovedBeforeUpload =
					!existsSync(path.join(capturedTempDir, "database.sql")) &&
					!existsSync(path.join(capturedTempDir, "filesystem")) &&
					!existsSync(
						path.join(
							capturedTempDir,
							command.match(/(webserver-backup-[^\s'"]+\.zip)/)?.[1] ??
								"missing.zip",
						),
					);
				return { stdout: "", stderr: "" };
			}
			return { stdout: "", stderr: "" };
		});

		mocks.encryptFileWithAge.mockImplementation(
			async (_inputPath: string, outputPath: string) => {
				writeFileSync(outputPath, "AGE_CIPHERTEXT");
			},
		);

		await runWebServerBackup(baseBackup as never);

		expect(keyExistedAtZipTime).toBe(true);
		expect(mocks.encryptFileWithAge).toHaveBeenCalledWith(
			expect.stringMatching(/\.zip$/),
			expect.stringMatching(/\.zip\.age$/),
			[PQ_RECIPIENT],
		);
		expect(plaintextRemovedBeforeUpload).toBe(true);

		const uploadCmd = mocks.execAsync.mock.calls
			.map(([cmd]) => String(cmd))
			.find((cmd) => cmd.includes("rclone copyto"));
		expect(uploadCmd?.replace(/\\/g, "")).toContain(".zip.age");
		expect(mocks.updateDeploymentStatus).toHaveBeenCalledWith("dep-1", "done");
	});

	it("skips encryption.key and logs reason when destination has no age recipients", async () => {
		const { existsSync, mkdirSync } = await import("node:fs");
		mocks.findDestinationById.mockResolvedValue({
			...baseDestination,
			ageRecipients: null,
		});
		let capturedTempDir = "";
		let keyExistedAtZipTime = false;

		mocks.execAsync.mockImplementation(async (command: string) => {
			if (command.startsWith("mkdir -p ")) {
				const fsDir = command.slice("mkdir -p ".length).trim();
				capturedTempDir = path.dirname(fsDir);
				mkdirSync(fsDir, { recursive: true });
				return { stdout: "", stderr: "" };
			}
			if (command.includes("docker ps")) {
				return { stdout: "pg-container-1\n", stderr: "" };
			}
			if (command.includes("zip -r ")) {
				keyExistedAtZipTime = existsSync(
					path.join(capturedTempDir, "filesystem", "encryption.key"),
				);
				return { stdout: "", stderr: "" };
			}
			return { stdout: "", stderr: "" };
		});

		await runWebServerBackup(baseBackup as never);

		expect(keyExistedAtZipTime).toBe(false);
		expect(mocks.exportEncryptionKeys).not.toHaveBeenCalled();
		expect(mocks.encryptFileWithAge).not.toHaveBeenCalled();

		const logContent = readFileSync(logPath, "utf8");
		expect(logContent).toContain("Skipped encryption key");
		const uploadCmd = mocks.execAsync.mock.calls
			.map(([cmd]) => String(cmd))
			.find((cmd) => cmd.includes("rclone copyto"));
		expect(uploadCmd?.replace(/\\/g, "")).not.toContain(".zip.age");
	});

	it("writes auth-secret (0600) in archive root outside filesystem/, omits encryption-secret when unset, and deletes it before age encryption and upload", async () => {
		const { existsSync, mkdirSync, statSync } = await import("node:fs");
		let capturedTempDir = "";
		let zipCommand = "";
		let authSecretInRoot = false;
		let authSecretMode = 0;
		let authSecretContent = "";
		let authSecretInFilesystem = true;
		let encryptionSecretInRoot = true;
		let authSecretRemovedBeforeAge = false;
		let authSecretRemovedBeforeUpload = false;

		mocks.execAsync.mockImplementation(async (command: string) => {
			if (command.startsWith("mkdir -p ")) {
				const fsDir = command.slice("mkdir -p ".length).trim();
				capturedTempDir = path.dirname(fsDir);
				mkdirSync(fsDir, { recursive: true });
				return { stdout: "", stderr: "" };
			}
			if (command.includes("docker ps")) {
				return { stdout: "pg-container-1\n", stderr: "" };
			}
			if (command.startsWith("docker cp ")) {
				writeFileSync(path.join(capturedTempDir, "database.sql"), "SQLDUMP");
				return { stdout: "", stderr: "" };
			}
			if (command.includes("zip -r ")) {
				zipCommand = command;
				const rootAuthPath = path.join(capturedTempDir, "auth-secret");
				authSecretInRoot = existsSync(rootAuthPath);
				if (authSecretInRoot) {
					authSecretMode = statSync(rootAuthPath).mode & 0o777;
					authSecretContent = readFileSync(rootAuthPath, "utf8");
				}
				authSecretInFilesystem = existsSync(
					path.join(capturedTempDir, "filesystem", "auth-secret"),
				);
				encryptionSecretInRoot = existsSync(
					path.join(capturedTempDir, "encryption-secret"),
				);
				const match = command.match(/zip -r (\S+)/);
				if (match?.[1]) {
					writeFileSync(path.join(capturedTempDir, match[1]), "ZIPDATA");
				}
				return { stdout: "", stderr: "" };
			}
			if (command.includes("rclone copyto")) {
				authSecretRemovedBeforeUpload = !existsSync(
					path.join(capturedTempDir, "auth-secret"),
				);
				return { stdout: "", stderr: "" };
			}
			return { stdout: "", stderr: "" };
		});

		mocks.encryptFileWithAge.mockImplementation(
			async (_inputPath: string, outputPath: string) => {
				authSecretRemovedBeforeAge = !existsSync(
					path.join(capturedTempDir, "auth-secret"),
				);
				writeFileSync(outputPath, "AGE_CIPHERTEXT");
			},
		);

		await runWebServerBackup(baseBackup as never);

		expect(authSecretInRoot).toBe(true);
		expect(authSecretMode).toBe(0o600);
		expect(authSecretContent).toBe(mocks.betterAuthSecret);
		expect(authSecretInFilesystem).toBe(false);
		expect(encryptionSecretInRoot).toBe(false);
		expect(zipCommand).toContain("auth-secret");
		expect(zipCommand).not.toContain("encryption-secret");
		expect(authSecretRemovedBeforeAge).toBe(true);
		expect(authSecretRemovedBeforeUpload).toBe(true);

		const logContent = readFileSync(logPath, "utf8");
		expect(logContent).not.toContain(mocks.betterAuthSecret);
	});

	it("writes encryption-secret (0600) alongside auth-secret when configured and deletes both even when zip fails", async () => {
		const { existsSync, mkdirSync, statSync } = await import("node:fs");
		mocks.encryptionSecret = "mock-separate-encryption-secret-value";
		let capturedTempDir = "";
		let zipCommand = "";
		let encSecretMode = 0;
		let encSecretContent = "";
		let encSecretInFilesystem = true;

		vi.spyOn(console, "error").mockImplementation(() => {});
		mocks.execAsync.mockImplementation(async (command: string) => {
			if (command.startsWith("mkdir -p ")) {
				const fsDir = command.slice("mkdir -p ".length).trim();
				capturedTempDir = path.dirname(fsDir);
				mkdirSync(fsDir, { recursive: true });
				return { stdout: "", stderr: "" };
			}
			if (command.includes("docker ps")) {
				return { stdout: "pg-container-1\n", stderr: "" };
			}
			if (command.startsWith("docker cp ")) {
				writeFileSync(path.join(capturedTempDir, "database.sql"), "SQLDUMP");
				return { stdout: "", stderr: "" };
			}
			if (command.includes("zip -r ")) {
				zipCommand = command;
				const encPath = path.join(capturedTempDir, "encryption-secret");
				if (existsSync(encPath)) {
					encSecretMode = statSync(encPath).mode & 0o777;
					encSecretContent = readFileSync(encPath, "utf8");
				}
				encSecretInFilesystem = existsSync(
					path.join(capturedTempDir, "filesystem", "encryption-secret"),
				);
				throw new Error("zip failed");
			}
			return { stdout: "", stderr: "" };
		});

		await expect(runWebServerBackup(baseBackup as never)).rejects.toThrow(
			"zip failed",
		);

		expect(encSecretMode).toBe(0o600);
		expect(encSecretContent).toBe(mocks.encryptionSecret);
		expect(encSecretInFilesystem).toBe(false);
		expect(zipCommand).toContain("auth-secret");
		expect(zipCommand).toContain("encryption-secret");
		expect(existsSync(path.join(capturedTempDir, "auth-secret"))).toBe(false);
		expect(existsSync(path.join(capturedTempDir, "encryption-secret"))).toBe(
			false,
		);

		const logContent = readFileSync(logPath, "utf8");
		expect(logContent).not.toContain(mocks.betterAuthSecret);
		expect(logContent).not.toContain(mocks.encryptionSecret);
	});

	it("skips encryption.key and root secrets and logs clearly when age is enabled but includeEncryptionKey is false", async () => {
		const { existsSync, mkdirSync } = await import("node:fs");
		mocks.encryptionSecret = "mock-separate-encryption-secret-value";
		let capturedTempDir = "";
		let zipCommand = "";
		let anySecretWritten = true;

		mocks.execAsync.mockImplementation(async (command: string) => {
			if (command.startsWith("mkdir -p ")) {
				const fsDir = command.slice("mkdir -p ".length).trim();
				capturedTempDir = path.dirname(fsDir);
				mkdirSync(fsDir, { recursive: true });
				return { stdout: "", stderr: "" };
			}
			if (command.includes("docker ps")) {
				return { stdout: "pg-container-1\n", stderr: "" };
			}
			if (command.startsWith("docker cp ")) {
				writeFileSync(path.join(capturedTempDir, "database.sql"), "SQLDUMP");
				return { stdout: "", stderr: "" };
			}
			if (command.includes("zip -r ")) {
				zipCommand = command;
				anySecretWritten =
					existsSync(
						path.join(capturedTempDir, "filesystem", "encryption.key"),
					) ||
					existsSync(path.join(capturedTempDir, "auth-secret")) ||
					existsSync(path.join(capturedTempDir, "encryption-secret"));
				const match = command.match(/zip -r (\S+)/);
				if (match?.[1]) {
					writeFileSync(path.join(capturedTempDir, match[1]), "ZIPDATA");
				}
				return { stdout: "", stderr: "" };
			}
			return { stdout: "", stderr: "" };
		});

		mocks.encryptFileWithAge.mockImplementation(
			async (_inputPath: string, outputPath: string) => {
				writeFileSync(outputPath, "AGE_CIPHERTEXT");
			},
		);

		await runWebServerBackup({
			...baseBackup,
			includeEncryptionKey: false,
		} as never);

		expect(anySecretWritten).toBe(false);
		expect(mocks.exportEncryptionKeys).not.toHaveBeenCalled();
		expect(zipCommand).not.toContain("auth-secret");
		expect(zipCommand).not.toContain("encryption-secret");

		const logContent = readFileSync(logPath, "utf8");
		expect(logContent).toContain(
			"Skipped encryption key and auth secret: includeEncryptionKey is disabled",
		);
	});
});
