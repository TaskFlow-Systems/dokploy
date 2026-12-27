import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
	end: vi.fn(),
	migrate: vi.fn(),
}));

vi.mock("postgres", () => ({
	default: vi.fn(() => ({ end: mocks.end })),
}));

vi.mock("drizzle-orm/postgres-js", () => ({
	drizzle: vi.fn(() => ({})),
}));

vi.mock("drizzle-orm/postgres-js/migrator", () => ({
	migrate: mocks.migrate,
}));

const runMigrationScript = async () => {
	vi.resetModules();
	await import("../../migration");
};

describe("startup migration script", () => {
	afterEach(() => {
		process.exitCode = undefined;
		vi.clearAllMocks();
	});

	it("fails the process so the server does not start on a broken schema", async () => {
		mocks.migrate.mockRejectedValue(new Error("relation already exists"));
		vi.spyOn(console, "log").mockImplementation(() => {});

		await runMigrationScript();

		expect(process.exitCode).toBe(1);
		expect(mocks.end).toHaveBeenCalled();
	});

	it("exits cleanly when every migration applies", async () => {
		mocks.migrate.mockResolvedValue(undefined);
		vi.spyOn(console, "log").mockImplementation(() => {});

		await runMigrationScript();

		expect(process.exitCode).toBeUndefined();
	});
});

describe("server startup process.exit policy (#6168)", () => {
	it("exits the process only on server listen error and app.prepare failure", () => {
		const serverSource = readFileSync(
			join(__dirname, "../../server/server.ts"),
			"utf8",
		);
		const exitCalls = serverSource.match(/process\.exit\s*\(/g) ?? [];
		expect(exitCalls).toHaveLength(2);
		expect(serverSource).toMatch(
			/server\.on\("error",[\s\S]*?process\.exit\(1\)/,
		);
		expect(serverSource).toMatch(/main\(\)\.catch\([\s\S]*?process\.exit\(1\)/);

		const stepsSource = readFileSync(
			join(__dirname, "../../../../packages/server/src/utils/startup/steps.ts"),
			"utf8",
		);
		expect(stepsSource).not.toContain("process.exit");
	});
});
