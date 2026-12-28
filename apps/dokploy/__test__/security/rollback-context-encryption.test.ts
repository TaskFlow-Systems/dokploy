import { rollbacks } from "@dokploy/server/db/schema/rollbacks";
import { encryptedJsonb } from "@dokploy/server/db/schema/utils";
import { encryptValue, isEncrypted } from "@dokploy/server/lib/encryption";
import { TRPCError } from "@trpc/server";
import { getTableColumns, type SQL } from "drizzle-orm";
import { jsonb, pgTable, text } from "drizzle-orm/pg-core";
import { PgDialect } from "drizzle-orm/pg-core/dialect";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const UNREADABLE_CIPHERTEXT = "enc:v1:dW5yZWFkYWJsZS1yb2xsYmFjay1zbmFwc2hvdA==";

const KNOWN_SECRETS = [
	"app-env-secret-value",
	"build-arg-secret-value",
	"build-secret-token-value",
	"app-docker-password-value",
	"app-refresh-token-value",
	"git-url-token-value",
	"basic-auth-password-value",
	"mount-file-secret-content",
	"environment-env-secret-value",
	"project-env-secret-value",
	"registry-password-value",
	"build-registry-password-value",
	"rollback-registry-password-value",
];

type StoredRow = {
	rollbackId: string;
	fullContext: string | null;
};

const mocks = vi.hoisted(() => ({
	rows: [] as StoredRow[],
	selectCalls: [] as Array<{
		fields: string[];
		whereSql: string;
		whereParams: unknown[];
		limit?: number;
	}>,
	updateCalls: [] as Array<{
		rawSet: unknown;
		whereSql: string;
		whereParams: unknown[];
	}>,
	simulateConcurrentChange: false,
	findRollbackFirst: vi.fn(),
	findDeploymentById: vi.fn(),
	findApplicationById: vi.fn(),
	updateApplicationStatus: vi.fn(),
	dockerLogin: vi.fn(),
	getRemoteDocker: vi.fn(),
	createOrUpdateSwarmService: vi.fn(),
	waitForApplicationRollout: vi.fn(),
	execAsync: vi.fn(),
	execAsyncRemote: vi.fn(),
	deleteReturning: vi.fn(),
	deploymentsFindMany: vi.fn(),
	checkPermission: vi.fn(),
	checkServicePermissionAndAccess: vi.fn(),
	audit: vi.fn(),
}));

const dialect = new PgDialect();

const columnToDriver = (value: unknown) => {
	const col = getTableColumns(rollbacks).fullContext as unknown as {
		mapToDriverValue: (v: unknown) => unknown;
	};
	return col.mapToDriverValue(value);
};

const columnFromDriver = (value: unknown) => {
	const col = getTableColumns(rollbacks).fullContext as unknown as {
		mapFromDriverValue: (v: unknown) => unknown;
	};
	return col.mapFromDriverValue(value);
};

