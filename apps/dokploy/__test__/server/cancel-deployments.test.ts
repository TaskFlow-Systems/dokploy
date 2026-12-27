import { getTableName, type SQL } from "drizzle-orm";
import { PgDialect, type PgTable } from "drizzle-orm/pg-core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

type RunningDeploymentRow = {
	deploymentId: string;
	scheduleId: string | null;
	scheduleType: "application" | "compose" | "server" | "dokploy-server" | null;
};

type RecordedUpdate = {
	viaTx: boolean;
	table: string;
	values: Record<string, unknown>;
	whereSql: string;
	whereParams: unknown[];
};

const dialect = new PgDialect();

const mocks = vi.hoisted(() => ({
	runningDeployments: [] as RunningDeploymentRow[],
	cancelledDeployments: [] as Array<{
		deploymentId: string;
		applicationId?: string | null;
		composeId?: string | null;
	}>,
	events: [] as string[],
	executedSql: [] as string[],
	updates: [] as RecordedUpdate[],
	transaction: vi.fn(),
	rootExecute: vi.fn(),
	rootSelect: vi.fn(),
	rootUpdate: vi.fn(),
}));

const createDbClient = (viaTx: boolean) => ({
	execute: vi.fn(async (query: SQL) => {
		const rendered = dialect.sqlToQuery(query).sql;
		mocks.events.push(`execute:${rendered}`);
		mocks.executedSql.push(rendered);
		return [];
	}),
	select: vi.fn(() => {
		mocks.events.push(`select:${viaTx ? "tx" : "db"}`);
		return {
			from: () => ({
				leftJoin: () => ({
					where: async () => mocks.runningDeployments,
				}),
			}),
		};
	}),
	update: vi.fn((table: PgTable) => {
		const tableName = getTableName(table);
		return {
			set: (values: Record<string, unknown>) => ({
				where: (condition: SQL) => {
					const { sql, params } = dialect.sqlToQuery(condition);
					mocks.events.push(`update:${viaTx ? "tx" : "db"}:${tableName}`);
					mocks.updates.push({
						viaTx,
						table: tableName,
						values,
						whereSql: sql,
						whereParams: params,
					});
					const promise = Promise.resolve([]);
					return Object.assign(promise, {
						returning: async () =>
							tableName === "deployment" ? mocks.cancelledDeployments : [],
					});
				},
			}),
		};
	}),
});

vi.mock("@dokploy/server/db", () => ({
	db: {
		execute: mocks.rootExecute,
		select: mocks.rootSelect,
		update: mocks.rootUpdate,
		transaction: mocks.transaction,
	},
}));

import { initCancelDeployments } from "@dokploy/server/utils/startup/cancel-deployments";

const STATUS_TABLES: Array<[string, string]> = [
	["application", "applicationStatus"],
	["compose", "composeStatus"],
	["preview_deployments", "previewStatus"],
	["postgres", "applicationStatus"],
	["mysql", "applicationStatus"],
	["mariadb", "applicationStatus"],
	["mongo", "applicationStatus"],
	["redis", "applicationStatus"],
	["libsql", "applicationStatus"],
];

