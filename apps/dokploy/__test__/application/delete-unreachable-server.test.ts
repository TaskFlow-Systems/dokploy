import {
	apiDeleteApplication,
	apiDeleteCompose,
	apiFindOneApplication,
	apiFindOneLibsql,
	apiFindOneMariaDB,
	apiFindOneMongo,
	apiFindOneMySql,
	apiFindOnePostgres,
	apiFindOneRedis,
	apiRemoveLibsql,
	apiRemoveMariadb,
	apiRemoveMongo,
	apiRemoveMySql,
	apiRemovePostgres,
	apiRemoveRedis,
} from "@dokploy/server/db/schema";
import { DIRECTORY_CLEANUP_TIMEOUT_MS } from "@dokploy/server/utils/filesystem/directory";
import { SERVER_ACTION_TIMEOUT_MS } from "@dokploy/server/utils/servers/action-error";
import { TRPCError } from "@trpc/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const order: string[] = [];

const mocks = vi.hoisted(() => ({
	audit: vi.fn(),
	cancelJobs: vi.fn(),
	cancelScheduleJobsByOwner: vi.fn(),
	cancelVolumeBackupJobsByOwner: vi.fn(),
	checkServiceAccess: vi.fn(),
	cleanQueuesByApplication: vi.fn(),
	cleanQueuesByCompose: vi.fn(),
	dbDeleteReturning: vi.fn(),
	dbTransaction: vi.fn(),
	deleteAllMiddlewares: vi.fn(),
	deleteDeploymentFreezesForScope: vi.fn(),
	findApplicationById: vi.fn(),
	findBackupsByComposeId: vi.fn(),
	findBackupsByDbId: vi.fn(),
	findComposeById: vi.fn(),
	findLibsqlById: vi.fn(),
	findMariadbById: vi.fn(),
	findMongoById: vi.fn(),
	findMySqlById: vi.fn(),
	findPostgresById: vi.fn(),
	findPreviewDeploymentsByApplicationId: vi.fn(),
	findRedisById: vi.fn(),
	killDockerBuild: vi.fn(),
	removeComposeDirectory: vi.fn(),
	removeDeployments: vi.fn(),
	removeDeploymentsByComposeId: vi.fn(),
	removeDeploymentsByPreviewDeploymentId: vi.fn(),
	removeDirectoryCode: vi.fn(),
	removeForwardAuthMiddleware: vi.fn(),
	removeLibsqlById: vi.fn(),
	removeMariadbById: vi.fn(),
	removeMongoById: vi.fn(),
	removeMonitoringDirectory: vi.fn(),
	removeMySqlById: vi.fn(),
	removePathMiddlewares: vi.fn(),
	removePostgresById: vi.fn(),
	removeRedisById: vi.fn(),
	removeServiceStrict: vi.fn(),
	removeTraefikConfigStrict: vi.fn(),
	stopComposeStrict: vi.fn(),
	withTraefikConfigLock: vi.fn(),
}));

const activeLocks = new Set<string>();

vi.mock("@/server/api/utils/audit-denied", () => ({
	auditDeniedProcedure: vi.fn(),
}));

vi.mock("@dokploy/server", () => ({
	IS_CLOUD: false,
	addDomainToCompose: vi.fn(),
	assertPreviewMatchesAuthSettings: vi.fn(),
	checkPortInUse: vi.fn(),
	clearOldDeployments: vi.fn(),
	cloneCompose: vi.fn(),
	createApplication: vi.fn(),
	createCommand: vi.fn(),
	createCompose: vi.fn(),
	createComposeByTemplate: vi.fn(),
	createComposeDeploymentOperation: vi.fn(),
	createDomain: vi.fn(),
	createLibsql: vi.fn(),
	createMariadb: vi.fn(),
	createMongo: vi.fn(),
	createMount: vi.fn(),
	createMysql: vi.fn(),
	createPostgres: vi.fn(),
	createRedis: vi.fn(),
	deleteAllMiddlewares: mocks.deleteAllMiddlewares,
	deleteMount: vi.fn(),
	deployLibsql: vi.fn(),
	deployMariadb: vi.fn(),
	deployMongo: vi.fn(),
	deployMySql: vi.fn(),
	deployPostgres: vi.fn(),
	deployRedis: vi.fn(),
	describeMissingServiceContainer: vi.fn(),
	disableHighAvailability: vi.fn(),
	enableHighAvailability: vi.fn(),
	execAsync: vi.fn(),
	execAsyncRemote: vi.fn(),
	findApplicationById: mocks.findApplicationById,
	findBackupsByComposeId: mocks.findBackupsByComposeId,
	findBackupsByDbId: mocks.findBackupsByDbId,
	findComposeById: mocks.findComposeById,
	findComposeDeploymentOperation: vi.fn(),
	findDomainsByComposeId: vi.fn(),
	findEnvironmentById: vi.fn(),
	findLibsqlById: mocks.findLibsqlById,
	findMariadbById: mocks.findMariadbById,
	findMongoById: mocks.findMongoById,
	findMySqlById: mocks.findMySqlById,
	findPostgresById: mocks.findPostgresById,
	findPreviewDeploymentsByApplicationId:
		mocks.findPreviewDeploymentsByApplicationId,
	findProjectById: vi.fn(),
	findRedisById: mocks.findRedisById,
	findRegistryById: vi.fn(),
	findServerById: vi.fn(),
	generateTraefikMeDomain: vi.fn(),
	getAccessibleServerIds: vi.fn(),
	getApplicationStats: vi.fn(),
	getComposeContainer: vi.fn(),
	getContainerLogs: vi.fn(),
	getContainersByAppNameMatch: vi.fn(),
	getForwardAuthSettings: vi.fn(),
	getHighAvailabilityReplicas: vi.fn(),
	getHighAvailabilityStatus: vi.fn(),
	getMountPath: vi.fn(),
	getServiceContainer: vi.fn(),
	getWebServerSettings: vi.fn(),
	loadComposeVariables: vi.fn(),
	loadServices: vi.fn(),
	markDeploymentOperationDispatched: vi.fn(),
	randomizeComposeFile: vi.fn(),
	randomizeIsolatedDeploymentComposeFile: vi.fn(),
	readConfig: vi.fn(),
	readRemoteConfig: vi.fn(),
	rebalanceHighAvailability: vi.fn(),
	rebuildDatabase: vi.fn(),
	reloadApplication: vi.fn(),
	removeComposeDirectory: mocks.removeComposeDirectory,
	removeDeployments: mocks.removeDeployments,
	removeDeploymentsByComposeId: mocks.removeDeploymentsByComposeId,
	removeDirectoryCode: mocks.removeDirectoryCode,
	removeDomainById: vi.fn(),
	removeLibsqlById: mocks.removeLibsqlById,
	removeMariadbById: mocks.removeMariadbById,
	removeMongoById: mocks.removeMongoById,
	removeMonitoringDirectory: mocks.removeMonitoringDirectory,
	removeMySqlById: mocks.removeMySqlById,
	removePostgresById: mocks.removePostgresById,
	removeRedisById: mocks.removeRedisById,
	startCompose: vi.fn(),
	startService: vi.fn(),
	startServiceRemote: vi.fn(),
	stopCompose: vi.fn(),
	stopService: vi.fn(),
	stopServiceRemote: vi.fn(),
	unzipDrop: vi.fn(),
	updateApplication: vi.fn(),
	updateApplicationStatus: vi.fn(),
	updateCompose: vi.fn(),
	updateDeploymentStatus: vi.fn(),
	updateLibsqlById: vi.fn(),
	updateMariadbById: vi.fn(),
	updateMongoById: vi.fn(),
	updateMySqlById: vi.fn(),
	updatePostgresById: vi.fn(),
	updateRedisById: vi.fn(),
	upsertApplicationEnvironment: vi.fn(),
	upsertComposeEnvironment: vi.fn(),
	writeConfig: vi.fn(),
	writeConfigRemote: vi.fn(),
}));

