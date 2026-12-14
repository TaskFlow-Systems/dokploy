import { utils } from "ssh2";
import { beforeEach, describe, expect, it, vi } from "vitest";

const { STATUS_CODE } = utils.sftp;

const state = vi.hoisted(() => {
	const writeFile = vi.fn();
	const extOpensshRename = vi.fn();
	const rename = vi.fn();
	const unlink = vi.fn();
	const end = vi.fn();
	return { writeFile, extOpensshRename, rename, unlink, end };
});

vi.mock("ssh2", async (importOriginal) => {
	const actual = await importOriginal<
		typeof import("ssh2") & { default?: typeof import("ssh2") }
	>();
	const { EventEmitter } = await import("node:events");
	class FakeClient extends EventEmitter {
		connect() {
			setImmediate(() => this.emit("ready"));
			return this;
		}
		sftp(cb: (err: Error | undefined, sftp: unknown) => void) {
			cb(undefined, {
				writeFile: state.writeFile,
				ext_openssh_rename: state.extOpensshRename,
				rename: state.rename,
				unlink: state.unlink,
			});
		}
		end() {
			state.end();
		}
	}
	return {
		...actual,
		Client: FakeClient,
		utils: actual.utils ?? actual.default?.utils,
	};
});

vi.mock("@dokploy/server/services/server", () => ({
	findServerById: vi.fn(async (serverId: string) => ({
		serverId,
		ipAddress: "10.0.0.1",
		port: 22,
		username: "deploy",
		sshKeyId: "key-1",
		sshKey: { privateKey: "private" },
	})),
}));

import { writeFileRemote } from "@dokploy/server/utils/process/execAsync";

const sftpError = (message: string, code: number) =>
	Object.assign(new Error(message), { code });

const mockTempWriteSuccess = () => {
	state.writeFile.mockImplementation(
		(
			_tmpPath: string,
			_content: string,
			_options: unknown,
			cb: (err?: Error | null) => void,
		) => cb(null),
	);
};

const mockUnlinkSuccess = () => {
	state.unlink.mockImplementation(
		(_target: string, cb: (err?: Error | null) => void) => cb(null),
	);
};

