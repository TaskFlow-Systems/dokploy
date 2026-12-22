import type { Redirect } from "@dokploy/server/services/redirect";
import type { ApplicationNested } from "../builders";
import {
	loadOrCreateConfig,
	loadOrCreateConfigRemote,
	withTraefikConfigLock,
	writeAppTraefikConfig,
	writeTraefikConfigRemote,
} from "./application";
import {
	addMiddleware,
	deleteMiddleware,
	loadExistingMiddlewares,
	loadOrCreateMiddlewares,
	removeMiddlewareKeys,
	writeMiddleware,
} from "./middleware";

export const updateRedirectMiddleware = async (
	application: ApplicationNested,
	data: Redirect,
) => {
	const { appName, serverId } = application;
	const middlewareName = `redirect-${appName}-${data.uniqueConfigKey}`;
	const nextValue = {
		redirectRegex: {
			regex: data.regex,
			replacement: data.replacement,
			permanent: data.permanent,
		},
	};

	await withTraefikConfigLock("middlewares", serverId, async () => {
		const config = await loadExistingMiddlewares(serverId);
		if (!config?.http?.middlewares?.[middlewareName]) {
			return;
		}
		if (
			JSON.stringify(config.http.middlewares[middlewareName]) ===
			JSON.stringify(nextValue)
		) {
			return;
		}
		config.http.middlewares[middlewareName] = nextValue;
		if (serverId) {
			await writeTraefikConfigRemote(config, "middlewares", serverId);
		} else {
			writeMiddleware(config);
		}
	});
};

export const createRedirectMiddleware = async (
	application: ApplicationNested,
	data: Redirect,
) => {
	const { appName, serverId } = application;
	const middlewareName = `redirect-${appName}-${data.uniqueConfigKey}`;
	const nextValue = {
		redirectRegex: {
			regex: data.regex,
			replacement: data.replacement,
			permanent: data.permanent,
		},
	};

	await withTraefikConfigLock(appName, serverId, async () => {
		// Always acquire app lock before middlewares lock to prevent deadlocks.
		await withTraefikConfigLock("middlewares", serverId, async () => {
			const config = await loadOrCreateMiddlewares(serverId);
			config.http = config.http || {};
			config.http.middlewares = config.http.middlewares || {};
			if (
				JSON.stringify(config.http.middlewares[middlewareName]) !==
				JSON.stringify(nextValue)
			) {
				config.http.middlewares[middlewareName] = nextValue;
				if (serverId) {
					await writeTraefikConfigRemote(config, "middlewares", serverId);
				} else {
					writeMiddleware(config);
				}
			}
		});

		const appConfig = serverId
			? await loadOrCreateConfigRemote(serverId, appName)
			: loadOrCreateConfig(appName);

		addMiddleware(appConfig, middlewareName);
		await writeAppTraefikConfig(appConfig, appName, serverId);
	});
};

export const removeRedirectMiddleware = async (
	application: ApplicationNested,
	data: Redirect,
) => {
	const { appName, serverId } = application;
	const middlewareName = `redirect-${appName}-${data.uniqueConfigKey}`;

	await withTraefikConfigLock(appName, serverId, async () => {
		const appConfig = serverId
			? await loadOrCreateConfigRemote(serverId, appName)
			: loadOrCreateConfig(appName);

		deleteMiddleware(appConfig, middlewareName);
		await writeAppTraefikConfig(appConfig, appName, serverId);

		await removeMiddlewareKeys(serverId, [middlewareName]);
	});
};