vi.mock("@dokploy/server/db", async () => {
	const dbMock = {
		transaction: async (cb: (tx: unknown) => Promise<unknown>) => cb(dbMock),
		query: {
			rollbacks: { findFirst: mocks.findRollbackFirst },
			deployments: { findMany: mocks.deploymentsFindMany },
		},
		select: (fields: Record<string, unknown>) => {
			const fieldNames = Object.keys(fields);
			return {
				from: () => ({
					where: (condition: SQL) => {
						const rendered = dialect.sqlToQuery(condition);
						const execute = (limit?: number) => {
							mocks.selectCalls.push({
								fields: fieldNames,
								whereSql: rendered.sql,
								whereParams: rendered.params,
								limit,
							});
							const isIdOnly =
								fieldNames.length === 1 && fieldNames[0] === "id";
							let matched = mocks.rows.filter((r) => r.fullContext !== null);
							if (rendered.sql.includes("NOT LIKE")) {
								matched = matched.filter(
									(r) => !r.fullContext?.startsWith('"enc:v1:'),
								);
							}
							if (rendered.sql.includes('"rollbackId" =')) {
								const targetId = rendered.params[0];
								matched = matched.filter((r) => r.rollbackId === targetId);
							}
							if (typeof limit === "number") {
								matched = matched.slice(0, limit);
							}
							if (isIdOnly) {
								return matched.map((r) => ({ id: r.rollbackId }));
							}
							return matched.map((r) => ({ rawText: r.fullContext }));
						};
						return {
							limit: async (n: number) => execute(n),
							// biome-ignore lint/suspicious/noThenProperty: mimics Drizzle's lazy query builder
							then: (
								resolve: (value: unknown) => unknown,
								reject: (reason: unknown) => unknown,
							) => Promise.resolve(execute()).then(resolve, reject),
						};
					},
				}),
			};
		},
		update: () => ({
			set: (values: Record<string, unknown>) => ({
				where: (condition: SQL) => {
					const rendered = dialect.sqlToQuery(condition);
					const encoded =
						values.fullContext === null || values.fullContext === undefined
							? null
							: (columnToDriver(values.fullContext) as string);
					mocks.updateCalls.push({
						rawSet: encoded,
						whereSql: rendered.sql,
						whereParams: rendered.params,
					});
					return {
						returning: async () => {
							const targetId = rendered.params[0];
							const expectedJsonText = rendered.params[1] as string;
							const row = mocks.rows.find((r) => r.rollbackId === targetId);
							if (!row) return [];
							if (mocks.simulateConcurrentChange) {
								row.fullContext = JSON.stringify({ concurrent: true });
							}
							if (row.fullContext !== expectedJsonText) {
								return [];
							}
							row.fullContext = encoded;
							return [{ id: row.rollbackId }];
						},
					};
				},
			}),
		}),
		delete: () => ({
			where: () => ({
				returning: mocks.deleteReturning,
			}),
		}),
	};
	return { db: dbMock };
});

vi.mock("@dokploy/server/services/deployment", () => ({
	findDeploymentById: mocks.findDeploymentById,
}));

vi.mock("@dokploy/server/services/application", () => ({
	findApplicationById: mocks.findApplicationById,
	updateApplicationStatus: mocks.updateApplicationStatus,
}));

vi.mock("@dokploy/server/services/registry", () => ({
	dockerLogin: mocks.dockerLogin,
	findRegistryByIdWithCredentials: vi.fn(),
}));

vi.mock("@dokploy/server/services/network", () => ({
	resolveServiceNetworks: vi.fn(async () => [{ Target: "dokploy-network" }]),
}));

vi.mock("@dokploy/server/services/resource-limit-profile", () => ({
	calculateServiceResources: vi.fn(async () => ({})),
}));

vi.mock("@dokploy/server", async () => {
	const rollbackService = await import("@dokploy/server/services/rollbacks");
	return {
		IS_CLOUD: false,
		findRollbackById: rollbackService.findRollbackById,
		findScheduleById: vi.fn(),
		removeRollbackById: rollbackService.removeRollbackById,
		rollback: rollbackService.rollback,
	};
});

vi.mock("@dokploy/server/services/permission", () => ({
	checkPermission: mocks.checkPermission,
	checkServicePermissionAndAccess: mocks.checkServicePermissionAndAccess,
}));

vi.mock("@dokploy/server/utils/vault", () => ({
	withResolvedVaultRefs: async <T>(value: T) => value,
}));

vi.mock("@dokploy/server/utils/servers/remote-docker", () => ({
	getRemoteDocker: mocks.getRemoteDocker,
}));

vi.mock("@dokploy/server/utils/docker/swarm-service", () => ({
	createOrUpdateSwarmService: mocks.createOrUpdateSwarmService,
}));

vi.mock("@dokploy/server/utils/builders", () => ({
	waitForApplicationRollout: mocks.waitForApplicationRollout,
}));

vi.mock("@dokploy/server/utils/process/execAsync", () => ({
	execAsync: mocks.execAsync,
	execAsyncRemote: mocks.execAsyncRemote,
}));

