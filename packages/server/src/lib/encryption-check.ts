import { getTableColumns, getTableName, isTable, sql } from "drizzle-orm";
import {
	type AnyPgColumn,
	type AnyPgTable,
	pgTable,
} from "drizzle-orm/pg-core";
import { db } from "../db";
import * as schema from "../db/schema";
import { encryptedJsonb, encryptedText } from "../db/schema/utils";
import { inspectEncryptedValue, isEncrypted } from "./encryption";

const SAMPLE_LIMIT = 100;
const ENCRYPTED_VALUE_LIKE = "enc:v1:%";
const ENCRYPTED_JSONB_VALUE_LIKE = '"enc:v1:%';

// Match columns by encryptedText's / encryptedJsonb's own fromDriver reference
// so any future non-encrypted customType column is not scanned as ciphertext.
const ENCRYPTED_TEXT_FROM_DRIVER = (
	pgTable("_encryption_check_probe", {
		value: encryptedText("value"),
	}).value as unknown as { mapFrom?: unknown }
).mapFrom;

const ENCRYPTED_JSONB_FROM_DRIVER = (
	pgTable("_encryption_check_jsonb_probe", {
		value: encryptedJsonb("value"),
	}).value as unknown as { mapFrom?: unknown }
).mapFrom;

export interface EncryptedColumnRef {
	table: AnyPgTable;
	tableName: string;
	column: AnyPgColumn;
	columnName: string;
	kind?: "text" | "jsonb";
}

export interface UnreadableColumnSummary {
	table: string;
	column: string;
	count: number;
}

export interface EncryptionCheckSummary {
	checkedColumns: number;
	unreadable: UnreadableColumnSummary[];
	fallbackKeyCount: number;
	checkedAt: string;
}

// On globalThis because the server bundle and Next's chunks load separate
// copies of this module, and settings.getStartupStatus reads what server.ts wrote.
const globalForEncryptionCheck = globalThis as unknown as {
	__dokployEncryptionCheckSummary?: EncryptionCheckSummary | null;
};

export const getEncryptionCheckSummary = (): EncryptionCheckSummary | null =>
	globalForEncryptionCheck.__dokployEncryptionCheckSummary ?? null;

export const resetEncryptionCheckSummary = (): void => {
	globalForEncryptionCheck.__dokployEncryptionCheckSummary = null;
};

export const getEncryptedColumns = (
	schemaExports: Record<string, unknown> = schema,
): EncryptedColumnRef[] => {
	const seen = new Set<string>();
	const result: EncryptedColumnRef[] = [];

	for (const value of Object.values(schemaExports)) {
		if (!isTable(value)) {
			continue;
		}
		const table = value as AnyPgTable;
		const tableName = getTableName(table);
		const columns = getTableColumns(table);
		for (const column of Object.values(columns)) {
			const mapFrom = (column as unknown as { mapFrom?: unknown }).mapFrom;
			const kind: EncryptedColumnRef["kind"] =
				typeof ENCRYPTED_TEXT_FROM_DRIVER === "function" &&
				mapFrom === ENCRYPTED_TEXT_FROM_DRIVER
					? "text"
					: typeof ENCRYPTED_JSONB_FROM_DRIVER === "function" &&
							mapFrom === ENCRYPTED_JSONB_FROM_DRIVER
						? "jsonb"
						: undefined;
			if (kind) {
				const key = `${tableName}.${column.name}`;
				if (seen.has(key)) {
					continue;
				}
				seen.add(key);
				result.push({
					table,
					tableName,
					column,
					columnName: column.name,
					kind,
				});
			}
		}
	}

	return result.sort(
		(a, b) =>
			a.tableName.localeCompare(b.tableName) ||
			a.columnName.localeCompare(b.columnName),
	);
};

export const runEncryptionCheck = async (
	database: typeof db = db,
	columns: EncryptedColumnRef[] = getEncryptedColumns(),
): Promise<EncryptionCheckSummary> => {
	const unreadable: UnreadableColumnSummary[] = [];
	let fallbackKeyCount = 0;

	await database.transaction(async (tx) => {
		// Bound locks and scans so a locked table cannot stall panel startup.
		await tx.execute(sql`SET LOCAL lock_timeout = '2s'`);
		await tx.execute(sql`SET LOCAL statement_timeout = '5s'`);

		for (const { table, tableName, column, columnName, kind } of columns) {
			// Read raw driver values via sql`` to bypass fromDriver and filter on
			// the prefix so empty/plaintext rows do not crowd out the sample.
			// Encrypted jsonb columns hold a single JSON-quoted string token.
			const isJsonb = kind === "jsonb";
			const rows = await tx
				.select({
					value: isJsonb
						? sql<string>`${column} #>> '{}'`
						: sql<string>`${column}`,
				})
				.from(table)
				.where(
					isJsonb
						? sql`${column}::text LIKE ${ENCRYPTED_JSONB_VALUE_LIKE}`
						: sql`${column} LIKE ${ENCRYPTED_VALUE_LIKE}`,
				)
				.limit(SAMPLE_LIMIT);

			let unreadableCount = 0;
			for (const row of rows) {
				if (!row.value) {
					continue;
				}
				const state = isEncrypted(row.value)
					? inspectEncryptedValue(row.value)
					: "unreadable";
				if (state === "unreadable") {
					unreadableCount += 1;
				} else if (state === "fallback") {
					fallbackKeyCount += 1;
				}
			}

			if (unreadableCount > 0) {
				unreadable.push({
					table: tableName,
					column: columnName,
					count: unreadableCount,
				});
			}
		}
	});

	const summary: EncryptionCheckSummary = {
		checkedColumns: columns.length,
		unreadable,
		fallbackKeyCount,
		checkedAt: new Date().toISOString(),
	};
	globalForEncryptionCheck.__dokployEncryptionCheckSummary = summary;

	if (unreadable.length > 0) {
		const details = unreadable
			.map((entry) => `${entry.table}.${entry.column} (${entry.count})`)
			.join(", ");
		console.warn(
			`[encryption-check] Unreadable encrypted values in ${unreadable.length} of ${summary.checkedColumns} columns: ${details}. Restore the previous BETTER_AUTH_SECRET or ENCRYPTION_KEY, or re-enter the affected values.`,
		);
	} else if (fallbackKeyCount > 0) {
		console.log(
			`[encryption-check] Checked ${summary.checkedColumns} encrypted columns: all sampled values readable (${fallbackKeyCount} using a fallback key).`,
		);
	} else {
		console.log(
			`[encryption-check] Checked ${summary.checkedColumns} encrypted columns: all sampled values readable.`,
		);
	}

	return summary;
};
