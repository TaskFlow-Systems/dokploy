import fs from "node:fs";
import path from "node:path";
import { paths } from "@dokploy/server/constants";
import type { Domain } from "@dokploy/server/services/domain";
import { quote } from "shell-quote";
import { parse, stringify } from "yaml";
import { quoteShellArg } from "../filesystem/safe-path";
import { writeSecretFileSync } from "../filesystem/secret-file";
import {
	execAsync,
	execAsyncRemote,
	writeFileRemote,
} from "../process/execAsync";
import { SERVER_ACTION_TIMEOUT_MS } from "../servers/action-error";
import type { FileConfig, HttpLoadBalancerService } from "./file-types";

export const createTraefikConfig = (appName: string) => {
	const defaultPort = 3000;
	const serviceURLDefault = `http://${appName}:${defaultPort}`;
	const domainDefault = `Host(\`${appName}.docker.localhost\`)`;
	const config: FileConfig = {
		http: {
			routers: {
				...(process.env.NODE_ENV === "production"
					? {}
					: {
							[`${appName}-router-1`]: {
								rule: domainDefault,
								service: `${appName}-service-1`,
								entryPoints: ["web"],
							},
						}),
			},

			services: {
				...(process.env.NODE_ENV === "production"
					? {}
					: {
							[`${appName}-service-1`]: {
								loadBalancer: {
									servers: [{ url: serviceURLDefault }],
									passHostHeader: true,
								},
							},
						}),
			},
		},
	};
	const yamlStr = stringify(config);
	const { DYNAMIC_TRAEFIK_PATH } = paths();
	fs.mkdirSync(DYNAMIC_TRAEFIK_PATH, { recursive: true });
	writeSecretFileSync(
		path.join(DYNAMIC_TRAEFIK_PATH, `${appName}.yml`),
		yamlStr,
	);
};

export const removeTraefikConfig = async (
	appName: string,
	serverId?: string | null,
) => {
	try {
		const { DYNAMIC_TRAEFIK_PATH } = paths(!!serverId);
		const configPath = path.join(DYNAMIC_TRAEFIK_PATH, `${appName}.yml`);
		const command = `rm -f ${quote([configPath])}`;

		if (serverId) {
			await execAsyncRemote(serverId, command, undefined, {
				timeoutMs: SERVER_ACTION_TIMEOUT_MS,
			});
		} else {
			await execAsync(command);
		}
	} catch (error) {
		console.error(`Error removing traefik config for ${appName}:`, error);
	}
};

/** Like removeTraefikConfig, but a failure reaches the caller. */
export const removeTraefikConfigStrict = async (
	appName: string,
	serverId?: string | null,
) => {
	const { DYNAMIC_TRAEFIK_PATH } = paths(!!serverId);
	const configPath = path.join(DYNAMIC_TRAEFIK_PATH, `${appName}.yml`);
	if (serverId) {
		await execAsyncRemote(
			serverId,
			`rm -f ${quoteShellArg(configPath)}`,
			undefined,
			{ timeoutMs: SERVER_ACTION_TIMEOUT_MS },
		);
	} else {
		await fs.promises.rm(configPath, { force: true });
	}
};

export const removeTraefikConfigRemote = async (
	appName: string,
	serverId: string,
) => {
	const { DYNAMIC_TRAEFIK_PATH } = paths(true);
	const configPath = path.join(DYNAMIC_TRAEFIK_PATH, `${appName}.yml`);
	await execAsyncRemote(
		serverId,
		`rm -f ${quoteShellArg(configPath)}`,
		undefined,
		{ timeoutMs: SERVER_ACTION_TIMEOUT_MS },
	);
};

// On globalThis: the deployment worker (server.mjs) and the API routes (Next.js
// chunks) load their own copies of this module and must share the locks.
const globalForTraefikLocks = globalThis as typeof globalThis & {
	__dokployTraefikConfigLocks?: Map<string, Promise<unknown>>;
};
if (!globalForTraefikLocks.__dokployTraefikConfigLocks) {
	globalForTraefikLocks.__dokployTraefikConfigLocks = new Map();
}
const configLocks = globalForTraefikLocks.__dokployTraefikConfigLocks;

export const withTraefikConfigLock = async <T>(
	appName: string,
	serverId: string | null | undefined,
	fn: () => Promise<T>,
): Promise<T> => {
	const key = `${serverId ?? "local"}:${appName}`;
	const previous = configLocks.get(key) ?? Promise.resolve();
	const current = previous.catch(() => {}).then(fn);
	configLocks.set(key, current);
	try {
		return await current;
	} finally {
		if (configLocks.get(key) === current) {
			configLocks.delete(key);
		}
	}
};

