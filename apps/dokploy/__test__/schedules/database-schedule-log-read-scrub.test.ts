import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import type http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { REDACTED_SECRET_VALUE } from "@dokploy/server/utils/security/redaction";
import { scrubSecretText } from "@dokploy/server/utils/security/secret-scrub";
import { beforeEach, describe, expect, it, vi } from "vitest";

const DB_SECRETS = {
	postgres: "pg-KnownSecret-9001",
	mysql: "mysql-KnownSecret-9002",
	mysqlRoot: "mysql-RootSecret-9003",
	mariadb: "mariadb-KnownSecret-9004",
	mariadbRoot: "mariadb-RootSecret-9005",
	mongo: "mongo-KnownSecret-9006",
	redis: "redis-KnownSecret-9007",
	libsql: "libsql-KnownSecret-9008",
};

const mocks = vi.hoisted(() => ({
	findDeploymentById: vi.fn(),
	checkServicePermissionAndAccess: vi.fn(),
	checkPermission: vi.fn(),
	validateRequest: vi.fn(),
	tableRows: new Map<string, unknown[]>(),
	wssHandlers: new Map<string, (ws: unknown, req: unknown) => Promise<void>>(),
}));

vi.mock("@dokploy/server/db", async () => {
	const { getTableName } = await import("drizzle-orm");
	return {
		db: {
			select: () => ({
				from: (table: unknown) =>
					Promise.resolve(
						mocks.tableRows.get(getTableName(table as never)) ?? [],
					),
			}),
		},
	};
});

vi.mock("@dokploy/server/constants", async (importOriginal) => {
	const actual =
		await importOriginal<typeof import("@dokploy/server/constants")>();
	return {
		...actual,
		IS_CLOUD: false,
		IS_DEMO: false,
	};
});

vi.mock("@dokploy/server", async (importOriginal) => {
	const actual = await importOriginal<typeof import("@dokploy/server")>();
	return {
		...actual,
		IS_CLOUD: false,
		IS_DEMO: false,
		findDeploymentById: mocks.findDeploymentById,
		validateRequest: mocks.validateRequest,
	};
});

vi.mock("@dokploy/server/lib/auth", async (importOriginal) => {
	const actual =
		await importOriginal<typeof import("@dokploy/server/lib/auth")>();
	return {
		...actual,
		validateRequest: mocks.validateRequest,
	};
});

vi.mock("@dokploy/server/services/permission", () => ({
	checkPermission: mocks.checkPermission,
	checkServicePermissionAndAccess: mocks.checkServicePermissionAndAccess,
	findMemberByUserId: vi.fn(),
}));

vi.mock("@/server/api/utils/audit", () => ({
	audit: vi.fn(),
}));

vi.mock("@/server/wss/connection", async (importOriginal) => {
	const actual =
		await importOriginal<typeof import("@/server/wss/connection")>();
	return {
		...actual,
		onWebSocketConnection: (
			wss: { options?: { path?: string } },
			handler: (ws: unknown, req: unknown) => Promise<void>,
		) => {
			if (wss.options?.path) {
				mocks.wssHandlers.set(wss.options.path, handler);
			}
		},
	};
});

const { resetKnownSecretMatcherCache, getKnownSecretMatcher } = await import(
	"@dokploy/server/services/known-secrets"
);
const { deploymentRouter } = await import("@/server/api/routers/deployment");
const { setupDeploymentLogsWebSocketServer } = await import(
	"@/server/wss/listen-deployment"
);