vi.mock("@dokploy/server/db", () => ({
	db: {
		delete: vi.fn(() => ({
			where: vi.fn(() => ({
				returning: mocks.dbDeleteReturning,
			})),
		})),
		transaction: mocks.dbTransaction,
	},
}));

vi.mock("@dokploy/server/services/compose", () => ({
	stopComposeStrict: mocks.stopComposeStrict,
}));

vi.mock("@dokploy/server/services/deployment", () => ({
	removeDeployments: mocks.removeDeployments,
	removeDeploymentsByPreviewDeploymentId:
		mocks.removeDeploymentsByPreviewDeploymentId,
}));

vi.mock("@dokploy/server/services/deployment-freeze", () => ({
	assertDeploymentNotFrozen: vi.fn(),
	deleteDeploymentFreezesForScope: mocks.deleteDeploymentFreezesForScope,
	formatUserActorLabel: vi.fn(),
	getEffectiveDeploymentFreeze: vi.fn(),
	setDeploymentFreeze: vi.fn(),
}));

vi.mock("@dokploy/server/services/git-provider", () => ({
	canEditDeployGitSource: vi.fn(),
	redactGitProviderSecrets: vi.fn((value) => value),
}));

vi.mock("@dokploy/server/services/permission", () => ({
	addNewService: vi.fn(),
	assertNoTraefikLabels: vi.fn(),
	checkEnvironmentAccess: vi.fn(),
	checkPermission: vi.fn(),
	checkServiceAccess: mocks.checkServiceAccess,
	checkServicePermissionAndAccess: vi.fn(),
	findMemberByUserId: vi.fn(),
	getDomainRestriction: vi.fn(),
	hasPermission: vi.fn(),
	isDomainAllowed: vi.fn(),
	previewViolation: vi.fn(),
	templateDomainInput: vi.fn(),
}));

vi.mock("@dokploy/server/services/sensitive-action", () => ({
	isSensitiveActionAllowed: vi.fn(async () => true),
	SENSITIVE_VERIFICATION_REQUIRED: "SENSITIVE_VERIFICATION_REQUIRED",
}));

vi.mock("@dokploy/server/templates/github", () => ({
	fetchTemplateFiles: vi.fn(),
	fetchTemplateLogo: vi.fn(),
	fetchTemplatesList: vi.fn(),
}));

vi.mock("@dokploy/server/templates/processors", () => ({
	processTemplate: vi.fn(),
}));

vi.mock("@dokploy/server/utils/docker/utils", () => ({
	removeServiceStrict: mocks.removeServiceStrict,
}));

vi.mock(
	"@dokploy/server/utils/filesystem/directory",
	async (importOriginal) => {
		const actual =
			await importOriginal<
				typeof import("@dokploy/server/utils/filesystem/directory")
			>();
		return {
			...actual,
			removeComposeDirectory: mocks.removeComposeDirectory,
			removeDirectoryCode: mocks.removeDirectoryCode,
			removeMonitoringDirectory: mocks.removeMonitoringDirectory,
		};
	},
);

vi.mock("@dokploy/server/utils/traefik/application", () => ({
	removeTraefikConfigStrict: mocks.removeTraefikConfigStrict,
	withTraefikConfigLock: mocks.withTraefikConfigLock,
}));

vi.mock("@dokploy/server/utils/traefik/forward-auth", () => ({
	removeForwardAuthMiddleware: mocks.removeForwardAuthMiddleware,
}));

vi.mock("@dokploy/server/utils/traefik/middleware", () => ({
	deleteAllMiddlewares: mocks.deleteAllMiddlewares,
	removePathMiddlewares: mocks.removePathMiddlewares,
}));

vi.mock("@/server/api/utils/audit", () => ({
	audit: mocks.audit,
}));

vi.mock("@/server/queues/queueSetup", () => ({
	cleanQueuesByApplication: mocks.cleanQueuesByApplication,
	cleanQueuesByCompose: mocks.cleanQueuesByCompose,
	killDockerBuild: mocks.killDockerBuild,
	myQueue: {
		add: vi.fn(),
		getJob: vi.fn(),
		remove: vi.fn(),
	},
}));

vi.mock("@/server/utils/backup", () => ({
	cancelJobs: mocks.cancelJobs,
}));

vi.mock("@/server/utils/deploy", () => ({
	cancelDeployment: vi.fn(),
	deploy: vi.fn(),
}));

