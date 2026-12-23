import type http from "node:http";
import {
	docker,
	execAsync,
	getHostSystemStats,
	IS_CLOUD,
	recordAdvancedStats,
	validateRequest,
} from "@dokploy/server";
import { quote } from "shell-quote";
import { WebSocketServer } from "ws";
import { assertContainerMetricsServiceAccess } from "@/server/api/utils/monitoring-access";
import {
	canReadPanelMonitoring,
	isPanelMonitoring,
} from "@/utils/panel-monitoring";
import { canAccessDockerOverWss, isServiceContainerName } from "./authorize";
import {
	onJsonWebSocketConnection,
	readUpgradePathname,
	toCloseReason,
} from "./connection";
import { findServiceAppName } from "./container-ownership";
import { verifyWebSocketOrigin } from "./origin";
import { hasPlanOverWss } from "./plan";
import { canAccessMonitoringWebSocket } from "./server-permission";

type AppType = "application" | "stack" | "docker-compose";

// Swarm task names are "<service>.<slot>.<taskId>"; the manager's local
// `docker ps` only sees containers scheduled on this host, so a task running
// on another node looks identical to a stopped one. `docker service ps` is
// swarm-aggregated and answers from the manager regardless of which node the
// task landed on, so we use it here to tell the two cases apart.
const findRemoteSwarmNode = async (
	appName: string,
	appType: AppType,
): Promise<string | null> => {
	if (appType === "docker-compose") {
		return null;
	}

	// `docker service ps --format {{.Name}}` only prints "<service>.<slot>",
	// never the taskId, so we match on the task ID instead — the last segment
	// of the stack task name — rather than trying to reconstruct the full name.
	const [serviceName, taskId] =
		appType === "stack"
			? [appName.split(".").slice(0, -2).join("."), appName.split(".").pop()]
			: [appName, null];

	if (!serviceName) {
		return null;
	}

	try {
		const { stdout } = await execAsync(
			`docker service ps ${quote([serviceName])} --filter "desired-state=running" --no-trunc --format '{"ID":"{{.ID}}","Node":"{{.Node}}","CurrentState":"{{.CurrentState}}"}'`,
		);

		for (const line of stdout.trim().split("\n")) {
			if (!line) continue;
			const task = JSON.parse(line);
			const isMatch = taskId ? task.ID === taskId : true;
			if (isMatch && task.CurrentState?.startsWith("Running")) {
				return task.Node;
			}
		}
	} catch {
		// Not a swarm service (or the swarm CLI isn't available) — fall back to "not running".
	}

	return null;
};

