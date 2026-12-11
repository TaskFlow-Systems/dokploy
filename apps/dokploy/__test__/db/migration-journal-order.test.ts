import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

interface JournalEntry {
	idx: number;
	when: number;
	tag: string;
}

const FIRST_CHECKED_TAG = "0220_railpack_default_0_44_0";

const journal = JSON.parse(
	readFileSync(join(__dirname, "../../drizzle/meta/_journal.json"), "utf8"),
) as { entries: JournalEntry[] };

// The migrator applies an entry only if its `when` is later than the last
// applied one, so an entry with an older `when` is skipped without an error.
const findOrderProblems = (entries: JournalEntry[]) => {
	const start = entries.findIndex((entry) => entry.tag === FIRST_CHECKED_TAG);
	if (start === -1) return [`${FIRST_CHECKED_TAG} is missing`];
	const problems: string[] = [];
	for (let i = start; i < entries.length; i++) {
		const entry = entries[i]!;
		if (!entry.tag.startsWith(`${String(entry.idx).padStart(4, "0")}_`)) {
			problems.push(`${entry.tag} does not start with its idx ${entry.idx}`);
		}
		if (i === start) continue;
		const previous = entries[i - 1]!;
		if (entry.idx !== previous.idx + 1) {
			problems.push(`${entry.tag} has idx ${entry.idx} after ${previous.idx}`);
		}
		if (entry.when <= previous.when) {
			problems.push(`${entry.tag} has a when not later than ${previous.tag}`);
		}
	}
	return problems;
};

describe("migration journal", () => {
	it("orders the fork's and upstream's migrations by idx and when", () => {
		expect(findOrderProblems(journal.entries)).toEqual([]);
	});

	it("reports an entry whose when is older than the one before it", () => {
		const entries = journal.entries.map((entry) => ({ ...entry }));
		const last = entries.at(-1)!;
		last.when = entries.at(-2)!.when - 1;

		expect(findOrderProblems(entries)).toEqual([
			`${last.tag} has a when not later than ${entries.at(-2)!.tag}`,
		]);
	});
});
