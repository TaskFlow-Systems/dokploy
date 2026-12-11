import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
	authOptions: undefined as any,
}));

vi.mock("better-auth", () => ({
	betterAuth: vi.fn((options) => {
		mocks.authOptions = options;
		return { handler: vi.fn(), api: {} };
	}),
}));

vi.mock("better-auth/api", () => ({
	APIError: class APIError extends Error {},
	createAuthMiddleware: vi.fn((middleware) => middleware),
}));

vi.mock("better-auth/adapters/drizzle", () => ({
	drizzleAdapter: vi.fn(() => ({})),
}));

vi.mock("@better-auth/api-key", () => ({
	apiKey: vi.fn(() => ({})),
}));

vi.mock("@better-auth/sso", () => ({
	sso: vi.fn(() => ({})),
}));

vi.mock("better-auth/plugins", () => ({
	admin: vi.fn(() => ({})),
	organization: vi.fn(() => ({})),
	twoFactor: vi.fn(() => ({})),
}));

vi.mock("@dokploy/server/db", () => ({
	db: { query: {} },
}));

vi.mock("@dokploy/server/services/permission", () => ({
	checkPermission: vi.fn(),
}));

await import("../../../../packages/server/src/lib/auth");

// These organization plugin endpoints check only membership and return the
// ids of pending invitations. The UI lists invitations through
// organization.allInvitations, which checks a permission.
const invitationListingPaths = [
	"/organization/list-invitations",
	"/organization/get-full-organization",
];

describe("Better Auth invitation listing endpoints", () => {
	it.each(invitationListingPaths)("disables %s", (path) => {
		expect(mocks.authOptions.disabledPaths).toContain(path);
	});

	it("keeps both paths in the disabledPaths list of the source", () => {
		const authSource = readFileSync(
			new URL("../../../../packages/server/src/lib/auth.ts", import.meta.url),
			"utf8",
		);
		const disabledPaths = authSource.match(/disabledPaths:\s*\[([\s\S]*?)\]/);

		expect(disabledPaths?.[1]).toBeDefined();
		for (const path of invitationListingPaths) {
			expect(disabledPaths?.[1]).toContain(`"${path}"`);
		}
	});
});
