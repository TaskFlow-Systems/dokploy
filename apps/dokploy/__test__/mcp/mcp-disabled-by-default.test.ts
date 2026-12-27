import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { isMcpRequestBlocked } from "../../server/request-guards";

const mocks = vi.hoisted(() => ({
	isMcpEnabled: vi.fn(async () => true),
	getCanonicalOrigin: vi.fn(async () => "https://panel.example.com"),
	updateWebServerSettings: vi.fn(async () => {}),
	findOAuthClientForConsent: vi.fn(async () => ({ id: "client-1" })),
	listMcpConnections: vi.fn(async () => []),
	revokeMcpConnection: vi.fn(async () => true),
	audit: vi.fn(async () => {}),
}));

vi.mock("@dokploy/server", async () => {
	const { isMcpPolicyEnabled } = await import("@dokploy/server/lib/mcp-flag");
	return {
		findOAuthClientForConsent: mocks.findOAuthClientForConsent,
		getCanonicalOrigin: mocks.getCanonicalOrigin,
		getMcpUrl: (origin: string) => `${origin}/api/mcp`,
		isMcpEnabled: mocks.isMcpEnabled,
		isMcpPolicyEnabled,
		isSecureOrigin: (origin: string) => origin.startsWith("https://"),
		listMcpConnections: mocks.listMcpConnections,
		revokeMcpConnection: mocks.revokeMcpConnection,
		updateWebServerSettings: mocks.updateWebServerSettings,
	};
});

vi.mock("@dokploy/server/services/admin", () => ({
	getInstanceOwnerId: vi.fn(async () => "user-1"),
	isInstanceOwner: vi.fn(async () => true),
}));

vi.mock("@/server/api/utils/audit", () => ({
	audit: mocks.audit,
}));

const { mcpRouter } = await import("@/server/api/routers/mcp");
const { isProcedureDeniedForApiKey } = await import(
	"@/server/api/utils/api-key-output-guard"
);
const { assertBrowserSession, isGuardedNonBrowserSession } = await import(
	"@/server/api/utils/api-key-session"
);

const makeCaller = (authMethod: "session" | "api-key" | "oauth" = "session") =>
	mcpRouter.createCaller({
		db: {} as never,
		req: {} as never,
		res: {} as never,
		session: {
			id: "sess-1",
			userId: "user-1",
			activeOrganizationId: "org-1",
			authMethod,
		} as never,
		user: {
			id: "user-1",
			role: "owner",
			email: "owner@example.com",
		} as never,
	});

describe("built-in MCP/OAuth disabled by default", () => {
	beforeEach(() => {
		vi.clearAllMocks();
		delete process.env.DOKPLOY_MCP_ENABLED;
	});

	afterEach(() => {
		vi.unstubAllEnvs();
		delete process.env.DOKPLOY_MCP_ENABLED;
	});

	it.each([
		"/api/mcp",
		"/api/mcp/messages",
		"/api/%6dcp",
		"/api/%6dcp-oauth/login",
		"/api/MCP",
		"/api/foo/../mcp",
		"/api/mcp-oauth/login",
		"/api/mcp-oauth/consent",
		"/.well-known/oauth-authorization-server/api/auth",
		"/.well-known/%6fauth-authorization-server",
		"/.well-known/oauth-protected-resource/api/mcp",
		"/api/auth/.well-known/oauth-authorization-server",
		"/api/%ZZ",
	])("blocks HTTP path %s when DOKPLOY_MCP_ENABLED is unset", (pathname) => {
		expect(isMcpRequestBlocked(pathname)).toBe(true);
	});

	it("allows MCP HTTP paths only when DOKPLOY_MCP_ENABLED === 'true'", () => {
		vi.stubEnv("DOKPLOY_MCP_ENABLED", "false");
		expect(isMcpRequestBlocked("/api/mcp")).toBe(true);

		vi.stubEnv("DOKPLOY_MCP_ENABLED", "1");
		expect(isMcpRequestBlocked("/api/mcp")).toBe(true);

		vi.stubEnv("DOKPLOY_MCP_ENABLED", "true");
		expect(isMcpRequestBlocked("/api/mcp")).toBe(false);
		expect(isMcpRequestBlocked("/api/mcp-oauth/login")).toBe(false);
		expect(
			isMcpRequestBlocked("/.well-known/oauth-protected-resource/api/mcp"),
		).toBe(false);
	});

	it("returns envEnabled: false and enabled: false from mcp.settings when flag is off", async () => {
		mocks.isMcpEnabled.mockResolvedValue(true);
		const result = await makeCaller().settings();
		expect(result).toEqual({
			enabled: false,
			envEnabled: false,
			url: "https://panel.example.com/api/mcp",
		});
		expect(mocks.isMcpEnabled).not.toHaveBeenCalled();
	});

	it("rejects mcpRouter mutations and oauth queries with PRECONDITION_FAILED when flag is off", async () => {
		const caller = makeCaller();

		await expect(
			caller.updateSettings({ enabled: true }),
		).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
		await expect(
			caller.revokeConnection({ id: "conn-1" }),
		).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
		await expect(caller.client({ clientId: "client-1" })).rejects.toMatchObject(
			{ code: "PRECONDITION_FAILED" },
		);
		await expect(caller.connections()).rejects.toMatchObject({
			code: "PRECONDITION_FAILED",
		});
		expect(mocks.updateWebServerSettings).not.toHaveBeenCalled();
		expect(mocks.revokeMcpConnection).not.toHaveBeenCalled();
	});

	it("blocks both API-key and OAuth Bearer sessions from sensitive reveal/export procedures", () => {
		const deniedProcedures = [
			"backup.stageRestoreKey",
			"projectExportImport.export",
			"user.revealApiKey",
			"notification.revealSecret",
			"postgres.revealCredentials",
			"application.revealWebhookToken",
			"application.revealWebhookSecret",
			"compose.revealWebhookSecret",
			"application.revealEnvironment",
		];

		for (const procedure of deniedProcedures) {
			expect(isProcedureDeniedForApiKey(procedure)).toBe(true);
		}

		expect(
			isGuardedNonBrowserSession({ id: "sess-1", authMethod: "api-key" }),
		).toBe(true);
		expect(
			isGuardedNonBrowserSession({ id: "sess-1", authMethod: "oauth" }),
		).toBe(true);
		expect(
			isGuardedNonBrowserSession({ id: "sess-1", authMethod: "session" }),
		).toBe(false);

		expect(() =>
			assertBrowserSession({
				session: { id: "sess-1", authMethod: "api-key" },
			} as never),
		).toThrow();
		expect(() =>
			assertBrowserSession({
				session: { id: "sess-1", authMethod: "oauth" },
			} as never),
		).toThrow();
		expect(() =>
			assertBrowserSession({
				session: { id: "sess-1", authMethod: "session" },
			} as never),
		).not.toThrow();
	});
});
