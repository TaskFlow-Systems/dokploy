import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { PgDialect } from "drizzle-orm/pg-core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
	findOwner: vi.fn(),
	findFirstUser: vi.fn(),
	transaction: vi.fn(),
	txUpdate: vi.fn(),
	txUpdateSet: vi.fn(),
	txUpdateWhere: vi.fn(),
	txUpdateReturning: vi.fn(),
	txDelete: vi.fn(),
	txDeleteWhere: vi.fn(),
}));

vi.mock("@dokploy/server/services/admin", () => ({
	findOwner: mocks.findOwner,
}));

vi.mock("@dokploy/server/db", () => ({
	db: {
		query: {
			user: {
				findFirst: mocks.findFirstUser,
			},
		},
		transaction: mocks.transaction,
	},
}));

const RESET_2FA_PATH = path.resolve(
	path.dirname(fileURLToPath(import.meta.url)),
	"../../reset-2fa.ts",
);

const originalArgv = process.argv;

const runReset2fa = async (args: string[] = []) => {
	vi.resetModules();
	process.argv = ["node", "reset-2fa.mjs", ...args];

	let resolveExit!: (code: number | undefined) => void;
	const exitPromise = new Promise<number | undefined>((resolve) => {
		resolveExit = resolve;
	});
	const exitSpy = vi.spyOn(process, "exit").mockImplementation(((
		code?: number,
	) => {
		resolveExit(code);
		return undefined as never;
	}) as typeof process.exit);

	try {
		await import("../../reset-2fa");
		return await exitPromise;
	} finally {
		exitSpy.mockRestore();
	}
};

beforeEach(() => {
	vi.clearAllMocks();
	vi.spyOn(console, "log").mockImplementation(() => {});
	mocks.findOwner.mockResolvedValue({ userId: "owner-1" });
	mocks.txUpdateReturning.mockResolvedValue([{ id: "owner-1" }]);
	mocks.txUpdateWhere.mockReturnValue({ returning: mocks.txUpdateReturning });
	mocks.txUpdateSet.mockReturnValue({ where: mocks.txUpdateWhere });
	mocks.txUpdate.mockReturnValue({ set: mocks.txUpdateSet });
	mocks.txDeleteWhere.mockResolvedValue(undefined);
	mocks.txDelete.mockReturnValue({ where: mocks.txDeleteWhere });
	mocks.transaction.mockImplementation(
		async (fn: (tx: unknown) => Promise<void>) =>
			fn({
				update: mocks.txUpdate,
				delete: mocks.txDelete,
			}),
	);
});

afterEach(() => {
	process.argv = originalArgv;
	vi.restoreAllMocks();
});

describe("reset-2fa CLI script", () => {
	it("resets the owner's twoFactorEnabled flag and deletes two_factor rows in one transaction when no email is given", async () => {
		const exitCode = await runReset2fa();

		expect(exitCode).toBe(0);
		expect(mocks.findOwner).toHaveBeenCalledTimes(1);
		expect(mocks.findFirstUser).not.toHaveBeenCalled();
		expect(mocks.transaction).toHaveBeenCalledTimes(1);
		expect(mocks.txUpdateSet).toHaveBeenCalledWith({ twoFactorEnabled: false });
		expect(mocks.txDelete).toHaveBeenCalledTimes(1);
	});

	it("resets only the specified user (case-insensitive) when positional email is provided", async () => {
		mocks.findFirstUser.mockResolvedValue({ id: "user-2" });
		mocks.txUpdateReturning.mockResolvedValue([{ id: "user-2" }]);

		const exitCode = await runReset2fa(["  Second.User@Example.TEST "]);

		expect(exitCode).toBe(0);
		expect(mocks.findOwner).not.toHaveBeenCalled();
		expect(mocks.findFirstUser).toHaveBeenCalledTimes(1);
		const whereArg = mocks.findFirstUser.mock.calls[0]?.[0]?.where;
		const query = new PgDialect().sqlToQuery(whereArg);
		expect(query.sql).toContain('lower("user"."email")');
		expect(query.params).toEqual(["second.user@example.test"]);
		expect(mocks.transaction).toHaveBeenCalledTimes(1);
		expect(mocks.txUpdateSet).toHaveBeenCalledWith({ twoFactorEnabled: false });
		expect(mocks.txDelete).toHaveBeenCalledTimes(1);
	});

	it("exits with code 1 without modifying the database when no user matches the email", async () => {
		mocks.findFirstUser.mockResolvedValue(undefined);

		const exitCode = await runReset2fa(["missing@example.test"]);

		expect(exitCode).toBe(1);
		expect(mocks.transaction).not.toHaveBeenCalled();
	});

	it("exits with code 1 when the database update fails or touches no rows", async () => {
		mocks.txUpdateReturning.mockResolvedValue([]);

		const exitCode = await runReset2fa();

		expect(exitCode).toBe(1);
		expect(mocks.txDelete).not.toHaveBeenCalled();
	});

	it("does not contain the old 'Password reset failed' typo", () => {
		const source = readFileSync(RESET_2FA_PATH, "utf8");
		expect(source).not.toContain("Password reset failed");
	});
});
