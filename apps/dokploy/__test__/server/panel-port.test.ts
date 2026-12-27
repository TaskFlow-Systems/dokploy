import { readFileSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
	httpBatchLink: vi.fn((opts: unknown) => opts),
	getWebServerSettings: vi.fn(),
}));

vi.mock("@trpc/client", async (importOriginal) => {
	const actual = await importOriginal<typeof import("@trpc/client")>();
	return {
		...actual,
		httpBatchLink: mocks.httpBatchLink,
	};
});

vi.mock("@dokploy/server/services/web-server-settings", () => ({
	getWebServerSettings: mocks.getWebServerSettings,
}));

import { getDokployUrl } from "@dokploy/server/services/admin";

const repoRoot = path.resolve(__dirname, "../../../..");
const readRepoFile = (relPath: string) =>
	readFileSync(path.join(repoRoot, relPath), "utf8");

describe("panel port", () => {
	afterEach(() => {
		vi.unstubAllEnvs();
		vi.clearAllMocks();
	});

	it("exports DOKPLOY_PANEL_PORT from a pure module with explicit package exports", async () => {
		const panelPortPath = "packages/server/src/constants/panel-port.ts";
		const source = readRepoFile(panelPortPath);
		expect(source).not.toMatch(/\b(?:import|require)\b/);
		expect(source).not.toContain("node:");
		expect(source).not.toContain("dockerode");

		const mod = await import("@dokploy/server/constants/panel-port");
		expect(mod.DOKPLOY_PANEL_PORT).toBe(3000);

		const pkg = JSON.parse(readRepoFile("packages/server/package.json")) as {
			exports: Record<string, { import?: string; require?: string }>;
		};
		const entry = pkg.exports["./constants/panel-port"];
		// `server:build` leaves the package on dist, and CI builds before it tests.
		expect([
			"./src/constants/panel-port.ts",
			"./dist/constants/panel-port.js",
		]).toContain(entry?.import);
		expect(entry?.require).toBe("./dist/constants/panel-port.js");
		expect(readRepoFile("packages/server/scripts/switchToSrc.js")).toContain(
			'"./constants/panel-port"',
		);
		expect(readRepoFile("packages/server/scripts/switchToDist.js")).toContain(
			'"./constants/panel-port"',
		);

		expect(
			readRepoFile("packages/server/src/constants/index.ts"),
		).not.toContain("DOKPLOY_PANEL_PORT");
		const settingsSource = readRepoFile(
			"packages/server/src/services/settings.ts",
		);
		expect(settingsSource).toContain("../constants/panel-port");
		expect(settingsSource).not.toContain("export const DOKPLOY_PANEL_PORT =");
	});

	it("resolves port 3000 in production and keeps PORT in development", async () => {
		const { resolvePanelPort } = await import(
			"@dokploy/server/constants/panel-port"
		);

		expect(resolvePanelPort({ NODE_ENV: "production" })).toBe(3000);
		expect(resolvePanelPort({ NODE_ENV: "production", PORT: "3000" })).toBe(
			3000,
		);
		expect(resolvePanelPort({ NODE_ENV: "production", PORT: "4567" })).toBe(
			3000,
		);
		expect(resolvePanelPort({ NODE_ENV: "development" })).toBe(3000);
		expect(resolvePanelPort({ NODE_ENV: "development", PORT: "" })).toBe(3000);
		expect(resolvePanelPort({ NODE_ENV: "development", PORT: "4567" })).toBe(
			4567,
		);
		expect(resolvePanelPort({ PORT: "4567" })).toBe(4567);
	});

	it("warns about PORT only in production when PORT differs from 3000", async () => {
		const { getIgnoredPanelPortWarning } = await import(
			"@dokploy/server/constants/panel-port"
		);

		expect(getIgnoredPanelPortWarning({ NODE_ENV: "production" })).toBeNull();
		expect(
			getIgnoredPanelPortWarning({ NODE_ENV: "production", PORT: "" }),
		).toBeNull();
		expect(
			getIgnoredPanelPortWarning({ NODE_ENV: "production", PORT: "3000" }),
		).toBeNull();
		expect(
			getIgnoredPanelPortWarning({ NODE_ENV: "development", PORT: "4567" }),
		).toBeNull();
		expect(getIgnoredPanelPortWarning({ PORT: "4567" })).toBeNull();

		const warning = getIgnoredPanelPortWarning({
			NODE_ENV: "production",
			PORT: "4567",
		});
		expect(warning).toContain("4567");
		expect(warning).toContain("3000");
	});

	it("wires server.ts to resolvePanelPort and logs the ignored PORT warning", () => {
		const serverSource = readRepoFile("apps/dokploy/server/server.ts");
		expect(serverSource).toContain("@dokploy/server/constants/panel-port");
		expect(serverSource).toContain("resolvePanelPort(");
		expect(serverSource).toContain("getIgnoredPanelPortWarning(");
		expect(serverSource).toContain("console.warn(");
		expect(serverSource).not.toContain('process.env.PORT || "3000"');
	});

	it("does not inline PORT in apps/dokploy/esbuild.config.ts", () => {
		const esbuildSource = readRepoFile("apps/dokploy/esbuild.config.ts");
		expect(esbuildSource).not.toMatch(/\bdefine\s*:/);
		expect(esbuildSource).not.toContain("process.env.PORT");
	});

	it("uses port 3000 in production and keeps PORT in development in utils/api.ts", async () => {
		vi.stubEnv("NODE_ENV", "production");
		vi.stubEnv("PORT", "4567");
		vi.resetModules();
		await import("@/utils/api");
		expect(mocks.httpBatchLink).toHaveBeenLastCalledWith(
			expect.objectContaining({
				url: "http://localhost:3000/api/trpc",
			}),
		);

		vi.stubEnv("NODE_ENV", "development");
		vi.stubEnv("PORT", "4567");
		vi.resetModules();
		await import("@/utils/api");
		expect(mocks.httpBatchLink).toHaveBeenLastCalledWith(
			expect.objectContaining({
				url: "http://localhost:4567/api/trpc",
			}),
		);

		vi.stubEnv("NODE_ENV", "development");
		vi.stubEnv("PORT", "");
		vi.resetModules();
		await import("@/utils/api");
		expect(mocks.httpBatchLink).toHaveBeenLastCalledWith(
			expect.objectContaining({
				url: "http://localhost:3000/api/trpc",
			}),
		);
	});

	it("uses port 3000 in getDokployUrl regardless of PORT", async () => {
		mocks.getWebServerSettings.mockResolvedValue({
			host: null,
			https: false,
			serverIp: "198.51.100.10",
		});

		vi.stubEnv("PORT", "4567");
		await expect(getDokployUrl()).resolves.toBe("http://198.51.100.10:3000");

		const prevPort = process.env.PORT;
		delete process.env.PORT;
		try {
			await expect(getDokployUrl()).resolves.toBe("http://198.51.100.10:3000");
		} finally {
			if (prevPort !== undefined) {
				process.env.PORT = prevPort;
			}
		}
	});
});
