import type { IncomingMessage, ServerResponse } from "node:http";
import http from "node:http";
import {
	cleanupOldDokployImages,
	createDefaultMiddlewares,
	createDefaultProbeShield,
	createDefaultServerTraefikConfig,
	createDefaultTraefikConfig,
	encryptStoredNotificationSecrets,
	getFailedStartupSteps,
	IS_CLOUD,
	initCancelDeployments,
	initDatabaseBackupCrons,
	initEnterpriseBackupCronJobs,
	initializeNetwork,
	initLogCleanupCron,
	initPanelDockerCleanupCron,
	initSchedules,
	initServerDockerCleanupCrons,
	initVolumeBackupsCronJobs,
	keepTraefikServiceConnected,
	reloadTraefikDynamicConfig,
	restoreInterruptedTraefikOnStartup,
	runEncryptionCheck,
	runStartupStep,
	sendDokployRestartNotifications,
	setupDirectories,
	startDiskHistorySampler,
	startTraefikAfterFailedBoot,
} from "@dokploy/server";
import {
	getIgnoredPanelPortWarning,
	resolvePanelPort,
} from "@dokploy/server/constants/panel-port";
import { warnAboutInterruptedTraefikDeletion } from "@dokploy/server/services/domain-overview";
import { notifyInBackground } from "@dokploy/server/utils/notifications/background";
import { config } from "dotenv";
import type { NextApiRequest, NextApiResponse } from "next";
import next from "next";
import packageInfo from "../package.json";
import { handleApplicationEnvUpsert } from "../pages/api/application.env.upsert";
import { isApplicationEnvUpsertRequest } from "./request-url";
import { auditHttpRequest } from "./utils/http-audit";
import { initInactiveAccountsJob } from "./utils/inactive-accounts";
import { initOnboardingEmailJobs } from "./utils/onboarding-emails";
import { closeUnknownUpgradePaths } from "./wss/connection";
import { setupDockerContainerLogsWebSocketServer } from "./wss/docker-container-logs";
import { setupDockerContainerTerminalWebSocketServer } from "./wss/docker-container-terminal";
import { setupDockerStatsMonitoringSocketServer } from "./wss/docker-stats";
import { setupDrawerLogsWebSocketServer } from "./wss/drawer-logs";
import { setupDeploymentLogsWebSocketServer } from "./wss/listen-deployment";
import { setupSandboxExecWebSocketServer } from "./wss/sandbox-exec";
import { setupTerminalWebSocketServer } from "./wss/terminal";

config({ path: ".env", quiet: true });
const dev = process.env.NODE_ENV !== "production";
const PORT = resolvePanelPort({
	NODE_ENV: process.env.NODE_ENV,
	PORT: process.env.PORT,
});
const HOST = process.env.HOST || "0.0.0.0";

const ignoredPortWarning = getIgnoredPanelPortWarning({
	NODE_ENV: process.env.NODE_ENV,
	PORT: process.env.PORT,
});
if (ignoredPortWarning) {
	console.warn(ignoredPortWarning);
}

// Initialize critical directories and Traefik config BEFORE Next.js starts
// This prevents race conditions with the install script
if (process.env.NODE_ENV === "production" && !IS_CLOUD) {
	setupDirectories();
	createDefaultTraefikConfig();
	createDefaultServerTraefikConfig();
	console.log("✅ initialization complete");
}

const app = next({ dev, turbopack: process.env.TURBOPACK === "1" });
const handle = app.getRequestHandler();

type NodeNextApiResponse = ServerResponse & {
	status: (code: number) => NodeNextApiResponse;
	json: (body: unknown) => NodeNextApiResponse;
};

const readJsonBody = async (req: IncomingMessage) =>
	new Promise((resolve, reject) => {
		let body = "";
		req.on("data", (chunk) => {
			body += chunk;
		});
		req.on("end", () => {
			if (!body) {
				resolve({});
				return;
			}

			try {
				resolve(JSON.parse(body));
			} catch (error) {
				reject(error);
			}
		});
		req.on("error", reject);
	});

const handleApplicationEnvUpsertRequest = async (
	req: IncomingMessage,
	res: ServerResponse,
) => {
	try {
		(req as IncomingMessage & { body: unknown }).body = await readJsonBody(req);
		const nextResponse = res as NodeNextApiResponse;

		nextResponse.status = (code: number) => {
			res.statusCode = code;
			return nextResponse;
		};
		nextResponse.json = (body: unknown) => {
			if (!res.headersSent) {
				res.setHeader("Content-Type", "application/json");
			}
			res.end(JSON.stringify(body));
			return nextResponse;
		};

		await handleApplicationEnvUpsert(
			req as NextApiRequest,
			nextResponse as unknown as NextApiResponse,
		);
	} catch {
		res.statusCode = 400;
		res.setHeader("Content-Type", "application/json");
		res.end(JSON.stringify({ message: "Invalid request body" }));
	}
};