export const loadOrCreateConfig = (appName: string): FileConfig => {
	const { DYNAMIC_TRAEFIK_PATH } = paths();
	const configPath = path.join(DYNAMIC_TRAEFIK_PATH, `${appName}.yml`);
	if (fs.existsSync(configPath)) {
		const yamlStr = fs.readFileSync(configPath, "utf8");
		const parsedConfig = (parse(yamlStr) as FileConfig) || {
			http: { routers: {}, services: {} },
		};
		return parsedConfig;
	}
	return { http: { routers: {}, services: {} } };
};

export const loadOrCreateConfigRemote = async (
	serverId: string,
	appName: string,
) => {
	const { DYNAMIC_TRAEFIK_PATH } = paths(true);
	const fileConfig: FileConfig = { http: { routers: {}, services: {} } };
	const configPath = quote([path.join(DYNAMIC_TRAEFIK_PATH, `${appName}.yml`)]);
	const { stdout } = await execAsyncRemote(
		serverId,
		`if [ -e ${configPath} ]; then cat ${configPath}; fi`,
		undefined,
		{ timeoutMs: SERVER_ACTION_TIMEOUT_MS },
	);

	if (!stdout) return fileConfig;

	const parsedConfig = (parse(stdout) as FileConfig) || {
		http: { routers: {}, services: {} },
	};
	return parsedConfig;
};

export const readConfig = (appName: string) => {
	const { DYNAMIC_TRAEFIK_PATH } = paths();
	const configPath = path.join(DYNAMIC_TRAEFIK_PATH, `${appName}.yml`);
	if (fs.existsSync(configPath)) {
		const yamlStr = fs.readFileSync(configPath, "utf8");
		return yamlStr;
	}
	return null;
};

export const readRemoteConfig = async (serverId: string, appName: string) => {
	const { DYNAMIC_TRAEFIK_PATH } = paths(true);
	const configPath = path.join(DYNAMIC_TRAEFIK_PATH, `${appName}.yml`);
	try {
		const { stdout } = await execAsyncRemote(
			serverId,
			`cat ${quote([configPath])}`,
			undefined,
			{ timeoutMs: SERVER_ACTION_TIMEOUT_MS },
		);
		if (!stdout) return null;
		return stdout;
	} catch {
		return null;
	}
};

export const readMonitoringConfig = async (dateRange?: {
	start?: string;
	end?: string;
}) => {
	const { DYNAMIC_TRAEFIK_PATH } = paths();
	const configPath = path.join(DYNAMIC_TRAEFIK_PATH, "access.log");
	if (!fs.existsSync(configPath)) {
		return null;
	}

	const limit =
		dateRange?.start || dateRange?.end ? Number.POSITIVE_INFINITY : 500;
	// Entries can be written slightly out of order; stop a minute past the start.
	const startSecond = dateRange?.start
		? Math.floor(new Date(dateRange.start).getTime() / 1000) * 1000
		: Number.NEGATIVE_INFINITY;
	const stopBefore = startSecond - 60_000;

	const lines: string[] = [];
	let reachedStart = false;
	const collect = (line: string) => {
		const trimmed = line.trim();
		if (!trimmed.startsWith("{") || !trimmed.endsWith("}")) {
			return;
		}
		try {
			const log = JSON.parse(trimmed);
			const time = new Date(log.time).getTime();
			if (time < stopBefore) {
				reachedStart = true;
			} else if (
				time >= startSecond &&
				log.ServiceName !== "dokploy-service-app@file"
			) {
				lines.push(trimmed);
			}
		} catch {}
	};

	const file = await fs.promises.open(configPath, "r");
	try {
		let position = (await file.stat()).size;
		let carry = Buffer.alloc(0);
		while (position > 0 && lines.length < limit && !reachedStart) {
			const size = Math.min(64 * 1024, position);
			position -= size;
			const chunk = Buffer.alloc(size);
			await file.read(chunk, 0, size, position);
			// Split on bytes so a multi-byte character cut by the chunk edge stays intact.
			const buffer = Buffer.concat([chunk, carry]);
			let end = buffer.length;
			let newline = buffer.lastIndexOf(0x0a, end - 1);
			while (newline !== -1 && lines.length < limit && !reachedStart) {
				collect(buffer.toString("utf8", newline + 1, end));
				end = newline;
				newline = end > 0 ? buffer.lastIndexOf(0x0a, end - 1) : -1;
			}
			carry = buffer.subarray(0, end);
		}
		if (lines.length < limit && !reachedStart) {
			collect(carry.toString("utf8"));
		}
	} finally {
		await file.close();
	}
	return lines.reverse().join("\n");
};

