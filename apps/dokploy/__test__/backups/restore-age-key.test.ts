import { extractAgeSecretKey } from "@dokploy/server/db/validations/destination";
import { isAgeBackupFile } from "@dokploy/server/utils/backups/age";
import { clearInFlightRestores } from "@dokploy/server/utils/restore/in-flight";
import {
	clearRestoreKeyStore,
	consumeRestoreKey,
	RESTORE_KEY_MAX_PER_USER,
	RESTORE_KEY_MAX_TOTAL,
	RESTORE_KEY_TTL_MS,
	stageRestoreKey,
} from "@dokploy/server/utils/restore/key-store";
import { TRPCError } from "@trpc/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { isProcedureDeniedForApiKey } from "@/server/api/utils/api-key-output-guard";

const PQ_SECRET =
	"AGE-SECRET-KEY-PQ-1QQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQ";

const mocks = vi.hoisted(() => ({
	checkPermission: vi.fn(),
	checkServicePermissionAndAccess: vi.fn(),
	execAsync: vi.fn(),
	execAsyncRemote: vi.fn(),
	execAsyncStream: vi.fn(),
	execFileAsync: vi.fn(),
	findApplicationById: vi.fn(),
	findDestinationById: vi.fn(),
	findMemberByUserId: vi.fn(),
	findPostgresById: vi.fn(),
	findRestoreBackups: vi.fn(),
	findServerById: vi.fn(),
	findVolumeBackups: vi.fn(),
	getAccessibleServerIds: vi.fn(),
	isSensitiveActionAllowed: vi.fn(),
	paths: vi.fn(),
}));

vi.mock("@dokploy/server", () => ({
	IS_CLOUD: false,
	createBackup: vi.fn(),
	findApplicationById: mocks.findApplicationById,
	findBackupById: vi.fn(),
	findBackupsByDbId: vi.fn(),
	findComposeByBackupId: vi.fn(),
	findComposeById: vi.fn(),
	findDestinationById: mocks.findDestinationById,
	findLibsqlByBackupId: vi.fn(),
	findLibsqlById: vi.fn(),
	findMariadbByBackupId: vi.fn(),
	findMariadbById: vi.fn(),
	findMongoByBackupId: vi.fn(),
	findMongoById: vi.fn(),
	findMySqlByBackupId: vi.fn(),
	findMySqlById: vi.fn(),
	findPostgresByBackupId: vi.fn(),
	findPostgresById: mocks.findPostgresById,
	findRedisById: vi.fn(),
	findServerById: mocks.findServerById,
	getAccessibleServerIds: mocks.getAccessibleServerIds,
	getBackupDownloadUrl: vi.fn(),
	keepLatestNBackups: vi.fn(),
	listBackupFilesByBackupId: vi.fn(),
	removeBackupById: vi.fn(),
	removeScheduleBackup: vi.fn(),
	runLibsqlBackup: vi.fn(),
	runMariadbBackup: vi.fn(),
	runMongoBackup: vi.fn(),
	runMySqlBackup: vi.fn(),
	runPostgresBackup: vi.fn(),
	runWebServerBackup: vi.fn(),
	scheduleBackup: vi.fn(),
	updateBackupById: vi.fn(),
}));

vi.mock("@dokploy/server/constants", () => ({
	IS_CLOUD: false,
	IS_DEMO: false,
	paths: mocks.paths,
}));

vi.mock("@dokploy/server/db", () => ({
	db: {
		query: {
			backups: { findMany: mocks.findRestoreBackups },
			volumeBackups: { findMany: mocks.findVolumeBackups },
		},
	},
}));

vi.mock("@dokploy/server/services/application", () => ({
	findApplicationById: mocks.findApplicationById,
}));

vi.mock("@dokploy/server/services/destination", () => ({
	findDestinationById: mocks.findDestinationById,
}));

vi.mock("@dokploy/server/services/permission", () => ({
	checkPermission: mocks.checkPermission,
	checkServicePermissionAndAccess: mocks.checkServicePermissionAndAccess,
	findMemberByUserId: mocks.findMemberByUserId,
}));

