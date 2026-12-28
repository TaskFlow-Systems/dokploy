import { db } from "@dokploy/server/db";
import {
	type apiCreateVaultProvider,
	projects,
	type VaultProviderAssignment,
	type VaultProviderConfig,
	vaultProvider,
} from "@dokploy/server/db/schema";
import { assertStoredSecretTargetUnchanged } from "@dokploy/server/utils/security/redaction";
import {
	assertVaultProviderConfigDecrypted,
	getVaultClient,
} from "@dokploy/server/utils/vault";
import { TRPCError } from "@trpc/server";
import { eq } from "drizzle-orm";
import type { z } from "zod";

export type VaultProvider = typeof vaultProvider.$inferSelect;

export const VAULT_SECRET_MASK = "********";

const SENSITIVE_FIELDS: Record<VaultProviderConfig["providerType"], string[]> =
	{
		hashicorp: ["token"],
		infisical: ["clientSecret"],
		aws: ["accessKeyId", "secretAccessKey"],
		"aws-parameter-store": ["accessKeyId", "secretAccessKey"],
		doppler: ["serviceToken"],
		azure: ["clientSecret"],
		scaleway: ["secretKey"],
		phase: ["token"],
	};

const SECRET_TARGET_FIELDS: Record<
	VaultProviderConfig["providerType"],
	string[]
> = {
	hashicorp: ["url"],
	infisical: ["siteUrl", "clientId"],
	aws: ["region", "endpoint", "accessKeyId"],
	"aws-parameter-store": ["region", "endpoint", "accessKeyId"],
	doppler: [],
	azure: ["vaultUri", "tenantId", "clientId"],
	scaleway: ["apiUrl"],
	phase: ["apiUrl"],
};

export const maskVaultProviderConfig = (
	config: VaultProviderConfig,
	fallbackProviderType?: VaultProviderConfig["providerType"],
): VaultProviderConfig => {
	if (!config || typeof config !== "object" || Array.isArray(config)) {
		const providerType = fallbackProviderType ?? "hashicorp";
		const placeholder: Record<string, unknown> = { providerType };
		for (const field of SENSITIVE_FIELDS[providerType] ?? []) {
			placeholder[field] = VAULT_SECRET_MASK;
		}
		return placeholder as VaultProviderConfig;
	}
	const masked: Record<string, unknown> = { ...config };
	for (const field of SENSITIVE_FIELDS[config.providerType] ?? []) {
		if (masked[field]) {
			masked[field] = VAULT_SECRET_MASK;
		}
	}
	return masked as VaultProviderConfig;
};

export const mergeVaultProviderConfig = (
	incoming: VaultProviderConfig,
	existing: VaultProviderConfig,
): VaultProviderConfig => {
	const merged: Record<string, unknown> = { ...incoming };
	const sensitive = SENSITIVE_FIELDS[incoming.providerType];
	const keepsAnyStoredSecret = sensitive.some(
		(field) => merged[field] === VAULT_SECRET_MASK,
	);
	if (!keepsAnyStoredSecret) {
		return merged as VaultProviderConfig;
	}
	const decryptedExisting = assertVaultProviderConfigDecrypted(existing);
	const stored = decryptedExisting as Record<string, unknown>;
	for (const field of sensitive) {
		if (merged[field] === VAULT_SECRET_MASK) {
			if (incoming.providerType !== decryptedExisting.providerType) {
				throw new TRPCError({
					code: "BAD_REQUEST",
					message:
						"Credentials must be re-entered when changing the provider type",
				});
			}
			merged[field] = stored[field];
		}
	}
	// Besides where a kept secret goes, every other setting (a mount, a
	// project, a path) decides what it reads, so any change needs it again.
	const targetFields = new Set([
		...SECRET_TARGET_FIELDS[incoming.providerType],
		...[...Object.keys(merged), ...Object.keys(stored)].filter(
			(field) => !sensitive.includes(field),
		),
	]);
	assertStoredSecretTargetUnchanged(
		"vault provider credentials",
		Object.fromEntries(
			[...targetFields].map((field) => [
				field,
				[merged[field], stored[field]] as const,
			]),
		),
	);
	return merged as VaultProviderConfig;
};

const isUniqueNameViolation = (error: unknown) =>
	error instanceof Error &&
	error.message.includes("vault_provider_org_name_idx");

