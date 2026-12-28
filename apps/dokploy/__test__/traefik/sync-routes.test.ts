import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { ApplicationNested, Domain, Redirect } from "@dokploy/server";
import { SERVER_ACTION_TIMEOUT_MS } from "@dokploy/server/utils/servers/action-error";
import { withTraefikConfigLock } from "@dokploy/server/utils/traefik/application";
import {
	applyRouteSyncPlan,
	buildExpectedDomainRoutes,
	formatRouteSyncLogLines,
	parseMiddlewaresDocument,
	planMiddlewareSync,
	planRouteSync,
	routerMatchesHostAndPath,
	syncApplicationRoutes,
} from "@dokploy/server/utils/traefik/sync-routes";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { parse } from "yaml";

const mocks = vi.hoisted(() => {
	const chain: Record<string, ReturnType<typeof vi.fn>> = {};
	chain.set = vi.fn(() => chain);
	chain.where = vi.fn(() => chain);
	chain.returning = vi.fn().mockResolvedValue([{}]);

	return {
		chain,
		findApplicationFirst: vi.fn(),
		findForwardAuthFirst: vi.fn(),
		findServerFirst: vi.fn(),
		execAsync: vi.fn(),
		execAsyncRemote: vi.fn(),
		writeFileRemote: vi.fn(),
		appendToBuildLog: vi.fn(),
		createDeployment: vi.fn(),
		updateDeploymentStatus: vi.fn(),
		updateDeployment: vi.fn(),
		getDokployUrl: vi.fn(),
		mechanizeDockerContainer: vi.fn(),
		waitForApplicationRollout: vi.fn(),
		getBuildCommand: vi.fn(),
		cloneGithubRepository: vi.fn(),
		generateApplyPatchesCommand: vi.fn(),
		sendBuildSuccessNotifications: vi.fn(),
		sendBuildErrorNotifications: vi.fn(),
		createPathMiddlewares: vi.fn(),
		createForwardAuthMiddleware: vi.fn(),
		realCreatePathMiddlewares: null as
			| ((app: ApplicationNested, domain: Domain) => Promise<void>)
			| null,
		realCreateForwardAuthMiddleware: null as
			| ((app: ApplicationNested, domain: Domain) => Promise<void>)
			| null,
	};
});

vi.mock("@dokploy/server/db", () => ({
	db: {
		update: vi.fn(() => mocks.chain),
		query: {
			applications: { findFirst: mocks.findApplicationFirst },
			forwardAuthSettings: { findFirst: mocks.findForwardAuthFirst },
			server: { findFirst: mocks.findServerFirst },
		},
	},
}));

vi.mock("@dokploy/server/utils/process/execAsync", async (importOriginal) => {
	const actual =
		await importOriginal<
			typeof import("@dokploy/server/utils/process/execAsync")
		>();
	return {
		...actual,
		execAsync: mocks.execAsync,
		execAsyncRemote: mocks.execAsyncRemote,
		writeFileRemote: mocks.writeFileRemote,
	};
});

vi.mock(
	"@dokploy/server/utils/process/build-process",
	async (importOriginal) => {
		const actual =
			await importOriginal<
				typeof import("@dokploy/server/utils/process/build-process")
			>();
		return {
			...actual,
			appendToBuildLog: mocks.appendToBuildLog,
			createBuildRunner: vi.fn().mockResolvedValue(
				Object.assign(vi.fn().mockResolvedValue({ stdout: "", stderr: "" }), {
					getRemainingMs: () => 60_000,
				}),
			),
			recordBuildFailure: vi.fn(),
		};
	},
);

vi.mock("@dokploy/server/services/deployment", () => ({
	appendDeploymentLog: vi.fn(),
	createDeployment: mocks.createDeployment,
	updateDeploymentStatus: mocks.updateDeploymentStatus,
	updateDeployment: mocks.updateDeployment,
}));

vi.mock("@dokploy/server/services/admin", () => ({
	getDokployUrl: mocks.getDokployUrl,
}));

vi.mock("@dokploy/server/services/patch", () => ({
	generateApplyPatchesCommand: mocks.generateApplyPatchesCommand,
}));

vi.mock("@dokploy/server/utils/providers/github", async (importOriginal) => {
	const actual =
		await importOriginal<
			typeof import("@dokploy/server/utils/providers/github")
		>();
	return {
		...actual,
		cloneGithubRepository: mocks.cloneGithubRepository,
	};
});

vi.mock("@dokploy/server/utils/providers/git", async (importOriginal) => {
	const actual =
		await importOriginal<
			typeof import("@dokploy/server/utils/providers/git")
		>();
	return {
		...actual,
		getGitCommitInfo: vi.fn().mockResolvedValue(null),
	};
});

vi.mock("@dokploy/server/utils/builders", async (importOriginal) => {
	const actual =
		await importOriginal<typeof import("@dokploy/server/utils/builders")>();
	return {
		...actual,
		getBuildCommand: mocks.getBuildCommand,
		mechanizeDockerContainer: mocks.mechanizeDockerContainer,
		waitForApplicationRollout: mocks.waitForApplicationRollout,
	};
});

vi.mock("@dokploy/server/utils/notifications/build-success", () => ({
	sendBuildSuccessNotifications: mocks.sendBuildSuccessNotifications,
}));

vi.mock("@dokploy/server/utils/notifications/build-error", () => ({
	sendBuildErrorNotifications: mocks.sendBuildErrorNotifications,
}));

vi.mock("@dokploy/server/utils/traefik/middleware", async (importOriginal) => {
	const actual =
		await importOriginal<
			typeof import("@dokploy/server/utils/traefik/middleware")
		>();
	mocks.realCreatePathMiddlewares = actual.createPathMiddlewares;
	return {
		...actual,
		createPathMiddlewares: mocks.createPathMiddlewares,
	};
});

