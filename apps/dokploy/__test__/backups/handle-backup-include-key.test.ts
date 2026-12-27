import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const HANDLE_BACKUP_PATH = path.resolve(
	path.dirname(fileURLToPath(import.meta.url)),
	"../../src/components/dashboard/database/backups/handle-backup.tsx",
);

describe("handle-backup includeEncryptionKey option", () => {
	const source = readFileSync(HANDLE_BACKUP_PATH, "utf8");

	it("does not force includeEncryptionKey to false when the destination has no age recipients", () => {
		expect(source).not.toContain(
			'form.setValue("includeEncryptionKey", false)',
		);
		expect(source).not.toMatch(
			/includeEncryptionKey:\s*destinationHasAgeEncryption\s*\?/,
		);
		expect(source).toMatch(
			/includeEncryptionKey:\s*data\.includeEncryptionKey\b/,
		);
	});

	it("explains that both encryption key and auth secret are stored and binds the switch directly to field.value", () => {
		const fieldStart = source.indexOf('name="includeEncryptionKey"');
		expect(fieldStart).toBeGreaterThan(-1);
		const fieldBlock = source.slice(fieldStart, fieldStart + 1400);

		expect(fieldBlock.toLowerCase()).toContain("auth secret");
		expect(fieldBlock).toMatch(/checked=\{field\.value\}/);
		expect(fieldBlock).not.toMatch(
			/disabled=\{\s*Boolean\(selectedDestination\)\s*&&\s*!destinationHasAgeEncryption/,
		);
	});
});
