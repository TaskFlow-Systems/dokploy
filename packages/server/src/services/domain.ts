import dns from "node:dns";
import { isIP } from "node:net";
import os from "node:os";
import { promisify } from "node:util";
import { db } from "@dokploy/server/db";
import { getWebServerSettings } from "@dokploy/server/services/web-server-settings";
import { generateRandomDomain } from "@dokploy/server/templates";
import { execAsyncRemote } from "@dokploy/server/utils/process/execAsync";
import { toServerActionError } from "@dokploy/server/utils/servers/action-error";
import { withTraefikConfigLock } from "@dokploy/server/utils/traefik/application";
import { manageDomainUnlocked } from "@dokploy/server/utils/traefik/domain";
import { getPublicIpWithFallback } from "@dokploy/server/wss/utils";
import { TRPCError } from "@trpc/server";
import { eq } from "drizzle-orm";
import type { z } from "zod";
import {
	type apiCreateDomain,
	domains,
	previewDeployments,
} from "../db/schema";
import type { ApplicationNested } from "../utils/builders";
import { findApplicationById } from "./application";
import { detectCDNProvider } from "./cdn";
import { findServerById } from "./server";

export type Domain = typeof domains.$inferSelect;

const MUTABLE_DOMAIN_FIELDS = [
	"host",
	"https",
	"port",
	"customEntrypoint",
	"path",
	"serviceName",
	"domainType",
	"customCertResolver",
	"certificateType",
	"internalPath",
	"stripPath",
	"middlewares",
	"forwardAuthEnabled",
	"enabled",
] as const;

export type DomainPatch = Partial<
	Pick<Domain, (typeof MUTABLE_DOMAIN_FIELDS)[number]>
>;

export const sanitizeDomainPatch = (patch: Partial<Domain>): DomainPatch => {
	const source = patch as Record<string, unknown>;
	const sanitized: Record<string, unknown> = {};
	for (const key of MUTABLE_DOMAIN_FIELDS) {
		const value = source[key];
		if (value === undefined) continue;
		sanitized[key] =
			key === "host" && typeof value === "string" ? value.trim() : value;
	}
	return sanitized as DomainPatch;
};

export const applyDomainPatch = <T extends Domain>(
	currentDomain: T,
	patch: Partial<Domain>,
): T => ({
	...currentDomain,
	...sanitizeDomainPatch(patch),
});

const insertDomainRow = async (input: z.infer<typeof apiCreateDomain>) => {
	const domain = await db
		.insert(domains)
		.values({
			...input,
			host: input.host?.trim(),
		} as typeof domains.$inferInsert)
		.returning()
		.then((response) => response[0]);

	if (!domain) {
		throw new TRPCError({
			code: "BAD_REQUEST",
			message: "Error creating domain",
		});
	}

	return domain;
};

export const createDomain = async (
	input: z.infer<typeof apiCreateDomain>,
	options?: { syncPreviewTraefik?: boolean },
) => {
	let target: ApplicationNested | null = null;

	if (input.applicationId) {
		target = await findApplicationById(input.applicationId);
	} else if (input.previewDeploymentId && options?.syncPreviewTraefik) {
		const preview = await db.query.previewDeployments.findFirst({
			where: eq(
				previewDeployments.previewDeploymentId,
				input.previewDeploymentId,
			),
		});
		if (!preview) {
			throw new TRPCError({
				code: "NOT_FOUND",
				message: "Preview Deployment not found",
			});
		}
		const application = await findApplicationById(preview.applicationId);
		target = { ...application, appName: preview.appName };
	}

	if (!target) {
		return insertDomainRow(input);
	}

	// Keep the DB free of an open transaction while SSH runs: insert to obtain
	// uniqueConfigKey under the Traefik lock, then delete the row on failure.
	return withTraefikConfigLock(target.appName, target.serverId, async () => {
		const domain = await insertDomainRow(input);
		try {
			await manageDomainUnlocked(target, domain);
		} catch (error) {
			await db
				.delete(domains)
				.where(eq(domains.domainId, domain.domainId))
				.catch((deleteError) => {
					console.error("Failed to roll back domain row:", deleteError);
				});
			throw toServerActionError(error, "Create domain");
		}
		return domain;
	});
};

export const generateTraefikMeDomain = async (
	appName: string,
	_userId: string,
	serverId?: string,
) => {
	if (serverId) {
		const server = await findServerById(serverId);
		return generateRandomDomain({
			serverIp: server.ipAddress,
			projectName: appName,
		});
	}

	if (process.env.NODE_ENV === "development") {
		return generateRandomDomain({
			serverIp: "",
			projectName: appName,
		});
	}
	const settings = await getWebServerSettings();
	return generateRandomDomain({
		serverIp: settings?.serverIp || "",
		projectName: appName,
	});
};

export const generateWildcardDomain = (
	appName: string,
	serverDomain: string,
) => {
	return `${appName}-${serverDomain}`;
};

export const findDomainById = async (domainId: string) => {
	const domain = await db.query.domains.findFirst({
		where: eq(domains.domainId, domainId),
		with: {
			application: {
				columns: { applicationId: true, appName: true, name: true },
			},
		},
	});
	if (!domain) {
		throw new TRPCError({
			code: "NOT_FOUND",
			message: "Domain not found",
		});
	}
	return domain;
};

export const findDomainsByApplicationId = async (applicationId: string) => {
	const domainsArray = await db.query.domains.findMany({
		where: eq(domains.applicationId, applicationId),
		with: {
			application: {
				columns: { applicationId: true, appName: true, name: true },
			},
		},
	});

	return domainsArray;
};

