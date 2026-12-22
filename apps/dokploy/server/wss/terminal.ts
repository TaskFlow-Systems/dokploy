import type http from "node:http";
import {
	execAsync,
	findServerById,
	IS_CLOUD,
	validateRequest,
} from "@dokploy/server";
import { assertDecrypted } from "@dokploy/server/lib/encryption";
import { SSH_KEEPALIVE } from "@dokploy/server/utils/process/ssh-keepalive";
import { resolveServerDestinationHost } from "@dokploy/server/utils/servers/destination";
import { publicIpv4, publicIpv6 } from "public-ip";
import { Client, type ClientChannel, type ConnectConfig } from "ssh2";
import { WebSocketServer } from "ws";
import { getDockerHost } from "../utils/docker";
import { rejectApiKeySession } from "./api-key";
import { canAccessTerminalOverWss } from "./authorize";
import {
	createSshCloser,
	onWebSocketConnection,
	readUpgradePathname,
	stopWhenClientIsSilent,
} from "./connection";
import { verifyWebSocketOrigin } from "./origin";
import { hasPlanOverWss } from "./plan";
import { canAccessServerTerminalWebSocket } from "./server-permission";
import {
	auditWssConnection,
	parseResizeMessage,
	parseTerminalSize,
	setupLocalServerSSHKey,
} from "./utils";

const COMMAND_TO_ALLOW_LOCAL_ACCESS = `
# ----------------------------------------
mkdir -p $HOME/.ssh && \\
chmod 700 $HOME/.ssh && \\
touch $HOME/.ssh/authorized_keys && \\
chmod 600 $HOME/.ssh/authorized_keys && \\
cat /etc/dokploy/ssh/auto_generated-dokploy-local.pub >> $HOME/.ssh/authorized_keys && \\
echo "✓ Dokploy SSH key added successfully. Reopen the terminal in Dokploy to reconnect."
# ----------------------------------------`;

const COMMAND_TO_GRANT_PERMISSION_ACCESS = `
# ----------------------------------------
sudo chown -R $USER:$USER /etc/dokploy/ssh
# ----------------------------------------
`;

export const getPublicIpWithFallback = async () => {
	let ip: string | null = null;
	try {
		ip = await publicIpv4();
	} catch (error) {
		console.log(
			"Error to obtain public IPv4 address, falling back to IPv6",
			// @ts-expect-error
			error.message,
		);
		try {
			ip = await publicIpv6();
		} catch (error) {
			// @ts-expect-error
			console.error("Error to obtain public IPv6 address", error.message);
			ip = null;
		}
	}
	return ip;
};

export const getLocalServerIp = async () => {
	try {
		const command = `ip addr show | grep -E "inet (192.168.|10.|172.1[6-9].|172.2[0-9].|172.3[0-1].)" | head -n1 | awk '{print $2}' | cut -d/ -f1`;
		const { stdout } = await execAsync(command);
		const ip = stdout.trim();
		return (
			ip ||
			"We were unable to obtain the local server IP, please use your private IP address"
		);
	} catch (error) {
		console.error("Error to obtain local server IP", error);
		return "We were unable to obtain the local server IP, please use your private IP address";
	}
};