describe("initCancelDeployments", () => {
	beforeEach(() => {
		vi.clearAllMocks();
		mocks.runningDeployments = [];
		mocks.cancelledDeployments = [];
		mocks.events = [];
		mocks.executedSql = [];
		mocks.updates = [];

		const rootClient = createDbClient(false);
		mocks.rootExecute.mockImplementation(rootClient.execute);
		mocks.rootSelect.mockImplementation(rootClient.select);
		mocks.rootUpdate.mockImplementation(rootClient.update);
		mocks.transaction.mockImplementation(
			async (callback: (tx: ReturnType<typeof createDbClient>) => unknown) => {
				const tx = createDbClient(true);
				return await callback(tx);
			},
		);
		vi.spyOn(console, "log").mockImplementation(() => {});
	});

	afterEach(() => {
		vi.restoreAllMocks();
	});

	it("runs inside a single transaction with 10s local lock and statement timeouts before queries", async () => {
		await initCancelDeployments();

		expect(mocks.transaction).toHaveBeenCalledTimes(1);
		expect(mocks.executedSql).toEqual([
			"SET LOCAL lock_timeout = '10s'",
			"SET LOCAL statement_timeout = '10s'",
		]);
		expect(mocks.events.slice(0, 3)).toEqual([
			"execute:SET LOCAL lock_timeout = '10s'",
			"execute:SET LOCAL statement_timeout = '10s'",
			"select:tx",
		]);
		expect(mocks.updates.length).toBeGreaterThan(0);
		expect(mocks.updates.every((entry) => entry.viaTx)).toBe(true);
	});

	it("resets all stuck running services, previews, databases, and deployment operations even when no deployment is running", async () => {
		mocks.runningDeployments = [];

		await initCancelDeployments();

		expect(mocks.updates.find((entry) => entry.table === "deployment")).toBe(
			undefined,
		);

		for (const [table, column] of STATUS_TABLES) {
			const update = mocks.updates.find((entry) => entry.table === table);
			expect(update, `missing update for ${table}`).toBeDefined();
			expect(update?.viaTx).toBe(true);
			expect(update?.values).toEqual({ [column]: "idle" });
			expect(update?.whereSql).toContain(`"${column}" = $1`);
			expect(update?.whereParams).toEqual(["running"]);
		}

		const operationUpdate = mocks.updates.find(
			(entry) => entry.table === "deploymentOperation",
		);
		expect(operationUpdate).toBeDefined();
		expect(operationUpdate?.viaTx).toBe(true);
		expect(operationUpdate?.values.status).toBe("failed");
		expect(operationUpdate?.values.finishedAt).toMatch(
			/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/,
		);
		expect(operationUpdate?.values.updatedAt).toBe(
			operationUpdate?.values.finishedAt,
		);
		expect(operationUpdate?.whereSql).toContain('"status" = $1');
		expect(operationUpdate?.whereParams).toEqual(["running"]);
	});

	it("cancels local and dokploy-server deployments, keeps remote schedules running, and resets all running tables in one transaction", async () => {
		mocks.runningDeployments = [
			{ deploymentId: "dep-app", scheduleId: null, scheduleType: null },
			{
				deploymentId: "dep-panel-schedule",
				scheduleId: "sched-panel",
				scheduleType: "dokploy-server",
			},
			{
				deploymentId: "dep-remote-server",
				scheduleId: "sched-server",
				scheduleType: "server",
			},
			{
				deploymentId: "dep-remote-app",
				scheduleId: "sched-app",
				scheduleType: "application",
			},
			{
				deploymentId: "dep-remote-compose",
				scheduleId: "sched-compose",
				scheduleType: "compose",
			},
		];
		mocks.cancelledDeployments = [
			{ deploymentId: "dep-app", applicationId: "app-1", composeId: null },
			{
				deploymentId: "dep-panel-schedule",
				applicationId: null,
				composeId: "compose-1",
			},
		];

		await initCancelDeployments();

		expect(mocks.transaction).toHaveBeenCalledTimes(1);

		const deploymentUpdate = mocks.updates.find(
			(entry) => entry.table === "deployment",
		);
		expect(deploymentUpdate).toBeDefined();
		expect(deploymentUpdate?.viaTx).toBe(true);
		expect(deploymentUpdate?.values).toEqual({ status: "cancelled" });
		expect(deploymentUpdate?.whereParams).toEqual([
			"dep-app",
			"dep-panel-schedule",
		]);

		for (const [table, column] of STATUS_TABLES) {
			const update = mocks.updates.find((entry) => entry.table === table);
			expect(update, `missing update for ${table}`).toBeDefined();
			expect(update?.viaTx).toBe(true);
			expect(update?.values).toEqual({ [column]: "idle" });
			expect(update?.whereSql).toContain(`"${column}" = $1`);
			expect(update?.whereParams).toEqual(
				table === "application"
					? ["running", "app-1"]
					: table === "compose"
						? ["running", "compose-1"]
						: ["running"],
			);
		}

		const operationUpdate = mocks.updates.find(
			(entry) => entry.table === "deploymentOperation",
		);
		expect(operationUpdate?.viaTx).toBe(true);
		expect(operationUpdate?.values.status).toBe("failed");
		expect(typeof operationUpdate?.values.finishedAt).toBe("string");
	});
});
