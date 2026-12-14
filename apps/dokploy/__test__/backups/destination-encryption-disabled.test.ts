import { beforeEach, describe, expect, it, vi } from "vitest";

const KEY = "0123456789abcdef-key";

const encryptedDestination = {
	destinationId: "destination-1",
	name: "encrypted",
	provider: "AWS",
	accessKey: "access-key",
	secretAccessKey: "secret-key",
	bucket: "bucket",
	region: "us-east-1",
	endpoint: "https://s3.example.com:9000",
	additionalFlags: [],
	organizationId: "org-1",
	encryptionEnabled: true,
	encryptionKey: KEY,
	createdAt: new Date("2026-12-10T00:00:00.000Z"),
};

const mocks = vi.hoisted(() => ({
	createDeploymentBackup: vi.fn(),
	createDestination: vi.fn(),
	execAsync: vi.fn(),
	execAsyncRemote: vi.fn(),
	findDestinationById: vi.fn(),
	findEnvironmentById: vi.fn(),
	findProjectById: vi.fn(),
	updateDeploymentStatus: vi.fn(),
	updateDestinationById: vi.fn(),
}));

vi.mock("@dokploy/server", () => ({
	IS_CLOUD: false,
	createDestination: mocks.createDestination,
	execAsync: mocks.execAsync,
	execAsyncRemote: mocks.execAsyncRemote,
	findDestinationById: mocks.findDestinationById,
	getAccessibleServerIds: vi.fn(async () => new Set()),
	removeDestinationById: vi.fn(),
	updateDestinationById: mocks.updateDestinationById,
}));

vi.mock("@dokploy/server/db", () => ({
	db: { query: { destinations: { findMany: vi.fn() } } },
}));

vi.mock("@dokploy/server/services/sensitive-action", () => ({
	isSensitiveActionAllowed: vi.fn(async () => true),
	SENSITIVE_VERIFICATION_REQUIRED: "SENSITIVE_VERIFICATION_REQUIRED",
}));

vi.mock("@dokploy/server/services/permission", () => ({
	checkPermission: vi.fn(async () => undefined),
}));

vi.mock("@dokploy/server/services/deployment", () => ({
	createDeploymentBackup: mocks.createDeploymentBackup,
	updateDeploymentStatus: mocks.updateDeploymentStatus,
}));

vi.mock("@dokploy/server/services/destination", () => ({
	findDestinationById: mocks.findDestinationById,
	findDestinationByIdForOrganization: mocks.findDestinationById,
}));

vi.mock("@dokploy/server/services/environment", () => ({
	findEnvironmentById: mocks.findEnvironmentById,
}));

vi.mock("@dokploy/server/services/project", () => ({
	findProjectById: mocks.findProjectById,
}));