describe("writeFileRemote modes and atomic replacement", () => {
	beforeEach(() => {
		vi.clearAllMocks();
	});

	it("writes a 0600 sibling temp file with wx and replaces the target atomically", async () => {
		mockTempWriteSuccess();
		state.extOpensshRename.mockImplementation(
			(_src: string, _dst: string, cb: (err?: Error | null) => void) =>
				cb(null),
		);

		await writeFileRemote(
			"server-1",
			"/etc/dokploy/traefik/dynamic/middlewares.yml",
			"http: {}\n",
		);

		expect(state.writeFile).toHaveBeenCalledOnce();
		const [tmpPath, content, options] = state.writeFile.mock.calls[0]!;
		expect(tmpPath).toMatch(
			/^\/etc\/dokploy\/traefik\/dynamic\/\.middlewares\.yml\.tmp\.[0-9a-f]{12}$/,
		);
		expect(content).toBe("http: {}\n");
		expect(options).toEqual({ encoding: "utf8", flag: "wx", mode: 0o600 });
		expect(state.extOpensshRename).toHaveBeenCalledWith(
			tmpPath,
			"/etc/dokploy/traefik/dynamic/middlewares.yml",
			expect.any(Function),
		);
		expect(state.unlink).not.toHaveBeenCalled();
	});

	it("falls back to SFTP rename when posix-rename throws synchronously", async () => {
		mockTempWriteSuccess();
		state.extOpensshRename.mockImplementation(() => {
			throw new Error("Server does not support this extended request");
		});
		state.rename
			.mockImplementationOnce(
				(_src: string, _dst: string, cb: (err?: Error | null) => void) =>
					cb(sftpError("Failure", STATUS_CODE.FAILURE)),
			)
			.mockImplementationOnce(
				(_src: string, _dst: string, cb: (err?: Error | null) => void) =>
					cb(null),
			);
		mockUnlinkSuccess();

		await writeFileRemote(
			"server-1",
			"/etc/dokploy/traefik/dynamic/app.yml",
			"http: {}\n",
		);

		const [tmpPath] = state.writeFile.mock.calls[0]!;
		expect(state.unlink).toHaveBeenCalledWith(
			"/etc/dokploy/traefik/dynamic/app.yml",
			expect.any(Function),
		);
		expect(state.rename).toHaveBeenLastCalledWith(
			tmpPath,
			"/etc/dokploy/traefik/dynamic/app.yml",
			expect.any(Function),
		);
	});

	it("falls back to SFTP rename when posix-rename callback returns OP_UNSUPPORTED", async () => {
		mockTempWriteSuccess();
		state.extOpensshRename.mockImplementation(
			(_src: string, _dst: string, cb: (err?: Error | null) => void) =>
				cb(sftpError("Unsupported", STATUS_CODE.OP_UNSUPPORTED)),
		);
		state.rename.mockImplementation(
			(_src: string, _dst: string, cb: (err?: Error | null) => void) =>
				cb(null),
		);

		await writeFileRemote(
			"server-1",
			"/etc/dokploy/traefik/dynamic/app.yml",
			"http: {}\n",
		);

		const [tmpPath] = state.writeFile.mock.calls[0]!;
		expect(state.rename).toHaveBeenCalledWith(
			tmpPath,
			"/etc/dokploy/traefik/dynamic/app.yml",
			expect.any(Function),
		);
		expect(state.unlink).not.toHaveBeenCalled();
	});

	it("keeps target untouched and unlinks only tmpPath when posix-rename fails with a non-OP_UNSUPPORTED error", async () => {
		mockTempWriteSuccess();
		mockUnlinkSuccess();
		state.extOpensshRename.mockImplementation(
			(_src: string, _dst: string, cb: (err?: Error | null) => void) =>
				cb(sftpError("Permission denied", STATUS_CODE.PERMISSION_DENIED)),
		);

		await expect(
			writeFileRemote(
				"server-1",
				"/etc/dokploy/traefik/dynamic/middlewares.yml",
				"http: {}\n",
			),
		).rejects.toThrow("Permission denied");

		const [tmpPath] = state.writeFile.mock.calls[0]!;
		expect(state.rename).not.toHaveBeenCalled();
		expect(state.unlink).toHaveBeenCalledTimes(1);
		expect(state.unlink).toHaveBeenCalledWith(tmpPath, expect.any(Function));
	});

	it("does not unlink target when fallback rename fails with a non-FAILURE error", async () => {
		mockTempWriteSuccess();
		mockUnlinkSuccess();
		state.extOpensshRename.mockImplementation(() => {
			throw new Error("Server does not support this extended request");
		});
		state.rename.mockImplementation(
			(_src: string, _dst: string, cb: (err?: Error | null) => void) =>
				cb(sftpError("Permission denied", STATUS_CODE.PERMISSION_DENIED)),
		);

		await expect(
			writeFileRemote(
				"server-1",
				"/etc/dokploy/traefik/dynamic/middlewares.yml",
				"http: {}\n",
			),
		).rejects.toThrow("Permission denied");

		const [tmpPath] = state.writeFile.mock.calls[0]!;
		expect(state.unlink).toHaveBeenCalledTimes(1);
		expect(state.unlink).toHaveBeenCalledWith(tmpPath, expect.any(Function));
	});

	it("unlinks tmpPath and propagates error when final fallback rename fails", async () => {
		mockTempWriteSuccess();
		mockUnlinkSuccess();
		state.extOpensshRename.mockImplementation(() => {
			throw new Error("Server does not support this extended request");
		});
		state.rename
			.mockImplementationOnce(
				(_src: string, _dst: string, cb: (err?: Error | null) => void) =>
					cb(sftpError("Failure", STATUS_CODE.FAILURE)),
			)
			.mockImplementationOnce(
				(_src: string, _dst: string, cb: (err?: Error | null) => void) =>
					cb(sftpError("Disk full", STATUS_CODE.FAILURE)),
			);

		await expect(
			writeFileRemote(
				"server-1",
				"/etc/dokploy/traefik/dynamic/middlewares.yml",
				"http: {}\n",
			),
		).rejects.toThrow("Disk full");

		const [tmpPath] = state.writeFile.mock.calls[0]!;
		expect(state.unlink).toHaveBeenCalledTimes(2);
		expect(state.unlink).toHaveBeenNthCalledWith(
			1,
			"/etc/dokploy/traefik/dynamic/middlewares.yml",
			expect.any(Function),
		);
		expect(state.unlink).toHaveBeenNthCalledWith(
			2,
			tmpPath,
			expect.any(Function),
		);
	});

	it("unlinks the temp file when writing fails", async () => {
		state.writeFile.mockImplementation(
			(
				_tmpPath: string,
				_content: string,
				_options: unknown,
				cb: (err?: Error | null) => void,
			) => cb(new Error("ENOSPC")),
		);
		mockUnlinkSuccess();

		await expect(
			writeFileRemote(
				"server-1",
				"/etc/dokploy/traefik/dynamic/middlewares.yml",
				"http: {}\n",
			),
		).rejects.toThrow("ENOSPC");

		const [tmpPath] = state.writeFile.mock.calls[0]!;
		expect(state.unlink).toHaveBeenCalledWith(tmpPath, expect.any(Function));
	});

	it("writes in place when inPlace is true", async () => {
		mockTempWriteSuccess();

		await writeFileRemote(
			"server-1",
			"/etc/dokploy/traefik/traefik.yml",
			"api: {}\n",
			{ inPlace: true },
		);

		expect(state.writeFile).toHaveBeenCalledWith(
			"/etc/dokploy/traefik/traefik.yml",
			"api: {}\n",
			{ encoding: "utf8", mode: 0o600 },
			expect.any(Function),
		);
		expect(state.extOpensshRename).not.toHaveBeenCalled();
	});
});
