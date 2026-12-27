import { exec, execFile, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import path from "node:path";
import util from "node:util";
import { assertDecrypted } from "@dokploy/server/lib/encryption";
import { findServerById } from "@dokploy/server/services/server";
import { resolveServerDestinationHost } from "@dokploy/server/utils/servers/destination";
import ssh2, { Client, type ClientChannel, type SFTPWrapper } from "ssh2";
import { ExecError } from "./ExecError";
import { SSH_KEEPALIVE } from "./ssh-keepalive";
import { openSshChannel } from "./sshPool";

// Alias kept for callers and tests written against the upstream name.
export const sshKeepalive = SSH_KEEPALIVE;

export class WriteFileRemoteError extends Error {
	constructor(
		message: string,
		public readonly context: {
			remotePath: string;
			serverId: string;
			originalError: Error;
		},
	) {
		super(message);
		this.name = "WriteFileRemoteError";
	}
}

// Re-export ExecError for easier imports
export { ExecError } from "./ExecError";

const execAsyncBase = util.promisify(exec);

type ExecErrorLike = Error & {
	code?: number | string;
	stdout?: Buffer | string;
	stderr?: Buffer | string;
};

export class CommandTimeoutError extends Error {
	readonly timeoutMs: number;

	constructor(timeoutMs: number) {
		super(`Command timed out after ${timeoutMs} ms`);
		this.name = "CommandTimeoutError";
		this.timeoutMs = timeoutMs;
	}
}

const MAX_TIMED_OUTPUT_BYTES = 8 * 1024 * 1024;

const isEpipeError = (error: unknown) =>
	error instanceof Error && (error as NodeJS.ErrnoException).code === "EPIPE";

// exec only kills the shell on timeout, and a grandchild such as docker logs
// keeps running. A detached process group lets the whole tree be killed.
// Using spawn also lets stdin carry secrets without placing them in argv.
const execWithSpawn = (
	command: string,
	options: {
		cwd?: string;
		env?: NodeJS.ProcessEnv;
		shell?: string;
		timeoutMs?: number;
		maxBuffer?: number;
		input?: string | Buffer;
	},
): Promise<{ stdout: string; stderr: string }> =>
	new Promise((resolve, reject) => {
		const useDetached = options.timeoutMs !== undefined;
		const child = spawn(options.shell || "/bin/sh", ["-c", command], {
			cwd: options.cwd,
			env: options.env,
			detached: useDetached,
			stdio: [options.input !== undefined ? "pipe" : "ignore", "pipe", "pipe"],
		});
		const outputLimit = options.maxBuffer ?? MAX_TIMED_OUTPUT_BYTES;
		let stdout = "";
		let stderr = "";
		let settled = false;
		const killTree = () => {
			try {
				if (useDetached && child.pid) {
					process.kill(-child.pid, "SIGKILL");
				} else {
					child.kill("SIGKILL");
				}
			} catch {
				child.kill("SIGKILL");
			}
		};
		const timer =
			options.timeoutMs !== undefined
				? setTimeout(() => {
						if (settled) {
							return;
						}
						settled = true;
						killTree();
						reject(new CommandTimeoutError(options.timeoutMs!));
					}, options.timeoutMs)
				: undefined;
		const append = (current: string, chunk: Buffer) =>
			current.length >= outputLimit ? current : current + chunk.toString();
		child.stdout?.on("data", (chunk: Buffer) => {
			stdout = append(stdout, chunk);
		});
		child.stderr?.on("data", (chunk: Buffer) => {
			stderr = append(stderr, chunk);
		});
		child.on("error", (error) => {
			if (settled) {
				return;
			}
			settled = true;
			clearTimeout(timer);
			reject(
				new ExecError(`Command execution error: ${error.message}`, {
					command,
					stdout,
					stderr,
					originalError: error,
				}),
			);
		});
		child.on("close", (code) => {
			if (settled) {
				return;
			}
			settled = true;
			clearTimeout(timer);
			if (code === 0) {
				resolve({ stdout, stderr });
				return;
			}
			reject(
				new ExecError(`Command execution failed: exit code ${code}`, {
					command,
					stdout,
					stderr,
					exitCode: code ?? undefined,
				}),
			);
		});
		if (options.input !== undefined && child.stdin) {
			child.stdin.on("error", (error) => {
				// A command that exits before reading all of stdin triggers EPIPE;
				// letting close settle preserves its exit code and stderr.
				if (isEpipeError(error) || settled) {
					return;
				}
				settled = true;
				clearTimeout(timer);
				reject(
					new ExecError(`Command stdin error: ${error.message}`, {
						command,
						stdout,
						stderr,
						originalError: error,
					}),
				);
			});
			child.stdin.end(options.input);
		}
	});
// Node embeds the full command in error.message; it may carry secrets.
const withoutCommand = (message: string, command: string) =>
	message.split(command).join("[command omitted]");

export const execAsync = async (
	command: string,
	options?: {
		cwd?: string;
		env?: NodeJS.ProcessEnv;
		shell?: string;
		timeoutMs?: number;
		maxBuffer?: number;
		input?: string | Buffer;
	},
): Promise<{ stdout: string; stderr: string }> => {
	if (options?.timeoutMs !== undefined || options?.input !== undefined) {
		return execWithSpawn(command, options);
	}
	try {
		const result = await execAsyncBase(command, options);
		return {
			stdout: result.stdout.toString(),
			stderr: result.stderr.toString(),
		};
	} catch (error) {
		if (error instanceof Error) {
			const execError = error as NodeJS.ErrnoException & {
				stdout?: unknown;
				stderr?: unknown;
			};
			const exitCode =
				typeof execError.code === "number" ? execError.code : undefined;
			const stdout = execError.stdout?.toString() || "";
			const stderr = execError.stderr?.toString() || "";

			throw new ExecError(
				`Command execution failed: ${withoutCommand(error.message, command)}`,
				{
					command,
					stdout,
					stderr,
					exitCode,
					originalError: error,
				},
			);
		}
		throw error;
	}
};

interface ExecOptions {
	cwd?: string;
	env?: NodeJS.ProcessEnv;
	shell?: string;
	input?: string | Buffer;
}

export const execAsyncStream = (
	command: string,
	onData?: (data: string) => void,
	options: ExecOptions = {},
): Promise<{ stdout: string; stderr: string }> => {
	if (options.input !== undefined) {
		return new Promise((resolve, reject) => {
			let stdoutComplete = "";
			let stderrComplete = "";
			let settled = false;

			const childProcess = spawn(options.shell || "/bin/sh", ["-c", command], {
				cwd: options.cwd,
				env: options.env,
				stdio: ["pipe", "pipe", "pipe"],
			});

			childProcess.stdout.on("data", (data: Buffer | string) => {
				const stringData = data.toString();
				stdoutComplete += stringData;
				onData?.(stringData);
			});

			childProcess.stderr.on("data", (data: Buffer | string) => {
				const stringData = data.toString();
				stderrComplete += stringData;
				onData?.(stringData);
			});

			childProcess.on("error", (error) => {
				if (settled) {
					return;
				}
				settled = true;
				reject(
					new ExecError(`Command execution error: ${error.message}`, {
						command,
						stdout: stdoutComplete,
						stderr: stderrComplete,
						originalError: error,
					}),
				);
			});

			childProcess.on("close", (code) => {
				if (settled) {
					return;
				}
				settled = true;
				if (code === 0) {
					resolve({ stdout: stdoutComplete, stderr: stderrComplete });
					return;
				}
				reject(
					new ExecError(`Command execution failed: exit code ${code}`, {
						command,
						stdout: stdoutComplete,
						stderr: stderrComplete,
						exitCode: code ?? undefined,
					}),
				);
			});

			childProcess.stdin.on("error", (error) => {
				if (isEpipeError(error) || settled) {
					return;
				}
				settled = true;
				reject(
					new ExecError(`Command stdin error: ${error.message}`, {
						command,
						stdout: stdoutComplete,
						stderr: stderrComplete,
						originalError: error,
					}),
				);
			});
			childProcess.stdin.end(options.input);
		});
	}

	return new Promise((resolve, reject) => {
		let stdoutComplete = "";
		let stderrComplete = "";

		const childProcess = exec(command, options, (error) => {
			if (error) {
				reject(
					new ExecError(
						`Command execution failed: ${withoutCommand(error.message, command)}`,
						{
							command,
							stdout: stdoutComplete,
							stderr: stderrComplete,
							exitCode: typeof error.code === "number" ? error.code : undefined,
							originalError: error,
						},
					),
				);
				return;
			}
			resolve({ stdout: stdoutComplete, stderr: stderrComplete });
		});

		childProcess.stdout?.on("data", (data: Buffer | string) => {
			const stringData = data.toString();
			stdoutComplete += stringData;
			if (onData) {
				onData(stringData);
			}
		});

		childProcess.stderr?.on("data", (data: Buffer | string) => {
			const stringData = data.toString();
			stderrComplete += stringData;
			if (onData) {
				onData(stringData);
			}
		});

		childProcess.on("error", (error) => {
			console.log(error);
			reject(
				new ExecError(`Command execution error: ${error.message}`, {
					command,
					stdout: stdoutComplete,
					stderr: stderrComplete,
					originalError: error,
				}),
			);
		});
	});
};

export const execFileAsync = async (
	command: string,
	args: string[],
	options: {
		input?: string | Buffer;
		timeoutMs?: number;
		env?: NodeJS.ProcessEnv;
	} = {},
): Promise<{ stdout: string; stderr: string }> => {
	const execFileOptions: { timeout?: number; env?: NodeJS.ProcessEnv } = {};
	if (options.timeoutMs !== undefined) {
		execFileOptions.timeout = options.timeoutMs;
	}
	if (options.env !== undefined) {
		execFileOptions.env = options.env;
	}
	const child =
		Object.keys(execFileOptions).length === 0
			? execFile(command, args)
			: execFile(command, args, execFileOptions);

	return new Promise((resolve, reject) => {
		let stdout = "";
		let stderr = "";
		let settled = false;

		child.stdout?.on("data", (data) => {
			stdout += data.toString();
		});

		child.stderr?.on("data", (data) => {
			stderr += data.toString();
		});

		child.on("close", (code) => {
			if (settled) {
				return;
			}
			settled = true;
			if (child.killed && options.timeoutMs !== undefined) {
				reject(new Error(`Command timed out after ${options.timeoutMs} ms`));
			} else if (code === 0) {
				resolve({ stdout, stderr });
			} else {
				reject(
					new Error(`Command failed with code ${code}. Stderr: ${stderr}`),
				);
			}
		});

		child.on("error", (error) => {
			if (settled) {
				return;
			}
			settled = true;
			reject(error);
		});

		if (options.input !== undefined && child.stdin) {
			child.stdin.on("error", (error) => {
				if (isEpipeError(error) || settled) {
					return;
				}
				settled = true;
				reject(error);
			});
			child.stdin.end(options.input);
		}
	});
};

export const execAsyncRemote = async (
	serverId: string | null,
	command: string,
	onData?: (data: string) => void,
	options: { timeoutMs?: number; input?: string | Buffer } = {},
): Promise<{ stdout: string; stderr: string }> => {
	if (!serverId) return { stdout: "", stderr: "" };
	const server = await findServerById(serverId);
	if (!server.sshKeyId) throw new Error("No SSH key available for this server");
	const privateKey = assertDecrypted(
		server.sshKey?.privateKey,
		"SSH private key",
	);
	const host = await resolveServerDestinationHost(server);

	const toExecError = (err: Error & { level?: string }) => {
		if (err.level === "client-authentication") {
			const technicalDetail = `Error: ${err.message} ${err.level}`;
			const friendlyMessage = [
				"",
				"❌ Couldn't connect to your server — the SSH key was not accepted.",
				"",
				"This usually means the key doesn't match what's on the server, or the key format is invalid.",
				"",
				`Technical details: ${technicalDetail}`,
				"",
				"💡 Hints:",
				"  • Check that the SSH key you added in Dokploy is the same one installed on the server (e.g. in ~/.ssh/authorized_keys).",
				"  • Try generating a new SSH key in Dokploy and add only the public key to the server, then try again.",
				"  • Make sure to follow the instructions on the Setup Server Button on the SSH Keys tab and then click on deployments tab and check the logs for more details.",
			].join("\n");
			onData?.(friendlyMessage);
			return new ExecError(
				`Authentication failed: Invalid SSH private key. ${friendlyMessage}`,
				{ command, serverId, originalError: err },
			);
		}
		const errorMsg = `SSH connection error: ${err.message}`;
		onData?.(errorMsg);
		return new ExecError(errorMsg, { command, serverId, originalError: err });
	};

	// Long builds, stdin transfers (age restore, wrapped build scripts), and
	// commands with explicit panel timeouts stay on a dedicated ssh2.Client so
	// they cannot fate-share or drop shared control-plane channels.
	if (options.input !== undefined || options.timeoutMs !== undefined) {
		let stdout = "";
		let stderr = "";
		return new Promise((resolve, reject) => {
			const conn = new Client();
			let settled = false;
			let timer: ReturnType<typeof setTimeout> | undefined;
			if (options.timeoutMs !== undefined) {
				const timeoutMs = options.timeoutMs;
				timer = setTimeout(() => {
					if (settled) {
						return;
					}
					settled = true;
					conn.destroy();
					reject(new CommandTimeoutError(timeoutMs));
				}, timeoutMs);
			}

			sleep(1000);
			conn
				.once("ready", () => {
					conn.exec(command, (err, stream) => {
						if (err) {
							if (settled) {
								return;
							}
							settled = true;
							clearTimeout(timer);
							conn.end();
							onData?.(err.message);
							reject(
								new ExecError(
									`Remote command execution failed: ${err.message}`,
									{
										command,
										serverId,
										originalError: err,
									},
								),
							);
							return;
						}
						stream
							.on(
								"close",
								(code: number | null | undefined, _signal: string) => {
									if (settled) {
										return;
									}
									settled = true;
									clearTimeout(timer);
									conn.end();
									if (code === 0) {
										resolve({ stdout, stderr });
									} else {
										const exitCode = code ?? undefined;
										reject(
											new ExecError(
												exitCode === undefined
													? "Remote command ended without an exit code: the connection closed or the command was killed"
													: `Remote command failed with exit code ${exitCode}`,
												{
													command,
													stdout,
													stderr,
													exitCode,
													serverId,
												},
											),
										);
									}
								},
							)
							.on("data", (data: Buffer | string) => {
								stdout += data.toString();
								onData?.(data.toString());
							})
							.stderr.on("data", (data: Buffer | string) => {
								stderr += data.toString();
								onData?.(data.toString());
							});
						if (options.input !== undefined) {
							stream.on("error", (error: Error) => {
								if (isEpipeError(error) || settled) {
									return;
								}
								settled = true;
								clearTimeout(timer);
								conn.end();
								reject(error);
							});
							stream.end(options.input);
						}
					});
				})
				.on("error", (err) => {
					if (settled) {
						return;
					}
					settled = true;
					clearTimeout(timer);
					conn.end();
					reject(toExecError(err));
				})
				.connect({
					host,
					port: server.port,
					username: server.username,
					privateKey,
					timeout: 99999,
					...SSH_KEEPALIVE,
				});
		});
	}

	const { client, channel } = await openSshChannel<ClientChannel>(
		server,
		(client, done) => client.exec(command, done),
	).catch((err) => {
		throw toExecError(err);
	});

	return new Promise((resolve, reject) => {
		let stdout = "";
		let stderr = "";
		let settled = false;
		const onConnectionError = (err: Error) => {
			if (settled) {
				return;
			}
			settled = true;
			reject(toExecError(err));
		};
		client.once("error", onConnectionError);

		channel
			.on("close", (code: number | null | undefined) => {
				client.off("error", onConnectionError);
				if (settled) {
					return;
				}
				settled = true;
				if (code === 0) {
					resolve({ stdout, stderr });
				} else {
					const exitCode = code ?? undefined;
					reject(
						new ExecError(
							exitCode === undefined
								? "Remote command ended without an exit code: the connection closed or the command was killed"
								: `Remote command failed with exit code ${exitCode}`,
							{
								command,
								stdout,
								stderr,
								exitCode,
								serverId,
							},
						),
					);
				}
			})
			.on("data", (data: Buffer) => {
				stdout += data.toString();
				onData?.(data.toString());
			})
			.stderr.on("data", (data: Buffer) => {
				stderr += data.toString();
				onData?.(data.toString());
			});
	});
};

export type WriteFileRemoteOptions = {
	mode?: number;
	inPlace?: boolean;
	/** Rejects with CommandTimeoutError and drops the connection. */
	timeoutMs?: number;
};

const replaceRemoteFile = (
	sftp: SFTPWrapper,
	tmpPath: string,
	remotePath: string,
	callback: (err?: Error | null) => void,
) => {
	const { FAILURE, OP_UNSUPPORTED } = ssh2.utils.sftp.STATUS_CODE;
	const fallbackRename = () => {
		sftp.rename(tmpPath, remotePath, (renameErr) => {
			if (!renameErr) {
				callback(null);
				return;
			}
			// SFTP v3 RENAME returns FAILURE when the destination exists; only unlink then.
			if ((renameErr as Error & { code?: number }).code !== FAILURE) {
				callback(renameErr);
				return;
			}
			sftp.unlink(remotePath, (unlinkErr) => {
				if (unlinkErr) {
					callback(renameErr);
					return;
				}
				sftp.rename(tmpPath, remotePath, callback);
			});
		});
	};

	try {
		sftp.ext_openssh_rename(tmpPath, remotePath, (err) => {
			if (!err) {
				callback(null);
				return;
			}
			if ((err as Error & { code?: number }).code === OP_UNSUPPORTED) {
				fallbackRename();
				return;
			}
			callback(err);
		});
	} catch {
		fallbackRename();
	}
};

export const writeFileRemote = async (
	serverId: string,
	remotePath: string,
	content: string,
	options?: WriteFileRemoteOptions,
): Promise<void> => {
	const server = await findServerById(serverId);
	if (!server.sshKeyId) throw new Error("No SSH key available for this server");
	const privateKey = assertDecrypted(
		server.sshKey?.privateKey,
		"SSH private key",
	);
	const mode = options?.mode ?? 0o600;

	const host = await resolveServerDestinationHost(server);

	return new Promise((resolvePromise, rejectPromise) => {
		const conn = new Client();
		let settled = false;
		let timer: ReturnType<typeof setTimeout> | undefined;
		const settle = (action: () => void) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			action();
		};
		const resolve = () => settle(resolvePromise);
		const reject = (error: Error) => settle(() => rejectPromise(error));
		if (options?.timeoutMs !== undefined) {
			const { timeoutMs } = options;
			timer = setTimeout(() => {
				reject(new CommandTimeoutError(timeoutMs));
				conn.destroy();
			}, timeoutMs);
		}
		conn
			.once("ready", () => {
				conn.sftp((err, sftp) => {
					if (err) {
						reject(
							new WriteFileRemoteError(`SFTP session failed: ${err.message}`, {
								remotePath,
								serverId,
								originalError: err,
							}),
						);
						conn.end();
						return;
					}
					const finish = (writeErr?: Error | null) => {
						if (writeErr) {
							reject(
								new WriteFileRemoteError(
									`Failed to write remote file ${remotePath}: ${writeErr.message}`,
									{ remotePath, serverId, originalError: writeErr },
								),
							);
						} else {
							resolve();
						}
						conn.end();
					};
					if (typeof sftp.once === "function") {
						sftp.once("close", () => {
							const closeError = new Error(
								"SFTP session closed before remote file write completed",
							);
							reject(
								new WriteFileRemoteError(
									`SFTP session closed while writing ${remotePath}`,
									{
										remotePath,
										serverId,
										originalError: closeError,
									},
								),
							);
							conn.end();
						});
					}

					if (options?.inPlace) {
						sftp.writeFile(
							remotePath,
							content,
							{ encoding: "utf8", mode },
							finish,
						);
						return;
					}

					const dir = path.posix.dirname(remotePath);
					const base = path.posix.basename(remotePath);
					const prefix = base.startsWith(".") ? base : `.${base}`;
					const tmpPath = path.posix.join(
						dir,
						`${prefix}.tmp.${randomBytes(6).toString("hex")}`,
					);

					// Write a new 0600 sibling and rename over the target so existing 0644 files tighten too.
					sftp.writeFile(
						tmpPath,
						content,
						{ encoding: "utf8", flag: "wx", mode },
						(writeErr) => {
							if (writeErr) {
								sftp.unlink(tmpPath, () => finish(writeErr));
								return;
							}
							replaceRemoteFile(sftp, tmpPath, remotePath, (renameErr) => {
								if (renameErr) {
									sftp.unlink(tmpPath, () => finish(renameErr));
									return;
								}
								finish(null);
							});
						},
					);
				});
			})
			.on("error", (err) => {
				reject(
					new WriteFileRemoteError(`SSH connection error: ${err.message}`, {
						remotePath,
						serverId,
						originalError: err,
					}),
				);
				conn.end();
			})
			.on("close", () => {
				const closeError = new Error(
					"SSH connection closed before remote file write completed",
				);
				reject(
					new WriteFileRemoteError(
						`SSH connection closed while writing ${remotePath}`,
						{
							remotePath,
							serverId,
							originalError: closeError,
						},
					),
				);
			})
			.connect({
				host,
				port: server.port,
				username: server.username,
				privateKey,
				timeout: 99999,
				...SSH_KEEPALIVE,
			});
	});
};

export const sleep = (ms: number) => {
	return new Promise((resolve) => setTimeout(resolve, ms));
};
