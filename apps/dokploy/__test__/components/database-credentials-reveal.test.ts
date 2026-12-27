import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const cardPath = "src/components/dashboard/project/database-connection.tsx";
const source = readFileSync(join(__dirname, "../..", cardPath), "utf8");

describe("database credentials card (UI v2)", () => {
	it("loads the passwords before showing or copying", () => {
		expect(source).toContain("useDatabaseCredentials(");
		expect(source).toContain("ConnectionView");
		const resolvers = source.match(/resolve:\s*async\s*\(\)\s*=>/g) ?? [];
		expect(resolvers.length).toBeGreaterThanOrEqual(6);
		expect(source).not.toMatch(/value:\s*[^,\n]*\bdata\b/);
	});

	it("forgets the shown passwords after a change", () => {
		expect(source).toContain("forget();");
	});
});