vi.mock("@dokploy/server/services/sensitive-action", () => ({
	isSensitiveActionAllowed: mocks.isSensitiveActionAllowed,
	SENSITIVE_VERIFICATION_REQUIRED: "SENSITIVE_VERIFICATION_REQUIRED",
}));

vi.mock("@dokploy/server/services/server", () => ({
	findServerById: mocks.findServerById,
	getAccessibleServerIds: mocks.getAccessibleServerIds,
}));

vi.mock("@dokploy/server/utils/process/execAsync", async (importOriginal) => ({
	...(await importOriginal<object>()),
	execAsync: mocks.execAsync,
	execAsyncRemote: mocks.execAsyncRemote,
	execAsyncStream: mocks.execAsyncStream,
	execFileAsync: mocks.execFileAsync,
}));

vi.mock("@/server/api/utils/audit", () => ({
	audit: vi.fn(async () => undefined),
}));

vi.mock("@/server/utils/backup", () => ({
	removeJob: vi.fn(),
	removeSignedJob: vi.fn(),
	schedule: vi.fn(),
	updateJob: vi.fn(),
}));

const { backupRouter } = await import("@/server/api/routers/backup");
const { restorePostgresBackup } = await import(
	"@dokploy/server/utils/restore/postgres"
);
const { restoreWebServerBackup } = await import(
	"@dokploy/server/utils/restore/web-server"
);
const { restoreVolume } = await import(
	"@dokploy/server/utils/volume-backups/restore"
);

const createBackupCaller = (overrides?: {
	userId?: string;
	sessionId?: string | null;
	authMethod?: string;
	role?: string;
}) =>
	backupRouter.createCaller({
		db: {},
		req: {},
		res: {},
		session: {
			id: overrides?.sessionId === undefined ? "sess-1" : overrides.sessionId,
			userId: overrides?.userId ?? "user-1",
			activeOrganizationId: "org-1",
			authMethod: overrides?.authMethod,
		},
		user: {
			id: overrides?.userId ?? "user-1",
			role: overrides?.role ?? "owner",
		},
	} as never);

const safeDestination = {
	destinationId: "dest-1",
	name: "S3",
	provider: "AWS",
	accessKey: "ak",
	secretAccessKey: "sk",
	bucket: "backups",
	region: "us-east-1",
	endpoint: "https://s3.example.com",
	additionalFlags: [],
	organizationId: "org-1",
};

beforeEach(() => {
	vi.clearAllMocks();
	clearRestoreKeyStore();
	clearInFlightRestores();
	mocks.isSensitiveActionAllowed.mockResolvedValue(true);
	mocks.checkPermission.mockResolvedValue(undefined);
	mocks.checkServicePermissionAndAccess.mockResolvedValue(undefined);
	mocks.findMemberByUserId.mockResolvedValue({ role: "owner" });
	mocks.findDestinationById.mockResolvedValue(safeDestination);
	mocks.findApplicationById.mockResolvedValue({ appName: "app-one" });
	mocks.findPostgresById.mockResolvedValue({
		appName: "pg-one",
		databaseUser: "postgres",
		environmentId: "env-1",
		name: "PG",
		serverId: null,
	});
	mocks.findRestoreBackups.mockResolvedValue([
		{
			appName: "bk-pg",
			backupType: "database",
			databaseType: "postgres",
			destinationId: "dest-1",
			prefix: "daily",
			postgres: { appName: "pg-one" },
		},
	]);
	mocks.execAsync.mockResolvedValue({ stdout: "", stderr: "" });
	mocks.execAsyncRemote.mockResolvedValue({ stdout: "", stderr: "" });
	mocks.execFileAsync.mockResolvedValue({ stdout: "", stderr: "" });
	mocks.paths.mockReturnValue({
		BASE_PATH: "/etc/dokploy",
		VOLUME_BACKUPS_PATH: "/srv/dokploy/volume-backups",
	});
});

