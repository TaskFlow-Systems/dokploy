import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { paths } from "@dokploy/server/constants";
import type { Domain } from "@dokploy/server/services/domain";
import { parse, stringify } from "yaml";
import type { ApplicationNested } from "../builders";
import { quoteShellArg } from "../filesystem/safe-path";
import { writeSecretFileSync } from "../filesystem/secret-file";
import { execAsyncRemote } from "../process/execAsync";
import { SERVER_ACTION_TIMEOUT_MS } from "../servers/action-error";
import { withTraefikConfigLock, writeTraefikConfigRemote } from "./application";
import type { FileConfig } from "./file-types";

export const addMiddleware = (config: FileConfig, middlewareName: string) => {
	if (config.http?.routers) {
		const values = Object.keys(config.http.routers);

		for (const routerName of values) {
			const router = config.http.routers[routerName];

			if (router) {
				if (!router.middlewares) {
					router.middlewares = [];
				}
				if (!router.middlewares.includes(middlewareName)) {
					router.middlewares.push(middlewareName);
				}
			}
		}
	}
};

export const deleteMiddleware = (
	config: FileConfig,
	middlewareName: string,
) => {
	if (config.http?.routers) {
		const values = Object.keys(config?.http?.routers);

		for (const routerName of values) {
			const router = config.http.routers[routerName];
			if (router?.middlewares) {
				router.middlewares = router.middlewares.filter(
					(m) => m !== middlewareName,
				);
			}
		}
	}
};

const localMiddlewaresPath = () => {
	const { DYNAMIC_TRAEFIK_PATH } = paths();
	return join(DYNAMIC_TRAEFIK_PATH, "middlewares.yml");
};

export const loadExistingMiddlewares = async (
	serverId?: string | null,
): Promise<FileConfig | null> => {
	if (serverId) {
		return loadRemoteMiddlewares(serverId);
	}
	// Check existence before reading so a missing local file is ignored while
	// malformed YAML still surfaces to the caller.
	if (!existsSync(localMiddlewaresPath())) {
		return null;
	}
	return loadMiddlewares<FileConfig>();
};

export const loadOrCreateMiddlewares = async (
	serverId?: string | null,
): Promise<FileConfig> => {
	const existing = await loadExistingMiddlewares(serverId);
	return existing ?? { http: { middlewares: {} } };
};

export const removeMiddlewareKeys = async (
	serverId: string | null | undefined,
	keys: string[],
	options?: { pruneEmpty?: boolean },
) => {
	if (keys.length === 0) return;

	await withTraefikConfigLock("middlewares", serverId, async () => {
		const config = await loadExistingMiddlewares(serverId);
		if (!config?.http?.middlewares) {
			return;
		}

		let changed = false;
		for (const key of keys) {
			if (Object.hasOwn(config.http.middlewares, key)) {
				delete config.http.middlewares[key];
				changed = true;
			}
		}

		if (!changed) {
			return;
		}

		let nextConfig: FileConfig = config;
		if (options?.pruneEmpty) {
			if (
				nextConfig.http?.middlewares &&
				Object.keys(nextConfig.http.middlewares).length === 0
			) {
				delete nextConfig.http.middlewares;
			}
			if (nextConfig.http && Object.keys(nextConfig.http).length === 0) {
				delete nextConfig.http;
			}
			if (Object.keys(nextConfig).length === 0) {
				nextConfig = {};
			}
		}

		if (serverId) {
			await writeTraefikConfigRemote(nextConfig, "middlewares", serverId);
		} else {
			writeMiddleware(nextConfig);
		}
	});
};

export const deleteAllMiddlewares = async (application: ApplicationNested) => {
	const { security, appName, redirects, serverId } = application;
	const keys: string[] = [];

	if (security.length > 0) {
		keys.push(`auth-${appName}`);
	}
	for (const redirect of redirects) {
		keys.push(`redirect-${appName}-${redirect.uniqueConfigKey}`);
	}

	await removeMiddlewareKeys(serverId, keys);
};