vi.mock(
	"@dokploy/server/utils/traefik/forward-auth",
	async (importOriginal) => {
		const actual =
			await importOriginal<
				typeof import("@dokploy/server/utils/traefik/forward-auth")
			>();
		mocks.realCreateForwardAuthMiddleware = actual.createForwardAuthMiddleware;
		return {
			...actual,
			createForwardAuthMiddleware: mocks.createForwardAuthMiddleware,
		};
	},
);

import {
	deployApplication,
	rebuildApplication,
} from "@dokploy/server/services/application";

const APP_NAME = "demo-app";

const makeDomain = (overrides: Partial<Domain> = {}): Domain => ({
	domainId: "dom-1",
	host: "app.example.com",
	https: false,
	port: 3000,
	customEntrypoint: null,
	path: "/",
	serviceName: null,
	domainType: "application",
	uniqueConfigKey: 1,
	createdAt: "2026-01-01T00:00:00.000Z",
	composeId: null,
	customCertResolver: null,
	applicationId: "app-1",
	previewDeploymentId: null,
	certificateType: "none",
	internalPath: "/",
	stripPath: false,
	middlewares: [],
	forwardAuthEnabled: false,
	enabled: true,
	...overrides,
});

const makeRedirect = (overrides: Partial<Redirect> = {}): Redirect => ({
	redirectId: "redir-1",
	regex: "^https://www\\.example\\.com/(.*)",
	replacement: "https://example.com/${1}",
	permanent: true,
	uniqueConfigKey: 1,
	createdAt: "2026-01-01T00:00:00.000Z",
	applicationId: "app-1",
	...overrides,
});

const makeApp = (overrides: Record<string, unknown> = {}) => ({
	applicationId: "app-1",
	name: "Demo",
	appName: APP_NAME,
	sourceType: "github",
	owner: "org",
	repository: "repo",
	githubId: "gh-1",
	serverId: null as string | null,
	buildServerId: null as string | null,
	domains: [] as Domain[],
	redirects: [] as Redirect[],
	security: [] as Array<{
		securityId: string;
		username: string;
		password: string;
		createdAt: string;
		applicationId: string;
	}>,
	ssoAllowedEmails: null,
	ssoAllowedGroups: null,
	ssoAllowedEmailDomains: null,
	environmentId: "env-1",
	environment: {
		projectId: "proj-1",
		name: "prod",
		project: { name: "Proj", organizationId: "org-1" },
	},
	...overrides,
});

describe("routerMatchesHostAndPath", () => {
	it.each([
		["Host(`app.example.com`)", "app.example.com", "/", true],
		["Host(`APP.Example.COM`)", "app.example.com", "/", true],
		[
			"Host(`other.example.com`, `app.example.com`)",
			"app.example.com",
			"/",
			true,
		],
		[
			"Host(`app.example.com`) && Headers(`X-Env`, `prod`)",
			"app.example.com",
			"/",
			true,
		],
		[
			"Host(`app.example.com`) && PathPrefix(`/`)",
			"app.example.com",
			"/",
			true,
		],
		[
			"Host(`app.example.com`) && PathPrefix(`/api`)",
			"app.example.com",
			"/",
			false,
		],
		[
			"Host(`app.example.com`) && PathPrefix(`/api`)",
			"app.example.com",
			"/api",
			true,
		],
		["Host(`app.example.com`)", "app.example.com", "/api", false],
		["Host(`sub.app.example.com`)", "app.example.com", "/", false],
		["Host(`xn--e1aybc.xn--p1ai`)", "xn--e1aybc.xn--p1ai", "/", true],
		["", "app.example.com", "/", false],
		[undefined, "app.example.com", "/", false],
	])("rule %j vs (%s, %s) => %s", (rule, host, domainPath, expected) => {
		expect(routerMatchesHostAndPath(rule, host, domainPath)).toBe(expected);
	});
});

