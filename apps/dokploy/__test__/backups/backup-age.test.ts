import { ExecError } from "@dokploy/server/utils/process/ExecError";
import { beforeEach, describe, expect, it, vi } from "vitest";

const PQ_RECIPIENT_1 =
	"age1pq1qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqq";
const PQ_RECIPIENT_2 =
	"age1pq1pppppppppppppppppppppppppppppppppppppppppppppppppp";

const mocks = vi.hoisted(() => ({
	createDeploymentBackup: vi.fn(),
	createDeploymentVolumeBackup: vi.fn(),
	execAsync: vi.fn(),
	execAsyncRemote: vi.fn(),
	execFileAsync: vi.fn(),
	findComposeById: vi.fn(),
	findDestinationById: vi.fn(),
	findEnvironmentById: vi.fn(),
	findProjectById: vi.fn(),
	findVolumeBackupById: vi.fn(),
	paths: vi.fn(),
	updateDeploymentStatus: vi.fn(),
}));

vi.mock("@dokploy/server/constants", () => ({
	IS_CLOUD: false,
	IS_DEMO: false,
	paths: mocks.paths,
}));

vi.mock("@dokploy/server/services/compose", () => ({
	findComposeById: mocks.findComposeById,
}));

vi.mock("@dokploy/server/services/deployment", () => ({
	createDeploymentBackup: mocks.createDeploymentBackup,
	createDeploymentVolumeBackup: mocks.createDeploymentVolumeBackup,
	updateDeploymentStatus: mocks.updateDeploymentStatus,
}));

vi.mock("@dokploy/server/services/volume-backups", () => ({
	findVolumeBackupById: mocks.findVolumeBackupById,
}));

vi.mock("@dokploy/server/utils/notifications/volume-backup", () => ({
	sendVolumeBackupNotifications: vi.fn(async () => undefined),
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
	ExecError,
	execAsync: mocks.execAsync,
	execAsyncRemote: mocks.execAsyncRemote,
	execFileAsync: mocks.execFileAsync,
}));

vi.mock("@dokploy/server/utils/notifications/database-backup", () => ({
	sendDatabaseBackupNotifications: vi.fn(async () => undefined),
}));

vi.mock("@dokploy/server/utils/notifications/dokploy-backup", () => ({
	sendDokployBackupNotifications: vi.fn(async () => undefined),
}));

const { AGE_BINARY_PATH, AGE_MISSING_EXIT_CODE, AGE_MISSING_MARKER } =
	await import("@dokploy/server/utils/backups/age");
const { runComposeBackup } = await import(
	"@dokploy/server/utils/backups/compose"
);
const { runLibsqlBackup } = await import(
	"@dokploy/server/utils/backups/libsql"
);
const { runMariadbBackup } = await import(
	"@dokploy/server/utils/backups/mariadb"
);
const { runMongoBackup } = await import("@dokploy/server/utils/backups/mongo");
const { runMySqlBackup } = await import("@dokploy/server/utils/backups/mysql");
const { runPostgresBackup } = await import(
	"@dokploy/server/utils/backups/postgres"
);
const { backupVolume } = await import(
	"@dokploy/server/utils/volume-backups/backup"
);
const { runVolumeBackup } = await import(
	"@dokploy/server/utils/volume-backups/utils"
);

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
	encryptionEnabled: false,
	encryptionKey: null,
	ageRecipients: `${PQ_RECIPIENT_1}\n${PQ_RECIPIENT_2}`,
	organizationId: "org-1",
	createdAt: new Date("2026-12-14T00:00:00Z"),
};

beforeEach(() => {
	vi.clearAllMocks();
	mocks.createDeploymentBackup.mockResolvedValue({
		deploymentId: "dep-1",
		logPath: "/tmp/backup.log",
	});
	mocks.updateDeploymentStatus.mockResolvedValue(undefined);
	mocks.findEnvironmentById.mockResolvedValue({ projectId: "proj-1" });
	mocks.findProjectById.mockResolvedValue({
		name: "Project",
		organizationId: "org-1",
	});
	mocks.findDestinationById.mockResolvedValue(baseDestination);
	mocks.execAsync.mockResolvedValue({ stdout: "", stderr: "" });
	mocks.execAsyncRemote.mockResolvedValue({ stdout: "", stderr: "" });
	mocks.execFileAsync.mockResolvedValue({ stdout: "", stderr: "" });
	mocks.paths.mockReturnValue({
		BASE_PATH: "/etc/dokploy",
		VOLUME_BACKUPS_PATH: "/srv/dokploy/volume-backups",
		VOLUME_BACKUP_LOCK_PATH: "/srv/dokploy/volume-backup.lock",
	});
});

