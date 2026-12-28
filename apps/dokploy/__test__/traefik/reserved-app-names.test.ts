import {
	apiCreateApplication,
	apiCreateCompose,
	apiCreateLibsql,
	apiCreateMariaDB,
	apiCreateMongo,
	apiCreateMySql,
	apiCreatePostgres,
	apiCreateRedis,
	apiDeleteApplication,
	apiDeleteCompose,
	apiFindCompose,
	apiFindMonitoringStats,
	apiFindOneApplication,
	apiUpdateApplication,
	apiUpdateCompose,
} from "@dokploy/server/db/schema";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { assertAppNameUpdateAllowed } from "@/server/api/utils/reserved-app-name";

const dbMocks = vi.hoisted(() => ({
	insertValues: vi.fn(),
}));

vi.mock("@dokploy/server/db", () => ({
	db: {
		transaction: async (cb: (tx: unknown) => Promise<unknown>) =>
			cb({
				insert: () => ({
					values: (val: unknown) => {
						dbMocks.insertValues(val);
						return { returning: async () => [val] };
					},
				}),
			}),
		insert: () => ({
			values: (val: unknown) => {
				dbMocks.insertValues(val);
				return { returning: async () => [val] };
			},
		}),
	},
}));
vi.mock("@dokploy/server/services/project", () => ({
	validUniqueServerAppName: vi.fn(async () => true),
}));

const { createApplication } = await import(
	"@dokploy/server/services/application"
);
const { createCompose, createComposeByTemplate } = await import(
	"@dokploy/server/services/compose"
);
const { bundlePayloadSchema } = await import(
	"@dokploy/server/services/project-export-import/types"
);
const { importBundle, BundleFormatError } = await import(
	"@dokploy/server/services/project-export-import/import"
);

const reservedNames = [
	"middlewares",
	"MIDDLEWARES",
	"dokploy",
	"Dokploy",
	"probe-shield",
	"forward-auth-domain",
];

describe("reserved Traefik dynamic config appNames", () => {
	beforeEach(() => {
		vi.clearAllMocks();
	});

	it.each(reservedNames)(
		"accepts %s in apiCreate* schemas because buildAppName adds a random suffix",
		(appName) => {
			expect(
				apiCreateApplication.safeParse({
					name: "svc",
					environmentId: "env-1",
					appName,
				}).success,
			).toBe(true);
			expect(
				apiCreateCompose.safeParse({
					name: "svc",
					environmentId: "env-1",
					appName,
				}).success,
			).toBe(true);
			expect(
				apiCreatePostgres.safeParse({
					name: "db",
					environmentId: "env-1",
					databaseName: "db",
					databaseUser: "user",
					databasePassword: "secret",
					appName,
				}).success,
			).toBe(true);
			expect(
				apiCreateMySql.safeParse({
					name: "db",
					environmentId: "env-1",
					databaseName: "db",
					databaseUser: "user",
					databasePassword: "secret",
					databaseRootPassword: "root",
					appName,
				}).success,
			).toBe(true);
			expect(
				apiCreateMariaDB.safeParse({
					name: "db",
					environmentId: "env-1",
					databaseName: "db",
					databaseUser: "user",
					databasePassword: "secret",
					databaseRootPassword: "root",
					appName,
				}).success,
			).toBe(true);
			expect(
				apiCreateMongo.safeParse({
					name: "db",
					environmentId: "env-1",
					databaseUser: "user",
					databasePassword: "secret",
					appName,
				}).success,
			).toBe(true);
			expect(
				apiCreateRedis.safeParse({
					name: "db",
					environmentId: "env-1",
					databasePassword: "secret",
					appName,
				}).success,
			).toBe(true);
			expect(
				apiCreateLibsql.safeParse({
					name: "db",
					environmentId: "env-1",
					databaseUser: "user",
					databasePassword: "secret",
					dockerImage: "ghcr.io/tursodatabase/libsql-server:latest",
					sqldNode: "primary",
					sqldPrimaryUrl: null,
					enableNamespaces: false,
					serverId: null,
					appName,
				}).success,
			).toBe(true);
		},
	);

	it("allows createApplication and createCompose to pass dokploy or middlewares through buildAppName", async () => {
		const app = await createApplication({
			name: "dokploy",
			environmentId: "env-1",
			appName: "dokploy",
		} as never);
		expect(app.appName).toMatch(/^dokploy-.+/);

		const comp = await createCompose({
			name: "middlewares",
			environmentId: "env-1",
			appName: "middlewares",
		} as never);
		expect(comp.appName).toMatch(/^middlewares-.+/);
	});

	it.each(reservedNames)(
		"rejects changing an appName to %s while allowing an unchanged existing reserved appName",
		(appName) => {
			expect(() =>
				assertAppNameUpdateAllowed(appName, "ordinary-abc123"),
			).toThrowError(
				expect.objectContaining({
					code: "BAD_REQUEST",
				}),
			);
			expect(() => assertAppNameUpdateAllowed(appName, appName)).not.toThrow();
			expect(() =>
				assertAppNameUpdateAllowed(undefined, "middlewares"),
			).not.toThrow();
			expect(() =>
				assertAppNameUpdateAllowed("middlewares-app", "ordinary-abc123"),
			).not.toThrow();
			expect(
				apiUpdateApplication.safeParse({ applicationId: "app-1", appName })
					.success,
			).toBe(true);
			expect(
				apiUpdateCompose.safeParse({ composeId: "compose-1", appName }).success,
			).toBe(true);
		},
	);

	it("still allows existing service read/delete/stats schemas", () => {
		expect(
			apiFindOneApplication.safeParse({ applicationId: "app-1" }).success,
		).toBe(true);
		expect(
			apiDeleteApplication.safeParse({ applicationId: "app-1" }).success,
		).toBe(true);
		expect(apiFindCompose.safeParse({ composeId: "compose-1" }).success).toBe(
			true,
		);
		expect(apiDeleteCompose.safeParse({ composeId: "compose-1" }).success).toBe(
			true,
		);
		expect(
			apiFindMonitoringStats.safeParse({ appName: "middlewares" }).success,
		).toBe(true);
	});

	it.each(reservedNames)(
		"rejects %s in project import schema and importBundle",
		async (appName) => {
			const payload = {
				project: { name: "p" },
				tags: [],
				environments: [{ environmentId: "env-1", name: "production" }],
				services: [
					{
						kind: "application" as const,
						environmentId: "env-1",
						appName,
						name: "svc",
					},
				],
				warnings: [],
			};
			expect(bundlePayloadSchema.safeParse(payload).success).toBe(false);
			await expect(
				importBundle({} as never, payload, {
					organizationId: "org-1",
					assignedTo: "user-1",
					serverId: null,
				}),
			).rejects.toBeInstanceOf(BundleFormatError);
		},
	);

	it.each(["middlewares", "dokploy", "probe-shield", "forward-auth-domain"])(
		"rejects %s in createComposeByTemplate",
		async (appName) => {
			await expect(
				createComposeByTemplate({
					name: "svc",
					environmentId: "env-1",
					appName,
					composeFile: "",
				} as never),
			).rejects.toMatchObject({ code: "BAD_REQUEST" });
		},
	);
});
