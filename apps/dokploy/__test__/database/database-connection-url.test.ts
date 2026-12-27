import { DATABASE_PASSWORD_REGEX } from "@dokploy/server/db/schema/utils";
import type { FC } from "react";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
	LibsqlConnection,
	MariadbConnection,
	MysqlConnection,
	PostgresConnection,
	RedisConnection,
} from "@/components/dashboard/project/database-connection";
import {
	buildLibsqlUrl,
	buildMariadbUrl,
	buildMysqlUrl,
	buildPostgresUrl,
	buildRedisUrl,
	formatUrlHost,
} from "@/lib/database-connection-url";

const databaseRow = vi.hoisted(() => ({
	current: undefined as Record<string, unknown> | undefined,
}));

vi.mock("@/utils/api", () => {
	const mutation = () => ({ mutateAsync: vi.fn(), isPending: false });
	const router = {
		one: {
			useQuery: () => ({ data: databaseRow.current, refetch: vi.fn() }),
		},
		changePassword: { useMutation: mutation },
		revealCredentials: { useMutation: mutation },
		saveExternalPort: { useMutation: mutation },
		saveExternalPorts: { useMutation: mutation },
		update: { useMutation: mutation },
	};
	const invalidate = { one: { invalidate: vi.fn() } };
	return {
		api: {
			useUtils: () => ({
				postgres: invalidate,
				mysql: invalidate,
				mariadb: invalidate,
				redis: invalidate,
				libsql: invalidate,
			}),
			settings: {
				getIp: { useQuery: () => ({ data: "203.0.113.10" }) },
			},
			user: {
				getPermissions: {
					useQuery: () => ({ data: { service: { create: true } } }),
				},
			},
			postgres: router,
			mysql: router,
			mariadb: router,
			redis: router,
			libsql: router,
		},
	};
});

const SPECIAL_PASSWORD = "p@ss:w?rd#1%41&^*()_+-=[]{}|,.<>~";
const ENCODED_PASSWORD = encodeURIComponent(SPECIAL_PASSWORD);
const ENDPOINT = { host: "203.0.113.10", port: 15432 };
const DATABASE = {
	databaseUser: "panel_user",
	databasePassword: "secret",
	databaseName: "app",
};

const allowedAscii = Array.from({ length: 0x7f - 0x20 }, (_, index) =>
	String.fromCharCode(0x20 + index),
).filter((char) => DATABASE_PASSWORD_REGEX.test(char));

const decodedParts = (url: string) => {
	const parsed = new URL(url);
	return {
		user: decodeURIComponent(parsed.username),
		password: decodeURIComponent(parsed.password),
		hostname: parsed.hostname,
		port: parsed.port,
		database: decodeURIComponent(parsed.pathname.slice(1)),
		search: parsed.search,
		hash: parsed.hash,
	};
};

it("takes the characters under test from the password validator", () => {
	expect(allowedAscii).toEqual(
		expect.arrayContaining([..."@:?#%^&*()_+-=[]{}|,.<>~"]),
	);
});

describe("formatUrlHost", () => {
	it.each([
		["2001:db8::1", "[2001:db8::1]"],
		["::1", "[::1]"],
		["[2001:db8::1]", "[2001:db8::1]"],
		["203.0.113.10", "203.0.113.10"],
		["db.example.com", "db.example.com"],
		["", ""],
	])("turns %s into %s", (host, expected) => {
		expect(formatUrlHost(host)).toBe(expected);
	});
});