describe("planRouteSync (pure decision table)", () => {
	it("returns noop without creating a file when there are 0 enabled domains", async () => {
		const app = makeApp();
		const expected = await buildExpectedDomainRoutes(
			app as unknown as ApplicationNested,
			[makeDomain({ enabled: false })],
		);
		expect(expected).toEqual([]);

		for (const raw of [null, "", "# comment only\n"]) {
			const plan = planRouteSync(APP_NAME, raw, expected);
			expect(plan.status).toBe("noop");
			expect(plan.missingDomains).toEqual([]);
			expect(plan.missingServices).toEqual([]);
			expect(plan.warnings).toEqual([]);
		}
	});

	it.each([
		["empty file", ""],
		["comment-only file", "# Managed manually\n"],
	])("plans and applies an enabled domain on %s", async (_label, rawYaml) => {
		const app = makeApp();
		const expected = await buildExpectedDomainRoutes(
			app as unknown as ApplicationNested,
			[makeDomain({ host: "fresh.example.com", uniqueConfigKey: 3 })],
		);

		const plan = planRouteSync(APP_NAME, rawYaml, expected);
		expect(plan.status).toBe("sync");
		expect(plan.warnings).toEqual([]);
		expect(plan.missingDomains).toHaveLength(1);
		expect(plan.doc).not.toBeNull();

		const applied = applyRouteSyncPlan(
			plan.doc!,
			plan.missingDomains,
			plan.missingServices,
			plan.existingServices,
		);
		expect(applied).not.toBeNull();
		expect(applied!.addedRouters).toEqual([`${APP_NAME}-router-3`]);
		expect(applied!.addedServices).toEqual([`${APP_NAME}-service-3`]);
		const parsed = parse(applied!.yaml) as {
			http?: {
				routers?: Record<string, { rule: string; service: string }>;
				services?: Record<string, unknown>;
			};
		};
		expect(parsed.http?.routers?.[`${APP_NAME}-router-3`]).toMatchObject({
			rule: "Host(`fresh.example.com`)",
			service: `${APP_NAME}-service-3`,
		});
		expect(parsed.http?.services?.[`${APP_NAME}-service-3`]).toBeDefined();
		if (rawYaml.includes("# Managed manually")) {
			expect(applied!.yaml).toContain("# Managed manually");
		}
	});

	it.each([
		[
			"Go template syntax",
			"http:\n  routers:\n    r:\n      rule: {{ .Host }}\n",
			"Go template",
		],
		["invalid YAML", "http:\n  routers: [\n", "invalid YAML"],
		["scalar root", "just a string\n", "not a YAML mapping"],
		["array root", "- item1\n- item2\n", "not a YAML mapping"],
		["non-map http", "http: broken\n", "http is not a YAML mapping"],
		[
			"non-map http.routers",
			"http:\n  routers:\n    - not-a-map\n",
			"http.routers or http.services",
		],
	])(
		"skips without touching file on %s",
		async (_label, rawYaml, expectedWarning) => {
			const app = makeApp();
			const expected = await buildExpectedDomainRoutes(
				app as unknown as ApplicationNested,
				[makeDomain()],
			);
			const plan = planRouteSync(APP_NAME, rawYaml, expected);
			expect(plan.status).toBe("skipped");
			expect(plan.doc).toBeNull();
			expect(plan.warnings[0]).toContain(expectedWarning);
		},
	);

	it("preserves comments and YAML anchors when adding a missing route", async () => {
		const app = makeApp();
		const expected = await buildExpectedDomainRoutes(
			app as unknown as ApplicationNested,
			[makeDomain({ host: "new.example.com", uniqueConfigKey: 2 })],
		);
		const existingYaml = [
			"# Hand-edited header",
			"x-tls: &shared_tls",
			"  certResolver: letsencrypt",
			"http:",
			"  routers:",
			"    # Keep custom router comment",
			"    manual-router:",
			"      rule: Host(`manual.example.com`)",
			"      service: manual-service",
			"      tls: *shared_tls",
			"  services:",
			"    manual-service:",
			"      loadBalancer:",
			"        servers:",
			"          - url: http://manual:8080",
			"",
		].join("\n");

		const plan = planRouteSync(APP_NAME, existingYaml, expected);
		expect(plan.status).toBe("sync");
		expect(plan.missingDomains).toHaveLength(1);
		expect(plan.warnings).toEqual([]);

		const applied = applyRouteSyncPlan(
			plan.doc!,
			plan.missingDomains,
			plan.missingServices,
			plan.existingServices,
		);
		expect(applied).not.toBeNull();
		expect(applied!.addedRouters).toEqual([`${APP_NAME}-router-2`]);
		expect(applied!.addedServices).toEqual([`${APP_NAME}-service-2`]);
		expect(applied!.yaml).toContain("# Hand-edited header");
		expect(applied!.yaml).toContain("# Keep custom router comment");
		expect(applied!.yaml).toContain("&shared_tls");
		expect(applied!.yaml).toContain("*shared_tls");
		expect(applied!.yaml).toContain(`${APP_NAME}-router-2`);
		expect(applied!.yaml).toContain(`${APP_NAME}-service-2`);
	});

	it("returns noop with no warnings when existing routes and services match", async () => {
		const app = makeApp();
		const domain = makeDomain({
			host: "ok.example.com",
			https: true,
			certificateType: "letsencrypt",
			uniqueConfigKey: 1,
		});
		const expected = await buildExpectedDomainRoutes(
			app as unknown as ApplicationNested,
			[domain],
		);
		const existingYaml = [
			"http:",
			"  routers:",
			`    ${APP_NAME}-router-1:`,
			"      rule: Host(`ok.example.com`)",
			`      service: ${APP_NAME}-service-1`,
			"      middlewares:",
			"        - redirect-to-https",
			"      entryPoints:",
			"        - web",
			`    ${APP_NAME}-router-websecure-1:`,
			"      rule: Host(`ok.example.com`)",
			`      service: ${APP_NAME}-service-1`,
			"      middlewares: []",
			"      entryPoints:",
			"        - websecure",
			"      tls:",
			"        certResolver: letsencrypt",
			"  services:",
			`    ${APP_NAME}-service-1:`,
			"      loadBalancer:",
			"        servers:",
			`          - url: http://${APP_NAME}:3000`,
			"        passHostHeader: true",
			"",
		].join("\n");

		const plan = planRouteSync(APP_NAME, existingYaml, expected);
		expect(plan.status).toBe("noop");
		expect(plan.warnings).toEqual([]);
	});

	it("does not add a duplicate when a renamed router already matches the same Host and path", async () => {
		const app = makeApp();
		const expected = await buildExpectedDomainRoutes(
			app as unknown as ApplicationNested,
			[
				makeDomain({ host: "app.example.com", path: "/", uniqueConfigKey: 1 }),
				makeDomain({
					domainId: "dom-2",
					host: "app.example.com",
					path: "/api",
					uniqueConfigKey: 2,
				}),
			],
		);
		const existingYaml = [
			"http:",
			"  routers:",
			"    renamed-root-router:",
			"      rule: Host(`app.example.com`)",
			"      service: custom-svc",
			"  services:",
			"    custom-svc:",
			"      loadBalancer:",
			"        servers:",
			"          - url: http://demo-app:3000",
			"",
		].join("\n");

		const plan = planRouteSync(APP_NAME, existingYaml, expected);
		expect(plan.status).toBe("sync");
		// Root domain is matched by renamed-root-router, while /api is missing.
		expect(plan.missingDomains.map((d) => d.domain.uniqueConfigKey)).toEqual([
			2,
		]);
		expect(plan.warnings).toHaveLength(1);
		expect(plan.warnings[0]).toContain("renamed-root-router");
	});

	it("does not recreate manually removed web or websecure half of a pair", async () => {
		const app = makeApp();
		const domain = makeDomain({
			host: "secure.example.com",
			https: true,
			certificateType: "letsencrypt",
			uniqueConfigKey: 1,
		});
		const expected = await buildExpectedDomainRoutes(
			app as unknown as ApplicationNested,
			[domain],
		);

		const onlyWebsecureYaml = [
			"http:",
			"  routers:",
			`    ${APP_NAME}-router-websecure-1:`,
			"      rule: Host(`secure.example.com`)",
			`      service: ${APP_NAME}-service-1`,
			"      entryPoints:",
			"        - websecure",
			"      tls:",
			"        certResolver: letsencrypt",
			"  services:",
			`    ${APP_NAME}-service-1:`,
			"      loadBalancer:",
			"        servers:",
			`          - url: http://${APP_NAME}:3000`,
			"",
		].join("\n");

		const plan1 = planRouteSync(APP_NAME, onlyWebsecureYaml, expected);
		expect(plan1.status).toBe("noop");
		expect(plan1.missingDomains).toEqual([]);
		expect(plan1.warnings[0]).toContain(`without "${APP_NAME}-router-1"`);

		const onlyWebYaml = [
			"http:",
			"  routers:",
			`    ${APP_NAME}-router-1:`,
			"      rule: Host(`secure.example.com`)",
			`      service: ${APP_NAME}-service-1`,
			"      entryPoints:",
			"        - web",
			"  services:",
			`    ${APP_NAME}-service-1:`,
			"      loadBalancer:",
			"        servers:",
			`          - url: http://${APP_NAME}:3000`,
			"",
		].join("\n");

		const plan2 = planRouteSync(APP_NAME, onlyWebYaml, expected);
		expect(plan2.status).toBe("noop");
		expect(plan2.missingDomains).toEqual([]);
		expect(plan2.warnings[0]).toContain(
			`without "${APP_NAME}-router-websecure-1"`,
		);
	});

	it("warns on rule/service/tls drift without overwriting existing routers", async () => {
		const app = makeApp();
		const domain = makeDomain({
			host: "drift.example.com",
			https: true,
			certificateType: "letsencrypt",
			uniqueConfigKey: 1,
		});
		const expected = await buildExpectedDomainRoutes(
			app as unknown as ApplicationNested,
			[domain],
		);
		const driftedYaml = [
			"http:",
			"  routers:",
			`    ${APP_NAME}-router-1:`,
			"      rule: Host(`drift.example.com`)",
			`      service: ${APP_NAME}-service-1`,
			"      entryPoints:",
			"        - web",
			`    ${APP_NAME}-router-websecure-1:`,
			"      rule: Host(`other.example.com`)",
			"      service: manual-service",
			"      entryPoints:",
			"        - websecure",
			"      tls:",
			"        certResolver: custom-resolver",
			"  services:",
			`    ${APP_NAME}-service-1:`,
			"      loadBalancer:",
			"        servers:",
			`          - url: http://${APP_NAME}:3000`,
			"",
		].join("\n");

		const plan = planRouteSync(APP_NAME, driftedYaml, expected);
		expect(plan.status).toBe("noop");
		expect(plan.warnings).toHaveLength(1);
		expect(plan.warnings[0]).toContain("rule, service, tls");
	});

	it("restores only the missing service when own router references it", async () => {
		const app = makeApp();
		const domain = makeDomain({
			host: "nosvc.example.com",
			https: false,
			port: 4000,
			uniqueConfigKey: 3,
		});
		const expected = await buildExpectedDomainRoutes(
			app as unknown as ApplicationNested,
			[domain],
		);
		const existingYaml = [
			"http:",
			"  routers:",
			`    ${APP_NAME}-router-3:`,
			"      rule: Host(`nosvc.example.com`)",
			`      service: ${APP_NAME}-service-3`,
			"      entryPoints:",
			"        - web",
			"",
		].join("\n");

		const plan = planRouteSync(APP_NAME, existingYaml, expected);
		expect(plan.status).toBe("sync");
		expect(plan.missingDomains).toEqual([]);
		expect(plan.missingServices).toHaveLength(1);
		expect(plan.missingServices[0]?.serviceName).toBe(`${APP_NAME}-service-3`);

		const applied = applyRouteSyncPlan(
			plan.doc!,
			plan.missingDomains,
			plan.missingServices,
			plan.existingServices,
		);
		expect(applied!.addedRouters).toEqual([]);
		expect(applied!.addedServices).toEqual([`${APP_NAME}-service-3`]);
		const parsed = parse(applied!.yaml);
		expect(parsed.http.services[`${APP_NAME}-service-3`]).toEqual({
			loadBalancer: {
				servers: [{ url: `http://${APP_NAME}:4000` }],
				passHostHeader: true,
			},
		});
	});
});