const countTemplates = (text: string) => text.split("{{").length - 1;

const parseMiddlewaresYaml = <T>(yamlStr: string): T => {
	const config = parse(yamlStr) as T;
	// Traefik evaluates Go templates in dynamic files. A quoted one survives
	// parse and stringify, a bare one turns into a map and would be lost.
	const templates = countTemplates(yamlStr);
	if (templates > 0 && countTemplates(stringify(config)) < templates) {
		throw new Error("middlewares.yml contains Go template syntax ({{)");
	}
	return config;
};

export const loadMiddlewares = <T>() => {
	const configPath = localMiddlewaresPath();
	if (!existsSync(configPath)) {
		throw new Error(`File not found: ${configPath}`);
	}
	const yamlStr = readFileSync(configPath, "utf8");
	return parseMiddlewaresYaml<T>(yamlStr);
};

export const loadRemoteMiddlewares = async (serverId: string) => {
	const { DYNAMIC_TRAEFIK_PATH } = paths(true);
	const configPath = join(DYNAMIC_TRAEFIK_PATH, "middlewares.yml");
	const { stdout } = await execAsyncRemote(
		serverId,
		`if [ -e ${quoteShellArg(configPath)} ]; then cat ${quoteShellArg(configPath)}; fi`,
		undefined,
		{ timeoutMs: SERVER_ACTION_TIMEOUT_MS },
	);
	return (
		parseMiddlewaresYaml<FileConfig>(stdout) || { http: { middlewares: {} } }
	);
};
export const writeMiddleware = (config: FileConfig) => {
	const configPath = localMiddlewaresPath();
	const newYamlContent = stringify(config);
	writeSecretFileSync(configPath, newYamlContent);
};

export const createPathMiddlewares = async (
	app: ApplicationNested,
	domain: Domain,
) => {
	const { appName } = app;
	const { uniqueConfigKey, internalPath, stripPath, path } = domain;

	// Early return if there's no path middleware to create
	const needsInternalPathMiddleware =
		internalPath && internalPath !== "/" && internalPath !== path;
	const needsStripPathMiddleware = stripPath && path && path !== "/";

	if (!needsInternalPathMiddleware && !needsStripPathMiddleware) {
		return;
	}

	await withTraefikConfigLock("middlewares", app.serverId, async () => {
		const config = await loadOrCreateMiddlewares(app.serverId);

		if (!config.http) {
			config.http = { middlewares: {} };
		}
		if (!config.http.middlewares) {
			config.http.middlewares = {};
		}

		let changed = false;

		if (needsInternalPathMiddleware) {
			const middlewareName = `addprefix-${appName}-${uniqueConfigKey}`;
			const nextValue = {
				addPrefix: {
					prefix: internalPath,
				},
			};
			if (
				JSON.stringify(config.http.middlewares[middlewareName]) !==
				JSON.stringify(nextValue)
			) {
				config.http.middlewares[middlewareName] = nextValue;
				changed = true;
			}
		}

		if (needsStripPathMiddleware) {
			const middlewareName = `stripprefix-${appName}-${uniqueConfigKey}`;
			const nextValue = {
				stripPrefix: {
					prefixes: [path],
				},
			};
			if (
				JSON.stringify(config.http.middlewares[middlewareName]) !==
				JSON.stringify(nextValue)
			) {
				config.http.middlewares[middlewareName] = nextValue;
				changed = true;
			}
		}

		if (!changed) {
			return;
		}

		if (app.serverId) {
			await writeTraefikConfigRemote(config, "middlewares", app.serverId);
		} else {
			writeMiddleware(config);
		}
	});
};

export const removePathMiddlewares = async (
	app: ApplicationNested,
	uniqueConfigKey: number,
) => {
	const { appName, serverId } = app;
	await removeMiddlewareKeys(
		serverId,
		[
			`addprefix-${appName}-${uniqueConfigKey}`,
			`stripprefix-${appName}-${uniqueConfigKey}`,
		],
		{ pruneEmpty: true },
	);
};