describe.each([
	[
		"postgres",
		buildPostgresUrl,
		"postgresql://panel_user:secret@203.0.113.10:15432/app",
		"panel_user",
		"app",
	],
	[
		"mysql",
		buildMysqlUrl,
		"mysql://panel_user:secret@203.0.113.10:15432/app",
		"panel_user",
		"app",
	],
	[
		"mariadb",
		buildMariadbUrl,
		"mariadb://panel_user:secret@203.0.113.10:15432/app",
		"panel_user",
		"app",
	],
	[
		"redis",
		buildRedisUrl,
		"redis://default:secret@203.0.113.10:15432",
		"default",
		"",
	],
	[
		"libsql",
		buildLibsqlUrl,
		"http://panel_user:secret@203.0.113.10:15432",
		"panel_user",
		"",
	],
])("the %s string", (_kind, build, plainUrl, user, database) => {
	const expectIntact = (url: string, password: string) => {
		expect(decodedParts(url)).toEqual({
			user,
			password,
			hostname: ENDPOINT.host,
			port: String(ENDPOINT.port),
			database,
			search: "",
			hash: "",
		});
	};

	it("stays as it was for a plain password", () => {
		expect(build(DATABASE, ENDPOINT)).toBe(plainUrl);
	});

	it.each(allowedAscii)("survives %s in the password", (char) => {
		expectIntact(
			build({ ...DATABASE, databasePassword: `a${char}b` }, ENDPOINT),
			`a${char}b`,
		);
	});

	it("does not decode what only looks encoded", () => {
		expectIntact(
			build({ ...DATABASE, databasePassword: "100%41" }, ENDPOINT),
			"100%41",
		);
	});

	it("survives all of them in one password", () => {
		expectIntact(
			build({ ...DATABASE, databasePassword: SPECIAL_PASSWORD }, ENDPOINT),
			SPECIAL_PASSWORD,
		);
	});

	it("leaves no character that ends the credentials early", () => {
		const url = build(
			{ ...DATABASE, databasePassword: SPECIAL_PASSWORD },
			ENDPOINT,
		);
		const password = url.split(":")[2]?.split("@")[0];

		expect(password).toContain("%2541");
		expect(password).not.toMatch(/[:/?#[\]@]/);
	});

	it("puts an IPv6 address in brackets", () => {
		const parsed = new URL(
			build(DATABASE, { host: "2001:db8::1", port: 15432 }),
		);

		expect(parsed.hostname).toBe("[2001:db8::1]");
		expect(parsed.port).toBe("15432");
	});
});

describe.each([
	["postgres", buildPostgresUrl],
	["mysql", buildMysqlUrl],
	["mariadb", buildMariadbUrl],
])("the %s database name", (_kind, build) => {
	// The validators limit the user but not the name, and an old row can hold more.
	it("is encoded along with the user", () => {
		const url = build(
			{ ...DATABASE, databaseUser: "us@er:1/?#", databaseName: "my/db?x#1" },
			ENDPOINT,
		);

		expect(decodedParts(url)).toMatchObject({
			user: "us@er:1/?#",
			database: "my/db?x#1",
			search: "",
			hash: "",
		});
	});
});

describe("the libSQL user", () => {
	it("is encoded, because its validator allows any character", () => {
		expect(
			decodedParts(
				buildLibsqlUrl({ ...DATABASE, databaseUser: "us@er:1/?#" }, ENDPOINT),
			).user,
		).toBe("us@er:1/?#");
	});
});

describe("the credentials components", () => {
	const htmlOf = (component: unknown, props: Record<string, string>) =>
		renderToStaticMarkup(
			createElement(component as FC<Record<string, string>>, props),
		).replaceAll("&amp;", "&");

	const row = {
		databaseUser: "panel_user",
		databasePassword: SPECIAL_PASSWORD,
		databaseName: "app",
		appName: "db-abc",
		sqldNode: "primary",
		enableNamespaces: false,
		externalPort: 15432,
		externalGRPCPort: 15001,
		server: null,
		serverId: null,
	};

	const credentials = `panel_user:${ENCODED_PASSWORD}`;

	beforeEach(() => {
		databaseRow.current = row;
	});

	describe.each([
		["postgres", PostgresConnection],
		["mysql", MysqlConnection],
		["mariadb", MariadbConnection],
		["redis", RedisConnection],
		["libsql", LibsqlConnection],
	] as const)("%s", (_kind, Component) => {
		it("masks secret connection strings on initial render and never leaks raw password", () => {
			const html = htmlOf(Component as FC<Record<string, string>>, {
				id: "d1",
			});
			expect(html).toContain("db-abc");
			expect(html).toContain("••••••••");
			expect(html).not.toContain(ENCODED_PASSWORD);
		});

		it("shows no external URL row without an external port", () => {
			databaseRow.current = {
				...row,
				externalPort: null,
				externalGRPCPort: null,
			};
			const html = htmlOf(Component as FC<Record<string, string>>, {
				id: "d1",
			});
			expect(html).not.toContain(credentials);
			expect(html).not.toContain(ENCODED_PASSWORD);
		});

		it("shows no half-built string while the row is loading", () => {
			databaseRow.current = undefined;
			const html = htmlOf(Component as FC<Record<string, string>>, {
				id: "d1",
			});
			expect(html).not.toContain("undefined");
		});
	});

	describe("libsql replication", () => {
		it("shows the internal and external replication strings without credentials on a primary", () => {
			const html = htmlOf(LibsqlConnection as FC<Record<string, string>>, {
				id: "d1",
			});
			expect(html).toContain("https://db-abc:5001");
			expect(html).not.toContain(`${credentials}@db-abc:5001`);
			expect(html).toContain("https://203.0.113.10:15001");
			expect(html).not.toContain(`${credentials}@203.0.113.10:15001`);
		});

		it("hides the replication strings on a replica", () => {
			databaseRow.current = { ...row, sqldNode: "replica" };
			const html = htmlOf(LibsqlConnection as FC<Record<string, string>>, {
				id: "d1",
			});
			expect(html).not.toContain("15001");
			expect(html).not.toContain("https://db-abc:5001");
		});
	});
});
