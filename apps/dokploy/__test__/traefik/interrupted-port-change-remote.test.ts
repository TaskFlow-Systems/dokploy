import { spawnSync } from "node:child_process";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
	traefikRoot: "",
	getRemoteDocker: vi.fn(),
	findServerById: vi.fn(),
	getAccessibleServerIds: vi.fn(),
	readPorts: vi.fn(),
	writeTraefikSetup: vi.fn(),
	audit: vi.fn(),
}));

vi.mock("@dokploy/server/db", () => ({ db: {} }));

vi.mock("@dokploy/server/constants", async (importOriginal) => ({
	...(await importOriginal<typeof import("@dokploy/server/constants")>()),
	IS_CLOUD: false,
	paths: () => ({
		BASE_PATH: path.dirname(mocks.traefikRoot),
		MAIN_TRAEFIK_PATH: mocks.traefikRoot,
		DYNAMIC_TRAEFIK_PATH: path.join(mocks.traefikRoot, "dynamic"),
	}),
}));

vi.mock("@dokploy/server/utils/servers/remote-docker", () => ({
	getRemoteDocker: mocks.getRemoteDocker,
}));

vi.mock("@dokploy/server/services/server", () => ({
	findServerById: mocks.findServerById,
	getAccessibleServerIds: mocks.getAccessibleServerIds,
}));

vi.mock("@dokploy/server/services/settings", async (importOriginal) => ({
	...(await importOriginal<
		typeof import("@dokploy/server/services/settings")
	>()),
	readPorts: mocks.readPorts,
	writeTraefikSetup: mocks.writeTraefikSetup,
}));

vi.mock("@dokploy/server/services/domain-overview", () => ({
	assertNoTraefikDeletion: vi.fn(async () => undefined),
}));

vi.mock("@dokploy/server/lib/auth", () => ({
	validateRequest: vi.fn(),
	validateApiRequest: vi.fn(),
}));

vi.mock("@/server/api/utils/audit", () => ({
	audit: mocks.audit,
}));

vi.mock("@/server/queues/queueSetup", () => ({
	cleanAllDeploymentQueue: vi.fn(),
}));

vi.mock("@/server/utils/backup", () => ({
	removeJob: vi.fn(),
	schedule: vi.fn(),
}));

import {
	acquireTraefikOperation,
	getTraefikOperationMarkerPath,
	getTraefikOperationsDir,
	listTraefikOperationMarkers,
	runningTraefikOperation,
} from "@dokploy/server/setup/traefik-operation-lock";
import {
	restoreInterruptedTraefik,
	restoreInterruptedTraefikOnStartup,
	TRAEFIK_STARTUP_RESTORE_SSH_TIMEOUT_MS,
} from "@dokploy/server/setup/traefik-setup";
import { buildFilesystemCopyCommand } from "@dokploy/server/utils/backups/filesystem-copy";
import { settingsRouter } from "@/server/api/routers/settings";

const createAdminCaller = () =>
	settingsRouter.createCaller({
		session: { userId: "user-1", activeOrganizationId: "org-1" },
		user: { id: "user-1", email: "admin@example.com", role: "admin" },
	} as Parameters<typeof settingsRouter.createCaller>[0]);

const hasRsync = spawnSync("sh", ["-c", "command -v rsync"]).status === 0;

interface ContainerSpec {
	id: string;
	name: string;
	running: boolean;
	status?: string;
	ports?: Record<string, Array<{ HostPort: string }>>;
	image?: string;
	env?: string[];
}

interface FakeDockerHooks {
	onInspect?: (ref: string) => Promise<void> | void;
	onStop?: (ref: string) => Promise<void> | void;
}