vi.mock("@dokploy/server/utils/docker/utils", () => ({
	generateBindMounts: vi.fn(() => []),
	generateConfigContainer: vi.fn(() => ({
		HealthCheck: undefined,
		RestartPolicy: undefined,
		Placement: undefined,
		Labels: { app: "demo-app" },
		Mode: undefined,
		RollbackConfig: undefined,
		UpdateConfig: undefined,
		Ulimits: undefined,
		LogDriver: undefined,
	})),
	generateVolumeMounts: vi.fn(() => []),
	prepareEnvironmentVariables: vi.fn(
		(env: string, projEnv: string, envEnv: string) => [
			`APP=${env}`,
			`PROJ=${projEnv}`,
			`ENV=${envEnv}`,
		],
	),
}));

vi.mock("@/server/api/utils/audit", () => ({
	audit: mocks.audit,
}));

vi.mock("@/server/api/utils/placement-access", () => ({
	assertTargetServerAccess: vi.fn(),
}));

vi.mock("@/server/queues/queueSetup", () => ({
	myQueue: { add: vi.fn(), getJobs: vi.fn() },
}));

vi.mock("@/server/utils/deploy", () => ({
	deploy: vi.fn(),
	fetchDeployApiJobs: vi.fn(),
	fetchDeployApiJobsResult: vi.fn(),
}));

import { encryptStoredRollbackContexts } from "@dokploy/server/services/encrypt-stored-secrets";
import { rollback } from "@dokploy/server/services/rollbacks";

const makeSnapshot = () => ({
	applicationId: "app-1",
	appName: "demo-app",
	serverId: null,
	env: "API_KEY=app-env-secret-value",
	buildArgs: "ARG=build-arg-secret-value",
	buildSecrets: "SECRET=build-secret-token-value",
	password: "app-docker-password-value",
	refreshToken: "app-refresh-token-value",
	customGitUrl: "https://user:git-url-token-value@example.com/repo.git",
	command: null,
	resourceLimitsOverride: false,
	security: [{ username: "admin", password: "basic-auth-password-value" }],
	mounts: [{ type: "file", content: "mount-file-secret-content" }],
	ports: [
		{
			publishMode: "ingress",
			protocol: "tcp",
			targetPort: 3000,
			publishedPort: 3000,
		},
	],
	environment: {
		env: "ENV_SECRET=environment-env-secret-value",
		project: { env: "PROJECT_SECRET=project-env-secret-value" },
	},
	registry: {
		registryId: "reg-1",
		registryUrl: "ghcr.io",
		username: "user",
		password: "registry-password-value",
	},
	buildRegistry: {
		registryId: "reg-2",
		registryUrl: "ghcr.io",
		username: "user",
		password: "build-registry-password-value",
	},
	rollbackRegistry: {
		registryId: "reg-3",
		registryUrl: "ghcr.io",
		username: "deploy",
		password: "rollback-registry-password-value",
		imagePrefix: null,
		registryType: "cloud",
	},
});

const callerCtx = {
	db: {},
	req: {},
	res: {},
	session: { userId: "user-1", activeOrganizationId: "org-1" },
	user: { id: "user-1", role: "member" },
} as never;

