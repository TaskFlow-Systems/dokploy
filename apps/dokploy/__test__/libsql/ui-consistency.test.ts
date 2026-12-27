import { readFileSync } from "node:fs";
import path from "node:path";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { ShowCustomCommand } from "@/components/dashboard/postgres/advanced/show-custom-command";

const { database, query } = vi.hoisted(() => {
	const query = (data: unknown) => ({
		useQuery: () => ({ data, refetch: () => undefined }),
	});
	const mutation = {
		useMutation: () => ({
			mutateAsync: async () => undefined,
			isPending: false,
		}),
	};
	return {
		query,
		database: {
			one: query({
				dockerImage: "image:1",
				command: null,
				appName: "app",
				applicationStatus: "done",
				sqldNode: "primary",
				mounts: [],
			}),
			update: mutation,
			reload: mutation,
			start: mutation,
			stop: mutation,
			deployWithLogs: { useSubscription: () => undefined },
		},
	};
});

vi.mock("@/utils/api", () => ({
	api: {
		libsql: database,
		postgres: database,
		docker: { getContainersByAppNameMatch: query([]) },
		user: {
			getPermissions: {
				useQuery: () => ({ data: { deployment: { create: true } } }),
			},
		},
	},
}));

const advanced = (type: "libsql" | "postgres") =>
	renderToStaticMarkup(createElement(ShowCustomCommand, { id: "id-1", type }));

describe("a libSQL database's Advanced tab", () => {
	it("has no Arguments field, which libsql.update would drop", () => {
		const html = advanced("libsql");

		expect(html).toContain("Docker Image");
		expect(html).toContain("Command");
		expect(html).not.toContain("Arguments");
		expect(html).not.toContain("Add Argument");
	});

	it("keeps Arguments for Postgres", () => {
		expect(advanced("postgres")).toContain("Arguments");
	});
});

const appRoot = path.resolve(__dirname, "../..");
const databasePanelSource = readFileSync(
	path.join(appRoot, "src/components/dashboard/project/database-panel.tsx"),
	"utf8",
);

describe("the unified database panel's tabs (including libSQL)", () => {
	it.each([
		["environment", "!permissions?.envVars.read"],
		["logs", "!permissions?.logs.read"],
		["monitoring", "!permissions?.monitoring.read"],
		["advanced", "!permissions?.service.create"],
	])("gates %s behind %s for all database types", (tab, hiddenExpr) => {
		const sectionPattern = new RegExp(
			`id:\\s*"${tab}"[^}]*hidden:\\s*${hiddenExpr.replace(/[?.!]/g, "\\$&")}`,
		);
		expect(databasePanelSource).toMatch(sectionPattern);
	});
});
