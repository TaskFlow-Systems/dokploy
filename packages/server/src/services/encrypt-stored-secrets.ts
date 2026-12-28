import { db } from "@dokploy/server/db";
import {
	ai,
	applications,
	bitbucket,
	certificates,
	gitea,
	github,
	gitlab,
	registry,
	rollbacks,
	security,
	vaultProvider,
} from "@dokploy/server/db/schema";
import { isEncrypted } from "@dokploy/server/lib/encryption";
import { and, eq, getTableColumns, isNotNull, sql } from "drizzle-orm";
import type { PgColumn, PgTable } from "drizzle-orm/pg-core";

const encryptedServiceSecretColumns: [PgTable, PgColumn, PgColumn][] = [
	[registry, registry.registryId, registry.password],
	[certificates, certificates.certificateId, certificates.privateKey],
	[ai, ai.aiId, ai.apiKey],
	[applications, applications.applicationId, applications.password],
	[security, security.securityId, security.password],
];

const encryptedGitProviderSecretColumns: [PgTable, PgColumn, PgColumn][] = [
	[github, github.githubId, github.githubClientSecret],
	[github, github.githubId, github.githubPrivateKey],
	[github, github.githubId, github.githubWebhookSecret],
	[gitlab, gitlab.gitlabId, gitlab.secret],
	[gitlab, gitlab.gitlabId, gitlab.webhookSecret],
	[gitlab, gitlab.gitlabId, gitlab.accessToken],
	[gitlab, gitlab.gitlabId, gitlab.refreshToken],
	[gitea, gitea.giteaId, gitea.clientSecret],
	[gitea, gitea.giteaId, gitea.webhookSecret],
	[gitea, gitea.giteaId, gitea.accessToken],
	[gitea, gitea.giteaId, gitea.refreshToken],
	[bitbucket, bitbucket.bitbucketId, bitbucket.appPassword],
	[bitbucket, bitbucket.bitbucketId, bitbucket.apiToken],
];

// Drizzle's `.set()` keys off the TypeScript schema property name, not the
// SQL column name (e.g. `webhookSecret` vs `webhook_secret`).
const getTableColumnKey = (table: PgTable, column: PgColumn): string => {
	const entry = Object.entries(getTableColumns(table)).find(
		([, col]) => col === column || col.name === column.name,
	);
	if (!entry) {
		throw new Error(`Column "${column.name}" not found in table definition`);
	}
	return entry[0];
};

// The columns read plain text through, so rows saved before they were
// encrypted stay readable; this writes each of them once more, encrypted.
// The compare-and-swap predicate avoids overwriting a concurrent update.
const encryptStoredColumns = async (
	entries: [PgTable, PgColumn, PgColumn][],
) => {
	let encrypted = 0;
	for (const [table, id, column] of entries) {
		const columnKey = getTableColumnKey(table, column);
		const rows = await db
			.select({ id: sql<string>`${id}`, value: sql<string>`${column}` })
			.from(table)
			.where(isNotNull(column));
		for (const row of rows) {
			if (!row.value || isEncrypted(row.value)) {
				continue;
			}
			const updated = await db
				.update(table)
				.set({ [columnKey]: row.value } as never)
				.where(and(eq(id, row.id), sql`${column} = ${row.value}`))
				.returning({ id });
			if (updated.length > 0) {
				encrypted += 1;
			}
		}
	}
	return encrypted;
};

export const encryptStoredServiceSecrets = () =>
	encryptStoredColumns(encryptedServiceSecretColumns);

export const encryptStoredGitProviderSecrets = () =>
	encryptStoredColumns(encryptedGitProviderSecretColumns);

const ENCRYPTED_JSONB_VALUE_LIKE = '"enc:v1:%';

// Read IDs first and migrate one row at a time so large rollback snapshots are
// never loaded into memory all at once. Raw JSON text bypasses fromDriver and
// doubles as the compare-and-swap value against concurrent updates.
export const encryptStoredRollbackContexts = async () => {
	let encrypted = 0;
	const rows = await db
		.select({ id: rollbacks.rollbackId })
		.from(rollbacks)
		.where(
			and(
				isNotNull(rollbacks.fullContext),
				sql`${rollbacks.fullContext}::text NOT LIKE ${ENCRYPTED_JSONB_VALUE_LIKE}`,
			),
		);
	for (const { id } of rows) {
		const [row] = await db
			.select({ rawText: sql<string>`${rollbacks.fullContext}::text` })
			.from(rollbacks)
			.where(
				and(
					eq(rollbacks.rollbackId, id),
					isNotNull(rollbacks.fullContext),
					sql`${rollbacks.fullContext}::text NOT LIKE ${ENCRYPTED_JSONB_VALUE_LIKE}`,
				),
			)
			.limit(1);
		if (!row?.rawText) {
			continue;
		}
		const parsed = JSON.parse(row.rawText);
		if (
			parsed === null ||
			(typeof parsed === "string" && isEncrypted(parsed))
		) {
			continue;
		}
		const updated = await db
			.update(rollbacks)
			.set({
				fullContext: parsed as (typeof rollbacks.$inferInsert)["fullContext"],
			})
			.where(
				and(
					eq(rollbacks.rollbackId, id),
					sql`${rollbacks.fullContext} = ${row.rawText}::jsonb`,
				),
			)
			.returning({ id: rollbacks.rollbackId });
		if (updated.length > 0) {
			encrypted += 1;
		}
	}
	return encrypted;
};

export const encryptStoredVaultProviderConfigs = async () => {
	let encrypted = 0;
	const rows = await db
		.select({ id: vaultProvider.vaultProviderId })
		.from(vaultProvider)
		.where(
			and(
				isNotNull(vaultProvider.config),
				sql`${vaultProvider.config}::text NOT LIKE ${ENCRYPTED_JSONB_VALUE_LIKE}`,
			),
		);
	for (const { id } of rows) {
		const [row] = await db
			.select({ rawText: sql<string>`${vaultProvider.config}::text` })
			.from(vaultProvider)
			.where(
				and(
					eq(vaultProvider.vaultProviderId, id),
					isNotNull(vaultProvider.config),
					sql`${vaultProvider.config}::text NOT LIKE ${ENCRYPTED_JSONB_VALUE_LIKE}`,
				),
			)
			.limit(1);
		if (!row?.rawText) {
			continue;
		}
		const parsed = JSON.parse(row.rawText);
		if (
			parsed === null ||
			(typeof parsed === "string" && isEncrypted(parsed))
		) {
			continue;
		}
		const updated = await db
			.update(vaultProvider)
			.set({
				config: parsed as (typeof vaultProvider.$inferInsert)["config"],
			})
			.where(
				and(
					eq(vaultProvider.vaultProviderId, id),
					sql`${vaultProvider.config} = ${row.rawText}::jsonb`,
				),
			)
			.returning({ id: vaultProvider.vaultProviderId });
		if (updated.length > 0) {
			encrypted += 1;
		}
	}
	return encrypted;
};