const makeFakeDocker = (
	initial: ContainerSpec[],
	hooks: FakeDockerHooks = {},
) => {
	const containers = initial.map((c) => ({ ...c }));
	const actions: string[] = [];

	const find = (ref: string) => {
		const found = containers.find((c) => c.id === ref || c.name === ref);
		if (!found) {
			throw Object.assign(new Error(`No such container: ${ref}`), {
				statusCode: 404,
			});
		}
		return found;
	};

	const docker = {
		getContainer: (ref: string) => ({
			id: ref,
			inspect: async () => {
				await hooks.onInspect?.(ref);
				const c = find(ref);
				return {
					Id: c.id,
					State: {
						Running: c.running,
						Status: c.status ?? (c.running ? "running" : "exited"),
					},
					Config: {
						Image: c.image ?? "traefik:v3.6.25",
						Env: c.env ?? [],
					},
					HostConfig: {
						PortBindings: c.ports ?? {},
					},
				};
			},
			start: async () => {
				const c = find(ref);
				actions.push(`start ${c.id}`);
				c.running = true;
				c.status = "running";
			},
			stop: async () => {
				await hooks.onStop?.(ref);
				const c = find(ref);
				actions.push(`stop ${c.id}`);
				c.running = false;
				c.status = "exited";
			},
			rename: async ({ name }: { name: string }) => {
				const c = find(ref);
				actions.push(`rename ${c.id} -> ${name}`);
				c.name = name;
			},
			remove: async () => {
				const c = find(ref);
				actions.push(`remove ${c.id}`);
				containers.splice(containers.indexOf(c), 1);
			},
		}),
	};

	return { docker, containers, actions };
};

const flushMicrotasks = async () => {
	for (let i = 0; i < 40; i++) {
		await Promise.resolve();
	}
};

