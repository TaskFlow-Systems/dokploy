import { execFileSync } from "node:child_process";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { AGE_VERSION } from "@dokploy/server/setup/component-versions";
import { keepLatestNBackups } from "@dokploy/server/utils/backups";
import {
	AGE_BINARY_PATH,
	buildAgeStreamDecryptSnippet,
	decryptFileWithAge,
	encryptFileWithAge,
	validateAndNormalizeAgeRecipients,
} from "@dokploy/server/utils/backups/age";
import { execAsync } from "@dokploy/server/utils/process/execAsync";
import { wrapBashPipefail } from "@dokploy/server/utils/restore/safe-input";
import { validateWebServerArchiveMembers } from "@dokploy/server/utils/restore/web-server";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

const realEnabled = process.env.VITEST_REAL === "true";
const isCI = process.env.CI === "true";

const ageAvailable = (() => {
	if (!realEnabled) return false;
	try {
		const out = execFileSync(AGE_BINARY_PATH, ["--version"], {
			encoding: "utf8",
			timeout: 5_000,
		});
		return out.trim().replace(/^v/, "") === AGE_VERSION;
	} catch {
		return false;
	}
})();

// Never silently skip age encryption real tests in CI when VITEST_REAL=true.
if (realEnabled && isCI && !ageAvailable) {
	throw new Error(
		`Expected ${AGE_BINARY_PATH} v${AGE_VERSION} in CI when VITEST_REAL=true`,
	);
}

const dockerAvailable = (() => {
	if (!realEnabled) return false;
	try {
		execFileSync("docker", ["info"], { stdio: "ignore", timeout: 10_000 });
		return true;
	} catch {
		return false;
	}
})();

const RCLONE_IMAGE = "rclone/rclone:1.68.2";
const state = vi.hoisted(() => ({ dir: "" }));

const runRclone = (command: string) =>
	execFileSync(
		"docker",
		[
			"run",
			"--rm",
			"-i",
			"-v",
			`${state.dir}:/data`,
			"--entrypoint",
			"sh",
			RCLONE_IMAGE,
			"-c",
			command.replace(/dokploys3\\?:bucket/g, "/data"),
		],
		{ encoding: "utf8" },
	);

vi.mock("@dokploy/server/services/destination", () => ({
	findDestinationById: async () => ({
		bucket: "bucket",
		accessKey: "ak",
		secretAccessKey: "sk",
		region: "us-east-1",
		endpoint: "http://s3.local",
	}),
}));

vi.mock("@dokploy/server/utils/process/execAsync", async (importOriginal) => {
	const actual =
		await importOriginal<
			typeof import("@dokploy/server/utils/process/execAsync")
		>();
	return {
		...actual,
		execAsync: async (
			command: string,
			options?: Parameters<typeof actual.execAsync>[1],
		) => {
			if (command.includes("rclone lsf") && command.includes("dokploys3")) {
				runRclone(command);
				return { stdout: "", stderr: "" };
			}
			return actual.execAsync(command, options);
		},
	};
});

const generateKeyPair = (pq: boolean) => {
	const args = pq ? [] : ["-pq=false"];
	const output = execFileSync("/usr/local/bin/age-keygen", args, {
		encoding: "utf8",
	});
	const secretKey = output
		.split("\n")
		.map((l) => l.trim())
		.find((l) => l.startsWith("AGE-SECRET-KEY-"));
	if (!secretKey) {
		throw new Error("age-keygen did not produce a secret key");
	}
	const publicKey = execFileSync("/usr/local/bin/age-keygen", ["-y"], {
		input: `${secretKey}\n`,
		encoding: "utf8",
	}).trim();
	return { publicKey, secretKey };
};