const streamingCases = [
	{
		name: "postgres",
		ext: ".sql.gz",
		run: () =>
			runPostgresBackup(
				{
					appName: "pg-app",
					databaseUser: "postgres",
					environmentId: "env-1",
					name: "PG",
					serverId: null,
				} as never,
				{
					appName: "bk-pg",
					backupId: "bk-1",
					backupType: "database",
					database: "appdb",
					databaseType: "postgres",
					destinationId: "dest-1",
					prefix: "daily",
					postgresId: "pg-1",
					postgres: { appName: "pg-app", databaseUser: "postgres" },
				} as never,
			),
	},
	{
		name: "mysql",
		ext: ".sql.gz",
		run: () =>
			runMySqlBackup(
				{
					appName: "my-app",
					databaseRootPassword: "pw",
					environmentId: "env-1",
					name: "MySQL",
					serverId: null,
				} as never,
				{
					appName: "bk-my",
					backupId: "bk-2",
					backupType: "database",
					database: "appdb",
					databaseType: "mysql",
					destinationId: "dest-1",
					prefix: "daily",
					mysqlId: "my-1",
					mysql: { appName: "my-app", databaseRootPassword: "pw" },
				} as never,
			),
	},
	{
		name: "mariadb",
		ext: ".sql.gz",
		run: () =>
			runMariadbBackup(
				{
					appName: "ma-app",
					databaseUser: "root",
					databasePassword: "pw",
					environmentId: "env-1",
					name: "MariaDB",
					serverId: null,
				} as never,
				{
					appName: "bk-ma",
					backupId: "bk-3",
					backupType: "database",
					database: "appdb",
					databaseType: "mariadb",
					destinationId: "dest-1",
					prefix: "daily",
					mariadbId: "ma-1",
					mariadb: {
						appName: "ma-app",
						databaseUser: "root",
						databasePassword: "pw",
					},
				} as never,
			),
	},
	{
		name: "mongo",
		ext: ".bson.gz",
		run: () =>
			runMongoBackup(
				{
					appName: "mo-app",
					databaseUser: "mongo",
					databasePassword: "pw",
					environmentId: "env-1",
					name: "Mongo",
					serverId: null,
				} as never,
				{
					appName: "bk-mo",
					backupId: "bk-4",
					backupType: "database",
					database: "appdb",
					databaseType: "mongo",
					destinationId: "dest-1",
					prefix: "daily",
					mongoId: "mo-1",
					mongo: {
						appName: "mo-app",
						databaseUser: "mongo",
						databasePassword: "pw",
					},
				} as never,
			),
	},
	{
		name: "libsql",
		ext: ".sql.gz",
		run: () =>
			runLibsqlBackup(
				{
					appName: "ls-app",
					environmentId: "env-1",
					name: "LibSQL",
					serverId: null,
				} as never,
				{
					appName: "bk-ls",
					backupId: "bk-5",
					backupType: "database",
					database: "iku.db",
					databaseType: "libsql",
					destinationId: "dest-1",
					prefix: "daily",
					libsqlId: "ls-1",
					libsql: { appName: "ls-app" },
				} as never,
			),
	},
	{
		name: "compose",
		ext: ".sql.gz",
		run: () =>
			runComposeBackup(
				{
					appName: "cmp-app",
					composeType: "docker-compose",
					environmentId: "env-1",
					name: "Compose",
					serverId: null,
				} as never,
				{
					appName: "bk-cmp",
					backupId: "bk-6",
					backupType: "compose",
					database: "appdb",
					databaseType: "postgres",
					destinationId: "dest-1",
					prefix: "daily",
					composeId: "cmp-1",
					serviceName: "db",
					compose: { appName: "cmp-app", composeType: "docker-compose" },
					metadata: { postgres: { databaseUser: "postgres" } },
				} as never,
			),
	},
];