vi.mock("@/server/utils/schedule-jobs", () => ({
	cancelScheduleJobsByOwner: mocks.cancelScheduleJobsByOwner,
	cancelVolumeBackupJobsByOwner: mocks.cancelVolumeBackupJobsByOwner,
}));

const { applicationRouter } = await import("@/server/api/routers/application");
const { composeRouter } = await import("@/server/api/routers/compose");
const { postgresRouter } = await import("@/server/api/routers/postgres");
const { mysqlRouter } = await import("@/server/api/routers/mysql");
const { mariadbRouter } = await import("@/server/api/routers/mariadb");
const { mongoRouter } = await import("@/server/api/routers/mongo");
const { redisRouter } = await import("@/server/api/routers/redis");
const { libsqlRouter } = await import("@/server/api/routers/libsql");

const createContext = () =>
	({
		db: {},
		req: {},
		res: {},
		session: {
			id: "session-1",
			userId: "user-1",
			activeOrganizationId: "org-1",
		},
		user: {
			id: "user-1",
			ownerId: "user-1",
			email: "owner@example.com",
			role: "owner",
		},
	}) as never;

const baseApplication = (overrides: Record<string, unknown> = {}) => ({
	applicationId: "app-1",
	name: "Web",
	appName: "web-abc123",
	serverId: "server-1",
	buildServerId: "build-server-1",
	deployments: [{ buildServerId: "old-build-server" }],
	security: [],
	redirects: [],
	environment: {
		environmentId: "env-1",
		env: "",
		project: { projectId: "proj-1", organizationId: "org-1", env: "" },
	},
	...overrides,
});

const baseCompose = (overrides: Record<string, unknown> = {}) => ({
	composeId: "compose-1",
	name: "Stack",
	appName: "stack-abc123",
	composeType: "docker-compose",
	serverId: "server-1",
	environment: {
		environmentId: "env-1",
		env: "",
		project: { projectId: "proj-1", organizationId: "org-1", env: "" },
	},
	...overrides,
});

beforeEach(() => {
	vi.clearAllMocks();
	order.length = 0;
	activeLocks.clear();

	mocks.dbDeleteReturning.mockImplementation(async () => {
		order.push("db.delete");
		return [{ id: "deleted" }];
	});
	mocks.findBackupsByComposeId.mockResolvedValue([]);
	mocks.cancelScheduleJobsByOwner.mockImplementation(async () => {
		order.push("cancelSchedules");
	});
	mocks.deleteDeploymentFreezesForScope.mockImplementation(async () => {
		order.push("deleteFreezes");
	});
	mocks.cleanQueuesByApplication.mockImplementation(async () => {
		order.push("cleanQueuesByApplication");
	});
	mocks.cleanQueuesByCompose.mockImplementation(async () => {
		order.push("cleanQueuesByCompose");
	});
	mocks.removeServiceStrict.mockImplementation(async (appName: string) => {
		order.push(`removeServiceStrict:${appName}`);
	});
	mocks.withTraefikConfigLock.mockImplementation(
		async (
			appName: string,
			serverId: string | null | undefined,
			fn: () => Promise<unknown>,
		) => {
			const key = `${serverId ?? "local"}:${appName}`;
			activeLocks.add(key);
			try {
				return await fn();
			} finally {
				activeLocks.delete(key);
			}
		},
	);
	mocks.removeTraefikConfigStrict.mockImplementation(
		async (appName: string) => {
			order.push(`removeTraefikConfigStrict:${appName}`);
		},
	);
	mocks.deleteAllMiddlewares.mockImplementation(async () => {
		// Part N acquires the middlewares lock inside deleteAllMiddlewares, so
		// callers must not hold any Traefik lock while calling it.
		expect(activeLocks.size).toBe(0);
		order.push("deleteAllMiddlewares");
	});
	mocks.stopComposeStrict.mockImplementation(async () => {
		order.push("stopComposeStrict");
		return true;
	});
	mocks.findBackupsByDbId.mockResolvedValue([
		{ backupId: "bk-1", enabled: true },
	]);
	mocks.cancelJobs.mockImplementation(async () => {
		order.push("cancelJobs");
	});
	mocks.audit.mockImplementation(async () => {
		order.push("audit");
	});
	mocks.findApplicationById.mockResolvedValue(baseApplication());
	mocks.findPreviewDeploymentsByApplicationId.mockResolvedValue([]);
	mocks.findComposeById.mockResolvedValue(baseCompose());
	mocks.checkServiceAccess.mockResolvedValue(undefined);
});

describe("deletion schemas", () => {
	it("accept all 8 service IDs simultaneously and keep panelOnly optional", () => {
		const deleteDialogPayload = {
			applicationId: "app-1",
			composeId: "compose-1",
			postgresId: "pg-1",
			mysqlId: "my-1",
			mariadbId: "maria-1",
			mongoId: "mongo-1",
			redisId: "redis-1",
			libsqlId: "libsql-1",
		};

		const schemas = [
			apiDeleteApplication,
			apiDeleteCompose,
			apiRemovePostgres,
			apiRemoveMySql,
			apiRemoveMariadb,
			apiRemoveMongo,
			apiRemoveRedis,
			apiRemoveLibsql,
		];

		for (const schema of schemas) {
			const omitted = schema.parse(deleteDialogPayload);
			expect(omitted.panelOnly).toBeUndefined();

			const withPanelOnly = schema.parse({
				...deleteDialogPayload,
				panelOnly: true,
			});
			expect(withPanelOnly.panelOnly).toBe(true);
		}

		for (const findOneSchema of [
			apiFindOneApplication,
			apiFindOnePostgres,
			apiFindOneMySql,
			apiFindOneMariaDB,
			apiFindOneMongo,
			apiFindOneRedis,
			apiFindOneLibsql,
		]) {
			expect("panelOnly" in findOneSchema.shape).toBe(false);
		}
	});
});