describe("interrupted Traefik port change markers and remote startup recovery", () => {
	let tempDir = "";

	beforeEach(() => {
		vi.clearAllMocks();
		tempDir = mkdtempSync(path.join(tmpdir(), "traefik-op-markers-"));
		mocks.traefikRoot = path.join(tempDir, "traefik");
		mkdirSync(mocks.traefikRoot, { recursive: true });
		mocks.getAccessibleServerIds.mockResolvedValue(
			new Set(["server-1", "server-busy", "server-mid", "server-remote"]),
		);
		mocks.readPorts.mockResolvedValue([]);
		mocks.writeTraefikSetup.mockResolvedValue(undefined);
		mocks.audit.mockResolvedValue(undefined);
	});

	afterEach(() => {
		vi.useRealTimers();
		vi.restoreAllMocks();
		const g = globalThis as unknown as {
			traefikOperationRunning?: Map<string, string>;
			traefikRecreateQueue?: Map<string, Promise<void>>;
		};
		g.traefikOperationRunning?.clear();
		g.traefikRecreateQueue?.clear();
		rmSync(tempDir, { recursive: true, force: true });
	});

	it("writes an atomic 0600 marker on acquire and removes it on release", () => {
		const release = acquireTraefikOperation("server-42", "port change");
		expect(release).not.toBeNull();

		const markerPath = getTraefikOperationMarkerPath("server-42");
		expect(existsSync(markerPath)).toBe(true);
		expect(statSync(markerPath).mode & 0o777).toBe(0o600);
		expect(JSON.parse(readFileSync(markerPath, "utf8"))).toEqual({
			serverId: "server-42",
			startedAt: expect.any(String),
			operation: "port change",
		});
		expect(listTraefikOperationMarkers()).toHaveLength(1);

		release?.();
		expect(existsSync(markerPath)).toBe(false);
		expect(listTraefikOperationMarkers()).toEqual([]);
	});

	it("excludes traefik/operations/ from panel filesystem backups", () => {
		const command = buildFilesystemCopyCommand("/etc/dokploy", "/tmp/backup");
		expect(command).toContain("--exclude='/traefik/operations/'");
	});

	it.skipIf(!hasRsync)(
		"omits traefik/operations/ when rsync copies panel files",
		() => {
			const base = path.join(tempDir, "etc-dokploy");
			const opsDir = path.join(base, "traefik", "operations");
			mkdirSync(opsDir, { recursive: true });
			writeFileSync(path.join(base, "traefik", "traefik.yml"), "api: {}\n");
			writeFileSync(
				path.join(opsDir, "server-1.json"),
				JSON.stringify({
					serverId: "server-1",
					startedAt: "2026-12-14T00:00:00.000Z",
					operation: "port change",
				}),
			);

			const dest = path.join(tempDir, "backup-out");
			mkdirSync(dest, { recursive: true });
			const result = spawnSync(
				"sh",
				["-c", buildFilesystemCopyCommand(base, dest)],
				{ encoding: "utf8" },
			);

			expect(result.status).toBe(0);
			expect(existsSync(path.join(dest, "traefik", "traefik.yml"))).toBe(true);
			expect(
				existsSync(path.join(dest, "traefik", "operations", "server-1.json")),
			).toBe(false);
		},
	);

	it("restores a remote server at startup, logs actions and unapplied ports, hides env secrets, and clears the marker", async () => {
		const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
		mkdirSync(getTraefikOperationsDir(), { recursive: true });
		const remoteMarkerPath = getTraefikOperationMarkerPath("server-remote");
		writeFileSync(
			remoteMarkerPath,
			JSON.stringify({
				serverId: "server-remote",
				startedAt: "2026-12-14T00:00:00.000Z",
				operation: "port change",
			}),
		);

		const localFake = makeFakeDocker([
			{ id: "local-ok", name: "dokploy-traefik", running: true },
		]);
		const remoteFake = makeFakeDocker([
			{
				id: "old-remote-1234",
				name: "dokploy-traefik",
				running: false,
				ports: {
					"443/tcp": [{ HostPort: "443" }],
				},
				env: ["CF_DNS_API_TOKEN=old-secret-value"],
			},
			{
				id: "next-remote-5678",
				name: "dokploy-traefik-next",
				running: false,
				status: "created",
				ports: {
					"443/tcp": [{ HostPort: "443" }],
					"8443/tcp": [{ HostPort: "8443" }],
				},
				env: ["CF_DNS_API_TOKEN=new-super-secret-token"],
			},
		]);

		mocks.findServerById.mockResolvedValue({
			serverId: "server-remote",
			name: "Edge Node",
		});
		mocks.getRemoteDocker.mockImplementation(
			async (serverId?: string | null) =>
				serverId === "server-remote" ? remoteFake.docker : localFake.docker,
		);

		await restoreInterruptedTraefikOnStartup();

		expect(mocks.getRemoteDocker).toHaveBeenCalledWith("server-remote", {
			timeoutMs: TRAEFIK_STARTUP_RESTORE_SSH_TIMEOUT_MS,
		});
		expect(remoteFake.actions).toEqual([
			"start old-remote-1234",
			"remove next-remote-5678",
		]);
		expect(remoteFake.containers).toEqual([
			expect.objectContaining({
				id: "old-remote-1234",
				name: "dokploy-traefik",
				running: true,
			}),
		]);
		expect(existsSync(remoteMarkerPath)).toBe(false);

		const logs = logSpy.mock.calls.map((args) => args.join(" ")).join("\n");
		expect(logs).toContain(
			"[traefik-restore] server Edge Node (server-remote)",
		);
		expect(logs).toContain("8443/tcp");
		expect(logs).toContain("environment variables differed");
		expect(logs).not.toContain("new-super-secret-token");
		expect(logs).not.toContain("old-secret-value");
	});

	it("deletes orphaned markers for servers that no longer exist in the database", async () => {
		const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
		mkdirSync(getTraefikOperationsDir(), { recursive: true });
		const orphanPath = getTraefikOperationMarkerPath("deleted-server");
		writeFileSync(
			orphanPath,
			JSON.stringify({
				serverId: "deleted-server",
				startedAt: "2026-12-14T00:00:00.000Z",
				operation: "port change",
			}),
		);

		const localFake = makeFakeDocker([]);
		mocks.getRemoteDocker.mockResolvedValue(localFake.docker);
		mocks.findServerById.mockRejectedValue(
			Object.assign(new Error("Server not found"), { code: "NOT_FOUND" }),
		);

		await expect(restoreInterruptedTraefikOnStartup()).resolves.toBeUndefined();

		expect(existsSync(orphanPath)).toBe(false);
		expect(
			logSpy.mock.calls.some((args) =>
				args
					.join(" ")
					.includes(
						"[traefik-restore] removing orphaned operation marker for missing server deleted-server",
					),
			),
		).toBe(true);
	});

	it("enforces the per-server SSH timeout on a hung Docker call without blocking other servers", async () => {
		vi.useFakeTimers();
		const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
		vi.spyOn(console, "log").mockImplementation(() => {});
		mkdirSync(getTraefikOperationsDir(), { recursive: true });
		const slowMarker = getTraefikOperationMarkerPath("server-slow");
		const fastMarker = getTraefikOperationMarkerPath("server-fast");
		writeFileSync(
			slowMarker,
			JSON.stringify({
				serverId: "server-slow",
				startedAt: "2026-12-14T00:00:00.000Z",
				operation: "port change",
			}),
		);
		writeFileSync(
			fastMarker,
			JSON.stringify({
				serverId: "server-fast",
				startedAt: "2026-12-14T00:00:00.000Z",
				operation: "port change",
			}),
		);

		let releaseSlowInspect!: () => void;
		const localFake = makeFakeDocker([]);
		const slowFake = makeFakeDocker(
			[{ id: "slow-backup", name: "dokploy-traefik-previous", running: false }],
			{
				onInspect: (ref) => {
					if (ref === "dokploy-traefik-next") {
						return new Promise<void>((resolve) => {
							releaseSlowInspect = resolve;
						});
					}
				},
			},
		);
		const fastFake = makeFakeDocker([
			{ id: "fast-old", name: "dokploy-traefik", running: false },
			{
				id: "fast-next",
				name: "dokploy-traefik-next",
				running: false,
				status: "created",
				ports: { "9000/tcp": [{ HostPort: "9000" }] },
			},
		]);

		mocks.findServerById.mockImplementation(async (serverId: string) => ({
			serverId,
			name: serverId === "server-slow" ? "Slow Node" : "Fast Node",
		}));
		mocks.getRemoteDocker.mockImplementation(
			async (serverId?: string | null) => {
				if (serverId === "server-slow") {
					return slowFake.docker;
				}
				if (serverId === "server-fast") {
					return fastFake.docker;
				}
				return localFake.docker;
			},
		);

		const run = restoreInterruptedTraefikOnStartup({ sshTimeoutMs: 15_000 });
		const outcome = run.then(
			() => null,
			(error: Error) => error,
		);
		await vi.advanceTimersByTimeAsync(15_000);
		const error = await outcome;

		expect(error).not.toBeNull();
		expect(error?.message).toContain("SSH restore timed out after 15000ms");
		expect(fastFake.actions).toEqual(["start fast-old", "remove fast-next"]);
		expect(existsSync(fastMarker)).toBe(false);
		expect(existsSync(slowMarker)).toBe(true);
		expect(
			errSpy.mock.calls.some((args) =>
				args.join(" ").includes("Slow Node (server-slow)"),
			),
		).toBe(true);

		releaseSlowInspect();
		await flushMicrotasks();
		expect(slowFake.actions).toEqual([]);
		expect(existsSync(slowMarker)).toBe(true);
	});

	it("rejects and keeps the marker on disk when remote Docker inspect fails with an SSH error", async () => {
		const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
		mkdirSync(getTraefikOperationsDir(), { recursive: true });
		const remoteMarker = getTraefikOperationMarkerPath("server-down");
		writeFileSync(
			remoteMarker,
			JSON.stringify({
				serverId: "server-down",
				startedAt: "2026-12-14T00:00:00.000Z",
				operation: "port change",
			}),
		);

		const localFake = makeFakeDocker([]);
		const failingRemote = makeFakeDocker([], {
			onInspect: () => {
				throw Object.assign(
					new Error("connect ECONNREFUSED 198.51.100.10:22"),
					{
						code: "ECONNREFUSED",
					},
				);
			},
		});

		mocks.findServerById.mockResolvedValue({
			serverId: "server-down",
			name: "Down Node",
		});
		mocks.getRemoteDocker.mockImplementation(
			async (serverId?: string | null) =>
				serverId === "server-down" ? failingRemote.docker : localFake.docker,
		);

		await expect(restoreInterruptedTraefikOnStartup()).rejects.toThrow(
			"connect ECONNREFUSED 198.51.100.10:22",
		);
		expect(existsSync(remoteMarker)).toBe(true);
		expect(runningTraefikOperation("server-down")).toBeNull();
		expect(
			errSpy.mock.calls.some((args) =>
				args.join(" ").includes("Down Node (server-down)"),
			),
		).toBe(true);
	});

	it("skips a server with a live operation at startup without touching its marker or containers", async () => {
		const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
		const releaseRemote = acquireTraefikOperation("server-busy", "port change");
		const releasePanel = acquireTraefikOperation(null, "reload");
		expect(releaseRemote).not.toBeNull();
		expect(releasePanel).not.toBeNull();

		const remoteMarker = getTraefikOperationMarkerPath("server-busy");
		const panelMarker = getTraefikOperationMarkerPath(null);
		expect(existsSync(remoteMarker)).toBe(true);
		expect(existsSync(panelMarker)).toBe(true);

		const remoteFake = makeFakeDocker([
			{ id: "live-backup", name: "dokploy-traefik-previous", running: false },
		]);
		const localFake = makeFakeDocker([
			{ id: "panel-backup", name: "dokploy-traefik-previous", running: false },
		]);
		mocks.getRemoteDocker.mockImplementation(
			async (serverId?: string | null) =>
				serverId === "server-busy" ? remoteFake.docker : localFake.docker,
		);

		await expect(restoreInterruptedTraefikOnStartup()).resolves.toBeUndefined();

		expect(mocks.getRemoteDocker).not.toHaveBeenCalled();
		expect(mocks.findServerById).not.toHaveBeenCalled();
		expect(remoteFake.actions).toEqual([]);
		expect(localFake.actions).toEqual([]);
		expect(existsSync(remoteMarker)).toBe(true);
		expect(existsSync(panelMarker)).toBe(true);
		expect(runningTraefikOperation("server-busy")).toBe("port change");
		expect(runningTraefikOperation(null)).toBe("reload");

		const logs = logSpy.mock.calls.map((args) => args.join(" ")).join("\n");
		expect(logs).toContain("panel: skipping startup restore");
		expect(logs).toContain("server server-busy: skipping startup restore");

		releaseRemote?.();
		releasePanel?.();
	});

	it("skips remote recovery when the marker disappears before the startup lock is acquired", async () => {
		mkdirSync(getTraefikOperationsDir(), { recursive: true });
		const vanishedMarker = getTraefikOperationMarkerPath("server-vanished");
		writeFileSync(
			vanishedMarker,
			JSON.stringify({
				serverId: "server-vanished",
				startedAt: "2026-12-14T00:00:00.000Z",
				operation: "port change",
			}),
		);

		const localFake = makeFakeDocker([], {
			onInspect: () => {
				// Simulate a live remote operation finishing and removing its marker
				// while the panel restore is still running.
				rmSync(vanishedMarker, { force: true });
			},
		});
		mocks.getRemoteDocker.mockResolvedValue(localFake.docker);

		await expect(restoreInterruptedTraefikOnStartup()).resolves.toBeUndefined();

		expect(mocks.findServerById).not.toHaveBeenCalled();
		expect(mocks.getRemoteDocker).toHaveBeenCalledTimes(1);
		expect(mocks.getRemoteDocker).toHaveBeenCalledWith(undefined);
	});

	it("rejects user Traefik operations with CONFLICT while startup recovery is running", async () => {
		mkdirSync(getTraefikOperationsDir(), { recursive: true });
		const remoteMarker = getTraefikOperationMarkerPath("server-1");
		writeFileSync(
			remoteMarker,
			JSON.stringify({
				serverId: "server-1",
				startedAt: "2026-12-14T00:00:00.000Z",
				operation: "port change",
			}),
		);

		let inspectEntered!: () => void;
		const inspectEnteredPromise = new Promise<void>((resolve) => {
			inspectEntered = resolve;
		});
		let resumeInspect!: () => void;
		const localFake = makeFakeDocker([]);
		const remoteFake = makeFakeDocker([], {
			onInspect: (ref) => {
				if (ref === "dokploy-traefik-next") {
					inspectEntered();
					return new Promise<void>((resolve) => {
						resumeInspect = resolve;
					});
				}
			},
		});
		mocks.findServerById.mockResolvedValue({
			serverId: "server-1",
			name: "Node 1",
		});
		mocks.getRemoteDocker.mockImplementation(
			async (serverId?: string | null) =>
				serverId === "server-1" ? remoteFake.docker : localFake.docker,
		);

		const startupRun = restoreInterruptedTraefikOnStartup();
		await inspectEnteredPromise;

		await expect(
			createAdminCaller().writeTraefikEnv({
				env: "FOO=bar",
				serverId: "server-1",
			}),
		).rejects.toMatchObject({
			code: "CONFLICT",
			message:
				"Traefik is busy on this server (startup recovery). Try again when it ends.",
		});
		expect(mocks.readPorts).not.toHaveBeenCalled();
		expect(mocks.writeTraefikSetup).not.toHaveBeenCalled();

		resumeInspect();
		await startupRun;
		expect(runningTraefikOperation("server-1")).toBeNull();
	});

	it("aborts without mutating when the deadline expires during inspect and releases the lock once settled", async () => {
		vi.useFakeTimers();
		const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
		const rejections: unknown[] = [];
		const onRejection = (reason: unknown) => rejections.push(reason);
		process.on("unhandledRejection", onRejection);

		try {
			mkdirSync(getTraefikOperationsDir(), { recursive: true });
			const remoteMarker = getTraefikOperationMarkerPath("server-1");
			writeFileSync(
				remoteMarker,
				JSON.stringify({
					serverId: "server-1",
					startedAt: "2026-12-14T00:00:00.000Z",
					operation: "port change",
				}),
			);

			let resumeInspect!: () => void;
			const localFake = makeFakeDocker([]);
			const remoteFake = makeFakeDocker(
				[{ id: "old-1", name: "dokploy-traefik-previous", running: true }],
				{
					onInspect: (ref) => {
						if (ref === "dokploy-traefik-next") {
							return new Promise<void>((resolve) => {
								resumeInspect = resolve;
							});
						}
					},
				},
			);
			mocks.findServerById.mockResolvedValue({
				serverId: "server-1",
				name: "Slow Inspect Node",
			});
			mocks.getRemoteDocker.mockImplementation(
				async (serverId?: string | null) =>
					serverId === "server-1" ? remoteFake.docker : localFake.docker,
			);

			const run = restoreInterruptedTraefikOnStartup({ sshTimeoutMs: 15_000 });
			const outcome = run.then(
				() => null,
				(error: Error) => error,
			);
			await vi.advanceTimersByTimeAsync(15_000);
			const error = await outcome;

			expect(error?.message).toContain("SSH restore timed out after 15000ms");
			expect(runningTraefikOperation("server-1")).toBe("startup recovery");
			expect(existsSync(remoteMarker)).toBe(true);

			resumeInspect();
			await flushMicrotasks();

			expect(remoteFake.actions).toEqual([]);
			expect(existsSync(remoteMarker)).toBe(true);
			expect(runningTraefikOperation("server-1")).toBeNull();
			expect(rejections).toEqual([]);
			expect(
				errSpy.mock.calls.some((args) =>
					args
						.join(" ")
						.includes("restore failed after startup wait timed out"),
				),
			).toBe(true);
		} finally {
			process.off("unhandledRejection", onRejection);
		}
	});

	it("counts recreateQueue wait toward the deadline and makes no mutating calls if expired", async () => {
		vi.useFakeTimers();
		vi.spyOn(console, "error").mockImplementation(() => {});
		mkdirSync(getTraefikOperationsDir(), { recursive: true });
		const remoteMarker = getTraefikOperationMarkerPath("server-1");
		writeFileSync(
			remoteMarker,
			JSON.stringify({
				serverId: "server-1",
				startedAt: "2026-12-14T00:00:00.000Z",
				operation: "port change",
			}),
		);

		let releaseEarlierQueueTask!: () => void;
		const localFake = makeFakeDocker([]);
		let remoteCalls = 0;
		const queuedFake = makeFakeDocker([], {
			onInspect: (ref) => {
				if (ref === "dokploy-traefik-next") {
					return new Promise<void>((resolve) => {
						releaseEarlierQueueTask = resolve;
					});
				}
			},
		});
		const remoteFake = makeFakeDocker([
			{ id: "old-queued", name: "dokploy-traefik-previous", running: false },
		]);
		mocks.findServerById.mockResolvedValue({
			serverId: "server-1",
			name: "Queued Node",
		});
		mocks.getRemoteDocker.mockImplementation(
			async (serverId?: string | null) => {
				if (serverId === "server-1") {
					remoteCalls += 1;
					return remoteCalls === 1 ? queuedFake.docker : remoteFake.docker;
				}
				return localFake.docker;
			},
		);

		// Occupy recreateQueue for server-1 without holding the in-memory op lock.
		const earlier = restoreInterruptedTraefik("server-1");
		await flushMicrotasks();

		const run = restoreInterruptedTraefikOnStartup({ sshTimeoutMs: 15_000 });
		const outcome = run.then(
			() => null,
			(error: Error) => error,
		);
		await vi.advanceTimersByTimeAsync(15_000);
		const error = await outcome;

		expect(error?.message).toContain("SSH restore timed out after 15000ms");
		expect(runningTraefikOperation("server-1")).toBe("startup recovery");

		releaseEarlierQueueTask();
		await earlier;
		await flushMicrotasks();

		expect(remoteFake.actions).toEqual([]);
		expect(existsSync(remoteMarker)).toBe(true);
		expect(runningTraefikOperation("server-1")).toBeNull();
	});

	it("finishes rename and start when the deadline expires after stop, holding the lock until done and clearing the marker", async () => {
		vi.useFakeTimers();
		const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
		vi.spyOn(console, "error").mockImplementation(() => {});
		mkdirSync(getTraefikOperationsDir(), { recursive: true });
		const remoteMarker = getTraefikOperationMarkerPath("server-mid");
		writeFileSync(
			remoteMarker,
			JSON.stringify({
				serverId: "server-mid",
				startedAt: "2026-12-14T00:00:00.000Z",
				operation: "port change",
			}),
		);

		let stopStarted!: () => void;
		const stopStartedPromise = new Promise<void>((resolve) => {
			stopStarted = resolve;
		});
		let resumeStop!: () => void;
		const localFake = makeFakeDocker([]);
		const remoteFake = makeFakeDocker(
			[{ id: "backup-mid", name: "dokploy-traefik-previous", running: true }],
			{
				onStop: () => {
					stopStarted();
					return new Promise<void>((resolve) => {
						resumeStop = resolve;
					});
				},
			},
		);
		mocks.findServerById.mockResolvedValue({
			serverId: "server-mid",
			name: "Midway Node",
		});
		mocks.getRemoteDocker.mockImplementation(
			async (serverId?: string | null) =>
				serverId === "server-mid" ? remoteFake.docker : localFake.docker,
		);

		const run = restoreInterruptedTraefikOnStartup({ sshTimeoutMs: 15_000 });
		const outcome = run.then(
			() => null,
			(error: Error) => error,
		);
		await stopStartedPromise;
		await vi.advanceTimersByTimeAsync(15_000);
		const error = await outcome;

		expect(error?.message).toContain("SSH restore timed out after 15000ms");
		expect(runningTraefikOperation("server-mid")).toBe("startup recovery");
		expect(existsSync(remoteMarker)).toBe(true);

		resumeStop();
		await flushMicrotasks();

		expect(remoteFake.actions).toEqual([
			"stop backup-mid",
			"rename backup-mid -> dokploy-traefik",
			"start backup-mid",
		]);
		expect(remoteFake.containers).toEqual([
			expect.objectContaining({
				id: "backup-mid",
				name: "dokploy-traefik",
				running: true,
			}),
		]);
		expect(existsSync(remoteMarker)).toBe(false);
		expect(runningTraefikOperation("server-mid")).toBeNull();
		expect(
			logSpy.mock.calls.some((args) =>
				args
					.join(" ")
					.includes("restore completed after startup wait timed out"),
			),
		).toBe(true);
	});

	describe("settings.writeTraefikEnv lock handling", () => {
		it("rejects with CONFLICT when the Traefik lock is already held", async () => {
			const release = acquireTraefikOperation("server-1", "port change");
			const markerPath = getTraefikOperationMarkerPath("server-1");

			await expect(
				createAdminCaller().writeTraefikEnv({
					env: "FOO=bar",
					serverId: "server-1",
				}),
			).rejects.toMatchObject({
				code: "CONFLICT",
				message:
					"Traefik is busy on this server (port change). Try again when it ends.",
			});

			expect(mocks.readPorts).not.toHaveBeenCalled();
			expect(mocks.writeTraefikSetup).not.toHaveBeenCalled();
			expect(existsSync(markerPath)).toBe(true);

			release?.();
		});

		it("releases the lock and removes the marker when readPorts fails before handover", async () => {
			mocks.readPorts.mockRejectedValueOnce(new Error("docker inspect failed"));
			const markerPath = getTraefikOperationMarkerPath("server-1");

			await expect(
				createAdminCaller().writeTraefikEnv({
					env: "FOO=bar",
					serverId: "server-1",
				}),
			).rejects.toThrow("docker inspect failed");

			expect(mocks.writeTraefikSetup).not.toHaveBeenCalled();
			expect(runningTraefikOperation("server-1")).toBeNull();
			expect(existsSync(markerPath)).toBe(false);
		});

		it("keeps the lock held until background writeTraefikSetup finishes even if audit throws after handover", async () => {
			let resolveSetup!: () => void;
			mocks.writeTraefikSetup.mockReturnValueOnce(
				new Promise<void>((resolve) => {
					resolveSetup = resolve;
				}),
			);
			mocks.audit.mockRejectedValueOnce(new Error("audit insert failed"));
			const markerPath = getTraefikOperationMarkerPath("server-1");

			await expect(
				createAdminCaller().writeTraefikEnv({
					env: "FOO=bar",
					serverId: "server-1",
				}),
			).rejects.toThrow("audit insert failed");

			expect(runningTraefikOperation("server-1")).toBe("env update");
			expect(existsSync(markerPath)).toBe(true);

			resolveSetup();
			await flushMicrotasks();

			expect(runningTraefikOperation("server-1")).toBeNull();
			expect(existsSync(markerPath)).toBe(false);
		});
	});
});
