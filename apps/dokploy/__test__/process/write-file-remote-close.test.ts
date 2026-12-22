import type net from "node:net";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const serverRow = vi.hoisted(() => ({ value: {} as Record<string, unknown> }));

vi.mock("@dokploy/server/services/server", () => ({
	findServerById: vi.fn(async () => serverRow.value),
}));

import {
	CommandTimeoutError,
	WriteFileRemoteError,
	writeFileRemote,
} from "@dokploy/server/utils/process/execAsync";
import { type SFTPWrapper, Server as SshServer, utils } from "ssh2";
import { generateSshTestKey } from "../helpers/ssh-test-key";

const { STATUS_CODE } = utils.sftp;
const clientKey = generateSshTestKey();
const hostKey = generateSshTestKey();

type SftpBehavior = "drop-on-open" | "drop-sftp-channel" | "write-ok";

const readString = (buf: Buffer, offset: number) => {
	const len = buf.readUInt32BE(offset);
	const start = offset + 4;
	return {
		value: buf.subarray(start, start + len).toString("utf8"),
		nextOffset: start + len,
	};
};

const startSftpServer = async (behavior: SftpBehavior) => {
	const files = new Map<string, Buffer>();
	const openHandles = new Map<string, { path: string; chunks: Buffer[] }>();
	let nextHandleId = 1;

	const server = new SshServer({ hostKeys: [hostKey] }, (client) => {
		client.on("error", () => {});
		client.on("authentication", (ctx) => ctx.accept());
		client.on("ready", () => {
			client.on("session", (accept) => {
				const session = accept();
				session.on("sftp", (acceptSftp) => {
					const sftp = acceptSftp() as unknown as SFTPWrapper;
					sftp.on("OPEN", (reqid: number, filename: string) => {
						if (behavior === "drop-on-open") {
							// Clean SSH disconnect without sending an SFTP response or TCP RST.
							client.end();
							return;
						}
						if (behavior === "drop-sftp-channel") {
							// Close only the SFTP subsystem channel without replying.
							sftp.end();
							return;
						}
						const handle = Buffer.from(`h-${nextHandleId++}`);
						openHandles.set(handle.toString("hex"), {
							path: filename,
							chunks: [],
						});
						sftp.handle(reqid, handle);
					});

					sftp.on(
						"WRITE",
						(reqid: number, handle: Buffer, _offset: number, data: Buffer) => {
							const entry = openHandles.get(handle.toString("hex"));
							if (!entry) {
								sftp.status(reqid, STATUS_CODE.FAILURE);
								return;
							}
							entry.chunks.push(Buffer.from(data));
							sftp.status(reqid, STATUS_CODE.OK);
						},
					);

					sftp.on("CLOSE", (reqid: number, handle: Buffer) => {
						const key = handle.toString("hex");
						const entry = openHandles.get(key);
						if (entry) {
							files.set(entry.path, Buffer.concat(entry.chunks));
							openHandles.delete(key);
						}
						sftp.status(reqid, STATUS_CODE.OK);
					});

					sftp.on(
						"EXTENDED",
						(reqid: number, extName: string, extData: Buffer) => {
							if (extName !== "posix-rename@openssh.com") {
								sftp.status(reqid, STATUS_CODE.OP_UNSUPPORTED);
								return;
							}
							const src = readString(extData, 0);
							const dst = readString(extData, src.nextOffset);
							const content = files.get(src.value);
							if (content === undefined) {
								sftp.status(reqid, STATUS_CODE.NO_SUCH_FILE);
								return;
							}
							files.set(dst.value, content);
							files.delete(src.value);
							sftp.status(reqid, STATUS_CODE.OK);
						},
					);

					sftp.on(
						"RENAME",
						(reqid: number, oldPath: string, newPath: string) => {
							const content = files.get(oldPath);
							if (content === undefined) {
								sftp.status(reqid, STATUS_CODE.NO_SUCH_FILE);
								return;
							}
							files.set(newPath, content);
							files.delete(oldPath);
							sftp.status(reqid, STATUS_CODE.OK);
						},
					);

					sftp.on("REMOVE", (reqid: number, filename: string) => {
						files.delete(filename);
						sftp.status(reqid, STATUS_CODE.OK);
					});
				});
			});
		});
	});

	await new Promise<void>((resolve) =>
		server.listen(0, "127.0.0.1", () => resolve()),
	);

	return {
		files,
		port: (server.address() as net.AddressInfo).port,
		close: () => new Promise<void>((resolve) => server.close(() => resolve())),
	};
};

describe("writeFileRemote over a real local ssh2 server", () => {
	let ssh: Awaited<ReturnType<typeof startSftpServer>> | null = null;

	const configureServer = (port: number) => {
		serverRow.value = {
			serverId: "remote-1",
			ipAddress: "127.0.0.1",
			port,
			username: "dokploy",
			sshKeyId: "key-1",
			sshKey: { privateKey: clientKey },
		};
	};

	beforeEach(() => {
		vi.clearAllMocks();
	});

	afterEach(async () => {
		if (ssh) {
			await ssh.close();
			ssh = null;
		}
	});

	it("rejects immediately when the SSH connection closes cleanly without an error event", async () => {
		ssh = await startSftpServer("drop-on-open");
		configureServer(ssh.port);

		const startedAt = Date.now();
		const error = await writeFileRemote(
			"remote-1",
			"/etc/dokploy/traefik/dynamic/app.yml",
			"http: {}\n",
			{ timeoutMs: 3_000 },
		).then(
			() => null,
			(err: unknown) => err,
		);
		const elapsedMs = Date.now() - startedAt;

		expect(error).toBeInstanceOf(WriteFileRemoteError);
		expect(error).not.toBeInstanceOf(CommandTimeoutError);
		expect(elapsedMs).toBeLessThan(2_000);
	});

	it("rejects immediately when the SFTP subsystem closes without replying", async () => {
		ssh = await startSftpServer("drop-sftp-channel");
		configureServer(ssh.port);

		const startedAt = Date.now();
		const error = await writeFileRemote(
			"remote-1",
			"/etc/dokploy/traefik/dynamic/app.yml",
			"http: {}\n",
			{ timeoutMs: 3_000 },
		).then(
			() => null,
			(err: unknown) => err,
		);
		const elapsedMs = Date.now() - startedAt;

		expect(error).toBeInstanceOf(WriteFileRemoteError);
		expect(error).not.toBeInstanceOf(CommandTimeoutError);
		expect(elapsedMs).toBeLessThan(2_000);
	});

	it("resolves cleanly after a successful atomic and inPlace write", async () => {
		ssh = await startSftpServer("write-ok");
		configureServer(ssh.port);

		await expect(
			writeFileRemote(
				"remote-1",
				"/etc/dokploy/traefik/dynamic/app.yml",
				"http:\n  routers: {}\n",
				{ timeoutMs: 3_000 },
			),
		).resolves.toBeUndefined();
		expect(
			ssh.files.get("/etc/dokploy/traefik/dynamic/app.yml")?.toString("utf8"),
		).toBe("http:\n  routers: {}\n");

		await expect(
			writeFileRemote(
				"remote-1",
				"/etc/dokploy/traefik/traefik.yml",
				"api: {}\n",
				{ inPlace: true, timeoutMs: 3_000 },
			),
		).resolves.toBeUndefined();
		expect(
			ssh.files.get("/etc/dokploy/traefik/traefik.yml")?.toString("utf8"),
		).toBe("api: {}\n");
	});
});