describe.skipIf(!ageAvailable)("real age v1.4.0 backup & restore suite", () => {
	let workDir = "";
	let primary: { publicKey: string; secretKey: string };
	let backupKey: { publicKey: string; secretKey: string };
	let wrongKey: { publicKey: string; secretKey: string };
	let classicKey: { publicKey: string; secretKey: string };

	beforeAll(() => {
		workDir = mkdtempSync(path.join(os.tmpdir(), "age-real-test-"));
		state.dir = path.join(workDir, "rclone-bucket");
		mkdirSync(state.dir, { recursive: true });
		primary = generateKeyPair(true);
		backupKey = generateKeyPair(true);
		wrongKey = generateKeyPair(true);
		classicKey = generateKeyPair(false);
	});

	afterAll(() => {
		if (workDir) {
			rmSync(workDir, { recursive: true, force: true });
		}
	});

	it("validates real PQ recipients with /usr/local/bin/age and rejects classic/malformed keys", async () => {
		expect(primary.publicKey.startsWith("age1pq1")).toBe(true);
		expect(primary.secretKey.startsWith("AGE-SECRET-KEY-PQ-1")).toBe(true);
		expect(classicKey.publicKey.startsWith("age1")).toBe(true);
		expect(classicKey.publicKey.startsWith("age1pq1")).toBe(false);

		const normalized = await validateAndNormalizeAgeRecipients(
			`# Primary\n${primary.publicKey}\n${backupKey.publicKey}\n`,
		);
		expect(normalized).toBe(`${primary.publicKey}\n${backupKey.publicKey}`);

		await expect(
			validateAndNormalizeAgeRecipients(classicKey.publicKey),
		).rejects.toThrow("Only post-quantum");

		await expect(
			validateAndNormalizeAgeRecipients(`${primary.publicKey}z`),
		).rejects.toThrow(/Invalid age recipients/);
	});

	it("decrypts streaming ciphertext via AGE_KEY=$(cat) + <(printf ...) and reports age error on wrong key", async () => {
		const plainIn = path.join(workDir, "stream.txt");
		const encFile = path.join(workDir, "stream.txt.age");
		const payload = "streaming-payload-".repeat(20_000);
		writeFileSync(plainIn, payload);

		await encryptFileWithAge(plainIn, encFile, [
			primary.publicKey,
			backupKey.publicKey,
		]);

		// Decrypt with backup key via bash process substitution (/dev/fd).
		const okScript = wrapBashPipefail(`
set -e
T=$(mktemp -d)
trap 'rm -rf -- "$T" || true' EXIT
${buildAgeStreamDecryptSnippet({
	rcloneCatCommand: `cat '${encFile}'`,
	workDirVar: "T",
	outputPathExpr: '"$T/plain"',
})}
cat "$T/plain"
`);
		const okRes = await execAsync(okScript, { input: backupKey.secretKey });
		expect(okRes.stdout).toBe(payload);

		// Wrong key fails immediately and surfaces age's error message.
		const badRes = await execAsync(okScript, {
			input: wrongKey.secretKey,
		}).catch((e) => e);
		expect(badRes).toBeInstanceOf(Error);
		expect(String(badRes.stderr || badRes.message)).toContain(
			"no identity matched",
		);
	});

	it("round-trips a panel zip archive with root auth-secret and rejects wrong key before touching target", async () => {
		const srcDir = path.join(workDir, "panel-src");
		mkdirSync(path.join(srcDir, "filesystem"), { recursive: true });
		writeFileSync(path.join(srcDir, "database.sql"), "PGDMP-DATA");
		writeFileSync(path.join(srcDir, "auth-secret"), "root-secret");
		writeFileSync(path.join(srcDir, "filesystem", "dokploy.yml"), "http: {}");

		const plainZip = path.join(workDir, "webserver-backup-test.zip");
		const encZip = `${plainZip}.age`;
		execFileSync(
			"zip",
			["-r", plainZip, "database.sql", "auth-secret", "filesystem/"],
			{ cwd: srcDir },
		);

		await encryptFileWithAge(plainZip, encZip, [primary.publicKey]);

		// Wrong key fails decryption and does not create output zip.
		const badOut = path.join(workDir, "panel-bad.zip");
		await expect(
			decryptFileWithAge(encZip, badOut, wrongKey.secretKey),
		).rejects.toThrow(/no identity matched/);
		expect(existsSync(badOut)).toBe(false);

		// Valid key decrypts and passes archive member whitelist.
		const goodOut = path.join(workDir, "panel-good.zip");
		await decryptFileWithAge(encZip, goodOut, primary.secretKey);
		const members = execFileSync("unzip", ["-Z1", goodOut], {
			encoding: "utf8",
		}).split(/\r?\n/);
		expect(() => validateWebServerArchiveMembers(members)).not.toThrow();
	});

	it.skipIf(!dockerAvailable)(
		"rotates plain .sql.gz and encrypted .sql.gz.age files together with real rclone",
		async () => {
			const folder = path.join(state.dir, "pg-app");
			mkdirSync(folder, { recursive: true });
			const put = (name: string, day: number) => {
				const file = path.join(folder, name);
				writeFileSync(file, "x");
				const time = new Date(Date.UTC(2026, 11, day));
				utimesSync(file, time, time);
			};
			put("bk-a-2026-12-01T00-00-00-000Z.sql.gz", 1);
			put("bk-a-2026-12-02T00-00-00-000Z.sql.gz.age", 2);
			put("bk-a-2026-12-03T00-00-00-000Z.sql.gz", 3);
			put("bk-a-2026-12-04T00-00-00-000Z.sql.gz.age", 4);

			await keepLatestNBackups({
				appName: "bk-a",
				customName: null,
				keepLatestCount: 2,
				prefix: "/",
				destinationId: "dest",
				databaseType: "postgres",
				backupType: "database",
				postgres: { appName: "pg-app" },
			} as never);

			expect(readdirSync(folder).sort()).toEqual([
				"bk-a-2026-12-03T00-00-00-000Z.sql.gz",
				"bk-a-2026-12-04T00-00-00-000Z.sql.gz.age",
			]);
		},
		120_000,
	);

	it.skipIf(!dockerAvailable)(
		"round-trips a real Docker volume through age encryption and leaves volume intact on wrong key",
		async () => {
			const volName = `dokploy-age-test-${Date.now()}`;
			const encTar = path.join(workDir, "vol.tar.age");
			try {
				execFileSync("docker", ["volume", "create", volName]);
				execFileSync("docker", [
					"run",
					"--rm",
					"-v",
					`${volName}:/volume_data`,
					"alpine:3.21",
					"sh",
					"-c",
					"echo original-volume-content > /volume_data/hello.txt",
				]);

				// Stream tar directly into age -o .tar.age
				await execAsync(
					wrapBashPipefail(
						`docker run --rm -v '${volName}:/volume_data' alpine:3.21 sh -c 'cd /volume_data && tar cf - .' | AGE_PQC_REQUIRED=YES ${AGE_BINARY_PATH} -r '${primary.publicKey}' -o '${encTar}'`,
					),
				);
				expect(readFileSync(encTar).toString()).not.toContain(
					"original-volume-content",
				);

				// Modify live volume so we can verify wrong-key restore leaves it untouched.
				execFileSync("docker", [
					"run",
					"--rm",
					"-v",
					`${volName}:/volume_data`,
					"alpine:3.21",
					"sh",
					"-c",
					"echo live-data-before-restore > /volume_data/hello.txt",
				]);

				const restoreScript = wrapBashPipefail(`
set -e
WORK_DIR=$(mktemp -d)
trap 'rm -rf -- "$WORK_DIR" || true' EXIT
${buildAgeStreamDecryptSnippet({
	rcloneCatCommand: `cat '${encTar}'`,
	workDirVar: "WORK_DIR",
	outputPathExpr: '"$WORK_DIR/plain.tar"',
})}
tar -tf "$WORK_DIR/plain.tar" >/dev/null
docker volume rm '${volName}' --force </dev/null
docker run --rm -v '${volName}:/volume_data' -v "$WORK_DIR:/backup" alpine:3.21 tar xf /backup/plain.tar -C /volume_data </dev/null
`);

				// Wrong key fails before docker volume rm; live data stays intact.
				await expect(
					execAsync(restoreScript, { input: wrongKey.secretKey }),
				).rejects.toThrow();
				const afterWrong = execFileSync(
					"docker",
					[
						"run",
						"--rm",
						"-v",
						`${volName}:/volume_data`,
						"alpine:3.21",
						"cat",
						"/volume_data/hello.txt",
					],
					{ encoding: "utf8" },
				).trim();
				expect(afterWrong).toBe("live-data-before-restore");

				// Correct key restores original volume content.
				await execAsync(restoreScript, { input: primary.secretKey });
				const afterGood = execFileSync(
					"docker",
					[
						"run",
						"--rm",
						"-v",
						`${volName}:/volume_data`,
						"alpine:3.21",
						"cat",
						"/volume_data/hello.txt",
					],
					{ encoding: "utf8" },
				).trim();
				expect(afterGood).toBe("original-volume-content");
			} finally {
				try {
					execFileSync("docker", ["volume", "rm", "-f", volName], {
						stdio: "ignore",
					});
				} catch {}
			}
		},
		120_000,
	);

	it.skipIf(!dockerAvailable)(
		"round-trips a real Postgres database through age encryption and leaves DB intact on wrong key",
		async () => {
			const containerName = `dokploy-age-pg-${Date.now()}`;
			const encDump = path.join(workDir, "pg.sql.gz.age");
			try {
				execFileSync("docker", [
					"run",
					"-d",
					"--name",
					containerName,
					"-e",
					"POSTGRES_USER=postgres",
					"-e",
					"POSTGRES_PASSWORD=testpass",
					"-e",
					"POSTGRES_DB=appdb",
					"postgres:18.7",
				]);

				// The image's init step runs a temporary server on the Unix socket
				// only and then shuts it down, so a socket check can pass just
				// before that shutdown. Only the final server listens on TCP.
				let ready = false;
				for (let attempt = 0; attempt < 60 && !ready; attempt += 1) {
					try {
						execFileSync(
							"docker",
							[
								"exec",
								containerName,
								"pg_isready",
								"-h",
								"127.0.0.1",
								"-U",
								"postgres",
								"-d",
								"appdb",
							],
							{ stdio: "ignore" },
						);
						ready = true;
					} catch {
						await new Promise((r) => setTimeout(r, 1000));
					}
				}
				expect(ready).toBe(true);

				execFileSync("docker", [
					"exec",
					containerName,
					"psql",
					"-U",
					"postgres",
					"-d",
					"appdb",
					"-c",
					"CREATE TABLE items (name text); INSERT INTO items VALUES ('from-backup');",
				]);

				// Streaming dump -> gzip -> age -> file
				await execAsync(
					wrapBashPipefail(
						`docker exec -i '${containerName}' bash -c 'set -o pipefail; pg_dump -Fc --no-acl --no-owner -h localhost -U postgres --no-password appdb | gzip' | AGE_PQC_REQUIRED=YES ${AGE_BINARY_PATH} -r '${primary.publicKey}' > '${encDump}'`,
					),
				);

				// Mutate DB after backup to prove wrong key doesn't touch it.
				execFileSync("docker", [
					"exec",
					containerName,
					"psql",
					"-U",
					"postgres",
					"-d",
					"appdb",
					"-c",
					"DELETE FROM items; INSERT INTO items VALUES ('live-mutated');",
				]);

				const restorePg = wrapBashPipefail(`
set -e
T=$(mktemp -d)
trap 'rm -rf -- "$T" || true' EXIT
${buildAgeStreamDecryptSnippet({
	rcloneCatCommand: `cat '${encDump}'`,
	workDirVar: "T",
	outputPathExpr: '"$T/plain.sql.gz"',
})}
gzip -t "$T/plain.sql.gz"
gunzip -c "$T/plain.sql.gz" | docker exec -i '${containerName}' pg_restore -U postgres -d appdb -O --clean --if-exists
`);

				await expect(
					execAsync(restorePg, { input: wrongKey.secretKey }),
				).rejects.toThrow();

				const afterWrong = execFileSync(
					"docker",
					[
						"exec",
						containerName,
						"psql",
						"-U",
						"postgres",
						"-d",
						"appdb",
						"-tAc",
						"SELECT name FROM items;",
					],
					{ encoding: "utf8" },
				).trim();
				expect(afterWrong).toBe("live-mutated");

				await execAsync(restorePg, { input: primary.secretKey });

				const afterGood = execFileSync(
					"docker",
					[
						"exec",
						containerName,
						"psql",
						"-U",
						"postgres",
						"-d",
						"appdb",
						"-tAc",
						"SELECT name FROM items;",
					],
					{ encoding: "utf8" },
				).trim();
				expect(afterGood).toBe("from-backup");
			} finally {
				try {
					execFileSync("docker", ["rm", "-f", containerName], {
						stdio: "ignore",
					});
				} catch {}
			}
		},
		180_000,
	);
});
