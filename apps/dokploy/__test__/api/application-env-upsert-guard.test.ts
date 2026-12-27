import type { IncomingMessage, ServerResponse } from "node:http";
import { Readable } from "node:stream";
import {
	getApiKeyMember,
	type RestrictedApiKey,
} from "@dokploy/server/services/api-key-access";
import { TRPCError } from "@trpc/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
	validateApiRequest: vi.fn(),
	checkServicePermissionAndAccess: vi.fn(),
	upsertApplicationEnvironment: vi.fn(),
	findApplicationById: vi.fn(),
	emitAuditEvent: vi.fn(),
	audit: vi.fn(),
}));

vi.mock("@dokploy/server", async (importOriginal) => {
	const actual = await importOriginal<typeof import("@dokploy/server")>();
	return {
		...actual,
		emitAuditEvent: mocks.emitAuditEvent,
		findApplicationById: mocks.findApplicationById,
		upsertApplicationEnvironment: mocks.upsertApplicationEnvironment,
		validateApiRequest: mocks.validateApiRequest,
	};
});

vi.mock("@dokploy/server/services/permission", () => ({
	checkServicePermissionAndAccess: mocks.checkServicePermissionAndAccess,
}));

vi.mock("@dokploy/server/services/deployment-freeze", () => ({
	assertDeploymentNotFrozen: vi.fn(async () => null),
}));

vi.mock("@dokploy/server/services/known-secrets", () => ({
	resetKnownSecretMatcherCache: vi.fn(),
}));

vi.mock("@/server/api/utils/audit", () => ({
	audit: mocks.audit,
}));

vi.mock("@/server/queues/queueSetup", () => ({
	myQueue: { add: vi.fn() },
}));

vi.mock("@/server/utils/deploy", () => ({
	deploy: vi.fn(async () => undefined),
}));

const { handleApplicationEnvUpsert } = await import(
	"../../server/routes/application-env-upsert"
);

const createReqRes = (body: unknown) => {
	const raw = JSON.stringify(body);
	const req = Readable.from([Buffer.from(raw)]) as unknown as IncomingMessage;
	req.method = "POST";
	req.url = "/api/application.env.upsert";
	req.headers = {
		"content-type": "application/json",
		"content-length": String(Buffer.byteLength(raw)),
		"x-api-key": "test-key",
	};

	let statusCode = 0;
	let responseBody = "";
	const headers = new Map<string, string>();
	const res = {
		headersSent: false,
		writableEnded: false,
		setHeader(name: string, value: string | number | readonly string[]) {
			headers.set(name.toLowerCase(), String(value));
		},
		writeHead(code: number, hdrs?: Record<string, string>) {
			statusCode = code;
			if (hdrs) {
				for (const [k, v] of Object.entries(hdrs)) {
					headers.set(k.toLowerCase(), v);
				}
			}
		},
		end(chunk?: string) {
			if (chunk) responseBody += chunk;
			res.headersSent = true;
			res.writableEnded = true;
		},
	};
	const resObj = res as unknown as ServerResponse;

	return {
		req,
		res: resObj,
		getResult: () => ({
			statusCode,
			body: responseBody ? JSON.parse(responseBody) : null,
		}),
	};
};

const VALID_BODY = {
	applicationId: "app-1",
	variables: { FOO: "bar" },
	redeploy: false,
};

const RESTRICTED_READ_ONLY: RestrictedApiKey = {
	id: "key-ro",
	access: { type: "readOnly", resources: null },
	member: {
		id: "member-1",
		userId: "user-1",
		organizationId: "org-1",
		role: "owner",
	} as RestrictedApiKey["member"],
};

const RESTRICTED_CUSTOM: RestrictedApiKey = {
	id: "key-custom",
	access: {
		type: "role",
		role: "deploy-bot",
		resources: {
			accessedProjects: ["proj-1"],
			accessedEnvironments: [],
			accessedServices: [],
		},
	},
	member: {
		id: "member-1",
		userId: "user-1",
		organizationId: "org-1",
		role: "owner",
	} as RestrictedApiKey["member"],
};

