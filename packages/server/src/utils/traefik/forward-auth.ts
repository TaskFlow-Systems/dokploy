import { db } from "@dokploy/server/db";
import { forwardAuthSettings } from "@dokploy/server/db/schema";
import type { Domain } from "@dokploy/server/services/domain";
import {
	FORWARD_AUTH_PORT,
	FORWARD_AUTH_SERVICE_NAME,
} from "@dokploy/server/setup/forward-auth-setup";
import { eq, isNull } from "drizzle-orm";
import type { ApplicationNested } from "../builders";
import {
	removeTraefikConfigRemote,
	removeTraefikConfigStrict,
	withTraefikConfigLock,
	writeTraefikConfig,
	writeTraefikConfigRemote,
} from "./application";
import type { FileConfig } from "./file-types";
import {
	loadOrCreateMiddlewares,
	removeMiddlewareKeys,
	writeMiddleware,
} from "./middleware";

export interface AuthDomainConfig {
	authDomain: string;
	https: boolean;
	certificateType: "none" | "letsencrypt" | "custom";
	customCertResolver?: string | null;
}

const TRAEFIK_SERVICE = "forward-auth-proxy";

export const forwardAuthMiddlewareName = (
	appName: string,
	uniqueConfigKey: number,
): string => `forward-auth-${appName}-${uniqueConfigKey}`;

const proxyUrl = () =>
	`http://${FORWARD_AUTH_SERVICE_NAME}:${FORWARD_AUTH_PORT}`;

const persistMiddlewares = async (
	config: FileConfig,
	serverId: string | null,
) => {
	if (serverId) {
		await writeTraefikConfigRemote(config, "middlewares", serverId);
	} else {
		writeMiddleware(config);
	}
};

const loadAuthGateDomain = async (serverId: string | null) => {
	return db.query.forwardAuthSettings.findFirst({
		where: serverId
			? eq(forwardAuthSettings.serverId, serverId)
			: isNull(forwardAuthSettings.serverId),
		columns: { authDomain: true, https: true },
	});
};

type SsoAllowlist = Pick<
	ApplicationNested,
	"ssoAllowedEmails" | "ssoAllowedGroups" | "ssoAllowedEmailDomains"
>;

export const buildForwardAuthMiddlewares = (
	name: string,
	authGate: { authDomain: string; https: boolean },
	allowlist: SsoAllowlist,
): NonNullable<NonNullable<FileConfig["http"]>["middlewares"]> => {
	const scheme = authGate.https ? "https" : "http";

	const params = new URLSearchParams();
	const addParam = (key: string, values: string[] | null) => {
		if (values?.length) params.set(key, values.join(","));
	};
	addParam("allowed_emails", allowlist.ssoAllowedEmails);
	addParam("allowed_groups", allowlist.ssoAllowedGroups);
	addParam("allowed_email_domains", allowlist.ssoAllowedEmailDomains);
	const query = params.toString();

	return {
		[name]: {
			forwardAuth: {
				address: `${scheme}://${authGate.authDomain}/oauth2/auth${query ? `?${query}` : ""}`,
				trustForwardHeader: true,
				authResponseHeaders: [
					"X-Auth-Request-User",
					"X-Auth-Request-Email",
					"X-Auth-Request-Preferred-Username",
					"Authorization",
				],
			},
		},
		[`${name}-errors`]: {
			errors: {
				// Let oauth2-proxy's 403 for users outside the allowlist reach the browser.
				status: query ? ["401"] : ["401-403"],
				service: TRAEFIK_SERVICE,
				query: "/oauth2/sign_in?rd={url}",
				statusRewrites: { "401": 302 },
			},
		},
	};
};

export const createForwardAuthMiddleware = async (
	app: ApplicationNested,
	domain: Domain,
) => {
	if (!domain.forwardAuthEnabled) {
		return;
	}

	const authGate = await loadAuthGateDomain(app.serverId ?? null);
	if (!authGate) {
		return;
	}
	const { appName, serverId } = app;
	const name = forwardAuthMiddlewareName(appName, domain.uniqueConfigKey);
	const entries = buildForwardAuthMiddlewares(name, authGate, app);

	await withTraefikConfigLock("middlewares", serverId, async () => {
		const config = await loadOrCreateMiddlewares(serverId);

		config.http = config.http || {};
		config.http.middlewares = config.http.middlewares || {};

		let changed = false;
		for (const [key, value] of Object.entries(entries)) {
			if (
				JSON.stringify(config.http.middlewares[key]) !== JSON.stringify(value)
			) {
				config.http.middlewares[key] = value;
				changed = true;
			}
		}

		if (changed) {
			await persistMiddlewares(config, serverId);
		}
	});
};

export const removeForwardAuthMiddleware = async (
	app: ApplicationNested,
	uniqueConfigKey: number,
) => {
	const { appName, serverId } = app;
	const name = forwardAuthMiddlewareName(appName, uniqueConfigKey);
	await removeMiddlewareKeys(serverId, [name, `${name}-errors`]);
};

export const buildAuthDomainRouter = (cfg: AuthDomainConfig): FileConfig => {
	const entry = cfg.https ? "websecure" : "web";
	const oauthRouter: NonNullable<
		NonNullable<FileConfig["http"]>["routers"]
	>[string] = {
		rule: `Host(\`${cfg.authDomain}\`) && PathPrefix(\`/oauth2/\`)`,
		service: TRAEFIK_SERVICE,
		entryPoints: [entry],
		priority: 1000,
	};

	if (cfg.https) {
		if (cfg.certificateType === "letsencrypt") {
			oauthRouter.tls = { certResolver: "letsencrypt" };
		} else if (cfg.certificateType === "custom" && cfg.customCertResolver) {
			oauthRouter.tls = { certResolver: cfg.customCertResolver };
		} else {
			oauthRouter.tls = {};
		}
	}

	return {
		http: {
			routers: { "forward-auth-oauth": oauthRouter },
			services: {
				[TRAEFIK_SERVICE]: {
					loadBalancer: {
						servers: [{ url: proxyUrl() }],
						passHostHeader: true,
					},
				},
			},
		},
	};
};

export const authDomainConfigName = "forward-auth-domain";

export const manageForwardAuthDomain = async (
	serverId: string | null,
	cfg: AuthDomainConfig,
) => {
	const config = buildAuthDomainRouter(cfg);
	await withTraefikConfigLock(authDomainConfigName, serverId, async () => {
		if (serverId) {
			await writeTraefikConfigRemote(config, authDomainConfigName, serverId);
		} else {
			writeTraefikConfig(config, authDomainConfigName);
		}
	});
};

export const removeForwardAuthDomain = async (serverId: string | null) => {
	await withTraefikConfigLock(authDomainConfigName, serverId, async () => {
		if (serverId) {
			await removeTraefikConfigRemote(authDomainConfigName, serverId);
		} else {
			await removeTraefikConfigStrict(authDomainConfigName);
		}
	});
};