describe("age streaming backup encryption for all 6 DB/compose engines", () => {
	it.each(streamingCases)(
		"$name pipes through age with AGE_PQC_REQUIRED=YES before rclone rcat and cleans up .age",
		async ({ ext, run }) => {
			await run();

			const cmd = String(mocks.execAsync.mock.calls[0]?.[0] ?? "");
			const unescaped = cmd.replace(/\\/g, "");
			expect(unescaped).toContain(AGE_MISSING_MARKER);
			expect(unescaped).toContain("AGE_PQC_REQUIRED=YES");
			expect(unescaped).toContain(AGE_BINARY_PATH);
			expect(unescaped).toContain(PQ_RECIPIENT_1);
			expect(unescaped).toContain(PQ_RECIPIENT_2);
			const ageIdx = unescaped.indexOf("AGE_PQC_REQUIRED=YES");
			const rcatIdx = unescaped.indexOf("rclone rcat");
			const deleteIdx = unescaped.indexOf("rclone deletefile");
			expect(ageIdx).toBeGreaterThan(-1);
			expect(ageIdx).toBeLessThan(rcatIdx);
			expect(deleteIdx).toBeGreaterThan(rcatIdx);
			expect(unescaped).toMatch(
				new RegExp(`rclone rcat [^\\n]*${ext.replace(".", "\\.")}\\.age`),
			);
			expect(unescaped).toMatch(
				new RegExp(`rclone deletefile [^\\n]*${ext.replace(".", "\\.")}\\.age`),
			);
		},
	);

	it.each(streamingCases)(
		"$name leaves command unencrypted when destination has no ageRecipients",
		async ({ ext, run }) => {
			mocks.findDestinationById.mockResolvedValue({
				...baseDestination,
				ageRecipients: null,
			});

			await run();

			const cmd = String(mocks.execAsync.mock.calls[0]?.[0] ?? "");
			expect(cmd).not.toContain(AGE_BINARY_PATH);
			expect(cmd).not.toContain("AGE_PQC_REQUIRED");
			expect(cmd).not.toContain(`${ext}.age`);
		},
	);

	it("installs age and retries once on remote exit 78, and fails without plaintext upload if install fails", async () => {
		const missingAgeError = new ExecError("Remote command failed", {
			command: "backup",
			exitCode: AGE_MISSING_EXIT_CODE,
			stderr: `${AGE_MISSING_MARKER}\n`,
			serverId: "server-1",
		});

		// First attempt returns 78 (missing age); ensureAge GitHub install fails; fallback uname fails.
		mocks.execAsyncRemote
			.mockRejectedValueOnce(missingAgeError)
			.mockRejectedValueOnce(new Error("github unreachable"))
			.mockRejectedValueOnce(new Error("ssh fallback failed"))
			.mockResolvedValueOnce({ stdout: "", stderr: "" });

		await expect(
			runPostgresBackup(
				{
					appName: "pg-app",
					databaseUser: "postgres",
					environmentId: "env-1",
					name: "PG",
					serverId: "server-1",
				} as never,
				{
					appName: "bk-pg",
					backupId: "bk-1",
					backupType: "database",
					database: "appdb",
					databaseType: "postgres",
					destinationId: "dest-1",
					prefix: "daily",
					postgresId: "pg-1",
					postgres: { appName: "pg-app", databaseUser: "postgres" },
				} as never,
			),
		).rejects.toThrow("Failed to install age");

		expect(mocks.updateDeploymentStatus).toHaveBeenCalledWith("dep-1", "error");
		// Never falls back to an unencrypted upload command.
		for (const [, cmd] of mocks.execAsyncRemote.mock.calls) {
			if (String(cmd).includes("rclone rcat")) {
				expect(String(cmd)).toContain(AGE_BINARY_PATH);
			}
		}
	});

	it("retries remote backup once after ensureAge succeeds", async () => {
		const missingAgeError = new ExecError("Remote command failed", {
			command: "backup",
			exitCode: AGE_MISSING_EXIT_CODE,
			stderr: `${AGE_MISSING_MARKER}\n`,
			serverId: "server-2",
		});

		mocks.execAsyncRemote
			.mockRejectedValueOnce(missingAgeError)
			.mockResolvedValueOnce({ stdout: "age v1.4.0 installed ✅", stderr: "" })
			.mockResolvedValueOnce({ stdout: "", stderr: "" });

		await runPostgresBackup(
			{
				appName: "pg-app",
				databaseUser: "postgres",
				environmentId: "env-1",
				name: "PG",
				serverId: "server-2",
			} as never,
			{
				appName: "bk-pg",
				backupId: "bk-1",
				backupType: "database",
				database: "appdb",
				databaseType: "postgres",
				destinationId: "dest-1",
				prefix: "daily",
				postgresId: "pg-1",
				postgres: { appName: "pg-app", databaseUser: "postgres" },
			} as never,
		);

		expect(mocks.execAsyncRemote).toHaveBeenCalledTimes(3);
		expect(mocks.updateDeploymentStatus).toHaveBeenCalledWith("dep-1", "done");
	});
});