type TraefikFileAccessOptions = { allowProtected?: boolean };

// ACME storage and uploaded certificates hold TLS private keys, so the generic
// Traefik file editor only opens them when the caller passed the protected
// resource check (allowProtected). Backups made by operators or Traefik hold
// the same keys, so every path segment is checked, not only the last one:
// acme.json siblings, children of a directory with such a name, and names like
// old-acme.json or acme.bak.json. Ordinary config names such as acme-shop.yml
// stay editable.
const isProtectedSegment = (segment: string) => {
	const name = segment.toLowerCase();
	return (
		name.includes("acme.json") || /^acme[._-].*\.(?:json|bak)\b/.test(name)
	);
};

const hasProtectedSegment = (resolvedPath: string) =>
	resolvedPath.split(path.sep).some(isProtectedSegment);

const realPathOf = (target: string): string => {
	try {
		return fs.realpathSync(target);
	} catch {
		const parent = path.dirname(target);
		return parent === target
			? target
			: path.join(realPathOf(parent), path.basename(target));
	}
};

export const isProtectedTraefikPath = (
	configPath: string,
	serverId?: string,
) => {
	const { CERTIFICATES_PATH } = paths(!!serverId);
	const certificatesPath = path.resolve(CERTIFICATES_PATH);
	const check = (resolvedPath: string) =>
		hasProtectedSegment(resolvedPath) ||
		path.basename(resolvedPath).toLowerCase().endsWith(".key") ||
		resolvedPath === certificatesPath ||
		resolvedPath.startsWith(`${certificatesPath}${path.sep}`);

	const resolvedPath = path.resolve(configPath);
	if (check(resolvedPath)) {
		return true;
	}
	return !serverId && check(realPathOf(resolvedPath));
};

const assertRemoteLinkTarget = async (
	configPath: string,
	serverId: string,
	options: TraefikFileAccessOptions,
) => {
	if (options.allowProtected) {
		return;
	}
	const { stdout } = await execAsyncRemote(
		serverId,
		`readlink -f -- ${quote([configPath])} 2>/dev/null || true`,
	);
	const target = stdout.trim();
	if (target && isProtectedTraefikPath(target, serverId)) {
		throw new Error("Access to this Traefik file is not allowed");
	}
};

export const filterProtectedTraefikEntries = <
	T extends { id: string; children?: T[] },
>(
	entries: T[],
	serverId?: string,
): T[] =>
	entries
		.filter((entry) => !isProtectedTraefikPath(entry.id, serverId))
		.map((entry) =>
			entry.children
				? {
						...entry,
						children: filterProtectedTraefikEntries(entry.children, serverId),
					}
				: entry,
		);

export const resolveTraefikConfigPath = (
	pathFile: string,
	serverId?: string,
	options: TraefikFileAccessOptions = {},
) => {
	if (
		typeof pathFile !== "string" ||
		pathFile.includes("\0") ||
		/[\r\n]/.test(pathFile)
	) {
		throw new Error("Invalid Traefik config path");
	}

	const { MAIN_TRAEFIK_PATH } = paths(!!serverId);
	const rootPath = path.resolve(MAIN_TRAEFIK_PATH);
	const configPath = path.resolve(pathFile);

	if (
		configPath === rootPath ||
		!configPath.startsWith(`${rootPath}${path.sep}`)
	) {
		throw new Error("Invalid Traefik config path");
	}

	if (!options.allowProtected && isProtectedTraefikPath(configPath, serverId)) {
		throw new Error("Access to this Traefik file is not allowed");
	}

	return configPath;
};

export const readConfigInPath = async (
	pathFile: string,
	serverId?: string,
	options?: TraefikFileAccessOptions,
) => {
	const configPath = resolveTraefikConfigPath(pathFile, serverId, options);

	if (serverId) {
		await assertRemoteLinkTarget(configPath, serverId, options ?? {});
		const { stdout } = await execAsyncRemote(
			serverId,
			`cat ${quote([configPath])}`,
		);
		if (!stdout) return null;
		return stdout;
	}
	if (fs.existsSync(configPath)) {
		const yamlStr = fs.readFileSync(configPath, "utf8");
		return yamlStr;
	}
	return null;
};

export const writeConfig = (appName: string, traefikConfig: string) => {
	try {
		const { DYNAMIC_TRAEFIK_PATH } = paths();
		const configPath = path.join(DYNAMIC_TRAEFIK_PATH, `${appName}.yml`);
		writeSecretFileSync(configPath, traefikConfig);
	} catch (e) {
		console.error("Error saving the YAML config file:", e);
		throw e;
	}
};

