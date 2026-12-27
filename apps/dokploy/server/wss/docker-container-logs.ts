import type http from "node:http";
import { findServerById, IS_CLOUD, validateRequest } from "@dokploy/server";
import { IS_DEMO } from "@dokploy/server/constants";
import { assertDecrypted } from "@dokploy/server/lib/encryption";
import { SSH_KEEPALIVE } from "@dokploy/server/utils/process/ssh-keepalive";
import { resolveServerDestinationHost } from "@dokploy/server/utils/servers/destination";
import { Client } from "ssh2";
import { WebSocketServer } from "ws";
import { hideServerDetailsInSocket } from "@/server/api/utils/demo-privacy";
import { rejectApiKeySession } from "./api-key";
import { canAccessDockerOverWss } from "./authorize";
import { onWebSocketConnection, readUpgradePathname } from "./connection";
import { containerBelongsToService } from "./container-ownership";
import { canAccessDockerLogsWebSocket } from "./docker-permission";
import { verifyWebSocketOrigin } from "./origin";
import { hasPlanOverWss, isSignInBlockedOverWss } from "./plan";
import { spawnPty } from "./pty";
import {
	auditWssConnection,
	getShell,
	isValidContainerId,
	isValidSearch,
	isValidSince,
	isValidTail,
} from "./utils";

