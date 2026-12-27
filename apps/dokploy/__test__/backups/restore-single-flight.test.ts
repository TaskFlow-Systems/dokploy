import {
	acquireRestoreLock,
	clearInFlightRestores,
	composeRestoreTargetKey,
	dbRestoreTargetKey,
	isRestoreInFlight,
	volumeRestoreTargetKey,
	WEB_SERVER_RESTORE_TARGET_KEY,
} from "@dokploy/server/utils/restore/in-flight";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
	checkPermission: vi.fn(),
	checkServicePermissionAndAccess: vi.fn(),
	execAsyncRemote: vi.fn(),
	execAsyncStream: vi.fn(),
	findApplicationById: vi.fn(),
	findComposeById: vi.fn(),
	findDestinationById: vi.fn(),
	findMemberByUserId: vi.fn(),
	findPostgresById: vi.fn(),
	findRestoreBackups: vi.fn(),
	findVolumeBackups: vi.fn(),
	getAccessibleServerIds: vi.fn(),
	restoreComposeBackup: vi.fn(),
	restorePostgresBackup: vi.fn(),
	restoreVolume: vi.fn(),
	restoreWebServerBackup: vi.fn(),
}));

vi.mock("@dokploy/server", () => ({
	IS_CLOUD: false,
	createBackup: vi.fn(),
	createVolumeBackup: vi.fn(),
	findApplicationById: mocks.findApplicationById,
	findBackupById: vi.fn(),
	findBackupsByDbId: vi.fn(),
	findComposeByBackupId: vi.fn(),
	findComposeById: mocks.findComposeById,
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
	findServerById: vi.fn(),
	findVolumeBackupById: vi.fn(),
	getAccessibleServerIds: mocks.getAccessibleServerIds,
	getBackupDownloadUrl: vi.fn(),
	keepLatestNBackups: vi.fn(),
	listBackupFilesByBackupId: vi.fn(),
	removeBackupById: vi.fn(),
	removeScheduleBackup: vi.fn(),
	removeVolumeBackup: vi.fn(),
	removeVolumeBackupJob: vi.fn(),
	restoreVolume: mocks.restoreVolume,
	runLibsqlBackup: vi.fn(),
	runMariadbBackup: vi.fn(),
	runMongoBackup: vi.fn(),
	runMySqlBackup: vi.fn(),
	runPostgresBackup: vi.fn(),
	runVolumeBackup: vi.fn(),
	runWebServerBackup: vi.fn(),
	scheduleBackup: vi.fn(),
	scheduleVolumeBackup: vi.fn(),
	updateBackupById: vi.fn(),
	updateVolumeBackup: vi.fn(),
}));

