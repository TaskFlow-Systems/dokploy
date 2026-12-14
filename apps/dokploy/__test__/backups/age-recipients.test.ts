import { beforeEach, describe, expect, it, vi } from "vitest";

const PQ_KEY_1 = "age1pq1qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqq";
const PQ_KEY_2 = "age1pq1pppppppppppppppppppppppppppppppppppppppppppppppppp";
const CLASSIC_KEY =
	"age1ql3z7hjy54pw3hyww5ayyfg7zqgvc7w3j2elw8zmrj2kg5sfn9aqmcac8p";

const mocks = vi.hoisted(() => ({
	execFileAsync: vi.fn(),
	createDestination: vi.fn(),
	updateDestinationById: vi.fn(),
	findDestinationById: vi.fn(),
}));

vi.mock("@dokploy/server/utils/process/execAsync", async (importOriginal) => ({
	...(await importOriginal<object>()),
	execFileAsync: mocks.execFileAsync,
}));

vi.mock("@dokploy/server", () => ({
	IS_CLOUD: false,
	createDestination: mocks.createDestination,
	execAsync: vi.fn(),
	execAsyncRemote: vi.fn(),
	findDestinationById: mocks.findDestinationById,
	getAccessibleServerIds: vi.fn(async () => new Set()),
	removeDestinationById: vi.fn(),
	updateDestinationById: mocks.updateDestinationById,
}));

vi.mock("@dokploy/server/db", () => ({
	db: { query: { destinations: { findMany: vi.fn() } } },
}));

vi.mock("@dokploy/server/services/sensitive-action", () => ({
	isSensitiveActionAllowed: vi.fn(async () => true),
	SENSITIVE_VERIFICATION_REQUIRED: "SENSITIVE_VERIFICATION_REQUIRED",
}));

vi.mock("@dokploy/server/services/permission", () => ({
	checkPermission: vi.fn(async () => undefined),
}));

vi.mock("@/server/api/utils/audit", () => ({
	audit: vi.fn(async () => undefined),
}));

const { AGE_MAX_RECIPIENTS } = await import(
	"@dokploy/server/db/validations/destination"
);
const {
	AGE_BINARY_PATH,
	parseAgeRecipients,
	validateAgeRecipientsSync,
	validateAndNormalizeAgeRecipients,
} = await import("@dokploy/server/utils/backups/age");
const { apiCreateDestination } = await import(
	"@dokploy/server/db/schema/destination"
);
const { destinationRouter } = await import("@/server/api/routers/destination");

const caller = destinationRouter.createCaller({
	db: {},
	req: {},
	res: {},
	session: { userId: "user-1", activeOrganizationId: "org-1" },
	user: { id: "user-1", role: "owner" },
} as never);

const validDestinationFields = {
	name: "S3 Encrypted",
	provider: "AWS",
	accessKey: "ak",
	secretAccessKey: "sk",
	bucket: "backups",
	region: "us-east-1",
	endpoint: "https://s3.example.com",
	additionalFlags: [],
};

beforeEach(() => {
	vi.clearAllMocks();
	mocks.execFileAsync.mockResolvedValue({ stdout: "", stderr: "" });
	mocks.findDestinationById.mockResolvedValue({
		...validDestinationFields,
		destinationId: "dest-1",
		organizationId: "org-1",
	});
});