describe("planMiddlewareSync (pure)", () => {
	it("blocks a route with forwardAuthEnabled when forwardAuthSettings are missing", async () => {
		const app = makeApp();
		const expected = await buildExpectedDomainRoutes(
			app as unknown as ApplicationNested,
			[makeDomain({ forwardAuthEnabled: true, uniqueConfigKey: 4 })],
		);

		const plan = planMiddlewareSync({
			appName: APP_NAME,
			missingDomains: expected,
			redirects: [],
			hasSecurity: false,
			existingMiddlewareNames: new Set(),
			hasForwardAuthSettings: false,
		});

		expect(plan.restorableDomains).toEqual([]);
		expect(plan.blockedDomainIds).toEqual(["dom-1"]);
		expect(plan.warnings[0]).toContain("forward-auth");
	});

	it("blocks a route referencing a missing custom middleware and allows an existing @file one", async () => {
		const app = makeApp();
		const expected = await buildExpectedDomainRoutes(
			app as unknown as ApplicationNested,
			[
				makeDomain({
					domainId: "dom-missing",
					host: "missing-mw.example.com",
					middlewares: ["missing-rate-limit"],
					uniqueConfigKey: 1,
				}),
				makeDomain({
					domainId: "dom-ok",
					host: "ok-mw.example.com",
					middlewares: ["existing-headers@file"],
					uniqueConfigKey: 2,
				}),
			],
		);

		const plan = planMiddlewareSync({
			appName: APP_NAME,
			missingDomains: expected,
			redirects: [],
			hasSecurity: false,
			existingMiddlewareNames: new Set(["existing-headers"]),
			hasForwardAuthSettings: false,
		});

		expect(plan.blockedDomainIds).toEqual(["dom-missing"]);
		expect(plan.restorableDomains.map((d) => d.domain.domainId)).toEqual([
			"dom-ok",
		]);
		expect(plan.warnings).toHaveLength(1);
		expect(plan.warnings[0]).toContain("missing-rate-limit");
	});

	it("identifies all missing Dokploy-managed middlewares", async () => {
		const redirect = makeRedirect({ uniqueConfigKey: 7 });
		const app = makeApp({
			redirects: [redirect],
			security: [
				{
					securityId: "sec-1",
					username: "admin",
					password: "super-secret-password",
					createdAt: "",
					applicationId: "app-1",
				},
			],
		});
		const domain = makeDomain({
			https: true,
			certificateType: "letsencrypt",
			path: "/api",
			stripPath: true,
			internalPath: "/v1",
			forwardAuthEnabled: true,
			uniqueConfigKey: 5,
		});
		const expected = await buildExpectedDomainRoutes(
			app as unknown as ApplicationNested,
			[domain],
		);

		const plan = planMiddlewareSync({
			appName: APP_NAME,
			missingDomains: expected,
			redirects: [redirect],
			hasSecurity: true,
			existingMiddlewareNames: new Set(),
			hasForwardAuthSettings: true,
		});

		expect(plan.restorableDomains).toHaveLength(1);
		expect(plan.needsRedirectToHttps).toBe(true);
		expect(plan.missingRedirects).toEqual([redirect]);
		expect(plan.needsBasicAuth).toBe(true);
		expect(plan.domainsNeedingPathMiddlewares).toHaveLength(1);
		expect(plan.domainsNeedingForwardAuth).toHaveLength(1);
		expect(plan.warnings).toEqual([]);
	});

	it("detects invalid or Go-template middlewares.yml", () => {
		expect(
			parseMiddlewaresDocument("http:\n  middlewares: {{ .X }}\n").status,
		).toBe("invalid");
		expect(parseMiddlewaresDocument("http: [\n").status).toBe("invalid");
		expect(parseMiddlewaresDocument("- a\n").status).toBe("invalid");
		expect(parseMiddlewaresDocument(null).status).toBe("ok");
	});
});

