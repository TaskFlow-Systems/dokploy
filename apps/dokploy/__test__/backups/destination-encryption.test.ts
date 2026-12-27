import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
	createDestination: vi.fn(),
	findDestinationById: vi.fn(),
	updateDestinationById: vi.fn(),
	findMany: vi.fn(),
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
vi.mock("@dokploy/server/db", () => ({
	db: { query: { destinations: { findMany: mocks.findMany } } },
}));
vi.mock("@dokploy/server", () => ({
	IS_CLOUD: false,
	assertServerAccess: vi.fn(),
	createDestination: mocks.createDestination,
	execAsync: vi.fn(),
	execAsyncRemote: vi.fn(),
	findDestinationById: mocks.findDestinationById,
	removeDestinationById: vi.fn(),
	updateDestinationById: mocks.updateDestinationById,
}));
vi.mock("@/server/api/utils/audit", () => ({
	audit: vi.fn(async () => undefined),
}));

const { destinationRouter } = await import("@/server/api/routers/destination");

const caller = destinationRouter.createCaller({
	session: { activeOrganizationId: "org-a" },
	user: { id: "user-1", role: "owner" },
} as never);

const KEY = "0123456789abcdef-key";

const fields = {
	name: "dest",
	provider: "Minio",
	accessKey: "ak",
	secretAccessKey: "sk",
	bucket: "bucket",
	region: "us-east-1",
	endpoint: "http://s3.local",
	additionalFlags: [],
};

const stored = (overrides: Record<string, unknown> = {}) => ({
	...fields,
	destinationId: "dest-1",
	organizationId: "org-a",
	encryptionEnabled: false,
	encryptionKey: null,
	...overrides,
});

beforeEach(() => {
	vi.clearAllMocks();
	mocks.createDestination.mockResolvedValue(stored());
	mocks.updateDestinationById.mockResolvedValue(stored());
});

describe("destination.create", () => {
	it("rejects keys shorter than 16 characters", async () => {
		await expect(
			caller.create({
				...fields,
				encryptionEnabled: true,
				encryptionKey: "short",
			}),
		).rejects.toMatchObject({ code: "BAD_REQUEST" });
		expect(mocks.createDestination).not.toHaveBeenCalled();
	});

	it("rejects keys with the encrypted-value prefix", async () => {
		await expect(
			caller.create({
				...fields,
				encryptionEnabled: true,
				encryptionKey: `enc:v1:${KEY}`,
			}),
		).rejects.toMatchObject({ code: "BAD_REQUEST" });
		expect(mocks.createDestination).not.toHaveBeenCalled();
	});
});

describe("destination.update", () => {
	const update = (overrides: Record<string, unknown> = {}) =>
		caller.update({ ...fields, destinationId: "dest-1", ...overrides });

	it("leaves encryption untouched when the fields are not sent", async () => {
		mocks.findDestinationById.mockResolvedValue(
			stored({ encryptionEnabled: true, encryptionKey: KEY }),
		);
		await update();
		const [, data] = mocks.updateDestinationById.mock.calls[0] ?? [];
		expect(data.encryptionEnabled).toBeUndefined();
		expect(data.encryptionKey).toBeUndefined();
	});
});