describe("age recipients normalization and validation", () => {
	it("strips comments, blanks, whitespace, and deduplicates preserving order", () => {
		const raw = [
			"# Primary key",
			`  ${PQ_KEY_1}  `,
			"",
			`${PQ_KEY_2} # offline backup`,
			PQ_KEY_1,
			"   # trailing comment",
		].join("\n");

		expect(parseAgeRecipients(raw)).toEqual([PQ_KEY_1, PQ_KEY_2]);
		expect(validateAgeRecipientsSync(raw)).toEqual({
			normalized: `${PQ_KEY_1}\n${PQ_KEY_2}`,
			recipients: [PQ_KEY_1, PQ_KEY_2],
		});
	});

	it("normalizes empty or comment-only input to null without invoking age", async () => {
		expect(await validateAndNormalizeAgeRecipients("")).toBeNull();
		expect(
			await validateAndNormalizeAgeRecipients("  \n# only comments\n  "),
		).toBeNull();
		expect(await validateAndNormalizeAgeRecipients(null)).toBeNull();
		expect(mocks.execFileAsync).not.toHaveBeenCalled();
	});

	it("rejects more than 16 recipients", () => {
		const tooMany = Array.from(
			{ length: AGE_MAX_RECIPIENTS + 1 },
			(_, i) => `age1pq1${String(i).padStart(8, "0")}abcdef`,
		).join("\n");

		expect(() => validateAgeRecipientsSync(tooMany)).toThrow(
			`At most ${AGE_MAX_RECIPIENTS} age recipients are allowed`,
		);
		expect(
			apiCreateDestination.safeParse({
				...validDestinationFields,
				ageRecipients: tooMany,
			}).success,
		).toBe(false);
	});

	it("rejects classic age1... keys and mixed PQ + classic lists", () => {
		expect(() => validateAgeRecipientsSync(CLASSIC_KEY)).toThrow(
			"Only post-quantum age recipients",
		);
		expect(() =>
			validateAgeRecipientsSync(`${PQ_KEY_1}\n${CLASSIC_KEY}`),
		).toThrow("Only post-quantum age recipients");
		expect(() => validateAgeRecipientsSync("ssh-ed25519 AAAA...")).toThrow(
			"Invalid age recipient",
		);
	});

	it("verifies recipients via /usr/local/bin/age with AGE_PQC_REQUIRED=YES", async () => {
		const normalized = await validateAndNormalizeAgeRecipients(
			`# Primary\n${PQ_KEY_1}\n${PQ_KEY_2}\n`,
		);

		expect(normalized).toBe(`${PQ_KEY_1}\n${PQ_KEY_2}`);
		expect(mocks.execFileAsync).toHaveBeenCalledWith(
			AGE_BINARY_PATH,
			["-r", PQ_KEY_1, "-r", PQ_KEY_2, "-o", "/dev/null"],
			expect.objectContaining({
				input: "",
				env: expect.objectContaining({ AGE_PQC_REQUIRED: "YES" }),
			}),
		);
	});

	it("maps age binary rejection to BAD_REQUEST TRPCError", async () => {
		mocks.execFileAsync.mockRejectedValueOnce(
			new Error("age: error: malformed recipient"),
		);

		await expect(
			validateAndNormalizeAgeRecipients(PQ_KEY_1),
		).rejects.toMatchObject({
			code: "BAD_REQUEST",
			message: expect.stringContaining("malformed recipient"),
		});
	});

	it("preserves age validation TRPCError message in destination.create instead of generic error", async () => {
		const { TRPCError } = await import("@trpc/server");
		mocks.createDestination.mockRejectedValueOnce(
			new TRPCError({
				code: "BAD_REQUEST",
				message: "Invalid age recipients: malformed recipient checksum",
			}),
		);

		await expect(
			caller.create({
				...validDestinationFields,
				ageRecipients: PQ_KEY_1,
			}),
		).rejects.toMatchObject({
			code: "BAD_REQUEST",
			message: "Invalid age recipients: malformed recipient checksum",
		});
	});

	it("returns ageRecipients in destination responses while still redacting secretAccessKey", async () => {
		mocks.createDestination.mockResolvedValueOnce({
			...validDestinationFields,
			destinationId: "dest-1",
			organizationId: "org-1",
			ageRecipients: PQ_KEY_1,
		});

		const created = await caller.create({
			...validDestinationFields,
			ageRecipients: PQ_KEY_1,
		});

		expect(created.ageRecipients).toBe(PQ_KEY_1);
		expect(created.secretAccessKey).toBe("__DOKPLOY_REDACTED_SECRET__");
	});
});