describe("age volume backup streaming encryption", () => {
	const volumeBackup = {
		volumeBackupId: "vb-1",
		appName: "vb-app",
		volumeName: "data_vol",
		prefix: "daily",
		serviceType: "application",
		turnOff: false,
		destinationId: "dest-1",
		application: { appName: "app-one", serverId: null },
		compose: null,
	};

	it("streams tar directly into age -o .tar.age without writing plain .tar to host", async () => {
		const cmd = (await backupVolume(volumeBackup as never)) ?? "";
		const unescaped = cmd.replace(/\\/g, "");

		expect(unescaped).toContain(AGE_MISSING_MARKER);
		expect(unescaped).toContain("tar cf - .");
		expect(unescaped).toContain("AGE_PQC_REQUIRED=YES");
		expect(unescaped).toContain(AGE_BINARY_PATH);
		expect(unescaped).toContain(".tar.age");
		expect(unescaped).toContain("rclone copyto");
		expect(unescaped).not.toContain(
			"-v /srv/dokploy/volume-backups/vb-app:/backup",
		);
	});

	it("keeps plain .tar volume backup unchanged when destination has no ageRecipients", async () => {
		mocks.findDestinationById.mockResolvedValue({
			...baseDestination,
			ageRecipients: null,
		});

		const cmd = (await backupVolume(volumeBackup as never)) ?? "";
		expect(cmd).not.toContain(AGE_BINARY_PATH);
		expect(cmd).not.toContain(".tar.age");
		expect(cmd).toContain("tar cvf");
	});

	it("appends redacted ensureAge failure to deployment.logPath in runVolumeBackup", async () => {
		mocks.findVolumeBackupById.mockResolvedValue({
			...volumeBackup,
			name: "Daily volume",
			keepLatestCount: 0,
			application: {
				appName: "app-one",
				serverId: "server-vol-1",
				environment: {
					project: { name: "Proj", organizationId: "org-1" },
				},
			},
		});
		mocks.createDeploymentVolumeBackup.mockResolvedValue({
			deploymentId: "dep-vol-1",
			logPath: "/tmp/vol-backup.log",
		});

		const missingAgeError = new ExecError("Remote command failed", {
			command: "volume-backup",
			exitCode: AGE_MISSING_EXIT_CODE,
			stderr: `${AGE_MISSING_MARKER}\n`,
			serverId: "server-vol-1",
		});
		mocks.execAsyncRemote
			.mockRejectedValueOnce(missingAgeError)
			.mockRejectedValueOnce(
				new Error("github failed with AGE-SECRET-KEY-PQ-1SECRETLEAK"),
			)
			.mockRejectedValueOnce(new Error("panel bundle unavailable"))
			.mockResolvedValueOnce({ stdout: "", stderr: "" });

		await expect(runVolumeBackup("vb-1")).rejects.toThrow(
			"Failed to install age",
		);

		expect(mocks.updateDeploymentStatus).toHaveBeenCalledWith(
			"dep-vol-1",
			"error",
		);
		const appendCall = mocks.execAsyncRemote.mock.calls.at(-1);
		expect(appendCall?.[0]).toBe("server-vol-1");
		const appendCmd = String(appendCall?.[1] ?? "");
		expect(appendCmd).toContain("/tmp/vol-backup.log");
		expect(appendCmd).toContain("__DOKPLOY_REDACTED_SECRET__");
		expect(appendCmd).not.toContain("AGE-SECRET-KEY-PQ-1SECRETLEAK");
	});

	it("stores ensureAge singleflight state on globalThis symbol", async () => {
		const { ensureAge } = await import("@dokploy/server/utils/backups/age");
		let resolveInstall!: (v: { stdout: string; stderr: string }) => void;
		mocks.execAsyncRemote.mockImplementationOnce(
			() =>
				new Promise((resolve) => {
					resolveInstall = resolve;
				}),
		);

		const p1 = ensureAge("server-sf-1");
		const p2 = ensureAge("server-sf-1");
		const map = (
			globalThis as Record<symbol, Map<string, Promise<void>> | undefined>
		)[Symbol.for("dokploy.inFlightEnsureAge")];
		expect(map?.has("server-sf-1")).toBe(true);
		expect(mocks.execAsyncRemote).toHaveBeenCalledTimes(1);

		resolveInstall({ stdout: "ok", stderr: "" });
		await Promise.all([p1, p2]);
		expect(map?.has("server-sf-1")).toBe(false);
	});
});