vi.mock("@dokploy/server/lib/logger", () => ({
	logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

vi.mock("@dokploy/server/utils/process/execAsync", () => ({
	execAsync: mocks.execAsync,
	execAsyncRemote: mocks.execAsyncRemote,
}));

vi.mock("@dokploy/server/utils/notifications/database-backup", () => ({
	sendDatabaseBackupNotifications: vi.fn(async () => undefined),
}));

vi.mock("@/server/api/utils/audit", () => ({
	audit: vi.fn(async () => undefined),
}));

const { destinationRouter } = await import("@/server/api/routers/destination");
const { keepLatestNBackups } = await import("@dokploy/server/utils/backups");
const { runPostgresBackup } = await import(
	"@dokploy/server/utils/backups/postgres"
);
const { restorePostgresBackup } = await import(
	"@dokploy/server/utils/restore/postgres"
);

const caller = destinationRouter.createCaller({
	db: {},
	req: {},
	res: {},
	session: { userId: "user-1", activeOrganizationId: "org-1" },
	user: { id: "user-1", role: "owner" },
} as never);

const fields = {
	name: "dest",
	provider: "AWS",
	accessKey: "access-key",
	secretAccessKey: "secret-key",
	bucket: "bucket",
	region: "us-east-1",
	endpoint: "https://s3.example.com:9000",
	additionalFlags: [],
};

const postgres = {
	appName: "postgres-app",
	databaseUser: "postgres",
	environmentId: "environment-1",
	name: "Postgres",
	serverId: null,
};

const backup = {
	appName: "backup-app",
	backupId: "backup-1",
	backupType: "database",
	database: "appdb",
	databaseType: "postgres",
	destinationId: "destination-1",
	keepLatestCount: 1,
	prefix: "daily",
	postgresId: "postgres-1",
	postgres,
};

const expectNoEncryption = (command: string) => {
	expect(command).toMatch(/dokploys3\\?:bucket\//);
	expect(command).not.toContain(":crypt:");
	expect(command).not.toContain("--crypt-");
	expect(command).not.toContain(KEY);
};

beforeEach(() => {
	vi.clearAllMocks();
	mocks.createDestination.mockResolvedValue({
		...fields,
		destinationId: "destination-1",
		organizationId: "org-1",
	});
	mocks.updateDestinationById.mockResolvedValue({
		...fields,
		destinationId: "destination-1",
		organizationId: "org-1",
	});
	mocks.createDeploymentBackup.mockResolvedValue({
		deploymentId: "deployment-1",
		logPath: "/tmp/backup.log",
	});
	mocks.execAsync.mockResolvedValue({ stdout: "", stderr: "" });
	mocks.execAsyncRemote.mockResolvedValue({ stdout: "", stderr: "" });
	mocks.findDestinationById.mockResolvedValue(encryptedDestination);
	mocks.findEnvironmentById.mockResolvedValue({ projectId: "project-1" });
	mocks.findProjectById.mockResolvedValue({
		name: "Project",
		organizationId: "org-1",
	});
});

describe("destination procedures refuse backup encryption", () => {
	it("refuses to create a destination with encryption on", async () => {
		await expect(
			caller.create({ ...fields, encryptionEnabled: true, encryptionKey: KEY }),
		).rejects.toMatchObject({
			code: "BAD_REQUEST",
			message: "Backup encryption is not available in this build yet",
		});
		expect(mocks.createDestination).not.toHaveBeenCalled();
	});

	it("refuses to turn encryption on for a destination", async () => {
		await expect(
			caller.update({
				...fields,
				destinationId: "destination-1",
				encryptionEnabled: true,
				encryptionKey: KEY,
			}),
		).rejects.toMatchObject({
			code: "BAD_REQUEST",
			message: "Backup encryption is not available in this build yet",
		});
		expect(mocks.updateDestinationById).not.toHaveBeenCalled();
	});

	it("does not store a key sent without turning encryption on", async () => {
		mocks.findDestinationById.mockResolvedValue({
			...encryptedDestination,
			encryptionEnabled: false,
			encryptionKey: null,
		});

		await caller.create({
			...fields,
			encryptionEnabled: false,
			encryptionKey: KEY,
		});
		await caller.update({
			...fields,
			destinationId: "destination-1",
			encryptionKey: KEY,
		});

		const [created] = mocks.createDestination.mock.calls[0] ?? [];
		const [, updated] = mocks.updateDestinationById.mock.calls[0] ?? [];
		for (const data of [created, updated]) {
			expect(data).not.toHaveProperty("encryptionKey");
			expect(data).not.toHaveProperty("encryptionEnabled");
		}
	});
});

describe("a destination marked as encrypted in the database", () => {
	it("gets a plain backup upload", async () => {
		await runPostgresBackup(postgres as never, backup as never);

		const command = mocks.execAsync.mock.calls[0]?.[0] as string;
		expectNoEncryption(command);
		expect(command).not.toContain(".bin");
	});

	it("restores a plain backup and refuses a .bin file", async () => {
		const emit = vi.fn();
		await restorePostgresBackup(
			postgres as never,
			encryptedDestination as never,
			{
				databaseId: "postgres-1",
				databaseName: "appdb",
				databaseType: "postgres",
				backupType: "database",
				backupFile: "postgres-app/daily/appdb.sql.gz",
			} as never,
			emit,
		);

		const command = mocks.execAsync.mock.calls[0]?.[0] as string;
		expectNoEncryption(command);
		expect(command).not.toContain(".bin");

		await expect(
			restorePostgresBackup(
				postgres as never,
				encryptedDestination as never,
				{
					databaseId: "postgres-1",
					databaseName: "appdb",
					databaseType: "postgres",
					backupType: "database",
					backupFile: "postgres-app/daily/appdb.sql.gz.bin",
				} as never,
				emit,
			),
		).rejects.toThrow();
		expect(mocks.execAsync).toHaveBeenCalledTimes(1);
	});

	it("gets a plain retention command", async () => {
		await keepLatestNBackups(backup as never);

		const command = mocks.execAsync.mock.calls[0]?.[0] as string;
		expect(command).toContain("rclone delete");
		expectNoEncryption(command);
	});

	it("keeps upstream rclone crypt helpers uncalled by fork runtime code", async () => {
		const { readdirSync, readFileSync } = await import("node:fs");
		const path = await import("node:path");
		const repoRoot = path.resolve(process.cwd(), "../..");
		const scan = (dir: string): string[] =>
			readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
				const full = path.join(dir, entry.name);
				if (entry.isDirectory()) return scan(full);
				return entry.name.endsWith(".ts") ? [full] : [];
			});
		const files = [
			...scan(path.join(repoRoot, "packages/server/src")),
			...scan(path.join(repoRoot, "apps/dokploy/server")),
		];
		const allowed = path.join(
			repoRoot,
			"packages/server/src/utils/backups/utils.ts",
		);
		for (const file of files) {
			if (file === allowed) continue;
			const text = readFileSync(file, "utf8");
			expect(text, file).not.toMatch(/\b(getUploadRemote|getRcloneFlags)\b/);
		}
	});
});