describe("application.delete", () => {
	const previews = [
		{
			previewDeploymentId: "pd-1",
			applicationId: "app-1",
			appName: "preview-web-1",
			domain: { uniqueConfigKey: 101 },
		},
		{
			previewDeploymentId: "pd-2",
			applicationId: "app-1",
			appName: "preview-web-2",
			domain: { uniqueConfigKey: 102 },
		},
	];

	it("aborts with PRECONDITION_FAILED without mutating DB when the 2nd preview fails", async () => {
		mocks.findPreviewDeploymentsByApplicationId.mockResolvedValue(previews);
		mocks.removeServiceStrict.mockImplementation(async (appName: string) => {
			order.push(`removeServiceStrict:${appName}`);
			if (appName === "preview-web-2") {
				throw new Error("SSH connection refused");
			}
		});

		await expect(
			applicationRouter
				.createCaller(createContext())
				.delete({ applicationId: "app-1" }),
		).rejects.toMatchObject({
			code: "PRECONDITION_FAILED",
			message: expect.stringContaining("SSH connection refused"),
		});

		expect(mocks.dbTransaction).not.toHaveBeenCalled();
		expect(mocks.dbDeleteReturning).not.toHaveBeenCalled();
		expect(mocks.cancelScheduleJobsByOwner).not.toHaveBeenCalled();
		expect(mocks.deleteDeploymentFreezesForScope).not.toHaveBeenCalled();
		expect(mocks.cleanQueuesByApplication).not.toHaveBeenCalled();
		expect(mocks.audit).not.toHaveBeenCalled();
		expect(order).toEqual([
			"removeServiceStrict:preview-web-1",
			"removeTraefikConfigStrict:preview-web-1",
			"removeServiceStrict:preview-web-2",
		]);
	});

	it("aborts with PRECONDITION_FAILED without mutating DB when the main application fails after previews", async () => {
		mocks.findPreviewDeploymentsByApplicationId.mockResolvedValue(previews);
		mocks.removeTraefikConfigStrict.mockImplementation(
			async (appName: string) => {
				order.push(`removeTraefikConfigStrict:${appName}`);
				if (appName === "web-abc123") {
					throw new Error("Command timed out after 20000 ms");
				}
			},
		);

		await expect(
			applicationRouter
				.createCaller(createContext())
				.delete({ applicationId: "app-1" }),
		).rejects.toMatchObject({
			code: "PRECONDITION_FAILED",
			message: expect.stringContaining("Command timed out"),
		});

		expect(mocks.dbTransaction).not.toHaveBeenCalled();
		expect(mocks.dbDeleteReturning).not.toHaveBeenCalled();
		expect(mocks.cancelScheduleJobsByOwner).not.toHaveBeenCalled();
		expect(mocks.deleteDeploymentFreezesForScope).not.toHaveBeenCalled();
		expect(mocks.cleanQueuesByApplication).not.toHaveBeenCalled();
		expect(mocks.audit).not.toHaveBeenCalled();
	});

	it("runs strict server removal before DB mutations, repeats service and route removal, and logs cleanup errors", async () => {
		expect(DIRECTORY_CLEANUP_TIMEOUT_MS).toBe(5 * 60_000);
		mocks.findPreviewDeploymentsByApplicationId.mockResolvedValue([
			previews[0],
		]);
		const consoleError = vi
			.spyOn(console, "error")
			.mockImplementation(() => {});
		mocks.removeMonitoringDirectory.mockRejectedValueOnce(
			new Error("monitoring cleanup timeout"),
		);

		try {
			await applicationRouter
				.createCaller(createContext())
				.delete({ applicationId: "app-1" });
		} finally {
			consoleError.mockRestore();
		}

		expect(mocks.dbTransaction).not.toHaveBeenCalled();
		expect(mocks.removeServiceStrict).toHaveBeenCalledWith(
			"preview-web-1",
			"server-1",
			{ timeoutMs: SERVER_ACTION_TIMEOUT_MS },
		);
		expect(mocks.removeServiceStrict).toHaveBeenCalledWith(
			"web-abc123",
			"server-1",
			{ timeoutMs: SERVER_ACTION_TIMEOUT_MS },
		);
		expect(mocks.removePathMiddlewares).toHaveBeenCalledWith(
			expect.objectContaining({ appName: "preview-web-1" }),
			101,
		);
		expect(mocks.removeForwardAuthMiddleware).toHaveBeenCalledWith(
			expect.objectContaining({ appName: "preview-web-1" }),
			101,
		);
		expect(mocks.removeDirectoryCode).toHaveBeenCalledWith(
			"web-abc123",
			"server-1",
		);
		expect(mocks.removeMonitoringDirectory).toHaveBeenCalledWith(
			"web-abc123",
			"server-1",
		);

		const strictEnd = order.indexOf("removeTraefikConfigStrict:web-abc123");
		const cancelIdx = order.indexOf("cancelSchedules");
		const deleteIdx = order.indexOf("db.delete");
		const queueIdx = order.indexOf("cleanQueuesByApplication");
		const secondRemoveIdx = order.lastIndexOf("removeServiceStrict:web-abc123");
		const secondTraefikIdx = order.lastIndexOf(
			"removeTraefikConfigStrict:web-abc123",
		);
		const auditIdx = order.indexOf("audit");

		expect(strictEnd).toBeGreaterThan(-1);
		expect(cancelIdx).toBeGreaterThan(strictEnd);
		expect(deleteIdx).toBeGreaterThan(cancelIdx);
		expect(queueIdx).toBeGreaterThan(deleteIdx);
		expect(secondRemoveIdx).toBeGreaterThan(queueIdx);
		expect(secondTraefikIdx).toBeGreaterThan(queueIdx);
		expect(auditIdx).toBeGreaterThan(secondTraefikIdx);
		expect(
			mocks.removeTraefikConfigStrict.mock.calls.filter(
				([appName]) => appName === "web-abc123",
			),
		).toHaveLength(2);
		expect(
			mocks.withTraefikConfigLock.mock.calls.filter(
				([appName]) => appName === "web-abc123",
			),
		).toHaveLength(2);
		expect(
			mocks.removeTraefikConfigStrict.mock.calls.filter(
				([appName]) => appName === "preview-web-1",
			),
		).toHaveLength(2);
		expect(
			mocks.withTraefikConfigLock.mock.calls.filter(
				([appName]) => appName === "preview-web-1",
			),
		).toHaveLength(2);
		expect(mocks.audit).toHaveBeenCalledWith(
			expect.anything(),
			expect.objectContaining({
				action: "delete",
				resourceId: "app-1",
				resourceName: "web-abc123",
			}),
		);
		expect(mocks.audit.mock.calls[0]?.[1]).not.toHaveProperty("metadata");
	});

	it("keeps at most 6 remote cleanup commands in flight with 5 previews", async () => {
		const fivePreviews = Array.from({ length: 5 }, (_, index) => ({
			previewDeploymentId: `pd-${index + 1}`,
			applicationId: "app-1",
			appName: `preview-web-${index + 1}`,
			domain: { uniqueConfigKey: 200 + index },
		}));
		mocks.findPreviewDeploymentsByApplicationId.mockResolvedValue(fivePreviews);

		let inFlight = 0;
		let maxInFlight = 0;
		const track = async () => {
			inFlight += 1;
			maxInFlight = Math.max(maxInFlight, inFlight);
			await new Promise((resolve) => setTimeout(resolve, 10));
			inFlight -= 1;
		};

		mocks.removeServiceStrict.mockImplementation(track);
		mocks.removeTraefikConfigStrict.mockImplementation(track);
		mocks.removeDeploymentsByPreviewDeploymentId.mockImplementation(track);
		mocks.removeDirectoryCode.mockImplementation(track);
		mocks.removePathMiddlewares.mockImplementation(track);
		mocks.removeForwardAuthMiddleware.mockImplementation(track);
		mocks.deleteAllMiddlewares.mockImplementation(track);
		mocks.removeDeployments.mockImplementation(track);
		mocks.removeMonitoringDirectory.mockImplementation(track);

		await applicationRouter
			.createCaller(createContext())
			.delete({ applicationId: "app-1" });

		expect(maxInFlight).toBeLessThanOrEqual(6);
		expect(mocks.removeDeploymentsByPreviewDeploymentId).toHaveBeenCalledTimes(
			10,
		);
		expect(mocks.removeDirectoryCode).toHaveBeenCalledTimes(11);
		expect(mocks.removePathMiddlewares).toHaveBeenCalledTimes(5);
		expect(mocks.removeForwardAuthMiddleware).toHaveBeenCalledTimes(5);
		expect(
			mocks.removeTraefikConfigStrict.mock.calls.filter(
				([appName]) => appName === "web-abc123",
			),
		).toHaveLength(2);
		for (const preview of fivePreviews) {
			expect(
				mocks.removeTraefikConfigStrict.mock.calls.filter(
					([appName]) => appName === preview.appName,
				),
			).toHaveLength(2);
		}
	});

	it.each([
		{ label: "remote server", serverId: "server-1" },
		{ label: "local panel server", serverId: null },
	])(
		"skips every server and filesystem step with panelOnly: true ($label)",
		async ({ serverId }) => {
			mocks.findApplicationById.mockResolvedValue(
				baseApplication({ serverId }),
			);
			mocks.findPreviewDeploymentsByApplicationId.mockResolvedValue(previews);

			await applicationRouter
				.createCaller(createContext())
				.delete({ applicationId: "app-1", panelOnly: true });

			expect(mocks.removeServiceStrict).not.toHaveBeenCalled();
			expect(mocks.withTraefikConfigLock).not.toHaveBeenCalled();
			expect(mocks.removeTraefikConfigStrict).not.toHaveBeenCalled();
			expect(mocks.deleteAllMiddlewares).not.toHaveBeenCalled();
			expect(mocks.removeDeployments).not.toHaveBeenCalled();
			expect(
				mocks.removeDeploymentsByPreviewDeploymentId,
			).not.toHaveBeenCalled();
			expect(mocks.removeDirectoryCode).not.toHaveBeenCalled();
			expect(mocks.removeMonitoringDirectory).not.toHaveBeenCalled();
			expect(mocks.removePathMiddlewares).not.toHaveBeenCalled();
			expect(mocks.removeForwardAuthMiddleware).not.toHaveBeenCalled();

			expect(mocks.cancelScheduleJobsByOwner).toHaveBeenCalledWith({
				applicationId: "app-1",
			});
			expect(mocks.deleteDeploymentFreezesForScope).toHaveBeenCalledWith(
				"application",
				"app-1",
			);
			expect(mocks.dbDeleteReturning).toHaveBeenCalledTimes(1);
			expect(mocks.cleanQueuesByApplication).toHaveBeenCalledWith("app-1");
			expect(mocks.audit).toHaveBeenCalledWith(
				expect.anything(),
				expect.objectContaining({
					action: "delete",
					resourceId: "app-1",
					resourceName: "web-abc123",
					metadata: { panelOnly: true },
				}),
			);
		},
	);
});

