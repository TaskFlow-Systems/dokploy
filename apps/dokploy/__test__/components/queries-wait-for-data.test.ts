import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const dashboard = path.resolve(__dirname, "../../components/dashboard");
const read = (file: string) => readFileSync(path.join(dashboard, file), "utf8");

// The options of each call of the query, up to the end of the statement.
const queryCalls = (source: string, query: string) =>
	source
		.split(`api.${query}.useQuery(`)
		.slice(1)
		.map((rest) => rest.slice(0, rest.indexOf("\n\t);")));

// Lists render one of these dialogs per row. Asking before the dialog opens costs a
// request per row, and a 400 or 404 each when the compose has no file yet.
describe("dialogs ask for their data only when opened", () => {
	it.each([
		["application/schedules/handle-schedules.tsx", "compose.loadServices"],
		[
			"application/volume-backups/handle-volume-backups.tsx",
			"compose.loadServices",
		],
		[
			"application/volume-backups/handle-volume-backups.tsx",
			"compose.loadMountsByService",
		],
		["database/backups/handle-backup.tsx", "compose.loadServices"],
		["database/backups/handle-backup.tsx", "backup.one"],
		["database/backups/restore-backup.tsx", "compose.loadServices"],
	])("%s: %s", (file, query) => {
		const calls = queryCalls(read(file), query);

		expect(calls).toHaveLength(1);
		expect(calls[0]).toMatch(/enabled:\s*isOpen &&/);
	});

	// The edit dialog used to show the list only because the closed restore dialog
	// next to it had already loaded it.
	it("the backup dialog loads its own services, on create and on edit", () => {
		const source = read("database/backups/handle-backup.tsx");

		expect(source).toContain(
			'const composeId = backup?.composeId ?? id ?? "";',
		);
		expect(queryCalls(source, "compose.loadServices")[0]).toContain(
			'enabled: isOpen && backupType === "compose" && !!composeId',
		);
	});

	it("does not save a backup before its stored values have arrived", () => {
		expect(read("database/backups/handle-backup.tsx")).toContain(
			"disabled={!!backupId && !backup}",
		);
	});
});

describe("container monitoring asks only for stats it can get", () => {
	const source = read(
		"monitoring/free/container/show-free-container-monitoring.tsx",
	);

	it("needs a container name, and the owner's role for the panel's own stats", () => {
		expect(source).toMatch(
			/const canLoadStats =\s*!!appName && \(!isPanel \|\| canReadPanelMonitoring\(currentUser\?\.role\)\);/,
		);
	});

	it("holds back both the request and the websocket", () => {
		expect(queryCalls(source, "application.readAppMonitoring")[0]).toContain(
			"enabled: canLoadStats",
		);
		expect(source).toMatch(
			/if \(!canLoadStats\) return;[\s\S]*new WebSocket\(/,
		);
	});
});