describe("restore key store invariants", () => {
	it("is single-use, session-bound, TTL-bound, and enforces per-user and global limits", () => {
		const t0 = 1_000_000;
		const { restoreKeyId } = stageRestoreKey({
			key: PQ_SECRET,
			userId: "user-1",
			sessionId: "sess-1",
			now: t0,
		});

		// Wrong user or wrong session must fail without deleting the key.
		expect(() =>
			consumeRestoreKey({
				restoreKeyId,
				userId: "user-2",
				sessionId: "sess-1",
				now: t0 + 1000,
			}),
		).toThrow(TRPCError);
		expect(() =>
			consumeRestoreKey({
				restoreKeyId,
				userId: "user-1",
				sessionId: "sess-2",
				now: t0 + 1000,
			}),
		).toThrow(TRPCError);

		// Matching session gets the key once.
		expect(
			consumeRestoreKey({
				restoreKeyId,
				userId: "user-1",
				sessionId: "sess-1",
				now: t0 + 1000,
			}),
		).toBe(PQ_SECRET);

		// Second consume fails.
		expect(() =>
			consumeRestoreKey({
				restoreKeyId,
				userId: "user-1",
				sessionId: "sess-1",
				now: t0 + 2000,
			}),
		).toThrow(/missing, expired, or has already been used/);

		// Expired key is rejected.
		const expiring = stageRestoreKey({
			key: PQ_SECRET,
			userId: "user-1",
			sessionId: "sess-1",
			now: t0,
		});
		expect(() =>
			consumeRestoreKey({
				restoreKeyId: expiring.restoreKeyId,
				userId: "user-1",
				sessionId: "sess-1",
				now: t0 + RESTORE_KEY_TTL_MS + 1,
			}),
		).toThrow(/missing, expired, or has already been used/);

		// Per-user limit (4).
		clearRestoreKeyStore();
		for (let i = 0; i < RESTORE_KEY_MAX_PER_USER; i += 1) {
			stageRestoreKey({
				key: PQ_SECRET,
				userId: "user-1",
				sessionId: "sess-1",
				now: t0,
			});
		}
		expect(() =>
			stageRestoreKey({
				key: PQ_SECRET,
				userId: "user-1",
				sessionId: "sess-1",
				now: t0,
			}),
		).toThrow(/Too many staged restore keys/);

		// Global limit (64).
		clearRestoreKeyStore();
		for (let i = 0; i < RESTORE_KEY_MAX_TOTAL; i += 1) {
			stageRestoreKey({
				key: PQ_SECRET,
				userId: `user-${i}`,
				sessionId: `sess-${i}`,
				now: t0,
			});
		}
		expect(() =>
			stageRestoreKey({
				key: PQ_SECRET,
				userId: "user-overflow",
				sessionId: "sess-overflow",
				now: t0,
			}),
		).toThrow(/Too many staged restore keys/);
	});
});

