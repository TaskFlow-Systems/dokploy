import { assertDecrypted } from "@dokploy/server/lib/encryption";
import type { Security } from "@dokploy/server/services/security";
import * as bcrypt from "bcrypt";
import type { ApplicationNested } from "../builders";
import {
	loadOrCreateConfig,
	loadOrCreateConfigRemote,
	withTraefikConfigLock,
	writeAppTraefikConfig,
	writeTraefikConfigRemote,
} from "./application";
import type { BasicAuthMiddleware, HttpMiddleware } from "./file-types";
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

const isBasicAuthMiddleware = (
	middleware: HttpMiddleware | undefined,
): middleware is { basicAuth: BasicAuthMiddleware } => {
	return !!middleware && "basicAuth" in middleware;
};