const started = app.prepare().then(async () => {
	try {
		console.log("Running DokployVersion: ", packageInfo.version);
		const server = http.createServer((req, res) => {
			auditHttpRequest(req, res);
			if (isApplicationEnvUpsertRequest(req)) {
				void handleApplicationEnvUpsertRequest(req, res);
				return;
			}

			handle(req, res);
		});

		// WEBSOCKET
		setupDrawerLogsWebSocketServer(server);
		setupDeploymentLogsWebSocketServer(server);
		setupDockerContainerLogsWebSocketServer(server);
		setupDockerContainerTerminalWebSocketServer(server);
		setupTerminalWebSocketServer(server);
		setupSandboxExecWebSocketServer(server);
		if (!IS_CLOUD) {
			setupDockerStatsMonitoringSocketServer(server);
		}
		closeUnknownUpgradePaths(server, { dev });

		if (process.env.NODE_ENV === "production" && !IS_CLOUD) {
			// Run before listening so newly accepted deployments are never cancelled as stale.
			await runStartupStep("initCancelDeployments", () =>
				initCancelDeployments(),
			);
		}

		server.on("error", (error) => {
			console.error("Dokploy server error", error);
			process.exit(1);
		});
		server.listen(PORT, HOST);
		console.log(`Server Started on: http://${HOST}:${PORT}`);
		if (process.env.NODE_ENV === "production" && !IS_CLOUD) {
			await runStartupStep("createDefaultMiddlewares", () =>
				createDefaultMiddlewares(),
			);
			await runStartupStep("createDefaultProbeShield", () =>
				createDefaultProbeShield(),
			);
			await runStartupStep("initializeNetwork", () => initializeNetwork());
			await runStartupStep("restoreInterruptedTraefik", () =>
				restoreInterruptedTraefikOnStartup(),
			);
			await runStartupStep("startTraefikAfterFailedBoot", () =>
				startTraefikAfterFailedBoot(),
			);
			await runStartupStep("reloadTraefikDynamicConfig", () =>
				reloadTraefikDynamicConfig(),
			);
			void runStartupStep("keepTraefikServiceConnected", () =>
				keepTraefikServiceConnected(),
			);
			await runStartupStep("initPanelDockerCleanupCron", () =>
				initPanelDockerCleanupCron(),
			);
			await runStartupStep("initServerDockerCleanupCrons", () =>
				initServerDockerCleanupCrons(),
			);
			await runStartupStep("initDatabaseBackupCrons", () =>
				initDatabaseBackupCrons(),
			);
			await runStartupStep("initLogCleanupCron", () => initLogCleanupCron());
			await runStartupStep("initSchedules", () => initSchedules());
			await runStartupStep("initVolumeBackupsCronJobs", () =>
				initVolumeBackupsCronJobs(),
			);
			await runStartupStep("encryptStoredNotificationSecrets", () =>
				encryptStoredNotificationSecrets(),
			);
			await runStartupStep("encryptionCheck", () => runEncryptionCheck());
			void runStartupStep("cleanupOldDokployImages", () =>
				cleanupOldDokployImages(),
			);
			await runStartupStep("startDiskHistorySampler", () =>
				startDiskHistorySampler(),
			);
			void runStartupStep("warnAboutInterruptedTraefikDeletion", () =>
				warnAboutInterruptedTraefikDeletion(),
			);
		}
		await runStartupStep("initEnterpriseBackupCronJobs", () =>
			initEnterpriseBackupCronJobs(),
		);
		if (IS_CLOUD) {
			await runStartupStep("initOnboardingEmailJobs", () =>
				initOnboardingEmailJobs(),
			);
			await runStartupStep("initInactiveAccountsJob", () =>
				initInactiveAccountsJob(),
			);
			await runStartupStep("initCloudServerCrons", async () => {
				const { initCloudServerCrons } = await import(
					"./utils/cloud-server-billing"
				);
				initCloudServerCrons();
			});
		}

		if (!IS_CLOUD) {
			await runStartupStep("startDeploymentWorker", async () => {
				console.log("Starting Deployment Worker");
				const { startDeploymentWorker } = await import("./queues/queueSetup");
				await startDeploymentWorker();
			});
		}

		if (process.env.NODE_ENV === "production" && !IS_CLOUD) {
			// Sent after all awaited startup steps finish so the failure list is complete.
			notifyInBackground("restart", () =>
				sendDokployRestartNotifications(getFailedStartupSteps()),
			);
		}
	} catch (e) {
		console.error("Main Server Error", e);
	}
});

started.catch((error) => {
	console.error("Failed to start the Dokploy server", error);
	process.exit(1);
});
