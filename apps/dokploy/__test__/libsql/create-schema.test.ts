import { apiCreateLibsql } from "@dokploy/server/db/schema";
import { APP_NAME_MESSAGE } from "@dokploy/server/db/schema/utils";
import { describe, expect, it } from "vitest";

describe("apiCreateLibsql appName", () => {
	const validBase = {
		name: "My libSQL",
		dockerImage: "ghcr.io/tursodatabase/libsql-server:v0.24.32",
		environmentId: "env-1",
		description: null,
		databaseUser: "admin",
		databasePassword: "secretPassword1",
		sqldNode: "primary" as const,
		sqldPrimaryUrl: null,
		enableNamespaces: false,
		serverId: null,
	};

	it.each([
		["a space", "my libsql"],
		["an at sign", "repro@lib"],
		["a slash", "team/libsql"],
		["a colon", "libsql:1"],
	])("refuses an appName with %s", (_, appName) => {
		const result = apiCreateLibsql.safeParse({ ...validBase, appName });
		expect(result.success).toBe(false);
		if (!result.success) {
			const appNameIssues = result.error.issues.filter(
				(issue) => issue.path[0] === "appName",
			);
			expect(appNameIssues.map((issue) => issue.message)).toEqual([
				APP_NAME_MESSAGE,
			]);
		}
	});

	it("accepts an appName of letters, numbers, dots, underscores and hyphens", () => {
		const result = apiCreateLibsql.safeParse({
			...validBase,
			appName: "my-libsql.db_1",
		});
		expect(result.success).toBe(true);
	});

	it("refuses an appName longer than 63 characters", () => {
		const result = apiCreateLibsql.safeParse({
			...validBase,
			appName: "a".repeat(64),
		});
		expect(result.success).toBe(false);
		if (!result.success) {
			const appNameIssues = result.error.issues.filter(
				(issue) => issue.path[0] === "appName",
			);
			expect(appNameIssues.map((issue) => issue.code)).toEqual(["too_big"]);
		}
	});

	it("accepts an appName of 63 characters", () => {
		const result = apiCreateLibsql.safeParse({
			...validBase,
			appName: "a".repeat(63),
		});
		expect(result.success).toBe(true);
	});
});

describe("apiCreateLibsql primary URL", () => {
	const replica = {
		name: "My replica",
		appName: "my-replica",
		dockerImage: "ghcr.io/tursodatabase/libsql-server:v0.24.32",
		environmentId: "env-1",
		description: null,
		databaseUser: "admin",
		databasePassword: "secretPassword1",
		sqldNode: "replica" as const,
		enableNamespaces: false,
		serverId: null,
	};
	const urlIssues = (sqldPrimaryUrl: string | null) =>
		apiCreateLibsql
			.safeParse({ ...replica, sqldPrimaryUrl })
			.error?.issues.map((issue) => [issue.path.join("."), issue.message]) ??
		[];

	it.each(["http://primary:5001", "https://user:pass@db.example.com"])(
		"accepts %s",
		(url) => {
			expect(urlIssues(url)).toEqual([]);
		},
	);

	it.each(["primary:5001", "libsql://primary:5001", "http://pri mary:5001"])(
		"refuses %s with the reason on the field",
		(url) => {
			expect(urlIssues(url)).toEqual([
				["sqldPrimaryUrl", expect.stringContaining("http:// or https://")],
			]);
		},
	);

	it.each([null, ""])("reports a missing URL once (%j)", (url) => {
		expect(urlIssues(url)).toEqual([
			["sqldPrimaryUrl", expect.stringContaining("is required")],
		]);
	});
});
