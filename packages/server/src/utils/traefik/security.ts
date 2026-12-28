import { assertDecrypted } from "@dokploy/server/lib/encryption";
import type { Security } from "@dokploy/server/services/security";
import * as bcrypt from "bcrypt";
import type { ApplicationNested } from "../builders";
import { redactSensitiveText } from "../security/redaction";
import {
	loadOrCreateConfig,
	loadOrCreateConfigRemote,
	withTraefikConfigLock,
	writeAppTraefikConfig,
	writeTraefikConfigRemote,
} from "./application";
import type {
	BasicAuthMiddleware,
	FileConfig,
	HttpMiddleware,
} from "./file-types";
import {
	addMiddleware,
	deleteMiddleware,
	loadExistingMiddlewares,
	loadOrCreateMiddlewares,
	writeMiddleware,
} from "./middleware";

export const createSecurityMiddleware = async (
	application: ApplicationNested,
	data: Security,
) => {
	const { appName, serverId } = application;
	const middlewareName = `auth-${appName}`;
	const password = assertDecrypted(data.password, "Basic auth password");
	const user = `${data.username}:${await bcrypt.hash(password, 10)}`;

	await withTraefikConfigLock(appName, serverId, async () => {
		// Always acquire app lock before middlewares lock to prevent deadlocks.
		await withTraefikConfigLock("middlewares", serverId, async () => {
			const config = await loadOrCreateMiddlewares(serverId);
			config.http = config.http || {};
			config.http.middlewares = config.http.middlewares || {};

			const currentMiddleware = config.http.middlewares[middlewareName];
			if (isBasicAuthMiddleware(currentMiddleware)) {
				currentMiddleware.basicAuth.users = [
					...(currentMiddleware.basicAuth.users || []),
					user,
				];
			} else {
				config.http.middlewares[middlewareName] = {
					basicAuth: {
						removeHeader: true,
						users: [user],
					},
				};
			}

			if (serverId) {
				await writeTraefikConfigRemote(config, "middlewares", serverId);
			} else {
				writeMiddleware(config);
			}
		});

		const appConfig = serverId
			? await loadOrCreateConfigRemote(serverId, appName)
			: loadOrCreateConfig(appName);
		addMiddleware(appConfig, middlewareName);
		await writeAppTraefikConfig(appConfig, appName, serverId);
	});
};

export const replaceSecurityMiddleware = async (
	application: ApplicationNested,
	previous: Security,
	next: Security,
) => {
	const { appName, serverId } = application;
	const middlewareName = `auth-${appName}`;
	const password = assertDecrypted(next.password, "Basic auth password");
	const nextUser = `${next.username}:${await bcrypt.hash(password, 10)}`;

	await withTraefikConfigLock(appName, serverId, async () => {
		// Hold middlewares lock across the attach step so rollback cannot clobber
		// another application's concurrent middleware edit.
		await withTraefikConfigLock("middlewares", serverId, async () => {
			const config = await loadOrCreateMiddlewares(serverId);
			const previousConfig = structuredClone(config);
			config.http = config.http || {};
			config.http.middlewares = config.http.middlewares || {};

			const currentMiddleware = config.http.middlewares[middlewareName];
			if (isBasicAuthMiddleware(currentMiddleware)) {
				const users = currentMiddleware.basicAuth.users ?? [];
				const nextUsers: string[] = [];
				let inserted = false;
				for (const entry of users) {
					const [username] = entry.split(":");
					if (username === previous.username || username === next.username) {
						if (!inserted) {
							nextUsers.push(nextUser);
							inserted = true;
						}
					} else {
						nextUsers.push(entry);
					}
				}
				if (!inserted) {
					nextUsers.push(nextUser);
				}
				currentMiddleware.basicAuth.users = nextUsers;
			} else {
				config.http.middlewares[middlewareName] = {
					basicAuth: {
						removeHeader: true,
						users: [nextUser],
					},
				};
			}

			if (serverId) {
				await writeTraefikConfigRemote(config, "middlewares", serverId);
			} else {
				writeMiddleware(config);
			}

			try {
				const appConfig = serverId
					? await loadOrCreateConfigRemote(serverId, appName)
					: loadOrCreateConfig(appName);
				if (appNeedsMiddleware(appConfig, middlewareName)) {
					addMiddleware(appConfig, middlewareName);
					await writeAppTraefikConfig(appConfig, appName, serverId);
				}
			} catch (attachError) {
				try {
					if (serverId) {
						await writeTraefikConfigRemote(
							previousConfig,
							"middlewares",
							serverId,
						);
					} else {
						writeMiddleware(previousConfig);
					}
				} catch (restoreError) {
					const reason =
						restoreError instanceof Error
							? redactSensitiveText(restoreError.message)
							: "unknown error";
					console.error(
						`Failed to restore Traefik middlewares after attach error for ${appName}: ${reason}`,
					);
				}
				throw attachError;
			}
		});
	});
};

export const removeSecurityMiddleware = async (
	application: ApplicationNested,
	data: Security,
) => {
	const { appName, serverId } = application;
	const middlewareName = `auth-${appName}`;

	await withTraefikConfigLock(appName, serverId, async () => {
		await withTraefikConfigLock("middlewares", serverId, async () => {
			const config = await loadExistingMiddlewares(serverId);
			const currentMiddleware = config?.http?.middlewares?.[middlewareName];
			if (
				!config?.http?.middlewares ||
				!isBasicAuthMiddleware(currentMiddleware)
			) {
				return;
			}

			const users = currentMiddleware.basicAuth.users ?? [];
			const filteredUsers = users.filter((user) => {
				const [username] = user.split(":");
				return username !== data.username;
			});
			if (filteredUsers.length === users.length) {
				return;
			}

			if (filteredUsers.length === 0) {
				// Detach the middleware from routers before removing its definition.
				const appConfig = serverId
					? await loadOrCreateConfigRemote(serverId, appName)
					: loadOrCreateConfig(appName);
				deleteMiddleware(appConfig, middlewareName);
				await writeAppTraefikConfig(appConfig, appName, serverId);
				delete config.http.middlewares[middlewareName];
			} else {
				currentMiddleware.basicAuth.users = filteredUsers;
			}

			if (serverId) {
				await writeTraefikConfigRemote(config, "middlewares", serverId);
			} else {
				writeMiddleware(config);
			}
		});
	});
};

const appNeedsMiddleware = (config: FileConfig, middlewareName: string) => {
	const routers = config.http?.routers;
	if (!routers) {
		return false;
	}
	return Object.values(routers).some(
		(router) => !!router && !router.middlewares?.includes(middlewareName),
	);
};

const isBasicAuthMiddleware = (
	middleware: HttpMiddleware | undefined,
): middleware is { basicAuth: BasicAuthMiddleware } => {
	return !!middleware && "basicAuth" in middleware;
};