describe("encryptedJsonb rollback column", () => {
	afterEach(() => {
		vi.restoreAllMocks();
	});

	it("stores one JSON-quoted enc:v1: string with no secret substrings and round-trips cleanly", () => {
		const snapshot = makeSnapshot();
		const driverValue = columnToDriver(snapshot) as string;

		expect(typeof driverValue).toBe("string");
		// Single JSON string wrapper — not double-encoded.
		const parsedOnce = JSON.parse(driverValue);
		expect(typeof parsedOnce).toBe("string");
		expect(isEncrypted(parsedOnce)).toBe(true);

		for (const secret of KNOWN_SECRETS) {
			expect(driverValue).not.toContain(secret);
		}

		// postgres.js parses jsonb string to JS string before calling fromDriver.
		const restored = columnFromDriver(parsedOnce);
		expect(restored).toEqual(snapshot);
	});

	it("matches plain jsonb JSON.stringify semantics for undefined and Date values", () => {
		const probe = pgTable("_jsonb_semantics_probe", {
			id: text("id").primaryKey(),
			plain: jsonb("plain"),
			enc: encryptedJsonb("enc"),
		});
		const cols = getTableColumns(probe);
		const input = {
			keep: "yes",
			omit: undefined,
			when: new Date("2026-05-01T12:34:56.000Z"),
			items: [1, undefined, "z"],
		};

		const plainStored = cols.plain.mapToDriverValue(input) as string;
		const encStored = cols.enc.mapToDriverValue(input) as string;
		const token = JSON.parse(encStored) as string;

		expect(isEncrypted(token)).toBe(true);
		expect(cols.enc.mapFromDriverValue(token)).toEqual(
			cols.plain.mapFromDriverValue(plainStored),
		);
		expect(cols.enc.mapFromDriverValue(token)).toEqual({
			keep: "yes",
			when: "2026-05-01T12:34:56.000Z",
			items: [1, null, "z"],
		});
	});

	it("passes legacy plain objects through and does not double-encrypt ciphertext", () => {
		const legacy = makeSnapshot();
		expect(columnFromDriver(legacy)).toBe(legacy);

		const existingToken = encryptValue(JSON.stringify({ ok: true }));
		const storedToken = columnToDriver(existingToken) as string;
		expect(JSON.parse(storedToken)).toBe(existingToken);

		expect(columnToDriver(null)).toBeNull();
		expect(columnToDriver(undefined)).toBeUndefined();
	});

	it("never throws from fromDriver on unreadable ciphertext or malformed decrypted JSON", () => {
		const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});

		expect(columnFromDriver(UNREADABLE_CIPHERTEXT)).toBe(UNREADABLE_CIPHERTEXT);

		const badJsonToken = encryptValue("{not-valid-json");
		expect(columnFromDriver(badJsonToken)).toBe(badJsonToken);

		expect(errSpy).toHaveBeenCalledTimes(2);
		const logged = errSpy.mock.calls.map((args) => args.join(" ")).join("\n");
		expect(logged).not.toContain(UNREADABLE_CIPHERTEXT);
		expect(logged).not.toContain(badJsonToken);
	});
});

describe("encryptStoredRollbackContexts startup step", () => {
	beforeEach(() => {
		vi.clearAllMocks();
		mocks.rows = [];
		mocks.selectCalls = [];
		mocks.updateCalls = [];
		mocks.simulateConcurrentChange = false;
	});

	it("reads IDs first, encrypts legacy rows one by one with CAS, keeps null as null, and changes 0 on second run", async () => {
		const legacyA = makeSnapshot();
		const legacyB = { ...makeSnapshot(), applicationId: "app-2" };
		const preEncrypted = columnToDriver({ already: true }) as string;

		mocks.rows = [
			{ rollbackId: "rb-1", fullContext: JSON.stringify(legacyA) },
			{ rollbackId: "rb-2", fullContext: JSON.stringify(legacyB) },
			{ rollbackId: "rb-null", fullContext: null },
			{ rollbackId: "rb-enc", fullContext: preEncrypted },
		];

		const firstRun = await encryptStoredRollbackContexts();
		expect(firstRun).toBe(2);

		// First query loads only IDs, never fullContext snapshots.
		expect(mocks.selectCalls[0]?.fields).toEqual(["id"]);
		expect(mocks.selectCalls[0]?.whereSql).toContain("NOT LIKE");
		expect(mocks.selectCalls[0]?.whereParams).toEqual(['"enc:v1:%']);

		// Subsequent queries fetch one row at a time with LIMIT 1.
		expect(mocks.selectCalls.slice(1)).toHaveLength(2);
		for (const call of mocks.selectCalls.slice(1)) {
			expect(call.fields).toEqual(["rawText"]);
			expect(call.limit).toBe(1);
			expect(call.whereSql).toContain("NOT LIKE");
		}

		// CAS predicate compares exact jsonb value before updating.
		for (const update of mocks.updateCalls) {
			expect(update.whereSql).toContain("::jsonb");
		}

		expect(
			mocks.rows.find((r) => r.rollbackId === "rb-null")?.fullContext,
		).toBeNull();
		expect(mocks.rows.find((r) => r.rollbackId === "rb-enc")?.fullContext).toBe(
			preEncrypted,
		);

		const rb1Raw = mocks.rows.find((r) => r.rollbackId === "rb-1")
			?.fullContext as string;
		expect(isEncrypted(JSON.parse(rb1Raw))).toBe(true);
		for (const secret of KNOWN_SECRETS) {
			expect(rb1Raw).not.toContain(secret);
		}
		expect(columnFromDriver(JSON.parse(rb1Raw))).toEqual(legacyA);

		// Second run changes 0 rows and issues no updates.
		mocks.updateCalls = [];
		const secondRun = await encryptStoredRollbackContexts();
		expect(secondRun).toBe(0);
		expect(mocks.updateCalls).toHaveLength(0);
	});

	it("skips overwriting a row changed concurrently before CAS update", async () => {
		mocks.rows = [
			{
				rollbackId: "rb-race",
				fullContext: JSON.stringify({ version: 1 }),
			},
		];
		mocks.simulateConcurrentChange = true;

		const count = await encryptStoredRollbackContexts();
		expect(count).toBe(0);
		expect(mocks.rows[0]?.fullContext).toBe(
			JSON.stringify({ concurrent: true }),
		);
	});
});