export const setupTerminalWebSocketServer = (
	server: http.Server<typeof http.IncomingMessage, typeof http.ServerResponse>,
) => {
	const wssTerm = new WebSocketServer({
		noServer: true,
		verifyClient: verifyWebSocketOrigin,
		path: "/terminal",
	});

	server.on("upgrade", (req, socket, head) => {
		const pathname = readUpgradePathname(req, socket);
		if (pathname === "/_next/webpack-hmr") {
			return;
		}
		if (pathname === "/terminal") {
			wssTerm.handleUpgrade(req, socket, head, function done(ws) {
				wssTerm.emit("connection", ws, req);
			});
		}
	});

	onWebSocketConnection(wssTerm, async (ws, req) => {
		const url = new URL(req.url || "", `http://${req.headers.host}`);
		const serverId = url.searchParams.get("serverId");
		const { cols, rows } = parseTerminalSize(
			url.searchParams.get("cols"),
			url.searchParams.get("rows"),
		);
		const { user, session } = await validateRequest(req);
		auditWssConnection(ws, req, { user, session });
		if (!(await hasPlanOverWss(user, session))) {
			ws.close(4003, "Subscribe to a plan to use Dokploy");
			return;
		}
		if (!user || !session?.activeOrganizationId || !serverId) {
			ws.close();
			return;
		}

		if (
			!(await canAccessServerTerminalWebSocket({ user, session, serverId }))
		) {
			ws.close();
			return;
		}

		if (!(await canAccessTerminalOverWss(user, session, serverId))) {
			ws.close(4003, "Not authorized");
			return;
		}

		if (rejectApiKeySession(ws, session)) {
			return;
		}

		let connectionDetails: ConnectConfig = {};

		const isLocalServer = serverId === "local";

		if (isLocalServer) {
			if (IS_CLOUD) {
				ws.send("This feature is not available in the cloud version.");
				ws.close();
				return;
			}
			const port = Number(url.searchParams.get("port"));
			const username = url.searchParams.get("username");

			if (!port || !username) {
				ws.close();
				return;
			}

			try {
				ws.send("Setting up private SSH key...\n");
				const privateKey = await setupLocalServerSSHKey();

				if (!privateKey) {
					ws.close();
					return;
				}

				const dockerHost = await getDockerHost();

				ws.send(`Found Docker host: ${dockerHost}\n`);

				connectionDetails = {
					host: dockerHost,
					port,
					username,
					privateKey,
				};
			} catch (error) {
				console.error(`Error setting up private SSH key: ${error}`);
				ws.send(`Error setting up private SSH key: ${error}\n`);

				if (
					error instanceof Error &&
					error.message.includes("Permission denied")
				) {
					ws.send(
						`Please run the following command on your server to grant permission access and then reopen this window to reconnect:${COMMAND_TO_GRANT_PERMISSION_ACCESS}`,
					);
				}

				ws.close();
				return;
			}
		} else {
			const server = await findServerById(serverId);

			if (!server) {
				ws.close();
				return;
			}

			if (server.organizationId !== session.activeOrganizationId) {
				ws.close();
				return;
			}

			const { ipAddress: host, port, username, sshKey, sshKeyId } = server;

			if (!sshKeyId) {
				ws.send("No SSH key available for this server\n");
				ws.close();
				return;
			}

			let privateKey: string | undefined;
			try {
				privateKey = assertDecrypted(sshKey?.privateKey, "SSH private key");
			} catch (error) {
				ws.send(`${error instanceof Error ? error.message : String(error)}\n`);
				ws.close();
				return;
			}

			const resolvedHost = await resolveServerDestinationHost(server);
			connectionDetails = {
				host: resolvedHost,
				port,
				username,
				privateKey,
			};
		}

		// Client may have disconnected during the awaits; a later close handler would never fire.
		if (ws.readyState !== ws.OPEN) {
			return;
		}

		const conn = new Client();
		const closeSsh = createSshCloser(conn);
		let shell: ClientChannel | undefined;
		let released = false;

		// Ending only the shell channel leaves the ssh connection, the remote
		// session and everything typed in it alive, so the connection goes too.
		// The sshd then hangs the shell up, and a command running in it with it.
		const release = () => {
			if (released) {
				return;
			}
			released = true;
			shell?.end();
			closeSsh();
		};

		ws.once("close", release);
		stopWhenClientIsSilent(ws);

		ws.send("Connecting...\n");

		conn
			.once("ready", () => {
				if (released) {
					closeSsh();
					return;
				}

				// Clear terminal content once connected
				ws.send("\x1bc");

				conn.shell({ cols, rows }, (err, stream) => {
					if (err) {
						console.error("SSH shell error:", err);
						ws.send(`SSH connection error: ${err.message} ❌ `);
						ws.close();
						release();
						return;
					}

					// The client may have left while the shell was opening.
					if (released) {
						stream.end();
						return;
					}
					shell = stream;

					stream
						.on("close", (code: number, _signal: string) => {
							ws.send(`\nContainer closed with code: ${code}\n`);
							closeSsh();
							ws.close();
						})
						.on("data", (data: string) => {
							ws.send(data.toString());
						})
						.stderr.on("data", (data) => {
							ws.send(data.toString());
							console.error("Error: ", data.toString());
						});

					ws.on("message", (message) => {
						try {
							let command: string | Buffer[] | Buffer | ArrayBuffer;
							if (Buffer.isBuffer(message)) {
								command = message.toString("utf8");
							} else {
								command = message;
							}
							const text = command.toString();
							const resize = parseResizeMessage(text);
							if (resize) {
								stream.setWindow(resize.rows, resize.cols, 0, 0);
								return;
							}
							stream.write(text);
						} catch (error) {
							// @ts-expect-error
							const errorMessage = error?.message as unknown as string;
							ws.send(errorMessage);
						}
					});
				});
			})
			.on("error", (err) => {
				if (err.level === "client-authentication") {
					if (isLocalServer) {
						ws.send(
							`Authentication failed: Please run the command below on your server to allow access. Make sure to run it as the same user as the one configured in connection settings:${COMMAND_TO_ALLOW_LOCAL_ACCESS}\nAfter running the command, reopen this window to reconnect. This procedure is required only once.`,
						);
					} else {
						ws.send(
							`Authentication failed: Unauthorized private SSH key or username.\n❌  Error: ${err.message} ${err.level}`,
						);
					}
				} else {
					ws.send(`SSH connection error: ${err.message} ❌ `);
				}
				ws.close();
				release();
			})
			.connect({ ...connectionDetails, ...SSH_KEEPALIVE });
	});
};
