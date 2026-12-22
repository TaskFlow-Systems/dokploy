import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { promisify } from "node:util";
import {
	getMariadbBackupCommand,
	getMysqlBackupCommand,
} from "@dokploy/server/utils/backups/utils";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildMysqlPasswordChangeCommand } from "../../server/api/utils/database-password";

const execFileAsync = promisify(execFile);

const CHECKOUT_ID = createHash("sha256")
	.update(process.cwd())
	.digest("hex")
	.slice(0, 8);
const RUN_ID = Date.now();
const REAL_TEST_TIMEOUT = 180_000;

const ROOT_PW_1 = "OldRootPass1!";
const ROOT_PW_2 = "NewRootPass2!";
const ROOT_PW_3 = "ThirdRootPass3!";
const ROOT_PW_DESYNC = "DesyncRootPass4!";
const ROOT_PW_4 = "RecoveredRoot5!";
const APP_PW_1 = "OldAppPass1!";
const APP_PW_2 = "NewAppPass2!";

type EngineSpec = {
	client: "mysql" | "mariadb";
	image: string;
	container: string;
	env: string[];
};

const ENGINES: readonly EngineSpec[] = [
	{
		client: "mysql",
		image: "mysql:8",
		container: `real-mysql-pw-${CHECKOUT_ID}-${RUN_ID}`,
		env: [
			"-e",
			`MYSQL_ROOT_PASSWORD=${ROOT_PW_1}`,
			"-e",
			"MYSQL_DATABASE=appdb",
			"-e",
			"MYSQL_USER=appuser",
			"-e",
			`MYSQL_PASSWORD=${APP_PW_1}`,
		],
	},
	{
		client: "mariadb",
		image: "mariadb:11",
		container: `real-mariadb-pw-${CHECKOUT_ID}-${RUN_ID}`,
		env: [
			"-e",
			`MARIADB_ROOT_PASSWORD=${ROOT_PW_1}`,
			"-e",
			"MARIADB_DATABASE=appdb",
			"-e",
			"MARIADB_USER=appuser",
			"-e",
			`MARIADB_PASSWORD=${APP_PW_1}`,
		],
	},
];

const docker = async (...args: string[]) => {
	const { stdout } = await execFileAsync("docker", args, {
		timeout: 60_000,
	});
	return stdout.trim();
};

const sh = (container: string, command: string) =>
	execFileAsync("bash", ["-c", command], {
		env: { ...process.env, CONTAINER_ID: container },
		encoding: "buffer",
		timeout: 60_000,
	});

const canConnect = async (
	engine: EngineSpec,
	options: { user: string; password: string; host?: string },
) => {
	const hostArgs = options.host ? `-h ${options.host} ` : "";
	try {
		await docker(
			"exec",
			"-e",
			`DOKPLOY_DB_PASSWORD=${options.password}`,
			engine.container,
			"sh",
			"-c",
			`${engine.client} ${hostArgs}-u ${options.user} -p"$DOKPLOY_DB_PASSWORD" -NBe "SELECT 1"`,
		);
		return true;
	} catch {
		return false;
	}
};

const startEngine = async (engine: EngineSpec) => {
	await docker(
		"run",
		"-d",
		"--name",
		engine.container,
		...engine.env,
		engine.image,
	);
	const deadline = Date.now() + 120_000;
	for (;;) {
		// Entrypoint starts a temporary socket-only server during init; require both TCP and socket.
		const [tcpReady, socketReady] = await Promise.all([
			canConnect(engine, {
				user: "root",
				password: ROOT_PW_1,
				host: "127.0.0.1",
			}),
			canConnect(engine, { user: "root", password: ROOT_PW_1 }),
		]);
		if (tcpReady && socketReady) {
			break;
		}
		if (Date.now() > deadline) {
			throw new Error(`Timed out waiting for ${engine.image} to be ready`);
		}
		await new Promise((resolve) => setTimeout(resolve, 1000));
	}
};

