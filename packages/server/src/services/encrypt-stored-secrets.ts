import { db } from "@dokploy/server/db";
import {
	ai,
	applications,
	certificates,
	registry,
	security,
} from "@dokploy/server/db/schema";
import { isEncrypted } from "@dokploy/server/lib/encryption";
import { and, eq, isNotNull, sql } from "drizzle-orm";
import type { PgColumn, PgTable } from "drizzle-orm/pg-core";

const encryptedServiceSecretColumns: [PgTable, PgColumn, PgColumn][] = [
	[registry, registry.registryId, registry.password],
	[certificates, certificates.certificateId, certificates.privateKey],
	[ai, ai.aiId, ai.apiKey],
	[applications, applications.applicationId, applications.password],
	[security, security.securityId, security.password],
];

// The columns read plain text through, so rows saved before they were
// encrypted stay readable; this writes each of them once more, encrypted.
// The compare-and-swap predicate avoids overwriting a concurrent update.
export const encryptStoredServiceSecrets = async () => {
	let encrypted = 0;
	for (const [table, id, column] of encryptedServiceSecretColumns) {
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
				.set({ [column.name]: row.value } as never)
				.where(and(eq(id, row.id), sql`${column} = ${row.value}`))
				.returning({ id });
			if (updated.length > 0) {
				encrypted += 1;
			}
		}
	}
	return encrypted;
};