export const setupDockerContainerLogsWebSocketServer = (
	server: http.Server<typeof http.IncomingMessage, typeof http.ServerResponse>,
) => {
	const wssTerm = new WebSocketServer({
		noServer: true,
		verifyClient: verifyWebSocketOrigin,
		path: "/docker-container-logs",
	});

	server.on("upgrade", (req, socket, head) => {
		const pathname = readUpgradePathname(req, socket);
		if (pathname === "/docker-container-logs") {
			wssTerm.handleUpgrade(req, socket, head, function done(ws) {
				wssTerm.emit("connection", ws, req);
			});
		}
	});

	onWebSocketConnection(wssTerm, async (ws, req) => {
		const url = new URL(req.url || "", `http://${req.headers.host}`);
		const containerId = url.searchParams.get("containerId");
		const tail = url.searchParams.get("tail") ?? "100";
		const search = url.searchParams.get("search") ?? "";
		const since = url.searchParams.get("since") ?? "all";
		const serverId = url.searchParams.get("serverId");
		const runType = url.searchParams.get("runType");
		const serviceId = url.searchParams.get("serviceId");

		if (IS_DEMO) await hideServerDetailsInSocket(ws);

		const { user, session } = await validateRequest(req);
		auditWssConnection(ws, req, { user, session });
		if (!(await hasPlanOverWss(user, session))) {
			ws.close(4003, "Subscribe to a plan to use Dokploy");
			return;
		}
		if (isSignInBlockedOverWss(session)) {
			ws.close(4003, "This organization requires a stronger sign-in method");
			return;
		}

		if (!user || !session) {
			ws.close();
			return;
		}
		if (rejectApiKeySession(ws, session)) {
			return;
		}

		if (!containerId) {
			ws.close(4000, "containerId no provided");
			return;
		}

		// Security: Validate containerId to prevent command injection
		if (!isValidContainerId(containerId)) {
			ws.close(4000, "Invalid container ID format");
			return;
		}

		if (!isValidTail(tail)) {
			ws.close(4000, "Invalid tail parameter");
			return;
		}

		if (!isValidSince(since)) {
			ws.close(4000, "Invalid since parameter");
			return;
		}

		if (search !== "" && !isValidSearch(search)) {
			ws.close(4000, "Invalid search parameter");
			return;
		}

		if (
			!(await canAccessDockerLogsWebSocket({
				user,
				session,
				serverId,
				containerId,
				runType,
			}))
		) {
			ws.close();
			return;
		}

		if (!(await canAccessDockerOverWss(user, session, serverId, serviceId))) {
			ws.close(4003, "Not authorized");
			return;
		}
		if (
			serviceId &&
			!(await containerBelongsToService(
				serviceId,
				containerId,
				serverId,
				runType,
			))
		) {
			ws.close(4003, "Not authorized");
			return;
		}

		// Client may have disconnected during the awaits; a later close handler would never fire.
		if (ws.readyState !== ws.OPEN) {
			return;
		}

		// Set up keep-alive ping mechanism to prevent timeout
		// Send ping every 45 seconds to keep connection alive
		const pingInterval = setInterval(() => {
			if (ws.readyState === ws.OPEN) {
				ws.ping();
			}
		}, 45000); // 45 seconds
		ws.on("close", () => {
			clearInterval(pingInterval);
		});
		try {
			if (serverId) {
				const server = await findServerById(serverId);

				if (server.organizationId !== session.activeOrganizationId) {
					ws.close();
					return;
				}

				if (!server.sshKeyId) {
					ws.send("No SSH key available for this server");
					ws.close();
					return;
				}
				const privateKey = assertDecrypted(
					server.sshKey?.privateKey,
					"SSH private key",
				);
				const host = await resolveServerDestinationHost(server);

				if (ws.readyState !== ws.OPEN) {
					return;
				}

				const client = new Client();
				client
					.once("ready", () => {
						// The close handler below ends this connection, and exec throws on an ended one.
						if (ws.readyState !== ws.OPEN) {
							return;
						}
						const baseCommand = `docker ${runType === "swarm" ? "service" : "container"} logs --timestamps ${
							runType === "swarm" ? "--raw" : ""
						} --tail ${tail} ${
							since === "all" ? "" : `--since ${since}`
						} --follow ${containerId}`;
						const escapedSearch = search ? search.replace(/'/g, "'\\''") : "";
						const command = search
							? `${baseCommand} 2>&1 | grep --line-buffered -iF "${escapedSearch}"`
							: baseCommand;
						// Use pty: true to ensure the remote process receives SIGHUP when SSH connection closes
						// This is crucial for terminating docker logs processes when the connection is closed
						client.exec(command, { pty: true }, (err, stream) => {
							if (err) {
								console.error("Execution error:", err);
								ws.close();
								client.end();
								return;
							}
							stream
								.on("close", () => {
									client.end();
									ws.close();
								})
								.on("data", (data: string) => {
									ws.send(data.toString());
								})
								.stderr.on("data", (data) => {
									ws.send(data.toString());
								});
						});
					})
					.on("error", (err) => {
						console.error("SSH connection error:", err);
						ws.send(`SSH error: ${err.message}`);
						ws.close();
						client.end();
					})
					.connect({
						host,
						port: server.port,
						username: server.username,
						privateKey,
						...SSH_KEEPALIVE,
					});
				ws.on("close", () => {
					client.end();
				});
			} else {
				if (IS_CLOUD) {
					ws.send("This feature is not available in the cloud version.");
					ws.close();
					return;
				}
				const shell = getShell();
				const baseCommand = `docker ${runType === "swarm" ? "service" : "container"} logs --timestamps ${
					runType === "swarm" ? "--raw" : ""
				} --tail ${tail} ${
					since === "all" ? "" : `--since ${since}`
				} --follow ${containerId}`;
				const command = search
					? `${baseCommand} 2>&1 | grep -iF '${search}'`
					: baseCommand;
				const ptyProcess = await spawnPty(shell, ["-c", command], {
					name: "xterm-256color",
					cwd: process.env.HOME,
					env: process.env,
					cols: 80,
					rows: 30,
				});
				if (ws.readyState !== ws.OPEN) {
					ptyProcess.kill();
					return;
				}

				ptyProcess.onData((data) => {
					ws.send(data);
				});
				ws.on("close", () => {
					ptyProcess.kill();
				});
				ws.on("message", (message) => {
					try {
						let command: string | Buffer[] | Buffer | ArrayBuffer;
						if (Buffer.isBuffer(message)) {
							command = message.toString("utf8");
						} else {
							command = message;
						}
						ptyProcess.write(command.toString());
					} catch (error) {
						// @ts-expect-error
						const errorMessage = error?.message as unknown as string;
						ws.send(errorMessage);
					}
				});
			}
		} catch (error) {
			// @ts-expect-error
			const errorMessage = error?.message as unknown as string;

			ws.send(errorMessage);
			ws.close();
		}
	});
};