describe("syncApplicationRoutes (I/O, locking, middlewares, remote servers)", () => {
	let cwd: string;
	let dynamicPath: string;

	beforeEach(() => {
		vi.clearAllMocks();
		cwd = fs.mkdtempSync(path.join(os.tmpdir(), "dokploy-sync-routes-"));
		dynamicPath = path.join(cwd, ".docker", "traefik", "dynamic");
		fs.mkdirSync(dynamicPath, { recursive: true });
		vi.spyOn(process, "cwd").mockReturnValue(cwd);

		mocks.findForwardAuthFirst.mockResolvedValue(null);
		mocks.findServerFirst.mockResolvedValue({ buildTimeoutMinutes: 60 });
		mocks.appendToBuildLog.mockResolvedValue(undefined);
		// The real functions take the "middlewares" lock themselves, so a caller
		// that still holds it would hang here.
		mocks.createPathMiddlewares.mockImplementation(
			(app: ApplicationNested, domain: Domain) =>
				mocks.realCreatePathMiddlewares!(app, domain),
		);
		mocks.createForwardAuthMiddleware.mockImplementation(
			(app: ApplicationNested, domain: Domain) =>
				mocks.realCreateForwardAuthMiddleware!(app, domain),
		);
	});

	afterEach(() => {
		vi.restoreAllMocks();
		fs.rmSync(cwd, { recursive: true, force: true });
	});

	it("restores missing redirect-to-https, path, redirect-*, auth-*, and forward-auth-* middlewares before writing the route without deadlocking or leaking secrets", async () => {
		const secretPassword = "very-secret-basic-auth-pw";
		const redirect = makeRedirect({ uniqueConfigKey: 2 });
		const domain = makeDomain({
			host: "full.example.com",
			https: true,
			certificateType: "letsencrypt",
			path: "/app",
			stripPath: true,
			internalPath: "/internal",
			forwardAuthEnabled: true,
			uniqueConfigKey: 9,
		});
		const app = makeApp({
			domains: [domain],
			redirects: [redirect],
			security: [
				{
					securityId: "sec-1",
					username: "alice",
					password: secretPassword,
					createdAt: "",
					applicationId: "app-1",
				},
			],
		});

		mocks.findApplicationFirst.mockResolvedValue(app);
		mocks.findForwardAuthFirst.mockResolvedValue({
			authDomain: "sso.example.com",
			https: true,
		});

		const order: string[] = [];
		const origWrite = fs.renameSync;
		vi.spyOn(fs, "renameSync").mockImplementation((oldPath, newPath) => {
			order.push(path.basename(String(newPath)));
			return origWrite(oldPath, newPath);
		});

		const result = await syncApplicationRoutes({
			applicationId: "app-1",
			appName: APP_NAME,
			traefikServerId: null,
			logServerId: null,
			logPath: "/tmp/deploy.log",
		});

		expect(result.status).toBe("synced");
		expect(result.warnings).toEqual([]);
		expect(result.addedRouters).toEqual([
			`${APP_NAME}-router-9`,
			`${APP_NAME}-router-websecure-9`,
		]);
		expect(result.addedServices).toEqual([`${APP_NAME}-service-9`]);
		expect(result.addedMiddlewares).toEqual(
			expect.arrayContaining([
				"redirect-to-https",
				`redirect-${APP_NAME}-2`,
				`auth-${APP_NAME}`,
				`stripprefix-${APP_NAME}-9`,
				`addprefix-${APP_NAME}-9`,
				`forward-auth-${APP_NAME}-9`,
				`forward-auth-${APP_NAME}-9-errors`,
			]),
		);

		// Middlewares must be written strictly before <appName>.yml.
		const lastAppWrite = order.lastIndexOf(`${APP_NAME}.yml`);
		const firstMwWrite = order.indexOf("middlewares.yml");
		expect(firstMwWrite).toBeGreaterThanOrEqual(0);
		expect(lastAppWrite).toBeGreaterThan(firstMwWrite);

		const mwConfig = parse(
			fs.readFileSync(path.join(dynamicPath, "middlewares.yml"), "utf8"),
		);
		expect(mwConfig.http.middlewares["redirect-to-https"]).toEqual({
			redirectScheme: { scheme: "https", permanent: true },
		});
		expect(mwConfig.http.middlewares[`redirect-${APP_NAME}-2`]).toEqual({
			redirectRegex: {
				regex: redirect.regex,
				replacement: redirect.replacement,
				permanent: true,
			},
		});
		expect(
			mwConfig.http.middlewares[`auth-${APP_NAME}`].basicAuth.removeHeader,
		).toBe(true);
		expect(
			mwConfig.http.middlewares[`auth-${APP_NAME}`].basicAuth.users[0],
		).toMatch(/^alice:\$2[aby]\$/);
		expect(mwConfig.http.middlewares[`stripprefix-${APP_NAME}-9`]).toEqual({
			stripPrefix: { prefixes: ["/app"] },
		});
		expect(mwConfig.http.middlewares[`addprefix-${APP_NAME}-9`]).toEqual({
			addPrefix: { prefix: "/internal" },
		});
		expect(
			mwConfig.http.middlewares[`forward-auth-${APP_NAME}-9`],
		).toBeDefined();
		expect(
			mwConfig.http.middlewares[`forward-auth-${APP_NAME}-9-errors`],
		).toBeDefined();

		const appConfig = parse(
			fs.readFileSync(path.join(dynamicPath, `${APP_NAME}.yml`), "utf8"),
		);
		expect(appConfig.http.routers[`${APP_NAME}-router-9`]).toBeDefined();
		expect(
			appConfig.http.routers[`${APP_NAME}-router-websecure-9`].middlewares,
		).toEqual(
			expect.arrayContaining([
				`stripprefix-${APP_NAME}-9`,
				`addprefix-${APP_NAME}-9`,
				`redirect-${APP_NAME}-2`,
				`auth-${APP_NAME}`,
				`forward-auth-${APP_NAME}-9-errors`,
				`forward-auth-${APP_NAME}-9`,
			]),
		);

		// Log line must not leak passwords or usernames.
		const logged = mocks.appendToBuildLog.mock.calls[0]?.[2] as string;
		expect(logged).toContain("Traefik route sync: restored");
		expect(logged).not.toContain(secretPassword);
		expect(logged).not.toContain("alice:");
	});

	it("returns error and writes no files when basic-auth password cannot be decrypted", async () => {
		const unreadable = "enc:v1:dW5yZWFkYWJsZS1jaXBoZXJ0ZXh0LXRlc3Q=";
		const domain = makeDomain({
			host: "protected.example.com",
			https: true,
			certificateType: "letsencrypt",
			uniqueConfigKey: 1,
		});
		mocks.findApplicationFirst.mockResolvedValue(
			makeApp({
				domains: [domain],
				security: [
					{
						securityId: "sec-1",
						username: "alice",
						password: unreadable,
						createdAt: "",
						applicationId: "app-1",
					},
				],
			}),
		);

		const result = await syncApplicationRoutes({
			applicationId: "app-1",
			appName: APP_NAME,
			traefikServerId: null,
			logServerId: null,
			logPath: "/tmp/deploy.log",
		});

		expect(result.status).toBe("error");
		expect(result.addedRouters).toEqual([]);
		expect(result.addedMiddlewares).toEqual([]);
		expect(result.warnings).toHaveLength(1);
		expect(result.warnings[0]).toContain("not be decrypted");
		expect(result.warnings[0]).toContain(
			"BETTER_AUTH_SECRET or ENCRYPTION_KEY",
		);
		expect(result.warnings[0]).not.toContain(unreadable);
		expect(fs.existsSync(path.join(dynamicPath, "middlewares.yml"))).toBe(
			false,
		);
		expect(fs.existsSync(path.join(dynamicPath, `${APP_NAME}.yml`))).toBe(
			false,
		);
	});

	it("does not write the route when forward-auth cannot be restored", async () => {
		const domain = makeDomain({
			host: "protected.example.com",
			forwardAuthEnabled: true,
			uniqueConfigKey: 1,
		});
		mocks.findApplicationFirst.mockResolvedValue(
			makeApp({ domains: [domain] }),
		);
		mocks.findForwardAuthFirst.mockResolvedValue(null);

		const result = await syncApplicationRoutes({
			applicationId: "app-1",
			appName: APP_NAME,
			traefikServerId: null,
			logServerId: null,
			logPath: "/tmp/deploy.log",
		});

		expect(result.status).toBe("noop");
		expect(result.addedRouters).toEqual([]);
		expect(result.warnings[0]).toContain("forward-auth");
		expect(fs.existsSync(path.join(dynamicPath, `${APP_NAME}.yml`))).toBe(
			false,
		);
	});

	it("makes only one SSH read and zero writes on a healthy remote deploy", async () => {
		const domain = makeDomain({
			host: "remote.example.com",
			https: false,
			uniqueConfigKey: 1,
		});
		mocks.findApplicationFirst.mockResolvedValue(
			makeApp({ serverId: "app-server", domains: [domain] }),
		);

		const healthyYaml = [
			"http:",
			"  routers:",
			`    ${APP_NAME}-router-1:`,
			"      rule: Host(`remote.example.com`)",
			`      service: ${APP_NAME}-service-1`,
			"      middlewares: []",
			"      entryPoints:",
			"        - web",
			"  services:",
			`    ${APP_NAME}-service-1:`,
			"      loadBalancer:",
			"        servers:",
			`          - url: http://${APP_NAME}:3000`,
			"        passHostHeader: true",
			"",
		].join("\n");

		mocks.execAsyncRemote.mockResolvedValue({
			stdout: `EXISTS\n${healthyYaml}`,
			stderr: "",
		});

		const result = await syncApplicationRoutes({
			applicationId: "app-1",
			appName: APP_NAME,
			traefikServerId: "app-server",
			logServerId: "build-server",
			logPath: "/etc/dokploy/logs/demo-app/deploy.log",
		});

		expect(result.status).toBe("noop");
		expect(result.warnings).toEqual([]);
		expect(mocks.execAsyncRemote).toHaveBeenCalledTimes(1);
		expect(mocks.execAsyncRemote).toHaveBeenCalledWith(
			"app-server",
			expect.stringContaining(`${APP_NAME}.yml`),
			undefined,
			{ timeoutMs: SERVER_ACTION_TIMEOUT_MS },
		);
		expect(mocks.writeFileRemote).not.toHaveBeenCalled();
		expect(mocks.appendToBuildLog).not.toHaveBeenCalled();
	});

	it("writes Traefik config on application.serverId with timeoutMs and logs on buildServerId", async () => {
		const domain = makeDomain({
			host: "split.example.com",
			https: false,
			uniqueConfigKey: 1,
		});
		mocks.findApplicationFirst.mockResolvedValue(
			makeApp({
				serverId: "app-server",
				buildServerId: "build-server",
				domains: [domain],
			}),
		);
		mocks.execAsyncRemote.mockResolvedValue({
			stdout: "MISSING\n",
			stderr: "",
		});
		mocks.writeFileRemote.mockResolvedValue(undefined);

		const result = await syncApplicationRoutes({
			applicationId: "app-1",
			appName: APP_NAME,
			traefikServerId: "app-server",
			logServerId: "build-server",
			logPath: "/etc/dokploy/logs/demo-app/deploy.log",
		});

		expect(result.status).toBe("synced");
		expect(mocks.execAsyncRemote).toHaveBeenCalledWith(
			"app-server",
			expect.stringContaining(`${APP_NAME}.yml`),
			undefined,
			{ timeoutMs: SERVER_ACTION_TIMEOUT_MS },
		);
		expect(mocks.writeFileRemote).toHaveBeenCalledWith(
			"app-server",
			`/etc/dokploy/traefik/dynamic/${APP_NAME}.yml`,
			expect.stringContaining(`${APP_NAME}-router-1`),
			{ timeoutMs: SERVER_ACTION_TIMEOUT_MS },
		);
		expect(mocks.appendToBuildLog).toHaveBeenCalledWith(
			"build-server",
			"/etc/dokploy/logs/demo-app/deploy.log",
			expect.stringContaining("Traefik route sync: restored"),
		);
	});

	it("exits silently without resurrecting the file when the application was deleted during build", async () => {
		mocks.findApplicationFirst.mockResolvedValue(null);

		const result = await syncApplicationRoutes({
			applicationId: "app-1",
			appName: APP_NAME,
			traefikServerId: null,
			logServerId: null,
			logPath: "/tmp/deploy.log",
		});

		expect(result.status).toBe("deleted");
		expect(fs.existsSync(path.join(dynamicPath, `${APP_NAME}.yml`))).toBe(
			false,
		);
		expect(mocks.appendToBuildLog).not.toHaveBeenCalled();
	});

	it("waits for withTraefikConfigLock so a concurrent delete prevents resurrecting routes", async () => {
		let releaseLock!: () => void;
		const lockHeld = new Promise<void>((resolve) => {
			releaseLock = resolve;
		});
		const events: string[] = [];

		// Hold the app lock, simulating an in-progress delete that finishes first.
		const holder = withTraefikConfigLock(APP_NAME, null, async () => {
			events.push("delete-start");
			await lockHeld;
			mocks.findApplicationFirst.mockResolvedValue(null);
			events.push("delete-end");
		});

		const syncPromise = syncApplicationRoutes({
			applicationId: "app-1",
			appName: APP_NAME,
			traefikServerId: null,
		}).then((res) => {
			events.push(`sync-${res.status}`);
			return res;
		});

		await Promise.resolve();
		expect(mocks.findApplicationFirst).not.toHaveBeenCalled();

		releaseLock();
		await holder;
		const res = await syncPromise;

		expect(res.status).toBe("deleted");
		expect(events).toEqual(["delete-start", "delete-end", "sync-deleted"]);
	});

	it("turns SSH read failure into a non-blocking warning instead of throwing", async () => {
		mocks.findApplicationFirst.mockResolvedValue(
			makeApp({
				serverId: "dead-server",
				domains: [makeDomain()],
			}),
		);
		mocks.execAsyncRemote.mockRejectedValue(
			new Error("SSH connection timed out"),
		);

		const result = await syncApplicationRoutes({
			applicationId: "app-1",
			appName: APP_NAME,
			traefikServerId: "dead-server",
			logServerId: "build-server",
			logPath: "/etc/dokploy/logs/demo-app/deploy.log",
		});

		expect(result.status).toBe("error");
		expect(result.warnings[0]).toContain("SSH connection timed out");
		expect(mocks.writeFileRemote).not.toHaveBeenCalled();
		expect(mocks.appendToBuildLog).toHaveBeenCalledWith(
			"build-server",
			"/etc/dokploy/logs/demo-app/deploy.log",
			expect.stringContaining("Traefik route sync warning:"),
		);
	});

	it("skips routes requiring middlewares when middlewares.yml contains Go template syntax", async () => {
		const mwFile = path.join(dynamicPath, "middlewares.yml");
		const templateContent = "http:\n  middlewares:\n    custom: {{ .Name }}\n";
		fs.writeFileSync(mwFile, templateContent, "utf8");

		mocks.findApplicationFirst.mockResolvedValue(
			makeApp({
				domains: [makeDomain({ https: true, certificateType: "letsencrypt" })],
			}),
		);

		const result = await syncApplicationRoutes({
			applicationId: "app-1",
			appName: APP_NAME,
			traefikServerId: null,
		});

		expect(result.status).toBe("noop");
		expect(result.addedRouters).toEqual([]);
		expect(result.warnings[0]).toContain("Go template");
		expect(fs.readFileSync(mwFile, "utf8")).toBe(templateContent);
		expect(fs.existsSync(path.join(dynamicPath, `${APP_NAME}.yml`))).toBe(
			false,
		);
	});

	it("does not write a route if restoring its path middleware throws", async () => {
		mocks.findApplicationFirst.mockResolvedValue(
			makeApp({
				domains: [makeDomain({ path: "/api", stripPath: true })],
			}),
		);
		mocks.createPathMiddlewares.mockRejectedValueOnce(
			new Error("disk read-only"),
		);

		const result = await syncApplicationRoutes({
			applicationId: "app-1",
			appName: APP_NAME,
			traefikServerId: null,
		});

		expect(result.status).toBe("noop");
		expect(result.addedRouters).toEqual([]);
		expect(result.warnings[0]).toContain("failed to restore path middlewares");
		expect(fs.existsSync(path.join(dynamicPath, `${APP_NAME}.yml`))).toBe(
			false,
		);
	});
});

