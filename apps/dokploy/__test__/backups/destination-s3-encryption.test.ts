import { isEncrypted } from "@dokploy/server/lib/encryption";
import { getTableColumns } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core/dialect";
import { beforeEach, describe, expect, it, vi } from "vitest";

const UNREADABLE_CIPHERTEXT = "enc:v1:dW5yZWFkYWJsZS1jaXBoZXJ0ZXh0LXRlc3Q=";

type RawDestinationRow = {
	destinationId: string;
	accessKey: string;
	secretAccessKey: string;
	organizationId: string;
};

const mocks = vi.hoisted(() => ({
	rawRows: [] as RawDestinationRow[],
	findDestinationFirst: vi.fn(),
	updateCalls: [] as Array<Record<string, unknown>>,
	execAsync: vi.fn(),
	execAsyncRemote: vi.fn(),
}));

const dialect = new PgDialect();

const extractColumnName = (query: unknown) => {
	const rendered = dialect.sqlToQuery(query as never).sql;
	const match = rendered.match(/"([^"]+)"$/);
	return match?.[1] ?? "";
};

const extractWhereId = (condition: unknown) => {
	const rendered = dialect.sqlToQuery(condition as never);
	return rendered.params[0] as string;
};

vi.mock("@dokploy/server/db", async () => {
	const schema = await import("@dokploy/server/db/schema");
	const columns = getTableColumns(schema.destinations);
	const mapToDriver = (key: string, value: string) => {
		const col = columns[key as keyof typeof columns] as unknown as {
			mapToDriverValue?: (v: string) => string;
		};
		return col?.mapToDriverValue ? col.mapToDriverValue(value) : value;
	};
	return {
		db: {
			query: {
				destinations: {
					findFirst: mocks.findDestinationFirst,
				},
			},
			select: (fields: { id: unknown; value: unknown }) => ({
				from: () => ({
					where: async () => {
						const colName = extractColumnName(fields.value);
						return mocks.rawRows.map((row) => ({
							id: row.destinationId,
							value: row[colName as keyof RawDestinationRow],
						}));
					},
				}),
			}),
			update: () => ({
				set: (values: Record<string, unknown>) => ({
					where: (condition: unknown) => {
						const applyUpdate = async () => {
							const id = extractWhereId(condition);
							mocks.updateCalls.push({ id, ...values });
							const row = mocks.rawRows.find((r) => r.destinationId === id);
							if (!row) {
								return [];
							}
							for (const [key, value] of Object.entries(values)) {
								if (value === undefined) continue;
								if (key === "accessKey" || key === "secretAccessKey") {
									row[key] = mapToDriver(key, String(value));
								}
							}
							return [{ ...row }];
						};
						const promise = applyUpdate();
						return Object.assign(promise, {
							returning: () => promise,
						});
					},
				}),
			}),
		},
	};
});

vi.mock("@dokploy/server/constants", async (importOriginal) => ({
	...(await importOriginal<object>()),
	IS_CLOUD: false,
}));

vi.mock("@dokploy/server/services/sensitive-action", () => ({
	isSensitiveActionAllowed: vi.fn(async () => true),
	SENSITIVE_VERIFICATION_REQUIRED: "SENSITIVE_VERIFICATION_REQUIRED",
}));

vi.mock("@dokploy/server/services/permission", () => ({
	checkPermission: vi.fn(async () => undefined),
}));

vi.mock("@dokploy/server/lib/auth", () => ({
	validateRequest: vi.fn(),
	validateApiRequest: vi.fn(),
}));

vi.mock("@dokploy/server/utils/url/network", async (importOriginal) => ({
	...(await importOriginal<object>()),
	assertCloudHostResolvesPublic: vi.fn(async () => undefined),
}));

vi.mock("@dokploy/server/utils/process/execAsync", async (importOriginal) => ({
	...(await importOriginal<object>()),
	execAsync: mocks.execAsync,
	execAsyncRemote: mocks.execAsyncRemote,
}));

vi.mock("@/server/api/utils/audit", async (importOriginal) => ({
	...(await importOriginal<object>()),
	audit: vi.fn(async () => undefined),
	shouldAuditProcedure: vi.fn(() => false),
}));