describe("compose.delete", () => {
	it("aborts with PRECONDITION_FAILED without mutating DB when stopComposeStrict fails", async () => {
		mocks.stopComposeStrict.mockRejectedValueOnce(
			new Error("SSH connection error: EHOSTUNREACH"),
		);

		await expect(
			composeRouter.createCaller(createContext()).delete({
				composeId: "compose-1",
				deleteVolumes: false,
			}),
		).rejects.toMatchObject({
			code: "PRECONDITION_FAILED",
			message: expect.stringContaining("EHOSTUNREACH"),
		});

		expect(mocks.cancelScheduleJobsByOwner).not.toHaveBeenCalled();
		expect(mocks.deleteDeploymentFreezesForScope).not.toHaveBeenCalled();
		expect(mocks.dbDeleteReturning).not.toHaveBeenCalled();
		expect(mocks.cleanQueuesByCompose).not.toHaveBeenCalled();
		expect(mocks.removeDeploymentsByComposeId).not.toHaveBeenCalled();
		expect(mocks.removeComposeDirectory).not.toHaveBeenCalled();
		expect(mocks.audit).not.toHaveBeenCalled();
	});

	it("passes compose serverId to removeComposeDirectory after DB delete", async () => {
		await composeRouter.createCaller(createContext()).delete({
			composeId: "compose-1",
			deleteVolumes: true,
		});

		expect(mocks.stopComposeStrict).toHaveBeenCalledTimes(2);
		expect(mocks.stopComposeStrict).toHaveBeenCalledWith(
			expect.objectContaining({ composeId: "compose-1" }),
			true,
		);
		expect(mocks.removeComposeDirectory).toHaveBeenCalledWith(
			"stack-abc123",
			"server-1",
		);
		expect(mocks.removeDeploymentsByComposeId).toHaveBeenCalledTimes(1);
		expect(order.indexOf("stopComposeStrict")).toBeLessThan(
			order.indexOf("cancelSchedules"),
		);
		expect(order.indexOf("cleanQueuesByCompose")).toBeLessThan(
			order.lastIndexOf("stopComposeStrict"),
		);
		expect(mocks.audit.mock.calls[0]?.[1]).not.toHaveProperty("metadata");
	});

	it.each([
		{ label: "remote server", serverId: "server-1" },
		{ label: "local panel server", serverId: null },
	])(
		"skips stopComposeStrict, logs, and directory cleanup with panelOnly: true ($label)",
		async ({ serverId }) => {
			mocks.findComposeById.mockResolvedValue(baseCompose({ serverId }));

			await composeRouter.createCaller(createContext()).delete({
				composeId: "compose-1",
				deleteVolumes: true,
				panelOnly: true,
			});

			expect(mocks.stopComposeStrict).not.toHaveBeenCalled();
			expect(mocks.removeDeploymentsByComposeId).not.toHaveBeenCalled();
			expect(mocks.removeComposeDirectory).not.toHaveBeenCalled();

			expect(mocks.cancelScheduleJobsByOwner).toHaveBeenCalledWith({
				composeId: "compose-1",
			});
			expect(mocks.deleteDeploymentFreezesForScope).toHaveBeenCalledWith(
				"compose",
				"compose-1",
			);
			expect(mocks.dbDeleteReturning).toHaveBeenCalledTimes(1);
			expect(mocks.cleanQueuesByCompose).toHaveBeenCalledWith("compose-1");
			expect(mocks.audit).toHaveBeenCalledWith(
				expect.anything(),
				expect.objectContaining({
					action: "delete",
					resourceId: "compose-1",
					resourceName: "stack-abc123",
					metadata: { panelOnly: true },
				}),
			);
		},
	);
});