describe("deployApplication and rebuildApplication route sync ordering", () => {
	beforeEach(() => {
		vi.clearAllMocks();
		mocks.getDokployUrl.mockResolvedValue("https://panel.example.com");
		mocks.createDeployment.mockResolvedValue({
			deploymentId: "dep-1",
			logPath: "/etc/dokploy/logs/demo-app/dep-1.log",
		});
		mocks.cloneGithubRepository.mockResolvedValue("echo clone;");
		mocks.generateApplyPatchesCommand.mockResolvedValue("");
		mocks.getBuildCommand.mockResolvedValue("echo build;");
		mocks.mechanizeDockerContainer.mockResolvedValue(undefined);
		mocks.waitForApplicationRollout.mockResolvedValue(undefined);
		mocks.updateDeploymentStatus.mockResolvedValue(undefined);
		mocks.appendToBuildLog.mockResolvedValue(undefined);
		mocks.findForwardAuthFirst.mockResolvedValue(null);
	});

	it.each([
		["deployApplication", deployApplication],
		["rebuildApplication", rebuildApplication],
	])(
		"%s runs route sync after rollout and before marking deployment done, using buildServerId for logs",
		async (_name, runDeploy) => {
			const order: string[] = [];
			const app = makeApp({
				serverId: "app-server",
				buildServerId: "build-server",
				domains: [makeDomain({ host: "ordered.example.com" })],
			});
			mocks.findApplicationFirst.mockResolvedValue(app);
			mocks.waitForApplicationRollout.mockImplementation(async () => {
				order.push("rollout");
			});
			mocks.execAsyncRemote.mockImplementation(async (serverId: string) => {
				order.push(`traefik-read:${serverId}`);
				return { stdout: "MISSING\n", stderr: "" };
			});
			mocks.writeFileRemote.mockImplementation(async (serverId: string) => {
				order.push(`traefik-write:${serverId}`);
			});
			mocks.appendToBuildLog.mockImplementation(
				async (serverId: string, _logPath: string, line: string) => {
					if (line.includes("Traefik route sync")) {
						order.push(`sync-log:${serverId}`);
					}
				},
			);
			mocks.updateDeploymentStatus.mockImplementation(
				async (_id: string, status: string) => {
					order.push(`status:${status}`);
				},
			);

			await expect(
				runDeploy({
					applicationId: "app-1",
					titleLog: "Test",
					descriptionLog: "",
				}),
			).resolves.toBe(true);

			expect(order).toEqual([
				"rollout",
				"traefik-read:app-server",
				"traefik-write:app-server",
				"sync-log:build-server",
				"status:done",
			]);
		},
	);

	it.each([
		["deployApplication", deployApplication],
		["rebuildApplication", rebuildApplication],
	])(
		"%s still marks deployment done when route sync encounters an SSH error",
		async (_name, runDeploy) => {
			const app = makeApp({
				serverId: "app-server",
				buildServerId: "build-server",
				domains: [makeDomain({ host: "failing-sync.example.com" })],
			});
			mocks.findApplicationFirst.mockResolvedValue(app);
			mocks.execAsyncRemote.mockRejectedValue(
				new Error("SSH connection refused"),
			);

			await expect(
				runDeploy({
					applicationId: "app-1",
					titleLog: "Test",
					descriptionLog: "",
				}),
			).resolves.toBe(true);

			expect(mocks.updateDeploymentStatus).toHaveBeenCalledWith(
				"dep-1",
				"done",
			);
			expect(mocks.updateDeploymentStatus).not.toHaveBeenCalledWith(
				"dep-1",
				"error",
			);
			expect(mocks.appendToBuildLog).toHaveBeenCalledWith(
				"build-server",
				"/etc/dokploy/logs/demo-app/dep-1.log",
				expect.stringContaining("Traefik route sync warning:"),
			);
		},
	);

	it("formats concise English log lines", () => {
		const lines = formatRouteSyncLogLines({
			addedRouters: ["app-router-1"],
			addedServices: ["app-service-1"],
			addedMiddlewares: ["redirect-to-https"],
			warnings: ["domain x.example.com: router differs (tls)."],
		});
		expect(lines).toEqual([
			"Traefik route sync: restored routes (app-router-1); services (app-service-1); middlewares (redirect-to-https).",
			"Traefik route sync warning: domain x.example.com: router differs (tls).",
		]);
	});
});
