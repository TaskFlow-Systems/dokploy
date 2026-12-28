import fs from "node:fs";
import path from "node:path";
import { paths } from "@dokploy/server/constants";
import { db } from "@dokploy/server/db";
import { applications, forwardAuthSettings } from "@dokploy/server/db/schema";
import { assertDecrypted } from "@dokploy/server/lib/encryption";
import type { Domain } from "@dokploy/server/services/domain";
import type { Redirect } from "@dokploy/server/services/redirect";
import * as bcrypt from "bcrypt";
import { eq, isNull } from "drizzle-orm";
import {
	type Document,
	isMap,
	isScalar,
	parseDocument,
	type YAMLMap,
} from "yaml";
import type { ApplicationNested } from "../builders";
import { quoteShellArg } from "../filesystem/safe-path";
import { appendToBuildLog } from "../process/build-process";
import { execAsyncRemote, writeFileRemote } from "../process/execAsync";
import { redactSensitiveText } from "../security/redaction";
import { SERVER_ACTION_TIMEOUT_MS } from "../servers/action-error";
import {
	createServiceConfig,
	withTraefikConfigLock,
	writeConfig,
} from "./application";
import { createRouterConfig, toPunycode } from "./domain";
import type {
	FileConfig,
	HttpLoadBalancerService,
	HttpMiddleware,
	HttpRouter,
} from "./file-types";
import {
	createForwardAuthMiddleware,
	forwardAuthMiddlewareName,
} from "./forward-auth";
import { createPathMiddlewares } from "./middleware";

const REDIRECT_TO_HTTPS = "redirect-to-https";
const MAX_ALIAS_COUNT = 100;

export type ExpectedDomainRoute = {
	domain: Domain;
	punycodeHost: string;
	normalizedPath: string;
	routerName: string;
	routerSecureName: string;
	serviceName: string;
	expectedRouters: Record<string, HttpRouter>;
	expectedService: { loadBalancer: HttpLoadBalancerService };
};

type MissingServicePlan = {
	serviceName: string;
	config: { loadBalancer: HttpLoadBalancerService };
};

export type RouteSyncPlan = {
	status: "noop" | "sync" | "skipped";
	doc: Document | null;
	existingAppMiddlewares: Set<string>;
	existingServices: Set<string>;
	missingDomains: ExpectedDomainRoute[];
	missingServices: MissingServicePlan[];
	warnings: string[];
};

export type MiddlewareSyncPlan = {
	restorableDomains: ExpectedDomainRoute[];
	blockedDomainIds: string[];
	needsRedirectToHttps: boolean;
	missingRedirects: Redirect[];
	needsBasicAuth: boolean;
	domainsNeedingPathMiddlewares: ExpectedDomainRoute[];
	domainsNeedingForwardAuth: ExpectedDomainRoute[];
	warnings: string[];
};

export type RouteSyncResult = {
	status: "noop" | "synced" | "skipped" | "deleted" | "error";
	addedRouters: string[];
	addedServices: string[];
	addedMiddlewares: string[];
	warnings: string[];
};

export type SyncApplicationRoutesOptions = {
	applicationId: string;
	appName: string;
	traefikServerId: string | null;
	logServerId?: string | null;
	logPath?: string;
};

type TraefikHttpSection = "routers" | "services" | "middlewares";

type ParsedTraefikDocument =
	| { status: "ok"; doc: Document; config: FileConfig | null }
	| { status: "invalid"; reason: string };

const emptyResult = (
	status: RouteSyncResult["status"],
	warnings: string[] = [],
): RouteSyncResult => ({
	status,
	addedRouters: [],
	addedServices: [],
	addedMiddlewares: [],
	warnings,
});

const emptyPlan = (
	status: "noop" | "skipped",
	warnings: string[] = [],
): RouteSyncPlan => ({
	status,
	doc: null,
	existingAppMiddlewares: new Set(),
	existingServices: new Set(),
	missingDomains: [],
	missingServices: [],
	warnings,
});

const skippedPlan = (reason: string) => emptyPlan("skipped", [reason]);

const isPlainRecord = (value: unknown): value is Record<string, unknown> =>
	typeof value === "object" && value !== null && !Array.isArray(value);

const isNullScalar = (node: unknown) => isScalar(node) && node.value === null;

const normalizeDomainPath = (domainPath: string | null | undefined) =>
	!domainPath || domainPath === "/" ? "/" : domainPath;