export const writeConfigRemote = async (
	serverId: string,
	appName: string,
	traefikConfig: string,
) => {
	try {
		const { DYNAMIC_TRAEFIK_PATH } = paths(true);
		const configPath = path.join(DYNAMIC_TRAEFIK_PATH, `${appName}.yml`);
		await writeFileRemote(serverId, configPath, traefikConfig, {
			timeoutMs: SERVER_ACTION_TIMEOUT_MS,
		});
	} catch (e) {
		console.error("Error saving the YAML config file:", e);
		throw e;
	}
};

export const writeTraefikConfigInPath = async (
	pathFile: string,
	traefikConfig: string,
	serverId?: string,
	options?: TraefikFileAccessOptions,
) => {
	const configPath = resolveTraefikConfigPath(pathFile, serverId, options);
	if (serverId) {
		await assertRemoteLinkTarget(configPath, serverId, options ?? {});
	}

	const { MAIN_TRAEFIK_PATH } = paths(!!serverId);
	// traefik.yml is single-file bind-mounted into the container; replacing its inode detaches the mount.
	const isMainStaticConfig =
		configPath === path.join(path.resolve(MAIN_TRAEFIK_PATH), "traefik.yml");

	try {
		if (serverId) {
			if (isMainStaticConfig) {
				await writeFileRemote(serverId, configPath, traefikConfig, {
					inPlace: true,
				});
			} else {
				await writeFileRemote(serverId, configPath, traefikConfig);
			}
		} else if (isMainStaticConfig) {
			fs.writeFileSync(configPath, traefikConfig, "utf8");
		} else {
			writeSecretFileSync(configPath, traefikConfig);
		}
	} catch (e) {
		console.error("Error saving the YAML config file:", e);
		throw e;
	}
};

export const writeTraefikConfig = (
	traefikConfig: FileConfig,
	appName: string,
) => {
	try {
		const { DYNAMIC_TRAEFIK_PATH } = paths();
		const configPath = path.join(DYNAMIC_TRAEFIK_PATH, `${appName}.yml`);
		const yamlStr = stringify(traefikConfig);
		writeSecretFileSync(configPath, yamlStr);
	} catch (e) {
		console.error("Error saving the YAML config file:", e);
		throw e;
	}
};

export const writeTraefikConfigRemote = async (
	traefikConfig: FileConfig,
	appName: string,
	serverId: string,
) => {
	try {
		const { DYNAMIC_TRAEFIK_PATH } = paths(true);
		const configPath = path.join(DYNAMIC_TRAEFIK_PATH, `${appName}.yml`);
		const yamlStr = stringify(traefikConfig);
		await writeFileRemote(serverId, configPath, yamlStr, {
			timeoutMs: SERVER_ACTION_TIMEOUT_MS,
		});
	} catch (e) {
		console.error("Error saving the YAML config file:", e);
		throw e;
	}
};

const hasNonEmptySection = (value: unknown): boolean => {
	if (!value || typeof value !== "object") return false;
	if (Array.isArray(value)) return value.length > 0;
	return Object.values(value).some((entry) =>
		entry && typeof entry === "object"
			? hasNonEmptySection(entry)
			: entry !== undefined,
	);
};

export const pruneEmptyTraefikSections = (config: FileConfig): boolean => {
	if (config.http) {
		if (config.http.routers && Object.keys(config.http.routers).length === 0) {
			delete config.http.routers;
		}
		if (
			config.http.services &&
			Object.keys(config.http.services).length === 0
		) {
			delete config.http.services;
		}
		if (
			config.http.middlewares &&
			Object.keys(config.http.middlewares).length === 0
		) {
			delete config.http.middlewares;
		}
		if (!hasNonEmptySection(config.http)) {
			delete config.http;
		}
	}

	return (
		hasNonEmptySection(config.http) ||
		hasNonEmptySection(config.tcp) ||
		hasNonEmptySection(config.udp) ||
		hasNonEmptySection(config.tls)
	);
};

export const writeAppTraefikConfig = async (
	traefikConfig: FileConfig,
	appName: string,
	serverId?: string | null,
) => {
	if (!pruneEmptyTraefikSections(traefikConfig)) {
		await removeTraefikConfigStrict(appName, serverId);
		return;
	}
	if (serverId) {
		await writeTraefikConfigRemote(traefikConfig, appName, serverId);
	} else {
		writeTraefikConfig(traefikConfig, appName);
	}
};

export const createServiceConfig = (
	appName: string,
	domain: Domain,
): {
	loadBalancer: HttpLoadBalancerService;
} => ({
	loadBalancer: {
		servers: [{ url: `http://${appName}:${domain.port || 80}` }],
		passHostHeader: true,
	},
});
