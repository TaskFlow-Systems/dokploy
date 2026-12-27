import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
	createDeploymentBackup: vi.fn(),
	execAsync: vi.fn(),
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
	ageRecipients: null,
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
	includeEncryptionKey: false,
};

const defaultExecHandler = async (command: string) => {
	if (command.startsWith("mkdir -p ")) {
		mkdirSync(command.slice("mkdir -p ".length).trim(), { recursive: true });
		return { stdout: "", stderr: "" };
	}
	if (command.includes("docker ps")) {
		return { stdout: "pg-container-1\n", stderr: "" };
	}
	return { stdout: "", stderr: "" };
};

beforeEach(() => {
	vi.clearAllMocks();
	logDir = mkdtempSync(path.join(tmpdir(), "ws-backup-dump-test-"));
	logPath = path.join(logDir, "backup.log");
	mocks.createDeploymentBackup.mockResolvedValue({
		deploymentId: "dep-1",
		logPath,
	});
	mocks.updateDeploymentStatus.mockResolvedValue(undefined);
	mocks.paths.mockReturnValue({ BASE_PATH: "/etc/dokploy" });
	mocks.findDestinationById.mockResolvedValue(baseDestination);
});

afterEach(() => {
	vi.restoreAllMocks();
	if (logDir) {
		rmSync(logDir, { recursive: true, force: true });
	}
});

const extractDumpPath = (commands: string[]) => {
	const dumpCmd = commands.find((cmd) => cmd.includes("pg_dump "));
	const match = dumpCmd?.match(/-f\s+(\S+)/);
	return match?.[1];
};

describe("web-server backup container dump path and cleanup", () => {
	it("uses a distinct container dump path on consecutive runs", async () => {
		mocks.execAsync.mockImplementation(defaultExecHandler);

		await runWebServerBackup(baseBackup as never);
		const firstCommands = mocks.execAsync.mock.calls.map(([cmd]) =>
			String(cmd),
		);
		const firstDumpPath = extractDumpPath(firstCommands);

		mocks.execAsync.mockClear();

		await runWebServerBackup(baseBackup as never);
		const secondCommands = mocks.execAsync.mock.calls.map(([cmd]) =>
			String(cmd),
		);
		const secondDumpPath = extractDumpPath(secondCommands);

		expect(firstDumpPath).toBeTruthy();
		expect(secondDumpPath).toBeTruthy();
		expect(firstDumpPath).not.toBe("/tmp/database.sql");
		expect(secondDumpPath).not.toBe("/tmp/database.sql");
		expect(firstDumpPath).not.toBe(secondDumpPath);

		expect(firstCommands).toContainEqual(
			expect.stringContaining(`pg-container-1:${firstDumpPath}`),
		);
		expect(firstCommands).toContainEqual(
			`docker exec pg-container-1 rm -f ${firstDumpPath}`,
		);
		expect(secondCommands).toContainEqual(
			expect.stringContaining(`pg-container-1:${secondDumpPath}`),
		);
		expect(secondCommands).toContainEqual(
			`docker exec pg-container-1 rm -f ${secondDumpPath}`,
		);
	});

	it("removes the container dump file when pg_dump fails and preserves the original error", async () => {
		vi.spyOn(console, "error").mockImplementation(() => {});
		mocks.execAsync.mockImplementation(async (command: string) => {
			if (command.includes("pg_dump ")) {
				throw new Error("pg_dump failed: disk full");
			}
			return defaultExecHandler(command);
		});

		await expect(runWebServerBackup(baseBackup as never)).rejects.toThrow(
			"pg_dump failed: disk full",
		);

		const commands = mocks.execAsync.mock.calls.map(([cmd]) => String(cmd));
		const dumpPath = extractDumpPath(commands);
		expect(dumpPath).toBeTruthy();
		expect(commands.some((cmd) => cmd.startsWith("docker cp "))).toBe(false);
		expect(commands).toContain(`docker exec pg-container-1 rm -f ${dumpPath}`);
		expect(mocks.updateDeploymentStatus).toHaveBeenCalledWith("dep-1", "error");
	});

	it("removes the container dump file when docker cp fails and preserves the original error", async () => {
		vi.spyOn(console, "error").mockImplementation(() => {});
		mocks.execAsync.mockImplementation(async (command: string) => {
			if (command.startsWith("docker cp ")) {
				throw new Error("docker cp failed: no space left");
			}
			return defaultExecHandler(command);
		});

		await expect(runWebServerBackup(baseBackup as never)).rejects.toThrow(
			"docker cp failed: no space left",
		);

		const commands = mocks.execAsync.mock.calls.map(([cmd]) => String(cmd));
		const dumpPath = extractDumpPath(commands);
		expect(dumpPath).toBeTruthy();
		expect(commands).toContain(`docker exec pg-container-1 rm -f ${dumpPath}`);
		expect(mocks.updateDeploymentStatus).toHaveBeenCalledWith("dep-1", "error");
	});

	it("preserves the original error when container dump cleanup also fails", async () => {
		vi.spyOn(console, "error").mockImplementation(() => {});
		mocks.execAsync.mockImplementation(async (command: string) => {
			if (command.includes("pg_dump ")) {
				throw new Error("pg_dump root cause");
			}
			if (command.includes(" rm -f ")) {
				throw new Error("container cleanup failed");
			}
			return defaultExecHandler(command);
		});

		await expect(runWebServerBackup(baseBackup as never)).rejects.toThrow(
			"pg_dump root cause",
		);

		const commands = mocks.execAsync.mock.calls.map(([cmd]) => String(cmd));
		const dumpPath = extractDumpPath(commands);
		expect(dumpPath).toBeTruthy();
		expect(commands).toContain(`docker exec pg-container-1 rm -f ${dumpPath}`);
	});

	it("does not fail a successful backup when container dump cleanup fails", async () => {
		vi.spyOn(console, "error").mockImplementation(() => {});
		mocks.execAsync.mockImplementation(async (command: string) => {
			if (command.includes(" rm -f ")) {
				throw new Error("container cleanup failed");
			}
			return defaultExecHandler(command);
		});

		await expect(runWebServerBackup(baseBackup as never)).resolves.toBe(true);

		const commands = mocks.execAsync.mock.calls.map(([cmd]) => String(cmd));
		const dumpPath = extractDumpPath(commands);
		expect(dumpPath).toBeTruthy();
		expect(commands).toContain(`docker exec pg-container-1 rm -f ${dumpPath}`);
		expect(commands.some((cmd) => cmd.includes("rclone copyto"))).toBe(true);
		expect(mocks.updateDeploymentStatus).toHaveBeenCalledWith("dep-1", "done");
	});
});