const formatDomainLabel = (domain: Pick<Domain, "host" | "path">) => {
	const normalizedPath = normalizeDomainPath(domain.path);
	return normalizedPath === "/"
		? domain.host
		: `${domain.host}${normalizedPath}`;
};

const stripUndefined = <T extends object>(obj: T): T =>
	Object.fromEntries(
		Object.entries(obj).filter(([, value]) => value !== undefined),
	) as T;

const stableValue = (value: unknown): unknown => {
	if (Array.isArray(value)) return value.map(stableValue);
	if (isPlainRecord(value)) {
		const sorted: Record<string, unknown> = {};
		for (const key of Object.keys(value).sort()) {
			if (value[key] !== undefined) sorted[key] = stableValue(value[key]);
		}
		return sorted;
	}
	return value ?? null;
};

const isSameTls = (actual: unknown, expected: unknown) =>
	JSON.stringify(stableValue(actual)) === JSON.stringify(stableValue(expected));

const extractMatcherValues = (
	rule: string,
	pattern: RegExp,
	transform: (value: string) => string = (value) => value,
): string[] => {
	const values: string[] = [];
	for (const match of rule.matchAll(pattern)) {
		for (const lit of (match[1] ?? "").matchAll(
			/`([^`]*)`|"([^"]*)"|'([^']*)'/g,
		)) {
			const raw = (lit[1] ?? lit[2] ?? lit[3] ?? "").trim();
			if (raw) values.push(transform(raw));
		}
	}
	return values;
};

export const routerMatchesHostAndPath = (
	rule: unknown,
	punycodeHost: string,
	normalizedPath: string,
): boolean => {
	if (typeof rule !== "string" || !rule.trim()) return false;
	const hosts = extractMatcherValues(rule, /\bHost\s*\(([^)]*)\)/gi, (host) =>
		toPunycode(host).toLowerCase(),
	);
	if (!hosts.includes(punycodeHost.toLowerCase())) return false;
	const rulePaths = extractMatcherValues(
		rule,
		/\bPath(?:Prefix)?\s*\(([^)]*)\)/gi,
	);
	return normalizedPath === "/"
		? rulePaths.length === 0 || rulePaths.includes("/")
		: rulePaths.includes(normalizedPath);
};

export const buildExpectedDomainRoutes = async (
	app: Pick<ApplicationNested, "appName" | "redirects" | "security">,
	domains: Domain[],
): Promise<ExpectedDomainRoute[]> => {
	const enabledDomains = domains.filter(
		(domain) =>
			domain.enabled === true &&
			domain.domainType !== "preview" &&
			!domain.previewDeploymentId,
	);
	const results: ExpectedDomainRoute[] = [];
	const appForRouter = app as ApplicationNested;

	for (const domain of enabledDomains) {
		const { appName } = app;
		const key = domain.uniqueConfigKey;
		const routerName = `${appName}-router-${key}`;
		const routerSecureName = `${appName}-router-websecure-${key}`;
		const expectedRouters: Record<string, HttpRouter> = {
			[routerName]: stripUndefined(
				await createRouterConfig(
					appForRouter,
					domain,
					domain.customEntrypoint || "web",
				),
			),
		};

		if (!domain.customEntrypoint && domain.https) {
			expectedRouters[routerSecureName] = stripUndefined(
				await createRouterConfig(appForRouter, domain, "websecure"),
			);
		}

		results.push({
			domain,
			punycodeHost: toPunycode(domain.host).toLowerCase(),
			normalizedPath: normalizeDomainPath(domain.path),
			routerName,
			routerSecureName,
			serviceName: `${appName}-service-${key}`,
			expectedRouters,
			expectedService: createServiceConfig(appName, domain),
		});
	}

	return results;
};

const getOptionalMapChild = (
	map: YAMLMap,
	key: string,
): { ok: true; node: YAMLMap | null } | { ok: false } => {
	const node = map.get(key, true);
	if (node === undefined || node === null || isNullScalar(node)) {
		return { ok: true, node: null };
	}
	return isMap(node) ? { ok: true, node } : { ok: false };
};

const parseTraefikDocument = (
	rawYaml: string | null,
	sections: readonly TraefikHttpSection[],
): ParsedTraefikDocument => {
	if (rawYaml?.includes("{{")) {
		return { status: "invalid", reason: "contains Go template syntax ({{)" };
	}

	const doc = parseDocument(rawYaml ?? "");
	if (doc.errors.length > 0) {
		return { status: "invalid", reason: "contains invalid YAML" };
	}
	if (doc.contents !== null && !isMap(doc.contents)) {
		return { status: "invalid", reason: "root is not a YAML mapping" };
	}

	if (doc.contents !== null && isMap(doc.contents)) {
		const httpChild = getOptionalMapChild(doc.contents, "http");
		if (!httpChild.ok) {
			return { status: "invalid", reason: "http is not a YAML mapping" };
		}
		const httpNode = httpChild.node;
		if (
			httpNode &&
			sections.some((section) => !getOptionalMapChild(httpNode, section).ok)
		) {
			const names = sections.map((section) => `http.${section}`).join(" or ");
			return { status: "invalid", reason: `${names} is not a YAML mapping` };
		}
	}

	try {
		const jsValue = doc.toJS({ maxAliasCount: MAX_ALIAS_COUNT });
		if (jsValue !== null && jsValue !== undefined && !isPlainRecord(jsValue)) {
			return { status: "invalid", reason: "root is not a YAML mapping" };
		}
		return {
			status: "ok",
			doc,
			config: (jsValue as FileConfig | null) ?? null,
		};
	} catch {
		return { status: "invalid", reason: "contains invalid YAML" };
	}
};

export const planRouteSync = (
	appName: string,
	rawYaml: string | null,
	expectedDomains: ExpectedDomainRoute[],
): RouteSyncPlan => {
	if (expectedDomains.length === 0) return emptyPlan("noop");

	const parsed = parseTraefikDocument(rawYaml, ["routers", "services"]);
	if (parsed.status === "invalid") {
		return skippedPlan(`skipped ${appName}.yml: ${parsed.reason}.`);
	}

	const existingRouters = isPlainRecord(parsed.config?.http?.routers)
		? (parsed.config.http.routers as Record<string, Partial<HttpRouter>>)
		: {};
	const existingServices = new Set(
		isPlainRecord(parsed.config?.http?.services)
			? Object.keys(parsed.config.http.services)
			: [],
	);
	const existingAppMiddlewares = new Set(
		isPlainRecord(parsed.config?.http?.middlewares)
			? Object.keys(parsed.config.http.middlewares)
			: [],
	);

	const missingDomains: ExpectedDomainRoute[] = [];
	const missingServices: MissingServicePlan[] = [];
	const queuedServices = new Set<string>();
	const warnings: string[] = [];

	for (const expected of expectedDomains) {
		const { routerName, routerSecureName, serviceName } = expected;
		const hasBase = Object.hasOwn(existingRouters, routerName);
		const hasSecure = Object.hasOwn(existingRouters, routerSecureName);
		const expectsSecure = Object.hasOwn(
			expected.expectedRouters,
			routerSecureName,
		);
		const label = formatDomainLabel(expected.domain);

		if (!hasBase && !hasSecure) {
			const foreignMatch = Object.entries(existingRouters).find(([, router]) =>
				routerMatchesHostAndPath(
					router?.rule,
					expected.punycodeHost,
					expected.normalizedPath,
				),
			);
			if (foreignMatch) {
				warnings.push(
					`domain ${label} is already matched by router "${foreignMatch[0]}"; keeping existing config.`,
				);
			} else {
				missingDomains.push(expected);
			}
			continue;
		}

		if (expectsSecure && hasBase !== hasSecure) {
			const present = hasBase ? routerName : routerSecureName;
			const absent = hasBase ? routerSecureName : routerName;
			warnings.push(
				`domain ${label}: router "${present}" exists without "${absent}"; keeping existing config.`,
			);
		} else if (!expectsSecure && hasSecure) {
			warnings.push(
				`domain ${label}: router "${routerSecureName}" exists while HTTPS is disabled in panel; keeping existing config.`,
			);
		}

		for (const presentName of [
			...(hasBase ? [routerName] : []),
			...(hasSecure ? [routerSecureName] : []),
		]) {
			const actual = existingRouters[presentName];
			if (!isPlainRecord(actual)) continue;

			const expectedRouter = expected.expectedRouters[presentName];
			if (expectedRouter) {
				const diffs: string[] = [];
				if (actual.rule !== expectedRouter.rule) diffs.push("rule");
				if (actual.service !== expectedRouter.service) diffs.push("service");
				if (!isSameTls(actual.tls, expectedRouter.tls)) diffs.push("tls");
				if (diffs.length > 0) {
					warnings.push(
						`domain ${label}: router "${presentName}" differs (${diffs.join(", ")}); keeping existing config.`,
					);
				}
			}

			if (
				actual.service === serviceName &&
				!existingServices.has(serviceName) &&
				!queuedServices.has(serviceName)
			) {
				queuedServices.add(serviceName);
				missingServices.push({ serviceName, config: expected.expectedService });
			}
		}
	}

	return {
		status:
			missingDomains.length > 0 || missingServices.length > 0 ? "sync" : "noop",
		doc: parsed.doc,
		existingAppMiddlewares,
		existingServices,
		missingDomains,
		missingServices,
		warnings,
	};
};

const getReferencedMiddlewares = (expected: ExpectedDomainRoute): string[] => {
	const refs = new Set<string>();
	for (const router of Object.values(expected.expectedRouters)) {
		for (const name of router.middlewares ?? []) refs.add(name);
	}
	return [...refs];
};

const getExpectedPathMiddlewareNames = (
	appName: string,
	domain: Domain,
): string[] => {
	const names: string[] = [];
	if (domain.stripPath && domain.path && domain.path !== "/") {
		names.push(`stripprefix-${appName}-${domain.uniqueConfigKey}`);
	}
	if (
		domain.internalPath &&
		domain.internalPath !== "/" &&
		domain.internalPath !== domain.path
	) {
		names.push(`addprefix-${appName}-${domain.uniqueConfigKey}`);
	}
	return names;
};

export const parseMiddlewaresDocument = (
	rawYaml: string | null,
):
	| { status: "ok"; doc: Document; existingNames: Set<string> }
	| { status: "invalid"; reason: string } => {
	const parsed = parseTraefikDocument(rawYaml, ["middlewares"]);
	if (parsed.status === "invalid") {
		return { status: "invalid", reason: `middlewares.yml: ${parsed.reason}` };
	}
	const existingNames = new Set(
		isPlainRecord(parsed.config?.http?.middlewares)
			? Object.keys(parsed.config.http.middlewares)
			: [],
	);
	return { status: "ok", doc: parsed.doc, existingNames };
};

export const planMiddlewareSync = ({
	appName,
	missingDomains,
	redirects,
	hasSecurity,
	existingMiddlewareNames,
	hasForwardAuthSettings,
}: {
	appName: string;
	missingDomains: ExpectedDomainRoute[];
	redirects: Redirect[];
	hasSecurity: boolean;
	existingMiddlewareNames: Set<string>;
	hasForwardAuthSettings: boolean;
}): MiddlewareSyncPlan => {
	const restorableDomains: ExpectedDomainRoute[] = [];
	const blockedDomainIds: string[] = [];
	const missingRedirectMap = new Map<string, Redirect>();
	const domainsNeedingPathMiddlewares: ExpectedDomainRoute[] = [];
	const domainsNeedingForwardAuth: ExpectedDomainRoute[] = [];
	const warnings: string[] = [];
	let needsRedirectToHttps = false;
	let needsBasicAuth = false;

	const authMiddlewareName = `auth-${appName}`;
	const redirectsByName = new Map(
		redirects.map((redirect) => [
			`redirect-${appName}-${redirect.uniqueConfigKey}`,
			redirect,
		]),
	);

	for (const expected of missingDomains) {
		const { domain } = expected;
		const label = formatDomainLabel(domain);
		const referenced = new Set(getReferencedMiddlewares(expected));
		let blocked = false;
		let needsForwardAuth = false;

		if (domain.forwardAuthEnabled) {
			const faName = forwardAuthMiddlewareName(appName, domain.uniqueConfigKey);
			if (
				!existingMiddlewareNames.has(faName) ||
				!existingMiddlewareNames.has(`${faName}-errors`)
			) {
				if (!hasForwardAuthSettings) {
					warnings.push(
						`domain ${label}: forward-auth middleware "${faName}" cannot be restored without server forward-auth settings; route skipped.`,
					);
					blocked = true;
				} else {
					needsForwardAuth = true;
				}
			}
		}

		for (const customRef of domain.middlewares ?? []) {
			if (customRef.includes("@") && !customRef.endsWith("@file")) continue;
			const key = customRef.endsWith("@file")
				? customRef.slice(0, -5)
				: customRef;
			if (!existingMiddlewareNames.has(key)) {
				warnings.push(
					`domain ${label}: middleware "${customRef}" is missing from middlewares.yml; route skipped.`,
				);
				blocked = true;
			}
		}

		if (blocked) {
			blockedDomainIds.push(domain.domainId);
			continue;
		}

		restorableDomains.push(expected);
		if (
			referenced.has(REDIRECT_TO_HTTPS) &&
			!existingMiddlewareNames.has(REDIRECT_TO_HTTPS)
		) {
			needsRedirectToHttps = true;
		}
		if (
			getExpectedPathMiddlewareNames(appName, domain).some(
				(name) => !existingMiddlewareNames.has(name),
			)
		) {
			domainsNeedingPathMiddlewares.push(expected);
		}
		for (const [name, redirect] of redirectsByName) {
			if (referenced.has(name) && !existingMiddlewareNames.has(name)) {
				missingRedirectMap.set(name, redirect);
			}
		}
		if (
			hasSecurity &&
			referenced.has(authMiddlewareName) &&
			!existingMiddlewareNames.has(authMiddlewareName)
		) {
			needsBasicAuth = true;
		}
		if (needsForwardAuth) {
			domainsNeedingForwardAuth.push(expected);
		}
	}

	return {
		restorableDomains,
		blockedDomainIds,
		needsRedirectToHttps,
		missingRedirects: [...missingRedirectMap.values()],
		needsBasicAuth,
		domainsNeedingPathMiddlewares,
		domainsNeedingForwardAuth,
		warnings,
	};
};

const ensureMapChild = (
	doc: Document,
	parent: YAMLMap,
	key: string,
): YAMLMap => {
	const existing = parent.get(key, true);
	if (isMap(existing)) {
		if (existing.items.length === 0 && existing.flow) existing.flow = false;
		return existing;
	}
	const created = doc.createNode({}) as YAMLMap;
	parent.set(key, created);
	return created;
};

const ensureRootMap = (doc: Document): YAMLMap => {
	if (isMap(doc.contents)) return doc.contents;
	const created = doc.createNode({}) as YAMLMap;
	doc.contents = created;
	return created;
};

const applyInlineMiddlewares = (
	doc: Document,
	entries: Record<string, HttpMiddleware>,
): string => {
	const httpMap = ensureMapChild(doc, ensureRootMap(doc), "http");
	const middlewaresMap = ensureMapChild(doc, httpMap, "middlewares");
	for (const [name, config] of Object.entries(entries)) {
		middlewaresMap.set(name, doc.createNode(config));
	}
	return doc.toString();
};

export const applyRouteSyncPlan = (
	doc: Document,
	restorableDomains: ExpectedDomainRoute[],
	missingServices: MissingServicePlan[],
	existingServices: Set<string>,
): { yaml: string; addedRouters: string[]; addedServices: string[] } | null => {
	const routersToAdd: Array<[string, HttpRouter]> = [];
	const servicesToAdd = new Map<
		string,
		{ loadBalancer: HttpLoadBalancerService }
	>(missingServices.map((svc) => [svc.serviceName, svc.config]));

	for (const expected of restorableDomains) {
		routersToAdd.push(...Object.entries(expected.expectedRouters));
		if (
			!existingServices.has(expected.serviceName) &&
			!servicesToAdd.has(expected.serviceName)
		) {
			servicesToAdd.set(expected.serviceName, expected.expectedService);
		}
	}

	if (routersToAdd.length === 0 && servicesToAdd.size === 0) return null;

	const httpMap = ensureMapChild(doc, ensureRootMap(doc), "http");
	if (routersToAdd.length > 0) {
		const routersMap = ensureMapChild(doc, httpMap, "routers");
		for (const [name, config] of routersToAdd) {
			routersMap.set(name, doc.createNode(config));
		}
	}
	if (servicesToAdd.size > 0) {
		const servicesMap = ensureMapChild(doc, httpMap, "services");
		for (const [name, config] of servicesToAdd) {
			servicesMap.set(name, doc.createNode(config));
		}
	}

	return {
		yaml: doc.toString(),
		addedRouters: routersToAdd.map(([name]) => name),
		addedServices: [...servicesToAdd.keys()],
	};
};

export const formatRouteSyncLogLines = (
	result: Pick<
		RouteSyncResult,
		"addedRouters" | "addedServices" | "addedMiddlewares" | "warnings"
	>,
): string[] => {
	const restoredParts = [
		result.addedRouters.length > 0 &&
			`routes (${result.addedRouters.join(", ")})`,
		result.addedServices.length > 0 &&
			`services (${result.addedServices.join(", ")})`,
		result.addedMiddlewares.length > 0 &&
			`middlewares (${result.addedMiddlewares.join(", ")})`,
	].filter(Boolean);

	return [
		...(restoredParts.length > 0
			? [`Traefik route sync: restored ${restoredParts.join("; ")}.`]
			: []),
		...result.warnings.map(
			(warning) => `Traefik route sync warning: ${warning}`,
		),
	];
};

const readRawTraefikFile = async (
	fileName: string,
	serverId?: string | null,
): Promise<string | null> => {
	const { DYNAMIC_TRAEFIK_PATH } = paths(!!serverId);
	const configPath = path.join(DYNAMIC_TRAEFIK_PATH, `${fileName}.yml`);

	if (serverId) {
		const quotedPath = quoteShellArg(configPath);
		const command = `if [ -e ${quotedPath} ]; then printf 'EXISTS\\n'; cat -- ${quotedPath}; else printf 'MISSING\\n'; fi`;
		const { stdout } = await execAsyncRemote(serverId, command, undefined, {
			timeoutMs: SERVER_ACTION_TIMEOUT_MS,
		});
		if (stdout === "MISSING\n") return null;
		if (stdout.startsWith("EXISTS\n")) return stdout.slice("EXISTS\n".length);
		throw new Error(`Unexpected response reading remote file ${fileName}.yml`);
	}

	try {
		return fs.readFileSync(configPath, "utf8");
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
		throw error;
	}
};

const writeRawTraefikFile = async (
	fileName: string,
	content: string,
	serverId?: string | null,
): Promise<void> => {
	const { DYNAMIC_TRAEFIK_PATH } = paths(!!serverId);
	if (serverId) {
		await writeFileRemote(
			serverId,
			path.join(DYNAMIC_TRAEFIK_PATH, `${fileName}.yml`),
			content,
			{ timeoutMs: SERVER_ACTION_TIMEOUT_MS },
		);
		return;
	}
	fs.mkdirSync(DYNAMIC_TRAEFIK_PATH, { recursive: true });
	writeConfig(fileName, content);
};

const emitSyncLog = async (
	logServerId: string | null | undefined,
	logPath: string | undefined,
	result: Pick<
		RouteSyncResult,
		"addedRouters" | "addedServices" | "addedMiddlewares" | "warnings"
	>,
) => {
	if (!logPath) return;
	const lines = formatRouteSyncLogLines(result);
	if (lines.length > 0) {
		await appendToBuildLog(logServerId ?? null, logPath, lines.join("\n"));
	}
};

const buildInlineMiddlewares = async (
	app: ApplicationNested,
	mwPlan: MiddlewareSyncPlan,
): Promise<Record<string, HttpMiddleware>> => {
	const entries: Record<string, HttpMiddleware> = {};
	if (mwPlan.needsRedirectToHttps) {
		entries[REDIRECT_TO_HTTPS] = {
			redirectScheme: { scheme: "https", permanent: true },
		};
	}
	for (const redirect of mwPlan.missingRedirects) {
		entries[`redirect-${app.appName}-${redirect.uniqueConfigKey}`] = {
			redirectRegex: {
				regex: redirect.regex,
				replacement: redirect.replacement,
				permanent: redirect.permanent,
			},
		};
	}
	if (mwPlan.needsBasicAuth && app.security.length > 0) {
		const users = await Promise.all(
			app.security.map(async (entry) => {
				const password = assertDecrypted(entry.password, "Basic auth password");
				return `${entry.username}:${await bcrypt.hash(password, 10)}`;
			}),
		);
		entries[`auth-${app.appName}`] = {
			basicAuth: { removeHeader: true, users },
		};
	}
	return entries;
};

const restoreDomainMiddlewares = async ({
	domains,
	failedDomainIds,
	existingNames,
	addedMiddlewares,
	warnings,
	label,
	getNames,
	restore,
}: {
	domains: ExpectedDomainRoute[];
	failedDomainIds: Set<string>;
	existingNames: Set<string>;
	addedMiddlewares: string[];
	warnings: string[];
	label: string;
	getNames: (domain: Domain) => string[];
	restore: (domain: Domain) => Promise<void>;
}) => {
	for (const expected of domains) {
		if (failedDomainIds.has(expected.domain.domainId)) continue;
		try {
			await restore(expected.domain);
			for (const name of getNames(expected.domain)) {
				if (!existingNames.has(name)) addedMiddlewares.push(name);
			}
		} catch (error) {
			failedDomainIds.add(expected.domain.domainId);
			const reason = redactSensitiveText(
				error instanceof Error ? error.message : String(error),
			);
			warnings.push(
				`domain ${formatDomainLabel(expected.domain)}: failed to restore ${label} (${reason}); route skipped.`,
			);
		}
	}
};

const restoreMissingMiddlewares = async (
	appForTraefik: ApplicationNested,
	plan: RouteSyncPlan,
	traefikServerId: string | null,
) => {
	const anyNeedsCheck = plan.missingDomains.some(
		(expected) => getReferencedMiddlewares(expected).length > 0,
	);
	if (!anyNeedsCheck) {
		return {
			restorableDomains: plan.missingDomains,
			addedMiddlewares: [] as string[],
			warnings: [] as string[],
		};
	}

	const anyNeedsForwardAuth = plan.missingDomains.some(
		(expected) => expected.domain.forwardAuthEnabled,
	);
	const hasForwardAuthSettings = anyNeedsForwardAuth
		? Boolean(
				await db.query.forwardAuthSettings.findFirst({
					where: traefikServerId
						? eq(forwardAuthSettings.serverId, traefikServerId)
						: isNull(forwardAuthSettings.serverId),
					columns: { authDomain: true },
				}),
			)
		: false;

	// Acquire middlewares lock only for reading and writing inline entries, then
	// release before calling createPathMiddlewares and createForwardAuthMiddleware
	// which acquire it on their own.
	const mwStep = await withTraefikConfigLock(
		"middlewares",
		traefikServerId,
		async () => {
			const parsedMw = parseMiddlewaresDocument(
				await readRawTraefikFile("middlewares", traefikServerId),
			);
			if (parsedMw.status === "invalid") {
				return {
					restorableDomains: plan.missingDomains.filter(
						(expected) => getReferencedMiddlewares(expected).length === 0,
					),
					domainsNeedingPathMiddlewares: [] as ExpectedDomainRoute[],
					domainsNeedingForwardAuth: [] as ExpectedDomainRoute[],
					existingNames: new Set<string>(),
					inlineAdded: [] as string[],
					warnings: [
						`${parsedMw.reason}; skipped routes that require middlewares.`,
					],
				};
			}

			const existingNames = new Set([
				...parsedMw.existingNames,
				...plan.existingAppMiddlewares,
			]);
			const mwPlan = planMiddlewareSync({
				appName: appForTraefik.appName,
				missingDomains: plan.missingDomains,
				redirects: appForTraefik.redirects,
				hasSecurity: appForTraefik.security.length > 0,
				existingMiddlewareNames: existingNames,
				hasForwardAuthSettings,
			});

			const inlineEntries = await buildInlineMiddlewares(appForTraefik, mwPlan);
			const inlineAdded = Object.keys(inlineEntries);
			if (inlineAdded.length > 0) {
				await writeRawTraefikFile(
					"middlewares",
					applyInlineMiddlewares(parsedMw.doc, inlineEntries),
					traefikServerId,
				);
			}

			return {
				restorableDomains: mwPlan.restorableDomains,
				domainsNeedingPathMiddlewares: mwPlan.domainsNeedingPathMiddlewares,
				domainsNeedingForwardAuth: mwPlan.domainsNeedingForwardAuth,
				existingNames,
				inlineAdded,
				warnings: mwPlan.warnings,
			};
		},
	);

	const warnings = [...mwStep.warnings];
	const addedMiddlewares = [...mwStep.inlineAdded];
	const failedDomainIds = new Set<string>();

	if (
		!traefikServerId &&
		(mwStep.domainsNeedingPathMiddlewares.length > 0 ||
			mwStep.domainsNeedingForwardAuth.length > 0)
	) {
		fs.mkdirSync(paths(false).DYNAMIC_TRAEFIK_PATH, { recursive: true });
	}

	await restoreDomainMiddlewares({
		domains: mwStep.domainsNeedingPathMiddlewares,
		failedDomainIds,
		existingNames: mwStep.existingNames,
		addedMiddlewares,
		warnings,
		label: "path middlewares",
		getNames: (domain) =>
			getExpectedPathMiddlewareNames(appForTraefik.appName, domain),
		restore: (domain) => createPathMiddlewares(appForTraefik, domain),
	});

	await restoreDomainMiddlewares({
		domains: mwStep.domainsNeedingForwardAuth,
		failedDomainIds,
		existingNames: mwStep.existingNames,
		addedMiddlewares,
		warnings,
		label: "forward-auth middlewares",
		getNames: (domain) => {
			const name = forwardAuthMiddlewareName(
				appForTraefik.appName,
				domain.uniqueConfigKey,
			);
			return [name, `${name}-errors`];
		},
		restore: (domain) => createForwardAuthMiddleware(appForTraefik, domain),
	});

	return {
		restorableDomains: mwStep.restorableDomains.filter(
			(expected) => !failedDomainIds.has(expected.domain.domainId),
		),
		addedMiddlewares,
		warnings,
	};
};

const loadAndPlanAppRoutes = async (
	applicationId: string,
	traefikServerId: string | null,
): Promise<
	| { early: RouteSyncResult }
	| { appForTraefik: ApplicationNested; plan: RouteSyncPlan; doc: Document }
> => {
	const freshApp = await db.query.applications.findFirst({
		where: eq(applications.applicationId, applicationId),
		with: { domains: true, redirects: true, security: true },
	});
	if (!freshApp) return { early: emptyResult("deleted") };
	if ((freshApp.serverId ?? null) !== (traefikServerId ?? null)) {
		return { early: emptyResult("noop") };
	}

	const appForTraefik = {
		...freshApp,
		redirects: freshApp.redirects ?? [],
		security: freshApp.security ?? [],
	} as unknown as ApplicationNested;

	const expectedDomains = await buildExpectedDomainRoutes(
		appForTraefik,
		freshApp.domains ?? [],
	);
	if (expectedDomains.length === 0) return { early: emptyResult("noop") };

	const rawYaml = await readRawTraefikFile(freshApp.appName, traefikServerId);
	const plan = planRouteSync(freshApp.appName, rawYaml, expectedDomains);
	if (plan.status !== "sync") {
		return { early: emptyResult(plan.status, plan.warnings) };
	}
	if (!plan.doc) {
		return { early: emptyResult("noop", plan.warnings) };
	}

	return { appForTraefik, plan, doc: plan.doc };
};

export const syncApplicationRoutes = async ({
	applicationId,
	appName,
	traefikServerId,
	logServerId,
	logPath,
}: SyncApplicationRoutesOptions): Promise<RouteSyncResult> => {
	try {
		const result = await withTraefikConfigLock(
			appName,
			traefikServerId,
			async (): Promise<RouteSyncResult> => {
				const loaded = await loadAndPlanAppRoutes(
					applicationId,
					traefikServerId,
				);
				if ("early" in loaded) return loaded.early;

				const { appForTraefik, plan, doc } = loaded;
				const mwResult = await restoreMissingMiddlewares(
					appForTraefik,
					plan,
					traefikServerId,
				);
				const warnings = [...plan.warnings, ...mwResult.warnings];
				const applied = applyRouteSyncPlan(
					doc,
					mwResult.restorableDomains,
					plan.missingServices,
					plan.existingServices,
				);
				if (!applied) {
					return {
						...emptyResult("noop", warnings),
						addedMiddlewares: mwResult.addedMiddlewares,
					};
				}

				await writeRawTraefikFile(
					appForTraefik.appName,
					applied.yaml,
					traefikServerId,
				);
				return {
					status: "synced",
					addedRouters: applied.addedRouters,
					addedServices: applied.addedServices,
					addedMiddlewares: mwResult.addedMiddlewares,
					warnings,
				};
			},
		);

		await emitSyncLog(logServerId, logPath, result);
		return result;
	} catch (error) {
		const reason = redactSensitiveText(
			error instanceof Error ? error.message : String(error),
		);
		const result = emptyResult("error", [
			`failed to sync Traefik routes (${reason}).`,
		]);
		await emitSyncLog(logServerId, logPath, result);
		return result;
	}
};