export const findDomainsByComposeId = async (composeId: string) => {
	const domainsArray = await db.query.domains.findMany({
		where: eq(domains.composeId, composeId),
		with: {
			compose: {
				columns: { composeId: true, appName: true, name: true },
			},
		},
	});

	return domainsArray;
};

export const updateDomainById = async (
	domainId: string,
	domainData: Partial<Domain>,
) => {
	const sanitized = sanitizeDomainPatch(domainData);
	if (Object.keys(sanitized).length === 0) {
		return findDomainById(domainId);
	}
	const domain = await db
		.update(domains)
		.set(sanitized)
		.where(eq(domains.domainId, domainId))
		.returning();

	return domain[0];
};

export const removeDomainById = async (domainId: string) => {
	await findDomainById(domainId);
	const result = await db
		.delete(domains)
		.where(eq(domains.domainId, domainId))
		.returning();

	return result[0];
};

export const getDomainHost = (domain: Domain) => {
	return `${domain.https ? "https" : "http"}://${domain.host}`;
};

const resolveDns4 = promisify(dns.resolve4);
const resolveDns6 = promisify(dns.resolve6);

const resolveDns = async (domain: string): Promise<string[]> => {
	const results = await Promise.allSettled([
		resolveDns4(domain),
		resolveDns6(domain),
	]);
	const ips = results.flatMap((result) =>
		result.status === "fulfilled" ? result.value : [],
	);

	if (ips.length > 0) {
		return ips;
	}

	const failure = results.find((result) => result.status === "rejected");
	throw failure?.reason instanceof Error
		? failure.reason
		: new Error("Failed to resolve domain");
};

export const validateDomain = async (
	domain: string,
	expectedIps?: string[],
): Promise<{
	isValid: boolean;
	resolvedIp?: string;
	error?: string;
	isCloudflare?: boolean;
	cdnProvider?: string;
	ipMismatch?: boolean;
}> => {
	try {
		// Remove protocol and path if present
		const cleanDomain = domain.replace(/^https?:\/\//, "").split("/")[0];

		// Resolve the domain to get its IP
		const ips = await resolveDns(cleanDomain || "");

		const resolvedIps = ips.map((ip) => ip.toString());

		// Check if any IP belongs to a CDN provider
		const cdnProvider = ips
			.map((ip) => detectCDNProvider(ip))
			.find((provider) => provider !== null);

		// If behind a CDN, we consider it valid but inform the user
		if (cdnProvider) {
			return {
				isValid: true,
				resolvedIp: resolvedIps.join(", "),
				cdnProvider: cdnProvider.displayName,
				error: cdnProvider.warningMessage,
			};
		}

		// A load balancer, floating IP or NAT in front of the server is a valid setup, so a mismatch is only a warning.
		if (
			expectedIps &&
			expectedIps.length > 0 &&
			!resolvedIps.some((ip) => expectedIps.includes(ip))
		) {
			return {
				isValid: true,
				ipMismatch: true,
				resolvedIp: resolvedIps.join(", "),
				error: `Domain resolves to ${resolvedIps.join(", ")}, not to this server (${expectedIps.join(", ")}). This is expected behind a load balancer, floating IP or NAT; otherwise update the DNS record.`,
			};
		}

		// If no expected IP, just return the resolved IP
		return {
			isValid: true,
			resolvedIp: resolvedIps.join(", "),
		};
	} catch (error) {
		return {
			isValid: false,
			error:
				error instanceof Error ? error.message : "Failed to resolve domain",
		};
	}
};

export const getServerIpCandidates = async (
	serverId?: string | null,
): Promise<string[]> => {
	const candidates = new Set<string>();

	if (serverId) {
		const server = await findServerById(serverId);
		if (server.ipAddress) {
			candidates.add(server.ipAddress);
		}

		const [interfaceIps, publicIp] = await Promise.all([
			withTimeout(
				execAsyncRemote(
					serverId,
					"ip -o addr show scope global 2>/dev/null | awk '{print $4}' | cut -d/ -f1",
				),
				7000,
			),
			withTimeout(
				execAsyncRemote(
					serverId,
					"curl -fsS -m 5 https://ifconfig.me || curl -fsS -m 5 https://icanhazip.com",
				),
				7000,
			),
		]);
		for (const output of [interfaceIps?.stdout, publicIp?.stdout]) {
			for (const detectedIp of parseIpCandidates(output)) {
				candidates.add(detectedIp);
			}
		}
	} else {
		const settings = await getWebServerSettings();
		if (settings?.serverIp) {
			candidates.add(settings.serverIp);
		}
		for (const addresses of Object.values(os.networkInterfaces())) {
			for (const address of addresses ?? []) {
				if (!address.internal && isIP(address.address)) {
					candidates.add(address.address);
				}
			}
		}

		const publicIp = await withTimeout(getPublicIpWithFallback(), 7000);
		if (publicIp && isIP(publicIp)) {
			candidates.add(publicIp);
		}
	}

	return Array.from(candidates);
};

const parseIpCandidates = (output?: string): string[] =>
	(output ?? "")
		.split(/\s+/)
		.map((candidate) => candidate.trim())
		.filter((candidate) => isIP(candidate) !== 0);

const withTimeout = <T>(promise: Promise<T>, ms: number): Promise<T | null> => {
	return Promise.race([
		promise,
		new Promise<null>((resolve) => setTimeout(() => resolve(null), ms)),
	]).catch(() => null);
};
