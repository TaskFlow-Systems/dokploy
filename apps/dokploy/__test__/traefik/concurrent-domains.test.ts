import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { ApplicationNested, Domain, Redirect } from "@dokploy/server";
import {
	createPathMiddlewares,
	createRedirectMiddleware,
	manageDomain,
	removeDomain,
} from "@dokploy/server";
import type { FileConfig } from "@dokploy/server/utils/traefik/file-types";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { parse } from "yaml";

const remoteFiles = vi.hoisted(() => new Map<string, string>());

vi.mock("@dokploy/server/utils/process/execAsync", async (importOriginal) => {
	const actual =
		await importOriginal<
			typeof import("@dokploy/server/utils/process/execAsync")
		>();
	const delay = () => new Promise((r) => setTimeout(r, Math.random() * 10));
	return {
		...actual,
		execAsyncRemote: vi.fn(async (_serverId: string, command: string) => {
			await delay();
			const file = command.match(/cat '?([^';\s]+)/)?.[1];
			return { stdout: (file && remoteFiles.get(file)) || "", stderr: "" };
		}),
		writeFileRemote: vi.fn(
			async (_serverId: string, filePath: string, content: string) => {
				await delay();
				remoteFiles.set(filePath, content);
			},
		),
	};
});

// Loading the real cloud-server service while execAsync is being mocked pulls
// the traefik helpers in through an import cycle, bound to the unmocked module.
vi.mock("@dokploy/server/services/cloud-server", () => ({
	isNotCloudServer: vi.fn(),
}));

const appName = "race-app";

const domainFor = (uniqueConfigKey: number): Domain => ({
	applicationId: "app-1",
	certificateType: "none",
	createdAt: "",
	domainId: `domain-${uniqueConfigKey}`,
	host: `d${uniqueConfigKey}.example.com`,
	https: false,
	path: null,
	port: 3000,
	customEntrypoint: null,
	serviceName: "",
	composeId: "",
	customCertResolver: null,
	domainType: "application",
	uniqueConfigKey,
	previewDeploymentId: "",
	internalPath: "/",
	stripPath: false,
	middlewares: null,
	forwardAuthEnabled: false,
	enabled: true,
});

const keys = [1, 2, 3, 4, 5];

describe.each([
	["local", null],
	["remote", "server-1"],
])("concurrent domain changes (%s)", (_label, serverId) => {
	let cwd: string;
	const app = {
		appName,
		serverId,
		redirects: [],
		security: [],
	} as unknown as ApplicationNested;

	const readConfig = (): FileConfig => {
		const content = serverId
			? remoteFiles.get(`/etc/dokploy/traefik/dynamic/${appName}.yml`)
			: fs.readFileSync(
					path.join(cwd, ".docker/traefik/dynamic", `${appName}.yml`),
					"utf8",
				);
		return parse(content ?? "") as FileConfig;
	};

	beforeEach(() => {
		cwd = fs.mkdtempSync(path.join(os.tmpdir(), "dokploy-race-"));
		fs.mkdirSync(path.join(cwd, ".docker/traefik/dynamic"), {
			recursive: true,
		});
		vi.spyOn(process, "cwd").mockReturnValue(cwd);
		remoteFiles.clear();
		remoteFiles.set(
			"/etc/dokploy/traefik/dynamic/middlewares.yml",
			"http:\n  middlewares: {}\n",
		);
	});

	afterEach(() => {
		vi.restoreAllMocks();
		fs.rmSync(cwd, { recursive: true, force: true });
	});

	it("keeps every router when domains are created concurrently", async () => {
		await Promise.all(keys.map((k) => manageDomain(app, domainFor(k))));

		expect(Object.keys(readConfig().http?.routers ?? {}).sort()).toEqual(
			keys.map((k) => `${appName}-router-${k}`),
		);
	});

	it("removes every router when domains are deleted concurrently", async () => {
		for (const k of keys) await manageDomain(app, domainFor(k));

		await Promise.all(keys.slice(0, 4).map((k) => removeDomain(app, k)));

		expect(Object.keys(readConfig().http?.routers ?? {})).toEqual([
			`${appName}-router-5`,
		]);
	});

	it("keeps every app's middlewares when different apps write middlewares.yml concurrently", async () => {
		const apps = ["app-a", "app-b", "app-c", "app-d"].map(
			(name) =>
				({
					appName: name,
					serverId,
					redirects: [],
					security: [],
				}) as unknown as ApplicationNested,
		);

		await Promise.all(
			apps.map((entry, idx) =>
				createPathMiddlewares(entry, {
					...domainFor(idx + 1),
					path: "/api",
					stripPath: true,
					internalPath: "/v2",
				}),
			),
		);

		const raw = serverId
			? remoteFiles.get("/etc/dokploy/traefik/dynamic/middlewares.yml")
			: fs.readFileSync(
					path.join(cwd, ".docker/traefik/dynamic", "middlewares.yml"),
					"utf8",
				);
		const parsed = parse(raw ?? "") as FileConfig;
		const names = Object.keys(parsed.http?.middlewares ?? {}).sort();

		expect(names).toEqual(
			apps
				.flatMap((entry, idx) => [
					`addprefix-${entry.appName}-${idx + 1}`,
					`stripprefix-${entry.appName}-${idx + 1}`,
				])
				.sort(),
		);
	});

	it("serializes redirect middleware creation alongside domain updates without deadlocking", async () => {
		const redirect: Redirect = {
			redirectId: "r-1",
			regex: "^http://(.*)",
			replacement: "https://$1",
			permanent: true,
			uniqueConfigKey: 1,
			createdAt: "",
			applicationId: "app-1",
		};

		await Promise.all([
			manageDomain(app, {
				...domainFor(1),
				path: "/api",
				stripPath: true,
			}),
			createRedirectMiddleware(app, redirect),
		]);

		const rawMw = serverId
			? remoteFiles.get("/etc/dokploy/traefik/dynamic/middlewares.yml")
			: fs.readFileSync(
					path.join(cwd, ".docker/traefik/dynamic", "middlewares.yml"),
					"utf8",
				);
		const mw = parse(rawMw ?? "") as FileConfig;
		expect(mw.http?.middlewares?.[`stripprefix-${appName}-1`]).toBeDefined();
		expect(mw.http?.middlewares?.[`redirect-${appName}-1`]).toBeDefined();
	});
});

describe("cross-module Traefik config lock sharing", () => {
	it("serializes across separate module instances via globalThis", async () => {
		const modA = await import("@dokploy/server/utils/traefik/application");
		vi.resetModules();
		const modB = await import("@dokploy/server/utils/traefik/application");
		expect(modA.withTraefikConfigLock).not.toBe(modB.withTraefikConfigLock);

		const events: string[] = [];
		let releaseFirst!: () => void;
		const gate = new Promise<void>((resolve) => {
			releaseFirst = resolve;
		});

		const first = modA.withTraefikConfigLock(
			"shared-app",
			"srv-1",
			async () => {
				events.push("a:start");
				await gate;
				events.push("a:end");
			},
		);
		const second = modB.withTraefikConfigLock(
			"shared-app",
			"srv-1",
			async () => {
				events.push("b:start");
				events.push("b:end");
			},
		);

		await new Promise((r) => setTimeout(r, 15));
		expect(events).toEqual(["a:start"]);

		releaseFirst();
		await Promise.all([first, second]);
		expect(events).toEqual(["a:start", "a:end", "b:start", "b:end"]);
	});
});