const sanitizeAssignments = async (
	assignments: VaultProviderAssignment[],
	organizationId: string,
): Promise<VaultProviderAssignment[]> => {
	const orgProjects = await db.query.projects.findMany({
		where: eq(projects.organizationId, organizationId),
		with: { environments: true },
	});
	return assignments.flatMap((assignment) => {
		const project = orgProjects.find(
			(p) => p.projectId === assignment.projectId,
		);
		if (!project) return [];
		const environmentIds = new Set(
			project.environments.map((e) => e.environmentId),
		);
		const kept = assignment.environmentIds.filter((id) =>
			environmentIds.has(id),
		);
		if (assignment.environmentIds.length > 0 && kept.length === 0) return [];
		return [{ projectId: assignment.projectId, environmentIds: kept }];
	});
};

export const createVaultProvider = async (
	input: z.infer<typeof apiCreateVaultProvider>,
	organizationId: string,
) => {
	const assignments = await sanitizeAssignments(
		input.assignments,
		organizationId,
	);
	try {
		const newProvider = await db
			.insert(vaultProvider)
			.values({
				name: input.name,
				providerType: input.config.providerType,
				config: input.config,
				assignments,
				organizationId,
			})
			.returning()
			.then((value) => value[0]);

		if (!newProvider) {
			throw new TRPCError({
				code: "BAD_REQUEST",
				message: "Error creating the vault provider",
			});
		}
		return newProvider;
	} catch (error) {
		if (isUniqueNameViolation(error)) {
			throw new TRPCError({
				code: "CONFLICT",
				message: `A vault provider named "${input.name}" already exists in this organization`,
			});
		}
		throw error;
	}
};

export const findVaultProviderById = async (vaultProviderId: string) => {
	const provider = await db.query.vaultProvider.findFirst({
		where: eq(vaultProvider.vaultProviderId, vaultProviderId),
	});
	if (!provider) {
		throw new TRPCError({
			code: "NOT_FOUND",
			message: "Vault provider not found",
		});
	}
	return provider;
};

export const findVaultProviderInOrganization = async (
	vaultProviderId: string,
	organizationId: string,
) => {
	const provider = await findVaultProviderById(vaultProviderId);
	if (provider.organizationId !== organizationId) {
		throw new TRPCError({
			code: "UNAUTHORIZED",
			message: "You are not allowed to access this vault provider",
		});
	}
	return provider;
};

export const findVaultProvidersByOrganizationId = async (
	organizationId: string,
) => {
	return await db.query.vaultProvider.findMany({
		where: eq(vaultProvider.organizationId, organizationId),
		orderBy: (providers, { asc }) => [asc(providers.name)],
	});
};

export const updateVaultProvider = async (
	vaultProviderId: string,
	name: string,
	config: VaultProviderConfig,
	assignments: VaultProviderAssignment[],
) => {
	const existing = await findVaultProviderById(vaultProviderId);
	const mergedConfig = mergeVaultProviderConfig(config, existing.config);
	const sanitizedAssignments = await sanitizeAssignments(
		assignments,
		existing.organizationId,
	);

	try {
		const updated = await db
			.update(vaultProvider)
			.set({
				name,
				providerType: mergedConfig.providerType,
				config: mergedConfig,
				assignments: sanitizedAssignments,
			})
			.where(eq(vaultProvider.vaultProviderId, vaultProviderId))
			.returning()
			.then((res) => res[0]);

		if (!updated) {
			throw new TRPCError({
				code: "BAD_REQUEST",
				message: "Error updating the vault provider",
			});
		}
		return updated;
	} catch (error) {
		if (isUniqueNameViolation(error)) {
			throw new TRPCError({
				code: "CONFLICT",
				message: `A vault provider named "${name}" already exists in this organization`,
			});
		}
		throw error;
	}
};

export const removeVaultProvider = async (vaultProviderId: string) => {
	const removed = await db
		.delete(vaultProvider)
		.where(eq(vaultProvider.vaultProviderId, vaultProviderId))
		.returning()
		.then((res) => res[0]);

	if (!removed) {
		throw new TRPCError({
			code: "NOT_FOUND",
			message: "Vault provider not found",
		});
	}
	return removed;
};

export const testVaultProviderConnection = async (
	config: VaultProviderConfig,
) => {
	const decryptedConfig = assertVaultProviderConfigDecrypted(config);
	const client = getVaultClient(decryptedConfig.providerType);
	try {
		await client.testConnection(decryptedConfig);
	} catch (error) {
		if (error instanceof TRPCError) {
			throw error;
		}
		throw new TRPCError({
			code: "BAD_REQUEST",
			message:
				error instanceof Error
					? error.message
					: "Error connecting to the vault provider",
		});
	}
};

export const listVaultProviderSecretNames = async (
	config: VaultProviderConfig,
) => {
	const decryptedConfig = assertVaultProviderConfigDecrypted(config);
	const client = getVaultClient(decryptedConfig.providerType);
	if (!client.listSecretNames) {
		return [];
	}
	try {
		return await client.listSecretNames(decryptedConfig);
	} catch {
		return [];
	}
};