describe("database routers remove", () => {
	const dbRouters = [
		{
			name: "postgres",
			idKey: "postgresId",
			idValue: "pg-1",
			appName: "pg-abc",
			hasBackups: true,
			findMock: () => mocks.findPostgresById,
			removeMock: () => mocks.removePostgresById,
			call: (input: Record<string, unknown>) =>
				postgresRouter.createCaller(createContext()).remove(input as never),
		},
		{
			name: "mysql",
			idKey: "mysqlId",
			idValue: "my-1",
			appName: "my-abc",
			hasBackups: true,
			findMock: () => mocks.findMySqlById,
			removeMock: () => mocks.removeMySqlById,
			call: (input: Record<string, unknown>) =>
				mysqlRouter.createCaller(createContext()).remove(input as never),
		},
		{
			name: "mariadb",
			idKey: "mariadbId",
			idValue: "maria-1",
			appName: "maria-abc",
			hasBackups: true,
			findMock: () => mocks.findMariadbById,
			removeMock: () => mocks.removeMariadbById,
			call: (input: Record<string, unknown>) =>
				mariadbRouter.createCaller(createContext()).remove(input as never),
		},
		{
			name: "mongo",
			idKey: "mongoId",
			idValue: "mongo-1",
			appName: "mongo-abc",
			hasBackups: true,
			findMock: () => mocks.findMongoById,
			removeMock: () => mocks.removeMongoById,
			call: (input: Record<string, unknown>) =>
				mongoRouter.createCaller(createContext()).remove(input as never),
		},
		{
			name: "redis",
			idKey: "redisId",
			idValue: "redis-1",
			appName: "redis-abc",
			hasBackups: false,
			findMock: () => mocks.findRedisById,
			removeMock: () => mocks.removeRedisById,
			call: (input: Record<string, unknown>) =>
				redisRouter.createCaller(createContext()).remove(input as never),
		},
		{
			name: "libsql",
			idKey: "libsqlId",
			idValue: "libsql-1",
			appName: "libsql-abc",
			hasBackups: true,
			findMock: () => mocks.findLibsqlById,
			removeMock: () => mocks.removeLibsqlById,
			call: (input: Record<string, unknown>) =>
				libsqlRouter.createCaller(createContext()).remove(input as never),
		},
	] as const;

	const makeDbService = (
		entry: (typeof dbRouters)[number],
		serverId: string | null = "server-1",
	) => ({
		[entry.idKey]: entry.idValue,
		appName: entry.appName,
		serverId,
		environment: {
			environmentId: "env-1",
			env: "",
			project: { projectId: "proj-1", organizationId: "org-1", env: "" },
		},
	});

	it.each(dbRouters)(
		"$name refuses with PRECONDITION_FAILED and touches nothing when server is unreachable",
		async (entry) => {
			entry.findMock().mockResolvedValue(makeDbService(entry));
			mocks.removeServiceStrict.mockRejectedValueOnce(
				new Error("Docker daemon unreachable"),
			);

			await expect(
				entry.call({ [entry.idKey]: entry.idValue }),
			).rejects.toMatchObject({
				code: "PRECONDITION_FAILED",
				message: expect.stringContaining("Docker daemon unreachable"),
			});

			expect(mocks.findBackupsByDbId).not.toHaveBeenCalled();
			expect(mocks.cancelJobs).not.toHaveBeenCalled();
			expect(entry.removeMock()).not.toHaveBeenCalled();
			expect(mocks.audit).not.toHaveBeenCalled();
		},
	);

	it.each(dbRouters)(
		"$name propagates DB delete errors instead of swallowing them",
		async (entry) => {
			entry.findMock().mockResolvedValue(makeDbService(entry));
			entry.removeMock().mockRejectedValueOnce(new Error("DB connection lost"));

			await expect(
				entry.call({ [entry.idKey]: entry.idValue }),
			).rejects.toThrow("DB connection lost");

			expect(mocks.audit).not.toHaveBeenCalled();
		},
	);

	it.each(dbRouters)(
		"$name runs removeServiceStrict -> cancelJobs -> removeRecord -> audit in order",
		async (entry) => {
			entry.findMock().mockResolvedValue(makeDbService(entry));
			entry.removeMock().mockImplementation(async () => {
				order.push(`removeRecord:${entry.name}`);
			});

			await entry.call({ [entry.idKey]: entry.idValue });

			expect(mocks.removeServiceStrict).toHaveBeenCalledWith(
				entry.appName,
				"server-1",
				{ timeoutMs: SERVER_ACTION_TIMEOUT_MS },
			);
			const expectedOrder = entry.hasBackups
				? [
						`removeServiceStrict:${entry.appName}`,
						"cancelJobs",
						"cancelSchedules",
						`removeRecord:${entry.name}`,
						"audit",
					]
				: [
						`removeServiceStrict:${entry.appName}`,
						"cancelSchedules",
						`removeRecord:${entry.name}`,
						"audit",
					];
			expect(order).toEqual(expectedOrder);
			expect(mocks.audit.mock.calls[0]?.[1]).not.toHaveProperty("metadata");
		},
	);

	it.each(dbRouters)(
		"$name skips removeServiceStrict with panelOnly: true and records audit metadata",
		async (entry) => {
			entry.findMock().mockResolvedValue(makeDbService(entry, null));
			entry.removeMock().mockResolvedValue(undefined);

			await entry.call({ [entry.idKey]: entry.idValue, panelOnly: true });

			expect(mocks.removeServiceStrict).not.toHaveBeenCalled();
			if (entry.hasBackups) {
				expect(mocks.findBackupsByDbId).toHaveBeenCalledWith(
					entry.idValue,
					entry.name,
				);
				expect(mocks.cancelJobs).toHaveBeenCalledTimes(1);
			}
			expect(entry.removeMock()).toHaveBeenCalledWith(entry.idValue);
			expect(mocks.audit).toHaveBeenCalledWith(
				expect.anything(),
				expect.objectContaining({
					action: "delete",
					resourceId: entry.idValue,
					resourceName: entry.appName,
					metadata: { panelOnly: true },
				}),
			);
		},
	);
});