describe("rollback parity and fail-closed unreadable snapshots", () => {
	beforeEach(() => {
		vi.clearAllMocks();
		mocks.dockerLogin.mockResolvedValue(undefined);
		mocks.getRemoteDocker.mockResolvedValue({});
		mocks.updateApplicationStatus.mockResolvedValue(undefined);
		mocks.waitForApplicationRollout.mockResolvedValue(undefined);
		mocks.createOrUpdateSwarmService.mockResolvedValue(undefined);
		mocks.execAsync.mockResolvedValue({ stdout: "", stderr: "" });
		mocks.deleteReturning.mockResolvedValue([{ rollbackId: "rb-1" }]);
		mocks.checkServicePermissionAndAccess.mockResolvedValue(undefined);
		mocks.findDeploymentById.mockResolvedValue({
			deploymentId: "dep-1",
			applicationId: "app-1",
		});
		mocks.findApplicationById.mockResolvedValue({
			applicationId: "app-1",
			appName: "demo-app",
			serverId: null,
			resourceLimitsOverride: false,
			memoryLimit: null,
			memoryReservation: null,
			cpuLimit: null,
			cpuReservation: null,
		});
	});

	it("sends identical Docker settings for an old plain snapshot and a new encrypted snapshot", async () => {
		const snapshot = makeSnapshot();
		const encoded = columnToDriver(snapshot) as string;
		const decrypted = columnFromDriver(JSON.parse(encoded));

		mocks.findRollbackFirst.mockResolvedValueOnce({
			rollbackId: "rb-plain",
			deploymentId: "dep-1",
			image: "demo-app:v1",
			deployment: { deploymentId: "dep-1", applicationId: "app-1" },
			fullContext: snapshot,
		});
		await rollback("rb-plain");
		const plainCall = mocks.createOrUpdateSwarmService.mock.calls[0]?.[0];
		const plainLogin = mocks.dockerLogin.mock.calls[0];

		vi.clearAllMocks();
		mocks.dockerLogin.mockResolvedValue(undefined);
		mocks.getRemoteDocker.mockResolvedValue({});
		mocks.updateApplicationStatus.mockResolvedValue(undefined);
		mocks.waitForApplicationRollout.mockResolvedValue(undefined);
		mocks.createOrUpdateSwarmService.mockResolvedValue(undefined);
		mocks.findDeploymentById.mockResolvedValue({
			deploymentId: "dep-1",
			applicationId: "app-1",
		});
		mocks.findApplicationById.mockResolvedValue({
			applicationId: "app-1",
			appName: "demo-app",
			serverId: null,
			resourceLimitsOverride: false,
			memoryLimit: null,
			memoryReservation: null,
			cpuLimit: null,
			cpuReservation: null,
		});

		mocks.findRollbackFirst.mockResolvedValueOnce({
			rollbackId: "rb-enc",
			deploymentId: "dep-1",
			image: "demo-app:v1",
			deployment: { deploymentId: "dep-1", applicationId: "app-1" },
			fullContext: decrypted,
		});
		await rollback("rb-enc");
		const encCall = mocks.createOrUpdateSwarmService.mock.calls[0]?.[0];
		const encLogin = mocks.dockerLogin.mock.calls[0];

		expect(encCall).toEqual(plainCall);
		expect(encLogin).toEqual(plainLogin);
	});

	it("fails closed with PRECONDITION_FAILED before touching status, dockerLogin, or Docker when snapshot is unreadable", async () => {
		mocks.findRollbackFirst.mockResolvedValue({
			rollbackId: "rb-bad",
			deploymentId: "dep-1",
			image: "demo-app:v1",
			deployment: { deploymentId: "dep-1", applicationId: "app-1" },
			fullContext: UNREADABLE_CIPHERTEXT,
		});

		const error = await rollback("rb-bad").then(
			() => null,
			(reason: unknown) => reason,
		);

		expect(error).toBeInstanceOf(TRPCError);
		expect((error as TRPCError).code).toBe("PRECONDITION_FAILED");
		expect((error as TRPCError).message).toContain(
			"Rollback snapshot could not be decrypted",
		);
		expect((error as TRPCError).message).not.toContain(UNREADABLE_CIPHERTEXT);
		expect(mocks.updateApplicationStatus).not.toHaveBeenCalled();
		expect(mocks.dockerLogin).not.toHaveBeenCalled();
		expect(mocks.getRemoteDocker).not.toHaveBeenCalled();
		expect(mocks.createOrUpdateSwarmService).not.toHaveBeenCalled();
		expect(mocks.waitForApplicationRollout).not.toHaveBeenCalled();
	});

	it("preserves PRECONDITION_FAILED (412) in rollbackRouter.rollback while delete and list keep working", async () => {
		const { rollbackRouter } = await import(
			"../../server/api/routers/rollbacks"
		);
		const { deploymentRouter } = await import(
			"../../server/api/routers/deployment"
		);

		mocks.findRollbackFirst.mockResolvedValue({
			rollbackId: "rb-bad",
			deploymentId: "dep-1",
			image: "demo-app:v1",
			deployment: { deploymentId: "dep-1", applicationId: "app-1" },
			fullContext: UNREADABLE_CIPHERTEXT,
		});

		// rollback mutation preserves PRECONDITION_FAILED (412)
		const rollbackErr = await rollbackRouter
			.createCaller(callerCtx)
			.rollback({ rollbackId: "rb-bad" })
			.then(
				() => null,
				(reason: unknown) => reason,
			);
		expect(rollbackErr).toBeInstanceOf(TRPCError);
		expect((rollbackErr as TRPCError).code).toBe("PRECONDITION_FAILED");
		expect((rollbackErr as TRPCError).message).toContain(
			"Rollback snapshot could not be decrypted",
		);
		expect(mocks.updateApplicationStatus).not.toHaveBeenCalled();
		expect(mocks.dockerLogin).not.toHaveBeenCalled();
		expect(mocks.createOrUpdateSwarmService).not.toHaveBeenCalled();

		// delete keeps working and strips fullContext
		const deleted = await rollbackRouter
			.createCaller(callerCtx)
			.delete({ rollbackId: "rb-bad" });
		expect(deleted).toMatchObject({
			rollbackId: "rb-bad",
			image: "demo-app:v1",
		});
		expect(deleted).not.toHaveProperty("fullContext");

		// deployment.allByType keeps working and excludes fullContext
		mocks.deploymentsFindMany.mockResolvedValue([
			{
				deploymentId: "dep-1",
				applicationId: "app-1",
				status: "done",
				rollbackId: "rb-bad",
				rollback: {
					rollbackId: "rb-bad",
					deploymentId: "dep-1",
					image: "demo-app:v1",
				},
			},
		]);
		const listed = await deploymentRouter
			.createCaller(callerCtx)
			.allByType({ id: "app-1", type: "application" });
		expect(mocks.deploymentsFindMany).toHaveBeenCalledWith(
			expect.objectContaining({
				with: {
					rollback: {
						columns: {
							fullContext: false,
						},
					},
				},
			}),
		);
		expect(listed).toHaveLength(1);
		expect(listed[0]?.rollback).not.toHaveProperty("fullContext");
	});
});
