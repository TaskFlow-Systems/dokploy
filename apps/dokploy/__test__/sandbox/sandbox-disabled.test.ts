import http from "node:http";
import net, { type AddressInfo } from "node:net";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
	member: {
		id: "member-1",
		role: "owner",
		userId: "user-1",
		organizationId: "org-1",
		accessedProjects: [] as string[],
		accessedServices: [] as string[],
		accessedEnvironments: [] as string[],
		user: { id: "user-1", email: "test@test.com" },
	},
	validateRequest: vi.fn(() => new Promise<never>(() => {})),
	validateApiRequest: vi.fn(() => new Promise<never>(() => {})),
}));

vi.mock("@dokploy/server", () => ({
	emitAuditEvent: vi.fn(),
	execInSandbox: vi.fn(),
	findAccessibleSandbox: vi.fn(),
	isAuditStreamEnabled: () => false,
	IS_CLOUD: false,
	redactAuditValue: vi.fn((value: unknown) => value),
	requestAuditFields: vi.fn(() => ({})),
	resolveTrustedOriginsForAuthRequest: vi.fn(async () => []),
	SANDBOX_TEMPLATES: { node: { image: "node:24" } },
	validateRequest: mocks.validateRequest,
	validateApiRequest: mocks.validateRequest,
}));

vi.mock("@dokploy/server/lib/auth", () => ({
	validateRequest: mocks.validateRequest,
	validateApiRequest: mocks.validateRequest,
}));

vi.mock("@dokploy/server/db", () => ({
	db: {
		query: {
			member: {
				findFirst: vi.fn(async () => mocks.member),
				findMany: vi.fn(async () => []),
			},
			organizationRole: {
				findFirst: vi.fn(),
				findMany: vi.fn(async () => []),
			},
		},
	},
}));

vi.mock("@dokploy/server/services/proprietary/license-key", () => ({
	hasValidLicense: vi.fn(async () => false),
}));

const ctx = {
	user: { id: "user-1" },
	session: { activeOrganizationId: "org-1" },
};

// Each state gets its own module instances, since the flag is read once at load.
const load = async (enabled: boolean) => {
	vi.resetModules();
	vi.doMock("@dokploy/server/lib/sandbox-flag", () => ({
		SANDBOXES_ENABLED: enabled,
	}));
	const permission = await import("@dokploy/server/services/permission");
	const { sandboxRouter } = await import("../../server/api/routers/sandbox");
	const connection = await import("../../server/wss/connection");
	const { setupSandboxExecWebSocketServer } = await import(
		"../../server/wss/sandbox-exec"
	);
	const caller = sandboxRouter.createCaller({
		db: {},
		req: {},
		res: {},
		session: { userId: "user-1", activeOrganizationId: "org-1" },
		user: { id: "user-1", role: "owner" },
	} as never);
	return { permission, caller, connection, setupSandboxExecWebSocketServer };
};

type Loaded = Awaited<ReturnType<typeof load>>;

let server: http.Server | undefined;
const sockets: net.Socket[] = [];

const listen = async (loaded: Loaded) => {
	server = http.createServer();
	loaded.setupSandboxExecWebSocketServer(server);
	loaded.connection.closeUnknownUpgradePaths(server, { dev: false });
	await new Promise<void>((resolve) => {
		server?.listen(0, "127.0.0.1", () => resolve());
	});
	return (server.address() as AddressInfo).port;
};

// The first line of the server's answer to a websocket handshake.
const upgradeStatus = (port: number) =>
	new Promise<string>((resolve, reject) => {
		const socket = net.connect(port, "127.0.0.1");
		sockets.push(socket);
		let reply = "";
		socket.on("error", reject);
		socket.on("data", (data) => {
			reply += data.toString("latin1");
			const end = reply.indexOf("\r\n");
			if (end !== -1) resolve(reply.slice(0, end));
		});
		socket.write(
			[
				"GET /sandbox-exec?sandboxId=sandbox-1 HTTP/1.1",
				`Host: 127.0.0.1:${port}`,
				"Connection: Upgrade",
				"Upgrade: websocket",
				"Sec-WebSocket-Version: 13",
				"Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==",
				"",
				"",
			].join("\r\n"),
		);
	});

afterEach(async () => {
	for (const socket of sockets.splice(0)) socket.destroy();
	const current = server;
	server = undefined;
	if (current) {
		await new Promise<void>((resolve) => current.close(() => resolve()));
	}
	mocks.member.role = "owner";
});

describe("sandboxes without DOKPLOY_SANDBOXES_ENABLED", () => {
	let loaded: Loaded;
	beforeAll(async () => {
		loaded = await load(false);
	}, 60_000);

	it.each(["owner", "admin"])("refuses sandbox.read to %s", async (role) => {
		mocks.member.role = role;

		await expect(
			loaded.permission.checkPermission(ctx, { sandbox: ["read"] }),
		).rejects.toMatchObject({
			code: "FORBIDDEN",
			message: "Sandboxes are disabled on this panel",
		});
	});

	it("still grants an owner other resources", async () => {
		await expect(
			loaded.permission.checkPermission(ctx, { project: ["create"] }),
		).resolves.toBeUndefined();
	});

	it("lists no sandbox action for an owner", async () => {
		const permissions = await loaded.permission.resolvePermissions(ctx);

		expect(permissions.sandbox).toEqual({
			read: false,
			create: false,
			delete: false,
		});
		expect(permissions.project.create).toBe(true);
	});

	it("refuses the sandbox procedures to an owner", async () => {
		await expect(loaded.caller.templates()).rejects.toMatchObject({
			code: "FORBIDDEN",
			message: "Sandboxes are disabled on this panel",
		});
	});

	it("registers no websocket server, so the path gets a 404", async () => {
		const probe = http.createServer();
		loaded.setupSandboxExecWebSocketServer(probe);
		expect(probe.listenerCount("upgrade")).toBe(0);

		const port = await listen(loaded);

		await expect(upgradeStatus(port)).resolves.toMatch(/^HTTP\/1\.1 404 /);
	});
});

describe("sandboxes with DOKPLOY_SANDBOXES_ENABLED=true", () => {
	let loaded: Loaded;
	beforeAll(async () => {
		loaded = await load(true);
	}, 60_000);

	it("grants sandbox.read to an owner", async () => {
		await expect(
			loaded.permission.checkPermission(ctx, { sandbox: ["read"] }),
		).resolves.toBeUndefined();
	});

	it("lists every sandbox action for an owner", async () => {
		const permissions = await loaded.permission.resolvePermissions(ctx);

		expect(permissions.sandbox).toEqual({
			read: true,
			create: true,
			delete: true,
		});
	});

	it("answers the sandbox procedures to an owner", async () => {
		await expect(loaded.caller.templates()).resolves.toEqual([
			{ name: "node", image: "node:24" },
		]);
	});

	it("registers the websocket server", async () => {
		const port = await listen(loaded);

		await expect(upgradeStatus(port)).resolves.toMatch(/^HTTP\/1\.1 101 /);
	});
});