describe("database schedule log reads: API-key scrubbing & WS refusal", () => {
	beforeEach(() => {
		vi.clearAllMocks();
		resetKnownSecretMatcherCache();
		mocks.tableRows.clear();
		mocks.tableRows.set("postgres", [
			{ env: null, password: DB_SECRETS.postgres },
		]);
		mocks.tableRows.set("mysql", [
			{
				env: null,
				password: DB_SECRETS.mysql,
				rootPassword: DB_SECRETS.mysqlRoot,
			},
		]);
		mocks.tableRows.set("mariadb", [
			{
				env: null,
				password: DB_SECRETS.mariadb,
				rootPassword: DB_SECRETS.mariadbRoot,
			},
		]);
		mocks.tableRows.set("mongo", [{ env: null, password: DB_SECRETS.mongo }]);
		mocks.tableRows.set("redis", [{ env: null, password: DB_SECRETS.redis }]);
		mocks.tableRows.set("libsql", [{ env: null, password: DB_SECRETS.libsql }]);
		mocks.checkServicePermissionAndAccess.mockResolvedValue(undefined);
		mocks.checkPermission.mockResolvedValue(undefined);
	});

	it("includes passwords of all six database types in known secrets", async () => {
		const matcher = await getKnownSecretMatcher();
		for (const secret of Object.values(DB_SECRETS)) {
			expect(scrubSecretText(`line with ${secret} inside`, matcher)).toBe(
				`line with ${REDACTED_SECRET_VALUE} inside`,
			);
		}
	});

	it("scrubs database passwords from deployment.readLogs for API-key sessions while browser sessions read raw logs", async () => {
		const dir = mkdtempSync(join(tmpdir(), "dokploy-db-sched-read-"));
		const logPath = join(dir, "db-schedule.log");
		writeFileSync(
			logPath,
			`Running schedule command for postgres container ctr-1\nleaked=${DB_SECRETS.postgres}\n✅ Command executed successfully\n`,
		);

		try {
			mocks.findDeploymentById.mockResolvedValue({
				deploymentId: "dep-pg-sched",
				logPath,
				serverId: null,
				buildServerId: null,
				applicationId: null,
				composeId: null,
				application: null,
				compose: null,
				backup: null,
				volumeBackup: null,
				previewDeployment: null,
				scheduleId: "sched-pg-1",
				schedule: {
					scheduleId: "sched-pg-1",
					scheduleType: "postgres",
					postgresId: "pg-1",
					postgres: { serverId: null },
					organizationId: "org-1",
				},
			});

			const apiKeyCaller = deploymentRouter.createCaller({
				user: { id: "user-1", role: "owner" },
				session: {
					id: "apikey-session-1",
					activeOrganizationId: "org-1",
					authMethod: "api-key",
					apiKeyId: "key-1",
				},
			} as never);

			const scrubbed = await apiKeyCaller.readLogs({
				deploymentId: "dep-pg-sched",
				tail: 200,
			});
			expect(scrubbed).not.toContain(DB_SECRETS.postgres);
			expect(scrubbed).toContain(REDACTED_SECRET_VALUE);

			const browserCaller = deploymentRouter.createCaller({
				user: { id: "user-1", role: "owner" },
				session: {
					id: "browser-session-1",
					activeOrganizationId: "org-1",
				},
			} as never);

			const raw = await browserCaller.readLogs({
				deploymentId: "dep-pg-sched",
				tail: 200,
			});
			expect(raw).toContain(DB_SECRETS.postgres);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("refuses API-key sessions on the deployment logs WebSocket for database schedules", async () => {
		const fakeServer = new EventEmitter() as unknown as http.Server;
		setupDeploymentLogsWebSocketServer(fakeServer);
		const handler = mocks.wssHandlers.get("/listen-deployment");
		expect(handler).toBeTypeOf("function");

		mocks.validateRequest.mockResolvedValue({
			user: { id: "user-1", role: "owner" },
			session: {
				id: "apikey-session-1",
				activeOrganizationId: "org-1",
				authMethod: "api-key",
				apiKeyId: "key-1",
			},
		});

		const ws = {
			OPEN: 1,
			readyState: 1,
			close: vi.fn(),
			send: vi.fn(),
			on: vi.fn(),
		};

		await handler?.(ws, {
			url: "/listen-deployment?deploymentId=dep-pg-sched",
			headers: { host: "localhost:3000", "x-api-key": "dk_test" },
		});

		expect(ws.close).toHaveBeenCalledWith(
			4003,
			expect.stringContaining("API key"),
		);
		expect(mocks.findDeploymentById).not.toHaveBeenCalled();
	});
});
