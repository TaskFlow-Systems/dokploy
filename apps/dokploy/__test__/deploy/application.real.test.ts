import { execSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { ApplicationNested, Domain } from "@dokploy/server";
import { paths } from "@dokploy/server/constants";
import { execAsync } from "@dokploy/server/utils/process/execAsync";
import { format } from "date-fns";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { parse } from "yaml";

const REAL_TEST_TIMEOUT = 180000; // 3 minutes

// Runners on one host share Docker, so app names carry the checkout they came
// from. The PR workflow derives the same id from the path to remove leftovers
// of a cancelled run without touching another runner's tests.
const CHECKOUT_ID = createHash("sha256")
	.update(process.cwd())
	.digest("hex")
	.slice(0, 8);

const uniqueAppName = (kind: string) =>
	`real-${kind}-${CHECKOUT_ID}-${Date.now()}`;

// nixpacks keys its build cache on the source path, so a fresh app name per run
// rebuilds from scratch (~50 s). A name fixed per checkout keeps the cache warm
// on persistent runners.
const NIXPACKS_APP_NAME = `real-nixpacks-${CHECKOUT_ID}`;

// Tests that exercise cloning rather than a builder use the small Dockerfile app.
const DOCKERFILE_BUILD = {
	buildType: "dockerfile",
	customGitBuildPath: "/deno",
	dockerfile: "Dockerfile",
} as const;

// Mock ONLY database and notifications
vi.mock("@dokploy/server/db", () => {
	const createChainableMock = (): any => {
		const chain: any = {
			set: vi.fn(() => chain),
			where: vi.fn(() => chain),
			returning: vi.fn().mockResolvedValue([{}]),
			from: vi.fn(() => chain),
			innerJoin: vi.fn(() => chain),
			// biome-ignore lint/suspicious/noThenProperty: Drizzle query mocks intentionally emulate thenable chains.
			then: (resolve: (v: any) => void) => {
				resolve([]);
			},
		};
		return chain;
	};

	return {
		db: {
			select: vi.fn(() => createChainableMock()),
			insert: vi.fn(),
			update: vi.fn(() => createChainableMock()),
			delete: vi.fn(),
			query: {
				applications: {
					findFirst: vi.fn(),
				},
				patch: {
					findMany: vi.fn().mockResolvedValue([]),
				},
				member: {
					findMany: vi.fn().mockResolvedValue([]),
				},
				webServerSettings: {
					findFirst: vi.fn().mockResolvedValue({ buildTimeoutMinutes: 60 }),
				},
			},
		},
	};
});

vi.mock("@dokploy/server/services/application", async () => {
	const actual = await vi.importActual<
		typeof import("@dokploy/server/services/application")
	>("@dokploy/server/services/application");
	return {
		...actual,
		findApplicationById: vi.fn(),
		updateApplicationStatus: vi.fn(),
	};
});

vi.mock("@dokploy/server/services/admin", () => ({
	getDokployUrl: vi.fn().mockResolvedValue("http://localhost:3000"),
}));

vi.mock("@dokploy/server/services/deployment", () => ({
	appendDeploymentLog: vi.fn(),
	createDeployment: vi.fn(),
	updateDeploymentStatus: vi.fn(),
	updateDeployment: vi.fn(),
}));

vi.mock("@dokploy/server/utils/notifications/build-success", () => ({
	sendBuildSuccessNotifications: vi.fn(),
}));

vi.mock("@dokploy/server/utils/notifications/build-error", () => ({
	sendBuildErrorNotifications: vi.fn(),
}));

vi.mock("@dokploy/server/services/rollbacks", () => ({
	createRollback: vi.fn(),
}));

// NOT mocked (executed for real):
// - execAsync
// - cloneGitRepository
// - getBuildCommand
// - mechanizeDockerContainer (requires Docker Swarm)

import { db } from "@dokploy/server/db";
import * as adminService from "@dokploy/server/services/admin";
import * as applicationService from "@dokploy/server/services/application";
import { deployApplication } from "@dokploy/server/services/application";
import * as deploymentService from "@dokploy/server/services/deployment";

const createMockApplication = (
	overrides: Partial<ApplicationNested> & { domains?: Domain[] } = {},
): ApplicationNested =>
	({
		applicationId: "test-app-id",
		name: "Real Test App",
		appName: uniqueAppName("test"),
		sourceType: "git" as const,
		customGitUrl: "https://github.com/Dokploy/examples.git",
		customGitBranch: "main",
		customGitSSHKeyId: null,
		customGitBuildPath: "/astro",
		buildType: "nixpacks" as const,
		env: "NODE_ENV=production",
		serverId: null,
		rollbackActive: false,
		enableSubmodules: false,
		environmentId: "env-id",
		environment: {
			projectId: "project-id",
			env: "",
			name: "production",
			project: {
				name: "Test Project",
				organizationId: "org-id",
				env: "",
			},
		},
		domains: [],
		mounts: [],
		security: [],
		redirects: [],
		ports: [],
		registry: null,
		...overrides,
	}) as ApplicationNested;

const createMockDeployment = async (appName: string) => {
	const { LOGS_PATH } = paths(false); // false = local, no remote server
	const formattedDateTime = format(new Date(), "yyyy-MM-dd:HH:mm:ss");
	const fileName = `${appName}-${formattedDateTime}.log`;
	const logFilePath = path.join(LOGS_PATH, appName, fileName);

	// Actually create the log directory
	await execAsync(`mkdir -p ${path.dirname(logFilePath)}`);
	await execAsync(`echo "Initializing deployment" > ${logFilePath}`);

	return {
		deploymentId: "deployment-id",
		logPath: logFilePath,
	};
};

async function cleanupDocker(appName: string) {
	try {
		await execAsync(`docker service rm ${appName} 2>/dev/null || true`);
		await execAsync(`docker stop ${appName} 2>/dev/null || true`);
		await execAsync(`docker rm ${appName} 2>/dev/null || true`);
		await execAsync(`docker rmi ${appName} 2>/dev/null || true`);
	} catch (error) {
		console.log("Docker cleanup completed");
	}
}

async function cleanupFiles(appName: string) {
	try {
		const { LOGS_PATH, APPLICATIONS_PATH, DYNAMIC_TRAEFIK_PATH } = paths(false);

		// Clean cloned code directories
		const appPath = path.join(APPLICATIONS_PATH, appName);
		await execAsync(`rm -rf ${appPath} 2>/dev/null || true`);

		// Clean logs for appName - removes entire folder
		const logPath = path.join(LOGS_PATH, appName);
		await execAsync(`rm -rf ${logPath} 2>/dev/null || true`);

		// Clean generated Traefik route config for appName
		const traefikPath = path.join(DYNAMIC_TRAEFIK_PATH, `${appName}.yml`);
		await execAsync(`rm -f ${traefikPath} 2>/dev/null || true`);

		console.log(`✅ Cleaned up files and logs for ${appName}`);
	} catch (error) {
		console.error(`⚠️ Error during cleanup for ${appName}:`, error);
	}
}

const printDeploymentLog = (logPath: string | undefined) => {
	if (!logPath || !existsSync(logPath)) {
		console.log("📄 The failed test left no deployment log");
		return;
	}
	const lines = readFileSync(logPath, "utf8").trimEnd().split("\n");
	console.log(
		`📄 Last lines of the deployment log (${lines.length} in total):\n${lines.slice(-80).join("\n")}`,
	);
};

// A deploy ends in a swarm service, so a running daemon alone is not enough.
const hasSwarm = () => {
	try {
		return (
			execSync("docker info --format '{{.Swarm.LocalNodeState}}'", {
				encoding: "utf8",
				stdio: ["ignore", "pipe", "ignore"],
			}).trim() === "active"
		);
	} catch {
		return false;
	}
};

// CI never skips: a runner that lost Docker has to fail, not go quiet.
// These tests clone from GitHub and resolve base images at a registry, so one
// failed attempt is retried: it may be the network, and its build log is
// printed either way.
describe.skipIf(!process.env.CI && !hasSwarm())(
	"deployApplication - REAL Execution Tests",
	{ timeout: REAL_TEST_TIMEOUT, retry: 1 },
	() => {
		let currentAppName: string;
		let currentDeployment: any;
		const allTestAppNames: string[] = [];

		beforeEach(async () => {
			vi.clearAllMocks();
			currentAppName = uniqueAppName("test");
			currentDeployment = await createMockDeployment(currentAppName);
			allTestAppNames.push(currentAppName);

			const mockApp = createMockApplication({ appName: currentAppName });

			vi.mocked(db.query.applications.findFirst).mockResolvedValue(
				mockApp as any,
			);
			vi.mocked(applicationService.findApplicationById).mockResolvedValue(
				mockApp as any,
			);
			vi.mocked(adminService.getDokployUrl).mockResolvedValue(
				"http://localhost:3000",
			);
			vi.mocked(deploymentService.createDeployment).mockResolvedValue(
				currentDeployment as any,
			);
			vi.mocked(deploymentService.updateDeploymentStatus).mockResolvedValue(
				undefined as any,
			);
			vi.mocked(applicationService.updateApplicationStatus).mockResolvedValue(
				{} as any,
			);
			vi.mocked(deploymentService.updateDeployment).mockResolvedValue(
				{} as any,
			);
		});

		afterEach(async ({ task }) => {
			// The cleanup below removes the build log, the only place where a
			// failed clone or build says why.
			if (task.result?.state === "fail") {
				printDeploymentLog(currentDeployment?.logPath);
			}

			// ALWAYS cleanup, even if test failed or passed
			console.log(`\n🧹 Cleaning up test: ${currentAppName}`);

			// Clean current appName
			try {
				await cleanupDocker(currentAppName);
				await cleanupFiles(currentAppName);
			} catch (error) {
				console.error("⚠️ Error cleaning current app:", error);
			}

			// Clean ALL test folders just in case
			try {
				const { LOGS_PATH, APPLICATIONS_PATH } = paths(false);
				await execAsync(`rm -rf ${LOGS_PATH}/real-* 2>/dev/null || true`);
				await execAsync(
					`rm -rf ${APPLICATIONS_PATH}/real-* 2>/dev/null || true`,
				);
				console.log("✅ Cleaned up all test artifacts");
			} catch (error) {
				console.error("⚠️ Error cleaning all artifacts:", error);
			}

			console.log("✅ Cleanup completed\n");
		});

		it(
			"should REALLY clone git repo and build with nixpacks",
			async () => {
				const nixpacksApp = createMockApplication({
					appName: NIXPACKS_APP_NAME,
				});
				currentAppName = NIXPACKS_APP_NAME;
				allTestAppNames.push(NIXPACKS_APP_NAME);

				vi.mocked(db.query.applications.findFirst).mockResolvedValue(
					nixpacksApp as any,
				);
				vi.mocked(applicationService.findApplicationById).mockResolvedValue(
					nixpacksApp as any,
				);

				console.log(`\n🚀 Testing real deployment with app: ${currentAppName}`);

				const result = await deployApplication({
					applicationId: "test-app-id",
					titleLog: "Real Nixpacks Test",
					descriptionLog: "Testing real execution",
				});

				expect(result).toBe(true);

				// Verify that Docker image was actually created
				const { stdout: dockerImages } = await execAsync(
					`docker images ${currentAppName} --format "{{.Repository}}"`,
				);
				console.log("dockerImages", dockerImages);
				expect(dockerImages.trim()).toBe(currentAppName);
				console.log(`✅ Docker image created: ${currentAppName}`);

				// Verify log exists and has content
				expect(existsSync(currentDeployment.logPath)).toBe(true);
				const { stdout: logContent } = await execAsync(
					`cat ${currentDeployment.logPath}`,
				);
				expect(logContent).toContain("Cloning");
				expect(logContent).toContain("nixpacks");
				console.log(`✅ Build log created with ${logContent.length} chars`);

				// Verify update functions were called
				expect(deploymentService.updateDeploymentStatus).toHaveBeenCalledWith(
					"deployment-id",
					"done",
				);
			},
			REAL_TEST_TIMEOUT,
		);

		it.skip(
			"should REALLY build with railpack (SKIPPED: requires special permissions)",
			async () => {
				const railpackAppName = uniqueAppName("railpack");
				const railpackApp = createMockApplication({
					appName: railpackAppName,
					buildType: "railpack",
					railpackVersion: "3",
				});
				currentAppName = railpackAppName;
				allTestAppNames.push(railpackAppName);

				vi.mocked(db.query.applications.findFirst).mockResolvedValue(
					railpackApp as any,
				);
				vi.mocked(applicationService.findApplicationById).mockResolvedValue(
					railpackApp as any,
				);

				console.log(`\n🚀 Testing real railpack deployment: ${currentAppName}`);

				const result = await deployApplication({
					applicationId: "test-app-id",
					titleLog: "Real Railpack Test",
					descriptionLog: "",
				});

				expect(result).toBe(true);

				const { stdout: dockerImages } = await execAsync(
					`docker images ${currentAppName} --format "{{.Repository}}"`,
				);
				expect(dockerImages.trim()).toBe(currentAppName);
				console.log(`✅ Railpack image created: ${currentAppName}`);

				const { stdout: logContent } = await execAsync(
					`cat ${currentDeployment.logPath}`,
				);
				expect(logContent).toContain("railpack");
				console.log("✅ Railpack build completed");
			},
			REAL_TEST_TIMEOUT,
		);

		it(
			"should handle REAL git clone errors",
			async () => {
				const errorAppName = uniqueAppName("error");
				const errorApp = createMockApplication({
					appName: errorAppName,
					customGitUrl:
						"https://github.com/invalid/nonexistent-repo-123456.git",
				});
				currentAppName = errorAppName;
				allTestAppNames.push(errorAppName);

				vi.mocked(db.query.applications.findFirst).mockResolvedValue(
					errorApp as any,
				);
				vi.mocked(applicationService.findApplicationById).mockResolvedValue(
					errorApp as any,
				);

				console.log(`\n🚀 Testing real error handling: ${currentAppName}`);

				await expect(
					deployApplication({
						applicationId: "test-app-id",
						titleLog: "Real Error Test",
						descriptionLog: "",
					}),
				).rejects.toThrow();

				// Verify error status was called
				expect(deploymentService.updateDeploymentStatus).toHaveBeenCalledWith(
					"deployment-id",
					"error",
				);

				// Verify log contains error
				const { stdout: logContent } = await execAsync(
					`cat ${currentDeployment.logPath}`,
				);
				expect(logContent.toLowerCase()).toContain("error");
				console.log("✅ Error handling verified");
			},
			REAL_TEST_TIMEOUT,
		);

		it(
			"should REALLY clone with submodules when enabled",
			async () => {
				const submodulesAppName = uniqueAppName("submodules");
				const submodulesApp = createMockApplication({
					...DOCKERFILE_BUILD,
					appName: submodulesAppName,
					enableSubmodules: true,
				});
				currentAppName = submodulesAppName;
				allTestAppNames.push(submodulesAppName);

				vi.mocked(db.query.applications.findFirst).mockResolvedValue(
					submodulesApp as any,
				);
				vi.mocked(applicationService.findApplicationById).mockResolvedValue(
					submodulesApp as any,
				);

				console.log(`\n🚀 Testing real submodules support: ${currentAppName}`);

				const result = await deployApplication({
					applicationId: "test-app-id",
					titleLog: "Real Submodules Test",
					descriptionLog: "",
				});

				expect(result).toBe(true);

				// Verify deployment completed successfully
				const { stdout: logContent } = await execAsync(
					`cat ${currentDeployment.logPath}`,
				);
				expect(logContent).toContain("Cloning");
				expect(logContent.length).toBeGreaterThan(100);
				console.log("✅ Submodules deployment completed");

				// Verify image
				const { stdout: dockerImages } = await execAsync(
					`docker images ${currentAppName} --format "{{.Repository}}"`,
				);
				expect(dockerImages.trim()).toBe(currentAppName);
			},
			REAL_TEST_TIMEOUT,
		);

		it(
			"should verify REAL commit info extraction",
			async () => {
				const commitApp = createMockApplication({
					...DOCKERFILE_BUILD,
					appName: currentAppName,
				});
				vi.mocked(db.query.applications.findFirst).mockResolvedValue(
					commitApp as any,
				);
				vi.mocked(applicationService.findApplicationById).mockResolvedValue(
					commitApp as any,
				);

				console.log(`\n🚀 Testing real commit info: ${currentAppName}`);

				await deployApplication({
					applicationId: "test-app-id",
					titleLog: "Real Commit Test",
					descriptionLog: "",
				});

				// Verify updateDeployment was called with commit info
				expect(deploymentService.updateDeployment).toHaveBeenCalled();
				const updateCall = vi.mocked(deploymentService.updateDeployment).mock
					.calls[0];

				// Real commit info should have title and hash
				expect(updateCall?.[1]).toHaveProperty("title");
				expect(updateCall?.[1]).toHaveProperty("description");
				expect(updateCall?.[1]?.description).toContain("Commit:");

				console.log(
					`✅ Real commit extracted: ${updateCall?.[1]?.title?.substring(0, 50)}...`,
				);
			},
			REAL_TEST_TIMEOUT,
		);

		it(
			"should REALLY build with Dockerfile",
			async () => {
				const dockerfileAppName = uniqueAppName("dockerfile");
				const dockerfileApp = createMockApplication({
					...DOCKERFILE_BUILD,
					appName: dockerfileAppName,
				});
				currentAppName = dockerfileAppName;
				allTestAppNames.push(dockerfileAppName);

				vi.mocked(db.query.applications.findFirst).mockResolvedValue(
					dockerfileApp as any,
				);
				vi.mocked(applicationService.findApplicationById).mockResolvedValue(
					dockerfileApp as any,
				);

				console.log(`\n🚀 Testing real Dockerfile build: ${currentAppName}`);

				const result = await deployApplication({
					applicationId: "test-app-id",
					titleLog: "Real Dockerfile Test",
					descriptionLog: "",
				});

				expect(result).toBe(true);

				// Verify log
				const { stdout: logContent } = await execAsync(
					`cat ${currentDeployment.logPath}`,
				);
				expect(logContent).toContain("Building");
				expect(logContent).toContain(dockerfileAppName);
				console.log("✅ Dockerfile build log verified");

				// Verify image
				const { stdout: dockerImages } = await execAsync(
					`docker images ${currentAppName} --format "{{.Repository}}"`,
				);
				console.log("dockerImages", dockerImages);
				expect(dockerImages.trim()).toBe(currentAppName);
				console.log(`✅ Docker image created: ${currentAppName}`);
			},
			REAL_TEST_TIMEOUT,
		);

		it(
			"should restore a missing Traefik route on deploy while keeping manual edits",
			async () => {
				const routeAppName = uniqueAppName("routesync");
				const domain: Domain = {
					domainId: "real-dom-1",
					host: "lost-route.example.com",
					https: false,
					port: 3000,
					customEntrypoint: null,
					path: "/",
					serviceName: null,
					domainType: "application",
					uniqueConfigKey: 1,
					createdAt: "2026-01-01T00:00:00.000Z",
					composeId: null,
					customCertResolver: null,
					applicationId: "test-app-id",
					previewDeploymentId: null,
					certificateType: "none",
					internalPath: "/",
					stripPath: false,
					middlewares: [],
					forwardAuthEnabled: false,
					enabled: true,
				};
				const routeApp = createMockApplication({
					appName: routeAppName,
					sourceType: "docker",
					dockerImage: "alpine:3.21",
					command: "sleep",
					args: ["300"],
					domains: [domain],
				});
				currentAppName = routeAppName;
				allTestAppNames.push(routeAppName);

				vi.mocked(db.query.applications.findFirst).mockResolvedValue(
					routeApp as any,
				);
				vi.mocked(applicationService.findApplicationById).mockResolvedValue(
					routeApp as any,
				);

				const { DYNAMIC_TRAEFIK_PATH } = paths(false);
				mkdirSync(DYNAMIC_TRAEFIK_PATH, { recursive: true });
				const routeFile = path.join(
					DYNAMIC_TRAEFIK_PATH,
					`${routeAppName}.yml`,
				);
				writeFileSync(
					routeFile,
					[
						"# Keep manual route comment",
						"http:",
						"  routers:",
						"    manual-extra:",
						"      rule: Host(`manual.example.com`)",
						"      service: manual-svc",
						"  services:",
						"    manual-svc:",
						"      loadBalancer:",
						"        servers:",
						"          - url: http://manual:8080",
						"",
					].join("\n"),
					"utf8",
				);

				const result = await deployApplication({
					applicationId: "test-app-id",
					titleLog: "Real Route Sync Test",
					descriptionLog: "",
				});

				expect(result).toBe(true);
				expect(deploymentService.updateDeploymentStatus).toHaveBeenCalledWith(
					"deployment-id",
					"done",
				);

				const updatedYaml = readFileSync(routeFile, "utf8");
				expect(updatedYaml).toContain("# Keep manual route comment");
				const parsed = parse(updatedYaml);
				expect(parsed.http.routers["manual-extra"]).toBeDefined();
				expect(parsed.http.routers[`${routeAppName}-router-1`]).toMatchObject({
					rule: "Host(`lost-route.example.com`)",
					service: `${routeAppName}-service-1`,
					entryPoints: ["web"],
				});
				expect(parsed.http.services[`${routeAppName}-service-1`]).toMatchObject(
					{
						loadBalancer: {
							servers: [{ url: `http://${routeAppName}:3000` }],
							passHostHeader: true,
						},
					},
				);

				const { stdout: logContent } = await execAsync(
					`cat ${currentDeployment.logPath}`,
				);
				expect(logContent).toContain("Traefik route sync: restored");
				expect(logContent).toContain(`${routeAppName}-router-1`);
			},
			REAL_TEST_TIMEOUT,
		);
	},
);
