import http from "node:http";
import type { Duplex } from "node:stream";
import { Client, type ConnectConfig } from "ssh2";

// docker-modem's own `protocol: "ssh"` builds the request address from the
// bare host and gets `ssh:<host>:<port><host>`, which Node 26 refuses with
// "Invalid port in url" (Bun only warns). With a plain http address the agent
// is the only thing that has to know about ssh: every request gets its own
// connection that runs `docker system dial-stdio`, like modem's agent does.
export const createDockerSshAgent = (
	sshOptions: ConnectConfig,
	timeoutMs?: number,
) => {
	const agent = new http.Agent();

	agent.createConnection = (_options, callback) => {
		const conn = new Client();
		let channel: Duplex | undefined;
		let settled = false;
		let closed = false;
		let connectionTimer: ReturnType<typeof setTimeout> | undefined;

		const clearConnectionTimer = () => {
			if (connectionTimer !== undefined) {
				clearTimeout(connectionTimer);
				connectionTimer = undefined;
			}
		};

		const fail = (error: Error) => {
			clearConnectionTimer();
			if (channel) {
				conn.destroy();
				return;
			}
			if (settled) {
				return;
			}
			settled = true;
			conn.destroy();
			callback?.(error, undefined as unknown as Duplex);
		};

		conn
			.once("ready", () => {
				if (settled) {
					return;
				}
				conn.exec("docker system dial-stdio", (error, stream) => {
					if (settled) {
						stream?.destroy();
						conn.destroy();
						return;
					}
					if (error) {
						fail(error);
						return;
					}
					settled = true;
					channel = stream;
					stream.once("close", () => conn.end());
					callback?.(null, stream);
				});
			})
			.on("error", fail)
			.once("close", () => {
				closed = true;
				clearConnectionTimer();
				channel?.destroy();
			})
			.connect(sshOptions);

		// One timer per connection (armed after connect() so a synchronous throw
		// leaves no dangling timer): covers handshake, exec, and waiting for the
		// Docker API response, and is only cleared when the connection closes.
		if (!settled && !closed && timeoutMs !== undefined && timeoutMs > 0) {
			connectionTimer = setTimeout(() => {
				connectionTimer = undefined;
				if (channel) {
					conn.destroy();
					return;
				}
				fail(
					new Error(
						`Timed out after ${timeoutMs}ms waiting for Docker SSH channel`,
					),
				);
			}, timeoutMs);
		}

		return undefined;
	};

	return agent;
};