describe("application.env.upsert route access guards", () => {
	beforeEach(() => {
		vi.clearAllMocks();
	});

	it("rejects read-only API keys with 403 before mutating env", async () => {
		mocks.validateApiRequest.mockResolvedValue({
			user: { id: "user-1", role: "owner" },
			session: {
				id: "sess-1",
				activeOrganizationId: "org-1",
				restrictedApiKey: RESTRICTED_READ_ONLY,
			},
		});

		const { req, res, getResult } = createReqRes(VALID_BODY);
		await handleApplicationEnvUpsert(req, res);

		expect(getResult().statusCode).toBe(403);
		expect(getResult().body.message).toContain("read-only");
		expect(mocks.upsertApplicationEnvironment).not.toHaveBeenCalled();
	});

	it("rejects sessions with signInBlock with 403", async () => {
		mocks.validateApiRequest.mockResolvedValue({
			user: { id: "user-1", role: "owner" },
			session: {
				id: "sess-1",
				activeOrganizationId: "org-1",
				signInBlock: "Two-factor authentication is required",
			},
		});

		const { req, res, getResult } = createReqRes(VALID_BODY);
		await handleApplicationEnvUpsert(req, res);

		expect(getResult().statusCode).toBe(403);
		expect(getResult().body.message).toBe(
			"Two-factor authentication is required",
		);
		expect(mocks.upsertApplicationEnvironment).not.toHaveBeenCalled();
	});

	it("runs scoped custom API keys inside runWithApiKey and maps FORBIDDEN to 403", async () => {
		mocks.validateApiRequest.mockResolvedValue({
			user: { id: "user-1", role: "owner" },
			session: {
				id: "sess-1",
				activeOrganizationId: "org-1",
				restrictedApiKey: RESTRICTED_CUSTOM,
			},
		});

		let activeMemberInsideCheck: RestrictedApiKey["member"] | undefined;
		mocks.checkServicePermissionAndAccess.mockImplementation(async () => {
			activeMemberInsideCheck = getApiKeyMember("user-1", "org-1");
			throw new TRPCError({
				code: "FORBIDDEN",
				message: "API key does not have access to this application",
			});
		});

		const { req, res, getResult } = createReqRes(VALID_BODY);
		await handleApplicationEnvUpsert(req, res);

		expect(activeMemberInsideCheck).toEqual(RESTRICTED_CUSTOM.member);
		expect(getResult().statusCode).toBe(403);
		expect(getResult().body.message).toContain("does not have access");
		expect(mocks.upsertApplicationEnvironment).not.toHaveBeenCalled();
	});

	it("allows scoped custom API key inside runWithApiKey when permission check succeeds", async () => {
		mocks.validateApiRequest.mockResolvedValue({
			user: { id: "user-1", role: "owner" },
			session: {
				id: "sess-1",
				activeOrganizationId: "org-1",
				restrictedApiKey: RESTRICTED_CUSTOM,
			},
		});

		let activeMemberInsideCheck: RestrictedApiKey["member"] | undefined;
		mocks.checkServicePermissionAndAccess.mockImplementation(async () => {
			activeMemberInsideCheck = getApiKeyMember("user-1", "org-1");
		});
		mocks.upsertApplicationEnvironment.mockResolvedValue({
			applicationId: "app-1",
			changed: false,
			revision: "rev-1",
			dryRun: false,
			variables: [{ name: "FOO", action: "unchanged", secret: false }],
		});

		const { req, res, getResult } = createReqRes(VALID_BODY);
		await handleApplicationEnvUpsert(req, res);

		expect(activeMemberInsideCheck).toEqual(RESTRICTED_CUSTOM.member);
		expect(getResult().statusCode).toBe(200);
		expect(mocks.upsertApplicationEnvironment).toHaveBeenCalledTimes(1);
	});
});
