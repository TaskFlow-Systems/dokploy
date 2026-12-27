import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const cardPath = "src/components/dashboard/project/database-connection.tsx";
const source = readFileSync(join(__dirname, "../..", cardPath), "utf8");

describe("database credentials card (UI v2)", () => {
	it("loads the passwords before showing or copying", () => {
		expect(source).toContain("useDatabaseCredentials(");
		const inputs = source.match(/<ToggleVisibilityInput[\s\S]*?\/>/g) ?? [];
		expect(inputs.length).toBeGreaterThan(0);
		for (const input of inputs) {
			expect(input).toContain("resolveValue=");
			expect(input).not.toMatch(/value=\{[^}]*\bdata\b/);
		}
	});

	it("forgets the shown passwords after a change", () => {
		expect(source).toContain("forget();");
	});
});
