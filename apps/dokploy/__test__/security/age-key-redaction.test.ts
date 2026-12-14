import {
	redactAuditValue,
	redactCommand,
} from "@dokploy/server/lib/audit-stream";
import {
	REDACTED_SECRET_VALUE,
	redactSensitiveText,
} from "@dokploy/server/utils/security/redaction";
import { scrubSecretText } from "@dokploy/server/utils/security/secret-scrub";
import { describe, expect, it } from "vitest";

const PQ_SECRET =
	"AGE-SECRET-KEY-PQ-1QQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQ";
const CLASSIC_SECRET =
	"AGE-SECRET-KEY-1QQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQ";

describe("age private key redaction across logging, scrubbing, and audit streams", () => {
	it("redacts PQ and classic age private keys in redactSensitiveText", () => {
		const text = `failed with key ${PQ_SECRET} and fallback ${CLASSIC_SECRET}`;
		const redacted = redactSensitiveText(text);

		expect(redacted).not.toContain(PQ_SECRET);
		expect(redacted).not.toContain(CLASSIC_SECRET);
		expect(redacted).not.toContain("AGE-SECRET-KEY-");
		expect(redacted).toContain(REDACTED_SECRET_VALUE);
	});

	it("redacts PQ and classic age private keys in scrubSecretText", () => {
		const text = `stderr: ${PQ_SECRET}\nbackup: ${CLASSIC_SECRET}`;
		const scrubbed = scrubSecretText(text);

		expect(scrubbed).not.toContain(PQ_SECRET);
		expect(scrubbed).not.toContain(CLASSIC_SECRET);
		expect(scrubbed).not.toContain("AGE-SECRET-KEY-");
		expect(scrubbed).toContain(REDACTED_SECRET_VALUE);
	});

	it("redacts age private keys unconditionally in audit-stream values and commands", () => {
		expect(redactAuditValue({ payload: PQ_SECRET })).toEqual({
			payload: "[redacted]",
		});
		expect(
			redactAuditValue({ nested: { note: `key=${CLASSIC_SECRET}` } }),
		).toEqual({
			nested: { note: "[redacted]" },
		});
		expect(redactAuditValue({ ageSecretKey: PQ_SECRET })).toEqual({
			ageSecretKey: "[redacted]",
		});

		const cmd = redactCommand(`printf '%s' ${PQ_SECRET} | age -d -i -`);
		expect(cmd).not.toContain(PQ_SECRET);
		expect(cmd).toContain("[redacted]");
	});
});