describe("backup.stageRestoreKey authorization and guards", () => {
	it("denies API keys both in output guard and in the procedure", async () => {
		expect(isProcedureDeniedForApiKey("backup.stageRestoreKey")).toBe(true);

		await expect(
			createBackupCaller({ authMethod: "api-key" }).stageRestoreKey({
				ageSecretKey: PQ_SECRET,
			}),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
	});

	it("requires sensitive action verification", async () => {
		mocks.isSensitiveActionAllowed.mockResolvedValueOnce(false);

		await expect(
			createBackupCaller().stageRestoreKey({ ageSecretKey: PQ_SECRET }),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
	});

	it("allows either backup:restore or volumeBackup:restore permission and rejects neither", async () => {
		// Only volumeBackup:restore granted.
		mocks.checkPermission.mockImplementation(
			async (_ctx: unknown, perm: Record<string, string[]>) => {
				if (perm.backup) {
					throw new TRPCError({ code: "UNAUTHORIZED", message: "no backup" });
				}
			},
		);
		const staged = await createBackupCaller().stageRestoreKey({
			ageSecretKey: `# created: 2026-12-14\n${PQ_SECRET}\n`,
		});
		expect(staged.restoreKeyId).toMatch(
			/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/,
		);

		// Neither permission granted.
		mocks.checkPermission.mockRejectedValue(
			new TRPCError({ code: "UNAUTHORIZED", message: "denied" }),
		);
		await expect(
			createBackupCaller().stageRestoreKey({ ageSecretKey: PQ_SECRET }),
		).rejects.toMatchObject({ code: "UNAUTHORIZED" });
	});

	it("rejects .age restore without restoreKeyId before executing any command", async () => {
		const stream = await createBackupCaller().restoreBackupWithLogs({
			backupFile: "pg-one/daily/bk-pg-2026-12-14.sql.gz.age",
			backupType: "database",
			databaseId: "pg-1",
			databaseName: "appdb",
			databaseType: "postgres",
			destinationId: "dest-1",
		});

		const consume = async () => {
			for await (const _ of stream) {
				// consume
			}
		};
		await expect(consume()).rejects.toMatchObject({ code: "BAD_REQUEST" });
		expect(mocks.execAsync).not.toHaveBeenCalled();
		expect(mocks.execAsyncRemote).not.toHaveBeenCalled();
	});

	it("treats .age filenames with trailing whitespace as encrypted", async () => {
		expect(isAgeBackupFile("pg-one/daily/bk-pg-2026-12-14.sql.gz.age ")).toBe(
			true,
		);
		expect(isAgeBackupFile("app-one/daily/data_vol-2026-12-14.tar.age\n")).toBe(
			true,
		);

		const stream = await createBackupCaller().restoreBackupWithLogs({
			backupFile: "pg-one/daily/bk-pg-2026-12-14.sql.gz.age ",
			backupType: "database",
			databaseId: "pg-1",
			databaseName: "appdb",
			databaseType: "postgres",
			destinationId: "dest-1",
		});

		const consume = async () => {
			for await (const _ of stream) {
				// consume
			}
		};
		await expect(consume()).rejects.toMatchObject({ code: "BAD_REQUEST" });
		expect(mocks.execAsync).not.toHaveBeenCalled();
		expect(mocks.execAsyncRemote).not.toHaveBeenCalled();
	});

	it("extracts AGE-SECRET-KEY line when pasting multi-line age-keygen output", () => {
		const multiLine = [
			"# created: 2026-12-14T00:00:00Z",
			"# public key: age1pq1qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqq",
			`  ${PQ_SECRET}  `,
		].join("\n");
		expect(extractAgeSecretKey(multiLine)).toBe(PQ_SECRET);
		expect(
			extractAgeSecretKey(
				`# created: 2026 # public key: age1pq1abc ${PQ_SECRET}`,
			),
		).toBe(PQ_SECRET);
	});

	it("normalizes leading slash and whitespace in backupFile and consumes restoreKeyId once", async () => {
		const caller = createBackupCaller();
		const { restoreKeyId } = await caller.stageRestoreKey({
			ageSecretKey: PQ_SECRET,
		});

		const stream = await caller.restoreBackupWithLogs({
			backupFile: " /pg-one/daily/bk-pg-2026-12-14.sql.gz.age ",
			backupType: "database",
			databaseId: "pg-1",
			databaseName: "appdb",
			databaseType: "postgres",
			destinationId: "dest-1",
			restoreKeyId,
		});
		const logs: string[] = [];
		for await (const line of stream) {
			logs.push(line);
		}

		expect(mocks.execAsync).toHaveBeenCalledTimes(1);
		const [cmd, opts] = mocks.execAsync.mock.calls[0] ?? [];
		expect(String(cmd)).toContain(
			"backups/pg-one/daily/bk-pg-2026-12-14.sql.gz.age",
		);
		expect(String(cmd)).not.toContain("backups//pg-one");
		expect(opts?.input).toBe(PQ_SECRET);
		expect(logs.join("\n")).not.toContain(PQ_SECRET);

		// Key was consumed once and cannot be reused.
		expect(() =>
			consumeRestoreKey({
				restoreKeyId,
				userId: "user-1",
				sessionId: "sess-1",
			}),
		).toThrow(/missing, expired, or has already been used/);
	});

	it("rejects backup file belonging to another service without consuming the staged restore key", async () => {
		mocks.findPostgresById.mockResolvedValueOnce({
			appName: "pg-other",
			databaseUser: "postgres",
			environmentId: "env-1",
			name: "PG Other",
			serverId: null,
		});

		const caller = createBackupCaller();
		const { restoreKeyId } = await caller.stageRestoreKey({
			ageSecretKey: PQ_SECRET,
		});

		const stream = await caller.restoreBackupWithLogs({
			backupFile: "pg-one/daily/bk-pg-2026-12-14.sql.gz.age",
			backupType: "database",
			databaseId: "pg-1",
			databaseName: "appdb",
			databaseType: "postgres",
			destinationId: "dest-1",
			restoreKeyId,
		});
		await expect(
			(async () => {
				for await (const _ of stream) {
					// consume
				}
			})(),
		).rejects.toMatchObject({
			code: "UNAUTHORIZED",
			message: "Backup file does not belong to this service",
		});

		expect(mocks.execAsync).not.toHaveBeenCalled();
		// Staged key must still be intact after the unauthorized rejection.
		expect(
			consumeRestoreKey({
				restoreKeyId,
				userId: "user-1",
				sessionId: "sess-1",
			}),
		).toBe(PQ_SECRET);
	});
});

describe("key isolation and safe ordering during .age restore", () => {
	it("passes private key only in stdin input, never in command text, and decrypts before docker exec -i", async () => {
		const emit = vi.fn();
		await restorePostgresBackup(
			{
				appName: "pg-one",
				databaseUser: "postgres",
				serverId: null,
			} as never,
			safeDestination as never,
			{
				backupFile: "pg-one/daily/bk-pg-2026-12-14.sql.gz.age",
				backupType: "database",
				databaseId: "pg-1",
				databaseName: "appdb",
				databaseType: "postgres",
				destinationId: "dest-1",
			} as never,
			emit,
			PQ_SECRET,
		);

		expect(mocks.execAsync).toHaveBeenCalledTimes(1);
		const [command, options] = mocks.execAsync.mock.calls[0] as [
			string,
			{ input?: string },
		];
		expect(command).not.toContain(PQ_SECRET);
		expect(options?.input).toBe(PQ_SECRET);
		expect(command.indexOf("/usr/local/bin/age -d")).toBeGreaterThan(-1);
		expect(command.indexOf("/usr/local/bin/age -d")).toBeLessThan(
			command.indexOf("gzip -t"),
		);
		expect(command.indexOf("gzip -t")).toBeLessThan(
			command.indexOf("docker exec -i"),
		);
	});

	it("decrypts web-server .zip.age via execFileAsync stdin before rm -rf /etc/dokploy/* or DROP DATABASE", async () => {
		mocks.execFileAsync.mockRejectedValueOnce(
			new Error("age: error: no identity matched any of the recipients"),
		);
		const emit = vi.fn();

		await expect(
			restoreWebServerBackup(
				safeDestination as never,
				"dokploy/prefix/webserver-backup-2026-12-14.zip.age",
				emit,
				PQ_SECRET,
			),
		).rejects.toThrow("no identity matched");

		expect(mocks.execFileAsync).toHaveBeenCalledWith(
			"/usr/local/bin/age",
			expect.arrayContaining(["-d", "-i", "-"]),
			expect.objectContaining({
				input: `${PQ_SECRET}\n`,
				env: expect.objectContaining({
					AGE_PQC_REQUIRED: "ALLOW_ONLY_DECRYPT",
				}),
			}),
		);
		const commands = mocks.execAsync.mock.calls.map(([c]) => String(c));
		expect(commands.some((c) => c.includes("rm -rf '/etc/dokploy/'*"))).toBe(
			false,
		);
		expect(commands.some((c) => c.includes("DROP DATABASE"))).toBe(false);
	});

	it("orders volume decryption and tar validation before docker volume rm --force", async () => {
		const cmd = await restoreVolume(
			"app-1",
			"dest-1",
			"data_vol",
			"app-one/daily/data_vol-2026-12-14.tar.age",
			"",
			"application",
			PQ_SECRET,
		);
		expect(cmd).not.toContain(PQ_SECRET);
		const ageIdx = cmd.indexOf("/usr/local/bin/age -d");
		const tarTfIdx = cmd.indexOf("tar -tf");
		const rmVolIdx = cmd.indexOf("docker volume rm data_vol --force");
		expect(ageIdx).toBeGreaterThan(-1);
		expect(ageIdx).toBeLessThan(tarTfIdx);
		expect(tarTfIdx).toBeLessThan(rmVolIdx);
	});
});