describe("mysql and mariadb root password change", () => {
	beforeAll(async () => {
		await Promise.all(ENGINES.map(startEngine));
	}, REAL_TEST_TIMEOUT);

	afterAll(async () => {
		await Promise.all(
			ENGINES.map((engine) =>
				docker("rm", "-f", engine.container).catch(() => undefined),
			),
		);
	}, REAL_TEST_TIMEOUT);

	describe.each(ENGINES)("$image", (engine) => {
		it(
			"updates both root accounts on a fresh database and allows backup",
			async () => {
				await sh(
					engine.container,
					buildMysqlPasswordChangeCommand({
						client: engine.client,
						databaseRootPassword: ROOT_PW_1,
						targetUser: "root",
						password: ROOT_PW_2,
					}),
				);

				expect(
					await canConnect(engine, { user: "root", password: ROOT_PW_2 }),
				).toBe(true);
				expect(
					await canConnect(engine, {
						user: "root",
						password: ROOT_PW_2,
						host: "127.0.0.1",
					}),
				).toBe(true);
				expect(
					await canConnect(engine, { user: "root", password: ROOT_PW_1 }),
				).toBe(false);
				expect(
					await canConnect(engine, {
						user: "root",
						password: ROOT_PW_1,
						host: "127.0.0.1",
					}),
				).toBe(false);

				const backupCommand =
					engine.client === "mysql"
						? getMysqlBackupCommand("appdb", ROOT_PW_2)
						: getMariadbBackupCommand("appdb", "root", ROOT_PW_2);
				const { stdout } = await sh(engine.container, backupCommand);
				expect(stdout.length).toBeGreaterThan(0);
				// gzip magic bytes
				expect(stdout[0]).toBe(0x1f);
				expect(stdout[1]).toBe(0x8b);
			},
			REAL_TEST_TIMEOUT,
		);

		it(
			"supports a second consecutive root password change",
			async () => {
				await sh(
					engine.container,
					buildMysqlPasswordChangeCommand({
						client: engine.client,
						databaseRootPassword: ROOT_PW_2,
						targetUser: "root",
						password: ROOT_PW_3,
					}),
				);

				expect(
					await canConnect(engine, { user: "root", password: ROOT_PW_3 }),
				).toBe(true);
				expect(
					await canConnect(engine, {
						user: "root",
						password: ROOT_PW_3,
						host: "127.0.0.1",
					}),
				).toBe(true);
				expect(
					await canConnect(engine, { user: "root", password: ROOT_PW_2 }),
				).toBe(false);
				expect(
					await canConnect(engine, {
						user: "root",
						password: ROOT_PW_2,
						host: "127.0.0.1",
					}),
				).toBe(false);
			},
			REAL_TEST_TIMEOUT,
		);

		it(
			"recovers a database left desynced by an older password change",
			async () => {
				// Simulate the old bug: only 'root'@'%' was updated while 'root'@'localhost' kept the prior password.
				await docker(
					"exec",
					"-e",
					`DOKPLOY_DB_PASSWORD=${ROOT_PW_3}`,
					engine.container,
					"sh",
					"-c",
					`${engine.client} -u root -p"$DOKPLOY_DB_PASSWORD" -e "ALTER USER 'root'@'%' IDENTIFIED BY '${ROOT_PW_DESYNC}'; FLUSH PRIVILEGES;"`,
				);

				expect(
					await canConnect(engine, { user: "root", password: ROOT_PW_DESYNC }),
				).toBe(false);
				expect(
					await canConnect(engine, {
						user: "root",
						password: ROOT_PW_DESYNC,
						host: "127.0.0.1",
					}),
				).toBe(true);

				await sh(
					engine.container,
					buildMysqlPasswordChangeCommand({
						client: engine.client,
						databaseRootPassword: ROOT_PW_DESYNC,
						targetUser: "root",
						password: ROOT_PW_4,
					}),
				);

				expect(
					await canConnect(engine, { user: "root", password: ROOT_PW_4 }),
				).toBe(true);
				expect(
					await canConnect(engine, {
						user: "root",
						password: ROOT_PW_4,
						host: "127.0.0.1",
					}),
				).toBe(true);
				expect(
					await canConnect(engine, { user: "root", password: ROOT_PW_3 }),
				).toBe(false);
				expect(
					await canConnect(engine, {
						user: "root",
						password: ROOT_PW_DESYNC,
						host: "127.0.0.1",
					}),
				).toBe(false);
			},
			REAL_TEST_TIMEOUT,
		);

		it(
			"changes a regular user password without affecting root",
			async () => {
				await sh(
					engine.container,
					buildMysqlPasswordChangeCommand({
						client: engine.client,
						databaseRootPassword: ROOT_PW_4,
						targetUser: "appuser",
						password: APP_PW_2,
					}),
				);

				expect(
					await canConnect(engine, {
						user: "appuser",
						password: APP_PW_2,
						host: "127.0.0.1",
					}),
				).toBe(true);
				expect(
					await canConnect(engine, {
						user: "appuser",
						password: APP_PW_1,
						host: "127.0.0.1",
					}),
				).toBe(false);
				expect(
					await canConnect(engine, { user: "root", password: ROOT_PW_4 }),
				).toBe(true);
				expect(
					await canConnect(engine, {
						user: "root",
						password: ROOT_PW_4,
						host: "127.0.0.1",
					}),
				).toBe(true);

				await expect(
					sh(
						engine.container,
						buildMysqlPasswordChangeCommand({
							client: engine.client,
							databaseRootPassword: ROOT_PW_4,
							targetUser: "missing_user",
							password: APP_PW_2,
						}),
					),
				).rejects.toThrow();
			},
			REAL_TEST_TIMEOUT,
		);
	});
});
