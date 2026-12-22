import http from "node:http";
import net, { type AddressInfo } from "node:net";
import { Server } from "ssh2";
import { generateSshTestKey } from "../../helpers/ssh-test-key";

export const clientKey = generateSshTestKey();
const hostKey = generateSshTestKey();

export interface StartDockerOverSshOptions {
	hangResponse?: boolean;
	blackholeAfterOpen?: boolean;
}

// A Docker API that answers three calls, behind an ssh2 server that serves
// `docker system dial-stdio` the way a real host does: the channel is a raw
// connection to the daemon.
export const startDockerOverSsh = async (
	options: StartDockerOverSshOptions = {},
) => {
	const requests: string[] = [];
	const api = http.createServer((req, res) => {
		requests.push(`${req.method} ${req.url}`);
		res.setHeader("Content-Type", "application/json");
		if (req.url?.startsWith("/containers/json")) {
			res.end(
				JSON.stringify([{ Id: "abc", Names: ["/web"], State: "running" }]),
			);
			return;
		}
		if (req.url?.endsWith("/version")) {
			res.end(JSON.stringify({ Version: "29.9.3", ApiVersion: "1.54" }));
			return;
		}
		if (req.method === "DELETE" && req.url === "/services/existing-service") {
			res.statusCode = 200;
			res.end(JSON.stringify({}));
			return;
		}
		if (req.method === "DELETE" && req.url === "/services/not-swarm") {
			res.statusCode = 503;
			res.end(JSON.stringify({ message: "This node is not a swarm manager" }));
			return;
		}
		res.statusCode = 404;
		res.end(JSON.stringify({ message: "page not found" }));
	});
	await new Promise<void>((resolve) =>
		api.listen(0, "127.0.0.1", () => resolve()),
	);
	const apiPort = (api.address() as AddressInfo).port;

	const commands: string[] = [];
	let requestReceived = false;
	let blackholed = false;
	let resolveClientClosed!: () => void;
	const clientClosed = new Promise<void>((resolve) => {
		resolveClientClosed = resolve;
	});
	let resolveProxyClientClosed!: () => void;
	const proxyClientClosed = new Promise<void>((resolve) => {
		resolveProxyClientClosed = resolve;
	});

	const ssh = new Server({ hostKeys: [hostKey] }, (client) => {
		client.on("error", () => {});
		client.on("close", () => resolveClientClosed());
		client.on("authentication", (ctx) => ctx.accept());
		client.on("ready", () => {
			client.on("session", (accept) => {
				accept().on("exec", (acceptExec, _reject, info) => {
					commands.push(info.command);
					const channel = acceptExec();
					if (options.hangResponse || options.blackholeAfterOpen) {
						channel.on("data", () => {
							requestReceived = true;
							if (options.blackholeAfterOpen) {
								blackholed = true;
							}
						});
						return;
					}
					const daemon = net.connect(apiPort, "127.0.0.1");
					channel.pipe(daemon);
					daemon.pipe(channel);
					daemon.on("error", () => channel.close());
					channel.on("close", () => daemon.destroy());
				});
			});
		});
	});
	await new Promise<void>((resolve) =>
		ssh.listen(0, "127.0.0.1", () => resolve()),
	);
	const realSshPort = (ssh.address() as AddressInfo).port;

	let proxy: net.Server | undefined;
	const proxySockets = new Set<net.Socket>();
	let sshPort = realSshPort;
	if (options.blackholeAfterOpen) {
		const proxyServer = net.createServer((clientSock) => {
			proxySockets.add(clientSock);
			const upstreamSock = net.connect(realSshPort, "127.0.0.1");
			proxySockets.add(upstreamSock);
			clientSock.on("data", (chunk) => {
				if (!blackholed) {
					upstreamSock.write(chunk);
				}
			});
			upstreamSock.on("data", (chunk) => {
				if (!blackholed) {
					clientSock.write(chunk);
				}
			});
			clientSock.on("end", () => {
				if (!blackholed) {
					upstreamSock.end();
				}
			});
			upstreamSock.on("end", () => {
				if (!blackholed) {
					clientSock.end();
				}
			});
			clientSock.on("close", () => {
				proxySockets.delete(clientSock);
				resolveProxyClientClosed();
				if (!blackholed) {
					upstreamSock.destroy();
				}
			});
			upstreamSock.on("close", () => {
				proxySockets.delete(upstreamSock);
				if (!blackholed) {
					clientSock.destroy();
				}
			});
			clientSock.on("error", () => {});
			upstreamSock.on("error", () => {});
		});
		proxy = proxyServer;
		await new Promise<void>((resolve) =>
			proxyServer.listen(0, "127.0.0.1", () => resolve()),
		);
		sshPort = (proxyServer.address() as AddressInfo).port;
	}

	return {
		commands,
		requests,
		sshPort,
		get requestReceived() {
			return requestReceived;
		},
		get blackholed() {
			return blackholed;
		},
		clientClosed,
		proxyClientClosed,
		close: async () => {
			for (const sock of proxySockets) {
				sock.destroy();
			}
			const proxyServer = proxy;
			if (proxyServer) {
				await new Promise((resolve) => proxyServer.close(() => resolve(null)));
			}
			await new Promise((resolve) => ssh.close(() => resolve(null)));
			api.closeAllConnections();
			await new Promise((resolve) => api.close(() => resolve(null)));
		},
	};
};