describe("panelOnly: true authorization and organization boundary", () => {
	const makePostgresService = (organizationId: string) => ({
		postgresId: "pg-1",
		appName: "pg-abc",
		serverId: "server-1",
		environment: {
			environmentId: "env-1",
			env: "",
			project: { projectId: "proj-1", organizationId, env: "" },
		},
	});

	const assertZeroWrites = () => {
		expect(mocks.removeServiceStrict).not.toHaveBeenCalled();
		expect(mocks.stopComposeStrict).not.toHaveBeenCalled();
		expect(mocks.removeTraefikConfigStrict).not.toHaveBeenCalled();
		expect(mocks.cancelScheduleJobsByOwner).not.toHaveBeenCalled();
		expect(mocks.findBackupsByDbId).not.toHaveBeenCalled();
		expect(mocks.cancelJobs).not.toHaveBeenCalled();
		expect(mocks.deleteDeploymentFreezesForScope).not.toHaveBeenCalled();
		expect(mocks.dbDeleteReturning).not.toHaveBeenCalled();
		expect(mocks.removePostgresById).not.toHaveBeenCalled();
		expect(mocks.cleanQueuesByApplication).not.toHaveBeenCalled();
		expect(mocks.cleanQueuesByCompose).not.toHaveBeenCalled();
		expect(mocks.audit).not.toHaveBeenCalled();
	};

	it("rejects application, compose, and postgres panelOnly deletes without delete permission and performs no writes", async () => {
		mocks.checkServiceAccess.mockRejectedValue(
			new TRPCError({
				code: "FORBIDDEN",
				message: "Missing service delete permission",
			}),
		);
		mocks.findPostgresById.mockResolvedValue(makePostgresService("org-1"));

		await expect(
			applicationRouter
				.createCaller(createContext())
				.delete({ applicationId: "app-1", panelOnly: true }),
		).rejects.toMatchObject({ code: "FORBIDDEN" });

		await expect(
			composeRouter.createCaller(createContext()).delete({
				composeId: "compose-1",
				deleteVolumes: false,
				panelOnly: true,
			}),
		).rejects.toMatchObject({ code: "FORBIDDEN" });

		await expect(
			postgresRouter
				.createCaller(createContext())
				.remove({ postgresId: "pg-1", panelOnly: true }),
		).rejects.toMatchObject({ code: "FORBIDDEN" });

		assertZeroWrites();
	});

	it("rejects application, compose, and postgres panelOnly deletes for a foreign organization and performs no writes", async () => {
		mocks.findApplicationById.mockResolvedValue(
			baseApplication({
				environment: {
					environmentId: "env-2",
					env: "",
					project: {
						projectId: "proj-2",
						organizationId: "org-other",
						env: "",
					},
				},
			}),
		);
		mocks.findComposeById.mockResolvedValue(
			baseCompose({
				environment: {
					environmentId: "env-2",
					env: "",
					project: {
						projectId: "proj-2",
						organizationId: "org-other",
						env: "",
					},
				},
			}),
		);
		mocks.findPostgresById.mockResolvedValue(makePostgresService("org-other"));

		await expect(
			applicationRouter
				.createCaller(createContext())
				.delete({ applicationId: "app-1", panelOnly: true }),
		).rejects.toMatchObject({ code: "UNAUTHORIZED" });

		await expect(
			composeRouter.createCaller(createContext()).delete({
				composeId: "compose-1",
				deleteVolumes: false,
				panelOnly: true,
			}),
		).rejects.toMatchObject({ code: "UNAUTHORIZED" });

		await expect(
			postgresRouter
				.createCaller(createContext())
				.remove({ postgresId: "pg-1", panelOnly: true }),
		).rejects.toMatchObject({ code: "UNAUTHORIZED" });

		assertZeroWrites();
	});

	it("preserves PRECONDITION_FAILED from application.reload and keeps INTERNAL_SERVER_ERROR for other errors", async () => {
		const { reloadApplication } = await import("@dokploy/server");
		const { checkServicePermissionAndAccess } = await import(
			"@dokploy/server/services/permission"
		);
		vi.mocked(checkServicePermissionAndAccess).mockResolvedValue(undefined);
		mocks.findApplicationById.mockResolvedValue(baseApplication());

		vi.mocked(reloadApplication).mockRejectedValueOnce(
			new TRPCError({
				code: "PRECONDITION_FAILED",
				message: "Registry password could not be decrypted.",
			}),
		);
		await expect(
			applicationRouter
				.createCaller(createContext())
				.reload({ applicationId: "app-1", appName: "web-abc123" }),
		).rejects.toMatchObject({
			code: "PRECONDITION_FAILED",
			message: "Registry password could not be decrypted.",
		});

		vi.mocked(reloadApplication).mockRejectedValueOnce(new Error("boom"));
		await expect(
			applicationRouter
				.createCaller(createContext())
				.reload({ applicationId: "app-1", appName: "web-abc123" }),
		).rejects.toMatchObject({
			code: "INTERNAL_SERVER_ERROR",
			message: "Error reloading application: boom",
		});
	});

	it("kills running build before removing application and survives a failed kill", async () => {
		mocks.findApplicationById.mockResolvedValue(baseApplication());
		mocks.findPreviewDeploymentsByApplicationId.mockResolvedValue([]);
		mocks.killDockerBuild.mockImplementationOnce(async () => {
			order.push("killDockerBuild:application");
			throw new Error("ssh timeout");
		});
		mocks.cancelVolumeBackupJobsByOwner.mockImplementationOnce(async () => {
			order.push("cancelVolumeBackups");
		});
		const log = vi.spyOn(console, "error").mockImplementation(() => {});

		await applicationRouter
			.createCaller(createContext())
			.delete({ applicationId: "app-1", panelOnly: false });

		expect(mocks.killDockerBuild).toHaveBeenCalledWith(
			"application",
			"build-server-1",
			"web-abc123",
			{ timeoutMs: SERVER_ACTION_TIMEOUT_MS },
		);
		expect(mocks.cancelVolumeBackupJobsByOwner).toHaveBeenCalledWith({
			applicationId: "app-1",
		});
		expect(order.indexOf("killDockerBuild:application")).toBeLessThan(
			order.indexOf("removeServiceStrict:web-abc123"),
		);
		expect(order.indexOf("cancelVolumeBackups")).toBeLessThan(
			order.indexOf("db.delete"),
		);
		expect(log).toHaveBeenCalled();
		log.mockRestore();
	});

	it("bounds killDockerBuild with SERVER_ACTION_TIMEOUT_MS and still returns PRECONDITION_FAILED on a silent server", async () => {
		mocks.findApplicationById.mockResolvedValue(baseApplication());
		mocks.findPreviewDeploymentsByApplicationId.mockResolvedValue([]);
		mocks.killDockerBuild.mockImplementationOnce(
			async (
				_type: string,
				_serverId: string | null,
				_appName: string,
				options?: { timeoutMs?: number },
			) => {
				expect(options).toEqual({ timeoutMs: SERVER_ACTION_TIMEOUT_MS });
				order.push("killDockerBuild:timed-out");
			},
		);
		mocks.removeServiceStrict.mockRejectedValueOnce(
			new Error("Remote command timed out"),
		);

		await expect(
			applicationRouter
				.createCaller(createContext())
				.delete({ applicationId: "app-1", panelOnly: false }),
		).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
		expect(order[0]).toBe("killDockerBuild:timed-out");
	});

	it("skips killing build on panelOnly delete but still cancels volume backups and compose backups", async () => {
		mocks.findApplicationById.mockResolvedValue(baseApplication());
		mocks.findPreviewDeploymentsByApplicationId.mockResolvedValue([]);
		await applicationRouter
			.createCaller(createContext())
			.delete({ applicationId: "app-1", panelOnly: true });
		expect(mocks.killDockerBuild).not.toHaveBeenCalled();
		expect(mocks.cancelVolumeBackupJobsByOwner).toHaveBeenCalledWith({
			applicationId: "app-1",
		});

		vi.clearAllMocks();
		order.length = 0;
		mocks.findComposeById.mockResolvedValue(baseCompose());
		mocks.findBackupsByComposeId.mockResolvedValue([
			{ backupId: "cb-1", enabled: true, schedule: "0 1 * * *" },
		]);
		mocks.cancelVolumeBackupJobsByOwner.mockImplementationOnce(async () => {
			order.push("cancelVolumeBackups");
		});
		mocks.cancelJobs.mockImplementationOnce(async () => {
			order.push("cancelComposeBackups");
		});

		await composeRouter.createCaller(createContext()).delete({
			composeId: "compose-1",
			deleteVolumes: false,
			panelOnly: true,
		});

		expect(mocks.killDockerBuild).not.toHaveBeenCalled();
		expect(mocks.cancelVolumeBackupJobsByOwner).toHaveBeenCalledWith({
			composeId: "compose-1",
		});
		expect(mocks.findBackupsByComposeId).toHaveBeenCalledWith("compose-1");
		expect(mocks.cancelJobs).toHaveBeenCalledWith([
			{ backupId: "cb-1", enabled: true, schedule: "0 1 * * *" },
		]);
		expect(order.indexOf("cancelVolumeBackups")).toBeLessThan(
			order.indexOf("db.delete"),
		);
		expect(order.indexOf("cancelComposeBackups")).toBeLessThan(
			order.indexOf("db.delete"),
		);
	});

	it("kills running build before stopping compose and survives a failed kill", async () => {
		mocks.findComposeById.mockResolvedValue(baseCompose());
		mocks.findBackupsByComposeId.mockResolvedValue([]);
		mocks.killDockerBuild.mockImplementationOnce(async () => {
			order.push("killDockerBuild:compose");
			throw new Error("pkill failed");
		});
		mocks.stopComposeStrict.mockImplementationOnce(async () => {
			order.push("stopComposeStrict");
		});
		const log = vi.spyOn(console, "error").mockImplementation(() => {});

		await composeRouter.createCaller(createContext()).delete({
			composeId: "compose-1",
			deleteVolumes: false,
			panelOnly: false,
		});

		expect(mocks.killDockerBuild).toHaveBeenCalledWith(
			"compose",
			"server-1",
			"stack-abc123",
			{ timeoutMs: SERVER_ACTION_TIMEOUT_MS },
		);
		expect(order.indexOf("killDockerBuild:compose")).toBeLessThan(
			order.indexOf("stopComposeStrict"),
		);
		expect(log).toHaveBeenCalled();
		log.mockRestore();
	});
});