vi.mock("@dokploy/server/constants", () => ({
	IS_CLOUD: false,
	IS_DEMO: false,
	paths: vi.fn(() => ({ BASE_PATH: "/etc/dokploy" })),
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

vi.mock("@dokploy/server/services/compose", () => ({
	findComposeById: mocks.findComposeById,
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
	isSensitiveActionAllowed: vi.fn(async () => true),
	SENSITIVE_VERIFICATION_REQUIRED: "SENSITIVE_VERIFICATION_REQUIRED",
}));

vi.mock("@dokploy/server/utils/process/execAsync", () => ({
	execAsync: vi.fn(),
	execAsyncRemote: mocks.execAsyncRemote,
	execAsyncStream: mocks.execAsyncStream,
}));

vi.mock("@dokploy/server/utils/restore", () => ({
	restoreComposeBackup: mocks.restoreComposeBackup,
	restoreLibsqlBackup: vi.fn(),
	restoreMariadbBackup: vi.fn(),
	restoreMongoBackup: vi.fn(),
	restoreMySqlBackup: vi.fn(),
	restorePostgresBackup: mocks.restorePostgresBackup,
	restoreWebServerBackup: mocks.restoreWebServerBackup,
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
const { volumeBackupsRouter } = await import(
	"@/server/api/routers/volume-backups"
);

const callerCtx = {
	db: {},
	req: {},
	res: {},
	session: { id: "sess-1", userId: "user-1", activeOrganizationId: "org-1" },
	user: { id: "user-1", role: "owner" },
} as never;

const deferred = () => {
	let resolve!: () => void;
	const promise = new Promise<void>((res) => {
		resolve = res;
	});
	return { promise, resolve };
};

beforeEach(() => {
	vi.clearAllMocks();
	clearInFlightRestores();
	mocks.checkPermission.mockResolvedValue(undefined);
	mocks.checkServicePermissionAndAccess.mockResolvedValue(undefined);
	mocks.findMemberByUserId.mockResolvedValue({ role: "owner" });
	mocks.findDestinationById.mockResolvedValue({
		destinationId: "dest-1",
		bucket: "backups",
		organizationId: "org-1",
	});
	mocks.findPostgresById.mockResolvedValue({
		appName: "pg-one",
		environmentId: "env-1",
		name: "PG",
		serverId: null,
	});
	mocks.findComposeById.mockResolvedValue({
		appName: "cmp-one",
		composeType: "docker-compose",
		environmentId: "env-1",
		name: "Compose",
		serverId: null,
	});
	mocks.findApplicationById.mockResolvedValue({
		applicationId: "app-1",
		appName: "app-one",
		environmentId: "env-1",
		serverId: null,
		environment: {
			environmentId: "env-1",
			project: { projectId: "proj-1", organizationId: "org-1" },
		},
	});
	mocks.findRestoreBackups.mockResolvedValue([
		{
			appName: "bk-1",
			backupType: "database",
			databaseType: "postgres",
			destinationId: "dest-1",
			prefix: "daily",
			postgres: { appName: "pg-one" },
		},
		{
			appName: "bk-2",
			backupType: "compose",
			databaseType: "postgres",
			destinationId: "dest-1",
			prefix: "daily",
			serviceName: "db",
			compose: { appName: "cmp-one" },
		},
	]);
	mocks.findVolumeBackups.mockResolvedValue([
		{
			application: { appName: "app-one" },
			applicationId: "app-1",
			destinationId: "dest-1",
			prefix: "daily",
			serviceType: "application",
			volumeName: "data_vol",
		},
	]);
	mocks.restoreVolume.mockResolvedValue("echo restore");
});

describe("single-flight restore locking across all 4 target types", () => {
	it("returns CONFLICT for overlapping locks on db, compose, volume, and web-server keys", () => {
		const keys = [
			dbRestoreTargetKey("postgres", "pg-1", "appdb"),
			composeRestoreTargetKey("cmp-1", "db", "appdb"),
			volumeRestoreTargetKey("srv-1", "data_vol"),
			WEB_SERVER_RESTORE_TARGET_KEY,
		];
		for (const key of keys) {
			const release = acquireRestoreLock(key);
			expect(isRestoreInFlight(key)).toBe(true);
			expect(() => acquireRestoreLock(key)).toThrow(/already in progress/);
			try {
				acquireRestoreLock(key);
			} catch (error) {
				expect(error).toMatchObject({ code: "CONFLICT" });
			}
			release();
			expect(isRestoreInFlight(key)).toBe(false);
		}
	});

	it("keeps DB restore lock held after WebSocket disconnect until runRestore finishes", async () => {
		const gate = deferred();
		mocks.restorePostgresBackup.mockImplementation(
			async (_pg, _dest, _in, emit: (line: string) => void) => {
				emit("Starting restore...");
				await gate.promise;
				emit("Restore completed successfully!");
			},
		);

		const caller = backupRouter.createCaller(callerCtx);
		const input = {
			backupFile: "pg-one/daily/bk-1-2026-12-14.sql.gz",
			backupType: "database" as const,
			databaseId: "pg-1",
			databaseName: "appdb",
			databaseType: "postgres" as const,
			destinationId: "dest-1",
		};

		const firstStream = await caller.restoreBackupWithLogs(input);
		const iterator = firstStream[Symbol.asyncIterator]();
		const firstMsg = await iterator.next();
		expect(firstMsg.value).toBe("Starting restore...");

		// Simulate WebSocket drop closing the subscription generator while runRestore is still in progress.
		await iterator.return?.();

		const targetKey = dbRestoreTargetKey("postgres", "pg-1", "appdb");
		expect(isRestoreInFlight(targetKey)).toBe(true);

		// A reconnecting client must receive CONFLICT instead of starting a second restore.
		const secondStream = await caller.restoreBackupWithLogs(input);
		const consumeSecond = async () => {
			for await (const _ of secondStream) {
				// consume
			}
		};
		await expect(consumeSecond()).rejects.toMatchObject({ code: "CONFLICT" });
		expect(mocks.restorePostgresBackup).toHaveBeenCalledTimes(1);

		// Once runRestore settles, the lock is released and a new restore is allowed.
		gate.resolve();
		await new Promise((r) => setTimeout(r, 20));
		expect(isRestoreInFlight(targetKey)).toBe(false);
	});

	it("rejects overlapping compose, web-server, and volume restores with CONFLICT", async () => {
		const composeGate = deferred();
		mocks.restoreComposeBackup.mockImplementation(async () => {
			await composeGate.promise;
		});
		const wsGate = deferred();
		mocks.restoreWebServerBackup.mockImplementation(async () => {
			await wsGate.promise;
		});
		const volGate = deferred();
		mocks.execAsyncStream.mockImplementation(async () => {
			await volGate.promise;
			return { stdout: "", stderr: "" };
		});

		const backupCaller = backupRouter.createCaller(callerCtx);
		const volumeCaller = volumeBackupsRouter.createCaller(callerCtx);

		// Compose
		const composeInput = {
			backupFile: "cmp-one_db/daily/bk-2-2026-12-14.sql.gz",
			backupType: "compose" as const,
			databaseId: "cmp-1",
			databaseName: "appdb",
			databaseType: "postgres" as const,
			destinationId: "dest-1",
			metadata: { serviceName: "db", postgres: { databaseUser: "postgres" } },
		};
		const composeSub = await backupCaller.restoreBackupWithLogs(composeInput);
		const composeIter = composeSub[Symbol.asyncIterator]();
		const composeFirstNext = composeIter.next();
		await new Promise((r) => setTimeout(r, 10));
		const composeDup = await backupCaller.restoreBackupWithLogs(composeInput);
		await expect(
			(async () => {
				for await (const _ of composeDup) {
					// consume
				}
			})(),
		).rejects.toMatchObject({ code: "CONFLICT" });
		composeGate.resolve();
		await composeFirstNext;

		// Web-server
		const wsInput = {
			backupFile: "sched/webserver-backup-2026-12-14.zip",
			backupType: "database" as const,
			databaseId: "",
			databaseName: "dokploy",
			databaseType: "web-server" as const,
			destinationId: "dest-1",
		};
		const wsSub = await backupCaller.restoreBackupWithLogs(wsInput);
		const wsIter = wsSub[Symbol.asyncIterator]();
		const wsFirstNext = wsIter.next();
		await new Promise((r) => setTimeout(r, 10));
		const wsDup = await backupCaller.restoreBackupWithLogs(wsInput);
		await expect(
			(async () => {
				for await (const _ of wsDup) {
					// consume
				}
			})(),
		).rejects.toMatchObject({ code: "CONFLICT" });
		wsGate.resolve();
		await wsFirstNext;

		// Volume
		const volInput = {
			backupFileName: "app-one/daily/data_vol-2026-12-14.tar",
			destinationId: "dest-1",
			id: "app-1",
			serviceType: "application" as const,
			volumeName: "data_vol",
		};
		const volObs = await volumeCaller.restoreVolumeBackupWithLogs(volInput);
		const volDone = new Promise<void>((resolve, reject) => {
			volObs.subscribe({ complete: resolve, error: reject, next: () => {} });
		});
		await new Promise((r) => setTimeout(r, 10));
		const volDupObs = await volumeCaller.restoreVolumeBackupWithLogs(volInput);
		await expect(
			new Promise<void>((resolve, reject) => {
				volDupObs.subscribe({
					complete: resolve,
					error: reject,
					next: () => {},
				});
			}),
		).rejects.toMatchObject({ code: "CONFLICT" });
		volGate.resolve();
		await volDone;
	});

	it("does not leak volume restore lock when subscription never starts, after failure, or after unsubscribe", async () => {
		const volumeCaller = volumeBackupsRouter.createCaller(callerCtx);
		const volInput = {
			backupFileName: "app-one/daily/data_vol-2026-12-14.tar",
			destinationId: "dest-1",
			id: "app-1",
			serviceType: "application" as const,
			volumeName: "data_vol",
		};
		const volKey = volumeRestoreTargetKey(null, "data_vol");

		// 1. Observable created but never subscribed -> lock is not acquired.
		await volumeCaller.restoreVolumeBackupWithLogs(volInput);
		expect(isRestoreInFlight(volKey)).toBe(false);

		// 2. Failure inside runRestore releases lock.
		mocks.execAsyncStream.mockRejectedValueOnce(new Error("tar failed"));
		const errObs = await volumeCaller.restoreVolumeBackupWithLogs(volInput);
		await expect(
			new Promise<void>((resolve, reject) => {
				errObs.subscribe({ complete: resolve, error: reject, next: () => {} });
			}),
		).rejects.toMatchObject({ code: "INTERNAL_SERVER_ERROR" });
		expect(isRestoreInFlight(volKey)).toBe(false);

		// 3. Unsubscribe while runRestore is running keeps lock until finally, then releases.
		const gate = deferred();
		mocks.execAsyncStream.mockImplementationOnce(async () => {
			await gate.promise;
			return { stdout: "", stderr: "" };
		});
		const dropObs = await volumeCaller.restoreVolumeBackupWithLogs(volInput);
		const sub = dropObs.subscribe({
			complete: () => {},
			error: () => {},
			next: () => {},
		});
		await new Promise((r) => setTimeout(r, 10));
		sub.unsubscribe();
		expect(isRestoreInFlight(volKey)).toBe(true);

		const dupObs = await volumeCaller.restoreVolumeBackupWithLogs(volInput);
		await expect(
			new Promise<void>((resolve, reject) => {
				dupObs.subscribe({ complete: resolve, error: reject, next: () => {} });
			}),
		).rejects.toMatchObject({ code: "CONFLICT" });

		gate.resolve();
		await new Promise((r) => setTimeout(r, 20));
		expect(isRestoreInFlight(volKey)).toBe(false);
	});

	it("redacts sensitive volume restore output and emits service notice before completion marker", async () => {
		const volumeCaller = volumeBackupsRouter.createCaller(callerCtx);
		mocks.execAsyncStream.mockImplementationOnce(
			async (_cmd: string, onData?: (chunk: string) => void) => {
				onData?.("leak AGE-SECRET-KEY-PQ-1SUPERSECRETKEYDATA here");
				return { stdout: "", stderr: "" };
			},
		);

		const logs: string[] = [];
		const obs = await volumeCaller.restoreVolumeBackupWithLogs({
			backupFileName: "app-one/daily/data_vol-2026-12-14.tar",
			destinationId: "dest-1",
			id: "app-1",
			serviceType: "application",
			volumeName: "data_vol",
		});
		await new Promise<void>((resolve, reject) => {
			obs.subscribe({
				complete: resolve,
				error: reject,
				next: (line) => logs.push(line),
			});
		});

		const joined = logs.join("\n");
		expect(joined).not.toContain("AGE-SECRET-KEY-PQ-1SUPERSECRETKEYDATA");
		expect(joined).toContain("__DOKPLOY_REDACTED_SECRET__");

		const noticeIdx = logs.findIndex((line) =>
			line.includes("Services were not started automatically"),
		);
		const completeIdx = logs.indexOf(
			"✅ Volume restore completed successfully!",
		);
		expect(noticeIdx).toBeGreaterThan(-1);
		expect(completeIdx).toBeGreaterThan(-1);
		expect(noticeIdx).toBeLessThan(completeIdx);
	});

	it("rejects encrypted volume backup with trailing whitespace when restoreKeyId is missing", async () => {
		const volumeCaller = volumeBackupsRouter.createCaller(callerCtx);
		await expect(
			volumeCaller.restoreVolumeBackupWithLogs({
				backupFileName: "app-one/daily/data_vol-2026-12-14.tar.age ",
				destinationId: "dest-1",
				id: "app-1",
				serviceType: "application",
				volumeName: "data_vol",
			}),
		).rejects.toMatchObject({ code: "BAD_REQUEST" });
	});

	it("redacts sensitive DB restore log lines emitted over WebSocket", async () => {
		mocks.restorePostgresBackup.mockImplementationOnce(
			async (_pg, _dest, _in, emit: (line: string) => void) => {
				emit("secret AGE-SECRET-KEY-PQ-1DBLOGSECRETVALUE leaked");
				emit("Restore completed successfully!");
			},
		);

		const backupCaller = backupRouter.createCaller(callerCtx);
		const stream = await backupCaller.restoreBackupWithLogs({
			backupFile: "pg-one/daily/bk-1-2026-12-14.sql.gz",
			backupType: "database",
			databaseId: "pg-1",
			databaseName: "appdb",
			databaseType: "postgres",
			destinationId: "dest-1",
		});

		const logs: string[] = [];
		for await (const line of stream) {
			logs.push(line);
		}
		const joined = logs.join("\n");
		expect(joined).not.toContain("AGE-SECRET-KEY-PQ-1DBLOGSECRETVALUE");
		expect(joined).toContain("__DOKPLOY_REDACTED_SECRET__");
	});
});