import {
	apiCreateDestination,
	apiTestDestinationConnection,
	apiUpdateDestination,
	destinations,
} from "@dokploy/server/db/schema/destination";
import { encryptStoredDestinationSecrets } from "@dokploy/server/services/destination";
import { REDACTED_SECRET_VALUE } from "@dokploy/server/utils/security/redaction";
import { destinationRouter } from "@/server/api/routers/destination";

const makeCaller = (role: "owner" | "admin" | "member" = "owner") =>
	destinationRouter.createCaller({
		session: { activeOrganizationId: "org-1" },
		user: { id: "user-1", role },
	} as Parameters<typeof destinationRouter.createCaller>[0]);

const baseDestinationInput = {
	name: "S3 Backup",
	provider: "AWS",
	bucket: "my-backups",
	region: "us-east-1",
	endpoint: "https://s3.example.com",
	additionalFlags: [],
};

describe("destination S3 credential encryption", () => {
	beforeEach(() => {
		vi.clearAllMocks();
		mocks.rawRows = [];
		mocks.updateCalls = [];
	});

	it("roundtrips accessKey and secretAccessKey through encryptedText and preserves empty string for IAM/env-auth", () => {
		const columns = getTableColumns(destinations);
		for (const field of ["accessKey", "secretAccessKey"] as const) {
			const column = columns[field] as unknown as {
				mapToDriverValue: (value: string) => string;
				mapFromDriverValue: (value: string) => string;
			};

			const stored = column.mapToDriverValue("AKIA_TEST_VALUE");
			expect(isEncrypted(stored)).toBe(true);
			expect(stored).not.toContain("AKIA_TEST_VALUE");
			expect(column.mapFromDriverValue(stored)).toBe("AKIA_TEST_VALUE");

			// Legacy plaintext values remain readable.
			expect(column.mapFromDriverValue("legacy-plain")).toBe("legacy-plain");

			// Empty credentials for IAM/env-auth remain empty strings.
			expect(column.mapToDriverValue("")).toBe("");
			expect(column.mapFromDriverValue("")).toBe("");
		}
	});

	it("rejects raw enc:v1: ciphertext in accessKey and secretAccessKey Zod schemas", () => {
		for (const candidate of [
			UNREADABLE_CIPHERTEXT,
			`  ${UNREADABLE_CIPHERTEXT}`,
		]) {
			expect(
				apiCreateDestination.safeParse({
					...baseDestinationInput,
					accessKey: candidate,
					secretAccessKey: "plain-secret",
				}).success,
			).toBe(false);
			expect(
				apiCreateDestination.safeParse({
					...baseDestinationInput,
					accessKey: "plain-access",
					secretAccessKey: candidate,
				}).success,
			).toBe(false);
			expect(
				apiTestDestinationConnection.safeParse({
					...baseDestinationInput,
					accessKey: candidate,
					secretAccessKey: "plain-secret",
				}).success,
			).toBe(false);
			expect(
				apiUpdateDestination.safeParse({
					...baseDestinationInput,
					destinationId: "dest-1",
					accessKey: candidate,
					secretAccessKey: "plain-secret",
				}).success,
			).toBe(false);
			expect(
				apiUpdateDestination.safeParse({
					...baseDestinationInput,
					destinationId: "dest-1",
					accessKey: "plain-access",
					secretAccessKey: candidate,
				}).success,
			).toBe(false);
		}
	});

	it("encryptStoredDestinationSecrets encrypts plaintext rows, skips empty and already-encrypted rows, and is idempotent", async () => {
		const columns = getTableColumns(destinations);
		const alreadyEncryptedAccess = (
			columns.accessKey as unknown as {
				mapToDriverValue: (v: string) => string;
			}
		).mapToDriverValue("AKIA_ENCRYPTED");
		const alreadyEncryptedSecret = (
			columns.secretAccessKey as unknown as {
				mapToDriverValue: (v: string) => string;
			}
		).mapToDriverValue("SECRET_ENCRYPTED");

		mocks.rawRows = [
			{
				destinationId: "dest-plain",
				accessKey: "AKIA_LEGACY",
				secretAccessKey: "SECRET_LEGACY",
				organizationId: "org-1",
			},
			{
				destinationId: "dest-empty",
				accessKey: "",
				secretAccessKey: "",
				organizationId: "org-1",
			},
			{
				destinationId: "dest-enc",
				accessKey: alreadyEncryptedAccess,
				secretAccessKey: alreadyEncryptedSecret,
				organizationId: "org-1",
			},
		];

		await expect(encryptStoredDestinationSecrets()).resolves.toBe(2);

		const plainRow = mocks.rawRows.find(
			(r) => r.destinationId === "dest-plain",
		)!;
		const emptyRow = mocks.rawRows.find(
			(r) => r.destinationId === "dest-empty",
		)!;
		const encRow = mocks.rawRows.find((r) => r.destinationId === "dest-enc")!;

		expect(isEncrypted(plainRow.accessKey)).toBe(true);
		expect(isEncrypted(plainRow.secretAccessKey)).toBe(true);
		expect(emptyRow.accessKey).toBe("");
		expect(emptyRow.secretAccessKey).toBe("");
		expect(encRow.accessKey).toBe(alreadyEncryptedAccess);
		expect(encRow.secretAccessKey).toBe(alreadyEncryptedSecret);

		// Second run must be a no-op.
		mocks.updateCalls = [];
		await expect(encryptStoredDestinationSecrets()).resolves.toBe(0);
		expect(mocks.updateCalls).toEqual([]);
	});

	it("destination.testConnection throws PRECONDITION_FAILED when stored secretAccessKey is unreadable", async () => {
		mocks.findDestinationFirst.mockResolvedValue({
			destinationId: "dest-1",
			organizationId: "org-1",
			...baseDestinationInput,
			accessKey: "AKIA_PLAIN",
			secretAccessKey: UNREADABLE_CIPHERTEXT,
		});

		const caller = makeCaller("owner");
		await expect(
			caller.testConnection({
				...baseDestinationInput,
				destinationId: "dest-1",
				accessKey: "AKIA_PLAIN",
				secretAccessKey: REDACTED_SECRET_VALUE,
			}),
		).rejects.toMatchObject({
			code: "PRECONDITION_FAILED",
			message: expect.stringContaining("could not be decrypted"),
		});
		expect(mocks.execAsync).not.toHaveBeenCalled();
		expect(mocks.execAsyncRemote).not.toHaveBeenCalled();
	});

	it("destination.update succeeds with new plaintext keys or omitted keys when old stored keys are unreadable", async () => {
		mocks.rawRows = [
			{
				destinationId: "dest-1",
				accessKey: UNREADABLE_CIPHERTEXT,
				secretAccessKey: UNREADABLE_CIPHERTEXT,
				organizationId: "org-1",
			},
		];
		mocks.findDestinationFirst.mockResolvedValue({
			destinationId: "dest-1",
			organizationId: "org-1",
			...baseDestinationInput,
			accessKey: UNREADABLE_CIPHERTEXT,
			secretAccessKey: UNREADABLE_CIPHERTEXT,
		});

		const caller = makeCaller("owner");

		// Renaming without sending keys keeps existing ciphertext untouched.
		await caller.update({
			...baseDestinationInput,
			name: "Renamed",
			destinationId: "dest-1",
		});
		expect(mocks.rawRows[0]?.accessKey).toBe(UNREADABLE_CIPHERTEXT);
		expect(mocks.rawRows[0]?.secretAccessKey).toBe(UNREADABLE_CIPHERTEXT);

		// Replacing both keys with new plaintext values succeeds and encrypts them.
		await caller.update({
			...baseDestinationInput,
			destinationId: "dest-1",
			accessKey: "AKIA_NEW",
			secretAccessKey: "SECRET_NEW",
		});
		expect(isEncrypted(mocks.rawRows[0]?.accessKey ?? "")).toBe(true);
		expect(isEncrypted(mocks.rawRows[0]?.secretAccessKey ?? "")).toBe(true);
		expect(mocks.rawRows[0]?.accessKey).not.toBe(UNREADABLE_CIPHERTEXT);
		expect(mocks.rawRows[0]?.secretAccessKey).not.toBe(UNREADABLE_CIPHERTEXT);
	});
});
