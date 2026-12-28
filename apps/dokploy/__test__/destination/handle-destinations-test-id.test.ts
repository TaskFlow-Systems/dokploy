import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { REDACTED_SECRET_VALUE } from "@dokploy/server/utils/security/redaction";
import { beforeEach, describe, expect, it, vi } from "vitest";

const HANDLE_DESTINATIONS_PATH = path.resolve(
	path.dirname(fileURLToPath(import.meta.url)),
	"../../src/components/dashboard/settings/destination/handle-destinations.tsx",
);

const mocks = vi.hoisted(() => ({
	assertDestinationEndpointAllowed: vi.fn(),
	checkPermission: vi.fn(),
	execAsync: vi.fn(),
	execAsyncRemote: vi.fn(),
	findDestinationById: vi.fn(),
	getAccessibleServerIds: vi.fn(),
	isCloud: false,
}));

vi.mock("@dokploy/server", () => ({
	get IS_CLOUD() {
		return mocks.isCloud;
	},
	createDestination: vi.fn(),
	execAsync: mocks.execAsync,
	execAsyncRemote: mocks.execAsyncRemote,
	findDestinationById: mocks.findDestinationById,
	getAccessibleServerIds: mocks.getAccessibleServerIds,
	removeDestinationById: vi.fn(),
	updateDestinationById: vi.fn(),
}));

vi.mock("@dokploy/server/db", () => ({
	db: { query: { destinations: { findMany: vi.fn() } } },
}));

vi.mock("@dokploy/server/services/permission", () => ({
	checkPermission: mocks.checkPermission,
}));

vi.mock("@dokploy/server/services/sensitive-action", () => ({
	isSensitiveActionAllowed: vi.fn(async () => true),
	SENSITIVE_VERIFICATION_REQUIRED: "SENSITIVE_VERIFICATION_REQUIRED",
}));

vi.mock("@dokploy/server/utils/destination/endpoint", () => ({
	assertDestinationEndpointAllowed: mocks.assertDestinationEndpointAllowed,
	normalizeDestinationEndpointUrl: (endpoint: string) => endpoint,
}));

vi.mock("@/server/api/utils/audit", () => ({
	audit: vi.fn(),
}));

const { destinationRouter } = await import(
	"../../server/api/routers/destination"
);
const { apiTestDestinationConnection } = await import(
	"@dokploy/server/db/schema/destination"
);

const baseDestinationInput = {
	name: "Test",
	provider: "AWS",
	accessKey: "AKIAEXAMPLE",
	bucket: "my-backups",
	region: "us-east-1",
	endpoint: "https://s3.example.com",
	additionalFlags: [],
};

const createCaller = () =>
	destinationRouter.createCaller({
		db: {},
		req: {},
		res: {},
		session: {
			userId: "user-1",
			activeOrganizationId: "org-1",
		},
		user: {
			id: "user-1",
			role: "owner",
		},
	} as never);

describe("HandleDestinations testConnection payload", () => {
	const source = readFileSync(HANDLE_DESTINATIONS_PATH, "utf8");

	it("passes destinationId when editing a saved destination and omits it when creating", () => {
		const callMatch = source.match(
			/await testConnection\(\{[\s\S]*?\}\)\s*\.then\(/,
		);
		expect(callMatch).not.toBeNull();
		const callBlock = callMatch?.[0] ?? "";

		expect(callBlock).toContain("...(destinationId ? { destinationId } : {})");
		expect(callBlock).not.toMatch(/destinationId:\s*destinationId\s*\|\|\s*""/);
		expect(source).toContain(
			'const endpoint = form.getValues("endpoint").trim();',
		);
	});

	it("warns and fails validation when accessKeyId contains unreadable enc:v1: ciphertext", () => {
		expect(source).toContain('data.accessKeyId.trim().startsWith("enc:v1:")');
		expect(source).toContain('accessKeyId.trim().startsWith("enc:v1:")');
		expect(source).toContain("Stored access key could not be decrypted.");
	});
});

describe("destination.testConnection with saved destinationId", () => {
	beforeEach(() => {
		vi.clearAllMocks();
		mocks.isCloud = false;
		mocks.checkPermission.mockResolvedValue(undefined);
		mocks.execAsync.mockResolvedValue({ stdout: "", stderr: "" });
		mocks.execAsyncRemote.mockResolvedValue({ stdout: "", stderr: "" });
		mocks.assertDestinationEndpointAllowed.mockImplementation(
			async (endpoint: string) => endpoint,
		);
		mocks.findDestinationById.mockResolvedValue({
			destinationId: "dest-saved",
			...baseDestinationInput,
			secretAccessKey: "stored-secret-value",
			organizationId: "org-1",
		});
		mocks.getAccessibleServerIds.mockResolvedValue(new Set(["server-1"]));
	});

	it("accepts optional destinationId and rejects empty string in schema", () => {
		expect(
			apiTestDestinationConnection.safeParse({
				...baseDestinationInput,
				secretAccessKey: REDACTED_SECRET_VALUE,
			}).success,
		).toBe(true);
		expect(
			apiTestDestinationConnection.safeParse({
				...baseDestinationInput,
				destinationId: "dest-saved",
				secretAccessKey: REDACTED_SECRET_VALUE,
			}).success,
		).toBe(true);
		expect(
			apiTestDestinationConnection.safeParse({
				...baseDestinationInput,
				destinationId: "",
				secretAccessKey: REDACTED_SECRET_VALUE,
			}).success,
		).toBe(false);
	});

	it("reuses the stored secret when destinationId and redacted placeholder are sent", async () => {
		await expect(
			createCaller().testConnection({
				...baseDestinationInput,
				destinationId: "dest-saved",
				secretAccessKey: REDACTED_SECRET_VALUE,
			}),
		).resolves.toEqual({
			read: { ok: true },
			write: { ok: true },
			delete: { ok: true },
		});

		expect(mocks.findDestinationById).toHaveBeenCalledWith("dest-saved");
		const command = mocks.execAsync.mock.calls[0]?.[0] as string;
		expect(command).toContain(
			"RCLONE_CONFIG_DOKPLOYS3_SECRET_ACCESS_KEY=stored-secret-value",
		);
		expect(command).not.toContain(REDACTED_SECRET_VALUE);
	});

	it("rejects redacted secret when destinationId is omitted", async () => {
		await expect(
			createCaller().testConnection({
				...baseDestinationInput,
				secretAccessKey: REDACTED_SECRET_VALUE,
			}),
		).rejects.toMatchObject({
			code: "BAD_REQUEST",
			message: expect.stringContaining("destinationId"),
		});

		expect(mocks.findDestinationById).not.toHaveBeenCalled();
		expect(mocks.execAsync).not.toHaveBeenCalled();
		expect(mocks.execAsyncRemote).not.toHaveBeenCalled();
	});
});
