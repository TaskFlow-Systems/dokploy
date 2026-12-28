import { db } from "@dokploy/server/db";
import { type apiCreateRegistry, registry } from "@dokploy/server/db/schema";
import { assertDecrypted } from "@dokploy/server/lib/encryption";
import { ExecError } from "@dokploy/server/utils/process/ExecError";
import {
	execAsync,
	execAsyncRemote,
	execFileAsync,
} from "@dokploy/server/utils/process/execAsync";
import {
	assertStoredSecretTargetUnchanged,
	redactSecretFields,
	redactSensitiveText,
	secretUpdateValue,
} from "@dokploy/server/utils/security/redaction";
import { TRPCError } from "@trpc/server";
import { asc, eq } from "drizzle-orm";
import type { z } from "zod";
import { IS_CLOUD } from "../constants";

export type Registry = typeof registry.$inferSelect;

function shEscape(s: string | undefined): string {
	if (!s) return "''";
	return `'${s.replace(/'/g, `'\\''`)}'`;
}

export const REGISTRY_LOGIN_TIMEOUT_MS = 60_000;

export async function dockerLogin(
	registryUrl: string | undefined,
	username: string | undefined,
	password: string | undefined,
	serverId?: string | null,
	timeoutMs?: number,
): Promise<void> {
	const resolvedPassword = assertDecrypted(password, "Registry password");
	const args = [
		"login",
		registryUrl ?? "",
		"--username",
		username ?? "",
		"--password-stdin",
	];
	try {
		if (serverId && serverId !== "none") {
			const command = `docker login ${shEscape(registryUrl)} --username ${shEscape(username)} --password-stdin`;
			await execAsyncRemote(serverId, command, undefined, {
				input: resolvedPassword ?? "",
				...(timeoutMs !== undefined && { timeoutMs }),
			});
		} else {
			await execFileAsync("docker", args, {
				input: resolvedPassword ?? "",
				...(timeoutMs !== undefined && { timeoutMs }),
			});
		}
	} catch (error) {
		// Do not retain an execution error that may contain echoed credentials.
		throw new Error(sanitizeRegistryError(error, resolvedPassword));
	}
}

const resolveLoginTimeoutMs = (maxTimeoutMs?: number): number => {
	if (maxTimeoutMs === undefined) {
		return REGISTRY_LOGIN_TIMEOUT_MS;
	}
	if (maxTimeoutMs <= 0) {
		throw new Error(
			"❌ Login failed: Registry login timed out (build time budget exhausted)",
		);
	}
	return Math.min(REGISTRY_LOGIN_TIMEOUT_MS, maxTimeoutMs);
};

const isTimeoutError = (error: unknown): boolean =>
	error instanceof Error &&
	(error.name === "CommandTimeoutError" || /timed out/i.test(error.message));

const formatBuildLoginError = (
	error: unknown,
	password: string | null | undefined,
	timeoutMs: number,
): string => {
	if (isTimeoutError(error)) {
		return `❌ Login failed: Registry login timed out after ${Math.ceil(timeoutMs / 1000)}s`;
	}
	return `❌ Login failed: ${sanitizeRegistryError(error, password)}`;
};

export const loginDockerSourceRegistry = async (
	application: {
		sourceType: string;
		registryUrl?: string | null;
		username?: string | null;
		password?: string | null;
	},
	serverId?: string | null,
	maxTimeoutMs?: number,
): Promise<void> => {
	if (
		application.sourceType !== "docker" ||
		!application.username ||
		!application.password
	) {
		return;
	}
	const password = assertDecrypted(
		application.password,
		"Application registry password",
	);
	const timeoutMs = resolveLoginTimeoutMs(maxTimeoutMs);
	try {
		await dockerLogin(
			application.registryUrl || "",
			application.username,
			password,
			serverId,
			timeoutMs,
		);
	} catch (error) {
		if (error instanceof TRPCError) {
			throw error;
		}
		throw new Error(formatBuildLoginError(error, password, timeoutMs));
	}
};

// Loads the real password because findApplicationById excludes registry.password.
export const loginRegistryById = async (
	registryId: string,
	serverId?: string | null,
	maxTimeoutMs?: number,
): Promise<Registry> => {
	const reg = await findRegistryByIdWithCredentials(registryId);
	const password = assertDecrypted(reg.password, "Registry password");
	const timeoutMs = resolveLoginTimeoutMs(maxTimeoutMs);
	try {
		await dockerLogin(
			reg.registryUrl,
			reg.username,
			password,
			serverId,
			timeoutMs,
		);
	} catch (error) {
		if (error instanceof TRPCError) {
			throw error;
		}
		throw new Error(formatBuildLoginError(error, password, timeoutMs));
	}
	return reg;
};

export const loginOrganizationRegistries = async (
	organizationId: string,
	serverId: string | null,
	logPath: string,
) => {
	const registries = await findAllRegistryByOrganizationId(organizationId);
	registries.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
	for (const registry of registries) {
		try {
			await dockerLogin(
				registry.registryUrl,
				registry.username,
				registry.password,
				serverId,
			);
		} catch (error) {
			const warning = `echo ${shEscape(`⚠️ Could not log in to registry ${registry.registryName}: ${(error as Error).message}`)} >> ${shEscape(logPath)}`;
			await (serverId
				? execAsyncRemote(serverId, warning)
				: execAsync(warning)
			).catch(() => {});
		}
	}
};

export function sanitizeRegistryError(
	error: unknown,
	password: string | null | undefined,
): string {
	const base =
		error instanceof Error ? error.message : "Error with registry login";
	const stderr = error instanceof ExecError ? error.stderr?.trim() : "";
	const message = stderr ? `${base}. Stderr: ${stderr}` : base;
	if (!password) return redactSensitiveText(message);
	const jsonEscaped = JSON.stringify(password).slice(1, -1);
	const passwordForms = [
		...new Set([password, shEscape(password), jsonEscaped]),
	].sort((a, b) => b.length - a.length);
	let sanitized = message;
	for (const secret of passwordForms) {
		if (secret) {
			sanitized = sanitized.split(secret).join("***");
		}
	}
	return redactSensitiveText(sanitized);
}

const assertCloudRegistryServer = (serverId?: string | null) => {
	if (IS_CLOUD && (!serverId || serverId === "none")) {
		throw new TRPCError({
			code: "NOT_FOUND",
			message: "Select a server to add the registry",
		});
	}
};

export const createRegistry = async (
	input: z.infer<typeof apiCreateRegistry>,
	organizationId: string,
) => {
	assertCloudRegistryServer(input.serverId);
	return await db.transaction(async (tx) => {
		const newRegistry = await tx
			.insert(registry)
			.values({
				...input,
				organizationId: organizationId,
			})
			.returning()
			.then((value) => value[0]);

		if (!newRegistry) {
			throw new TRPCError({
				code: "BAD_REQUEST",
				message: "Error input:  Inserting registry",
			});
		}

		try {
			if (
				(input.serverId && input.serverId !== "none") ||
				newRegistry.registryType === "cloud"
			) {
				await dockerLogin(
					input.registryUrl,
					input.username,
					input.password,
					input.serverId,
				);
			}
		} catch (error) {
			if (error instanceof TRPCError) {
				throw error;
			}
			const sanitized = sanitizeRegistryError(error, input.password);
			throw new TRPCError({ code: "BAD_REQUEST", message: sanitized });
		}

		return newRegistry;
	});
};

export const removeRegistry = async (registryId: string) => {
	try {
		const rows = await db
			.delete(registry)
			.where(eq(registry.registryId, registryId))
			.returning();
		const response = rows[0];

		if (!response) {
			throw new TRPCError({
				code: "NOT_FOUND",
				message: "Registry not found",
			});
		}

		if (!IS_CLOUD) {
			await execAsync(`docker logout ${shEscape(response.registryUrl)}`);
		}

		return redactSecretFields(response, ["password"]);
	} catch (error) {
		throw new TRPCError({
			code: "BAD_REQUEST",
			message: "Error removing this registry",
			cause: error,
		});
	}
};

export const updateRegistry = async (
	registryId: string,
	registryData: Partial<Registry> & { serverId?: string | null },
) => {
	try {
		assertCloudRegistryServer(registryData.serverId);
		const password = secretUpdateValue(registryData.password);
		let current: Registry | undefined;
		if (password === undefined) {
			current = await findRegistryByIdWithCredentials(registryId);
			assertStoredSecretTargetUnchanged("registry password", {
				registryUrl: [
					registryData.registryUrl ?? current.registryUrl,
					current.registryUrl,
				],
				username: [registryData.username ?? current.username, current.username],
			});
		}
		const nextRegistryType = registryData.registryType ?? current?.registryType;
		const willLogin =
			(registryData.serverId && registryData.serverId !== "none") ||
			nextRegistryType === "cloud";
		if (willLogin || password !== undefined) {
			assertDecrypted(
				password !== undefined ? password : current?.password,
				"Registry password",
			);
		}
		const rows = await db
			.update(registry)
			.set({
				...registryData,
				password,
			})
			.where(eq(registry.registryId, registryId))
			.returning();
		const response = rows[0];

		try {
			if (
				(registryData.serverId && registryData.serverId !== "none") ||
				response?.registryType === "cloud"
			) {
				await dockerLogin(
					response?.registryUrl,
					response?.username,
					response?.password,
					registryData.serverId,
				);
			}
		} catch (execError) {
			if (execError instanceof TRPCError) {
				throw execError;
			}
			throw new Error(sanitizeRegistryError(execError, response?.password));
		}

		return response;
	} catch (error) {
		if (error instanceof TRPCError && error.code === "PRECONDITION_FAILED") {
			throw error;
		}
		const message =
			error instanceof TRPCError
				? error.message
				: error instanceof Error
					? error.message
					: "Error updating this registry";
		throw new TRPCError({
			code: "BAD_REQUEST",
			message,
		});
	}
};

export const findRegistryById = async (registryId: string) => {
	const registryResponse = await db.query.registry.findFirst({
		where: eq(registry.registryId, registryId),
		columns: {
			password: false,
		},
	});
	if (!registryResponse) {
		throw new TRPCError({
			code: "NOT_FOUND",
			message: "Registry not found",
		});
	}
	return registryResponse;
};

export const findRegistryByIdWithCredentials = async (registryId: string) => {
	const registryResponse = await db.query.registry.findFirst({
		where: eq(registry.registryId, registryId),
	});
	if (!registryResponse) {
		throw new TRPCError({
			code: "NOT_FOUND",
			message: "Registry not found",
		});
	}
	return registryResponse;
};

export const findAllRegistryByOrganizationId = async (
	organizationId: string,
) => {
	const registryResponse = await db.query.registry.findMany({
		where: eq(registry.organizationId, organizationId),
	});
	return registryResponse;
};

/**
 * Re-runs `docker login` on the Dokploy host for every stored cloud registry.
 * Docker's credential store (~/.docker/config.json) lives outside the database
 * and the Dokploy data directory, so it is not recovered by a restore.
 */
export const reloginAllRegistries = async (
	emit?: (log: string) => void,
): Promise<{ succeeded: number; failed: number }> => {
	let succeeded = 0;
	let failed = 0;
	if (IS_CLOUD) {
		return { succeeded, failed };
	}
	const registries = await db.query.registry.findMany({
		where: eq(registry.registryType, "cloud"),
		orderBy: [asc(registry.createdAt), asc(registry.registryId)],
	});
	const activeRegistryNames = new Map<string, string>();
	for (const item of registries) {
		try {
			await dockerLogin(
				item.registryUrl,
				item.username,
				item.password,
				null,
				30_000,
			);
			succeeded++;
			const host = item.registryUrl || "docker.io";
			const previous = activeRegistryNames.get(host);
			if (previous !== undefined) {
				emit?.(
					`Warning: registries "${previous}" and "${item.registryName}" share ${host}. Docker is now using "${item.registryName}" for that host.`,
				);
			}
			activeRegistryNames.set(host, item.registryName);
			emit?.(`Logged in to registry ${item.registryName}`);
		} catch (error) {
			failed++;
			emit?.(
				`Warning: could not log in to registry ${item.registryName}: ${
					error instanceof Error ? error.message : "unknown error"
				}`,
			);
		}
	}
	return { succeeded, failed };
};