export const setupDockerStatsMonitoringSocketServer = (
	server: http.Server<typeof http.IncomingMessage, typeof http.ServerResponse>,
) => {
	const wssTerm = new WebSocketServer({
		noServer: true,
		verifyClient: verifyWebSocketOrigin,
		path: "/listen-docker-stats-monitoring",
	});

	server.on("upgrade", (req, socket, head) => {
		const pathname = readUpgradePathname(req, socket);

		if (pathname === "/_next/webpack-hmr") {
			return;
		}
		if (pathname === "/listen-docker-stats-monitoring") {
			wssTerm.handleUpgrade(req, socket, head, function done(ws) {
				wssTerm.emit("connection", ws, req);
			});
		}
	});

	onJsonWebSocketConnection(wssTerm, async (ws, req) => {
		const url = new URL(req.url || "", `http://${req.headers.host}`);

		if (IS_CLOUD) {
			ws.send("This feature is not available in the cloud version.");
			ws.close();
			return;
		}
		const appName = url.searchParams.get("appName");
		const appType = (url.searchParams.get("appType") || "application") as
			| "application"
			| "stack"
			| "docker-compose";
		const serviceId = url.searchParams.get("serviceId");
		const { user, session } = await validateRequest(req);
		if (!(await hasPlanOverWss(user, session))) {
			ws.close(4003, "Subscribe to a plan to use Dokploy");
			return;
		}

		if (!appName) {
			ws.close(4000, "appName no provided");
			return;
		}
		if (!["application", "stack", "docker-compose"].includes(appType)) {
			ws.close(4000, "Invalid appType");
			return;
		}

		if (
			!/^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/.test(appName) ||
			appName.includes("..")
		) {
			ws.close(4000, "Invalid appName");
			return;
		}

		if (!user || !session?.activeOrganizationId) {
			ws.close();
			return;
		}

		if (!(await canAccessMonitoringWebSocket({ user, session }))) {
			ws.close();
			return;
		}

		try {
			if (isPanelMonitoring(appName, serviceId)) {
				if (!canReadPanelMonitoring(user.role)) {
					ws.close();
					return;
				}
			} else {
				await assertContainerMetricsServiceAccess(
					{
						user: { id: user.id },
						session: { activeOrganizationId: session.activeOrganizationId },
					},
					appName,
				);
			}
		} catch {
			ws.close(4003, "Not authorized");
			return;
		}

		if (!(await canAccessDockerOverWss(user, session, null, serviceId))) {
			ws.close(4003, "Not authorized");
			return;
		}

		// Service access only covers that service's containers, so pin the
		// request to them instead of trusting appName.
		const serviceAppName = serviceId
			? await findServiceAppName(serviceId)
			: null;
		if (
			serviceId &&
			(!serviceAppName ||
				!isServiceContainerName(appName, appType, serviceAppName))
		) {
			ws.close(4003, "Not authorized");
			return;
		}

		// Client may have disconnected during the awaits; a later close handler would never fire.
		if (ws.readyState !== ws.OPEN) {
			return;
		}

		let isPolling = false;

		const intervalId = setInterval(async () => {
			if (isPolling || ws.readyState !== ws.OPEN) {
				return;
			}
			isPolling = true;
			try {
				// Special case: when monitoring "dokploy", get host system stats instead of container stats
				if (isPanelMonitoring(appName, serviceId)) {
					const stat = await getHostSystemStats();

					const data = await recordAdvancedStats(stat, appName);

					ws.send(
						JSON.stringify({
							data,
						}),
					);
					return;
				}

				const filter = {
					status: ["running"],
					...(appType === "application" && {
						label: [`com.docker.swarm.service.name=${appName}`],
					}),
					...(appType === "stack" && {
						label: [
							`com.docker.swarm.task.name=${appName}`,
							...(serviceAppName
								? [`com.docker.stack.namespace=${serviceAppName}`]
								: []),
						],
					}),
					...(appType === "docker-compose" && {
						name: [appName],
						...(serviceAppName && {
							label: [`com.docker.compose.project=${serviceAppName}`],
						}),
					}),
				};

				const containers = await docker.listContainers({
					filters: JSON.stringify(filter),
				});

				const container = containers[0];
				if (container?.State !== "running") {
					const remoteNode = await findRemoteSwarmNode(appName, appType);
					ws.close(
						4000,
						remoteNode
							? `Container running on remote node "${remoteNode}"`.slice(0, 123)
							: "Container not running",
					);
					return;
				}
				const { stdout, stderr } = await execAsync(
					`docker stats ${container.Id} --no-stream --format '{"BlockIO":"{{.BlockIO}}","CPUPerc":"{{.CPUPerc}}","Container":"{{.Container}}","ID":"{{.ID}}","MemPerc":"{{.MemPerc}}","MemUsage":"{{.MemUsage}}","Name":"{{.Name}}","NetIO":"{{.NetIO}}"}'`,
				);
				if (stderr) {
					console.error("Docker stats error:", stderr);
					return;
				}
				const stat = JSON.parse(stdout);

				const data = await recordAdvancedStats(stat, appName);

				ws.send(
					JSON.stringify({
						data,
					}),
				);
			} catch (error) {
				// @ts-expect-error
				ws.close(4000, toCloseReason(`Error: ${error.message}`));
			} finally {
				isPolling = false;
			}
		}, 1300);

		ws.on("close", () => {
			clearInterval(intervalId);
		});
	});
};
