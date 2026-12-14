import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { buildScheduleScriptCommand } from "@dokploy/server/services/schedule";
import {
	createDefaultMiddlewares,
	createDefaultServerTraefikConfig,
} from "@dokploy/server/setup/traefik-setup";
import { getCreateEnvFileCommand } from "@dokploy/server/utils/builders/compose";
import { createEnvFileCommand } from "@dokploy/server/utils/builders/utils";
import {
	buildSecretFileWriteCommand,
	buildSecretFileWriteFromStdinCommand,
	writeSecretFileSync,
} from "@dokploy/server/utils/filesystem/secret-file";
import { buildPrivateKeyWriteCommand } from "@dokploy/server/utils/providers/commands";
import { getCreateComposeFileCommand } from "@dokploy/server/utils/providers/raw";
import {
	writeConfig,
	writeTraefikConfig,
	writeTraefikConfigInPath,
} from "@dokploy/server/utils/traefik/application";
import { writeMiddleware } from "@dokploy/server/utils/traefik/middleware";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const modeOf = (filePath: string) => fs.statSync(filePath).mode & 0o777;

const runSh = (command: string, input?: string) =>
	execFileSync("sh", ["-c", command], {
		encoding: "utf8",
		...(input !== undefined && { input }),
	});

describe("secret file mode helpers", () => {
	let tempDir: string;

	beforeEach(() => {
		tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "dokploy-secret-modes-"));
	});

	afterEach(() => {
		vi.restoreAllMocks();
		fs.rmSync(tempDir, { recursive: true, force: true });
	});

	describe("buildSecretFileWriteCommand", () => {
		it("generates an isolated umask 077 + mktemp + mv -f command without post-write chmod", () => {
			const target = path.join(tempDir, ".env");
			const command = buildSecretFileWriteCommand(target, "TOKEN=secret");

			expect(command).toContain("(umask 077 && ");
			expect(command).toContain("mktemp");
			expect(command).toContain("base64 -d >");
			expect(command).toContain('mv -f -- "$tmp"');
			expect(command).not.toContain("chmod");
		});

		it("creates a new file with 0600, exact content, and no leftover temp files", () => {
			const target = path.join(tempDir, ".env");
			const content = "SECRET=pa$$word\nMULTILINE='a b'\nUNICODE=тест\n";

			runSh(buildSecretFileWriteCommand(target, content));

			expect(modeOf(target)).toBe(0o600);
			expect(fs.readFileSync(target, "utf8")).toBe(content);
			expect(fs.readdirSync(tempDir)).toEqual([".env"]);
		});

		it("tightens an existing 0644 file to 0600 with no leftover temp files", () => {
			const target = path.join(tempDir, ".env");
			fs.writeFileSync(target, "OLD=1", { mode: 0o644 });
			fs.chmodSync(target, 0o644);
			expect(modeOf(target)).toBe(0o644);

			runSh(buildSecretFileWriteCommand(target, "NEW=secret"));

			expect(modeOf(target)).toBe(0o600);
			expect(fs.readFileSync(target, "utf8")).toBe("NEW=secret");
			expect(fs.readdirSync(tempDir)).toEqual([".env"]);
		});

		it("handles empty content cleanly", () => {
			const target = path.join(tempDir, ".env");
			fs.writeFileSync(target, "OLD=1", { mode: 0o644 });
			fs.chmodSync(target, 0o644);

			runSh(buildSecretFileWriteCommand(target, ""));

			expect(modeOf(target)).toBe(0o600);
			expect(fs.readFileSync(target, "utf8")).toBe("");
			expect(fs.readdirSync(tempDir)).toEqual([".env"]);
		});

		it("handles directories with spaces and shell metacharacters", () => {
			const nested = path.join(tempDir, "app dir $HOME");
			fs.mkdirSync(nested, { recursive: true });
			const target = path.join(nested, ".env");
			fs.writeFileSync(target, "OLD=1", { mode: 0o644 });
			fs.chmodSync(target, 0o644);

			runSh(buildSecretFileWriteCommand(target, "KEY=val"));

			expect(modeOf(target)).toBe(0o600);
			expect(fs.readFileSync(target, "utf8")).toBe("KEY=val");
			expect(fs.readdirSync(nested)).toEqual([".env"]);
		});

		it("tightens an existing 0755 executable script to 0700 when executable is set", () => {
			const target = path.join(tempDir, "script.sh");
			fs.writeFileSync(target, "#!/bin/sh\necho old\n", { mode: 0o755 });
			fs.chmodSync(target, 0o755);

			const command = buildSecretFileWriteCommand(
				target,
				"#!/bin/sh\necho secret\n",
				{ executable: true },
			);
			expect(command).toContain('chmod 700 "$tmp"');
			runSh(command);

			expect(modeOf(target)).toBe(0o700);
			expect(fs.readFileSync(target, "utf8")).toBe("#!/bin/sh\necho secret\n");
			expect(fs.readdirSync(tempDir)).toEqual(["script.sh"]);
		});

		it("cleans up temp files and fails when replacing the target fails", () => {
			const blockingDir = path.join(tempDir, ".env");
			fs.mkdirSync(blockingDir);
			fs.writeFileSync(path.join(blockingDir, "keep"), "x");

			expect(() =>
				runSh(buildSecretFileWriteCommand(blockingDir, "KEY=val")),
			).toThrow();
			expect(fs.readdirSync(tempDir)).toEqual([".env"]);
			expect(fs.readdirSync(blockingDir)).toEqual(["keep"]);
		});

		it("does not leak umask 077 to the surrounding shell", () => {
			const target = path.join(tempDir, ".env");
			const output = runSh(
				`umask 022; ${buildSecretFileWriteCommand(target, "A=1")}; umask`,
			).trim();

			expect(output).toBe("0022");
			expect(modeOf(target)).toBe(0o600);
		});
	});

	describe("buildSecretFileWriteFromStdinCommand", () => {
		it("tightens an existing 0644 file to 0600 from stdin with no temp files left", () => {
			const target = path.join(tempDir, "acme.json");
			fs.writeFileSync(target, "{}", { mode: 0o644 });
			fs.chmodSync(target, 0o644);

			const command = buildSecretFileWriteFromStdinCommand(target);
			expect(command).toContain("(umask 077 && ");
			expect(command).toContain('cat > "$tmp"');
			expect(command).not.toContain("chmod");

			runSh(command, '{"letsencrypt":{"Certificates":[]}}');

			expect(modeOf(target)).toBe(0o600);
			expect(fs.readFileSync(target, "utf8")).toBe(
				'{"letsencrypt":{"Certificates":[]}}',
			);
			expect(fs.readdirSync(tempDir)).toEqual(["acme.json"]);
		});

		it("cleans up temp files on failure", () => {
			const blockingDir = path.join(tempDir, "acme.json");
			fs.mkdirSync(blockingDir);
			fs.writeFileSync(path.join(blockingDir, "keep"), "x");

			expect(() =>
				runSh(buildSecretFileWriteFromStdinCommand(blockingDir), "{}"),
			).toThrow();
			expect(fs.readdirSync(tempDir)).toEqual(["acme.json"]);
			expect(fs.readdirSync(blockingDir)).toEqual(["keep"]);
		});
	});

	describe("writeSecretFileSync", () => {
		it("creates a new file with 0600 and no leftover temp files", () => {
			const target = path.join(tempDir, "privkey.key");

			writeSecretFileSync(target, "SECRET-KEY-DATA");

			expect(modeOf(target)).toBe(0o600);
			expect(fs.readFileSync(target, "utf8")).toBe("SECRET-KEY-DATA");
			expect(fs.readdirSync(tempDir)).toEqual(["privkey.key"]);
		});

		it("tightens an existing 0644 file to 0600 and leaves no temp files", () => {
			const target = path.join(tempDir, "middlewares.yml");
			fs.writeFileSync(target, "old: true\n", { mode: 0o644 });
			fs.chmodSync(target, 0o644);
			expect(modeOf(target)).toBe(0o644);

			writeSecretFileSync(target, "http:\n  middlewares: {}\n");

			expect(modeOf(target)).toBe(0o600);
			expect(fs.readFileSync(target, "utf8")).toBe(
				"http:\n  middlewares: {}\n",
			);
			expect(fs.readdirSync(tempDir)).toEqual(["middlewares.yml"]);
		});

		it("removes the temp file if rename fails", () => {
			const blockingDir = path.join(tempDir, "privkey.key");
			fs.mkdirSync(blockingDir);
			fs.writeFileSync(path.join(blockingDir, "keep"), "x");

			expect(() => writeSecretFileSync(blockingDir, "KEY")).toThrow();
			expect(fs.readdirSync(tempDir)).toEqual(["privkey.key"]);
		});
	});

	describe("service and builder callers", () => {
		it("createEnvFileCommand tightens an existing 0644 application .env to 0600", () => {
			const codeDir = path.join(tempDir, "code");
			fs.mkdirSync(codeDir, { recursive: true });
			const envPath = path.join(codeDir, ".env");
			fs.writeFileSync(envPath, "OLD=1", { mode: 0o644 });
			fs.chmodSync(envPath, 0o644);

			const command = createEnvFileCommand(
				path.join(codeDir, "Dockerfile"),
				"API_KEY=secret-value",
				"",
				"",
			);
			runSh(command);

			expect(modeOf(envPath)).toBe(0o600);
			expect(fs.readFileSync(envPath, "utf8")).toBe("API_KEY=secret-value");
			expect(fs.readdirSync(codeDir)).toEqual([".env"]);
		});

		it("getCreateEnvFileCommand tightens an existing 0644 compose .env to 0600", () => {
			vi.spyOn(process, "cwd").mockReturnValue(tempDir);
			const appName = "demo-compose";
			const codeDir = path.join(tempDir, ".docker", "compose", appName, "code");
			fs.mkdirSync(codeDir, { recursive: true });
			const envPath = path.join(codeDir, ".env");
			fs.writeFileSync(envPath, "OLD=1", { mode: 0o644 });
			fs.chmodSync(envPath, 0o644);

			const command = getCreateEnvFileCommand({
				appName,
				composePath: "docker-compose.yml",
				composeType: "docker-compose",
				env: "DB_PASSWORD=top-secret",
				randomize: false,
				suffix: "",
				serverId: null,
				environment: { project: { env: "" }, env: "" },
			} as Parameters<typeof getCreateEnvFileCommand>[0]);
			runSh(command);

			expect(modeOf(envPath)).toBe(0o600);
			expect(fs.readFileSync(envPath, "utf8")).toContain(
				'DB_PASSWORD="top-secret"',
			);
			expect(fs.readdirSync(codeDir)).toEqual([".env"]);
		});

		it("getCreateEnvFileCommand tightens an existing 0644 stack .env to 0600", () => {
			vi.spyOn(process, "cwd").mockReturnValue(tempDir);
			const appName = "demo-stack";
			const codeDir = path.join(tempDir, ".docker", "compose", appName, "code");
			fs.mkdirSync(codeDir, { recursive: true });
			const envPath = path.join(codeDir, ".env");
			fs.writeFileSync(envPath, "OLD=1", { mode: 0o644 });
			fs.chmodSync(envPath, 0o644);

			const command = getCreateEnvFileCommand({
				appName,
				composePath: "docker-compose.yml",
				composeType: "stack",
				env: "DB_PASSWORD=top-secret",
				randomize: false,
				suffix: "",
				serverId: null,
				environment: { project: { env: "" }, env: "" },
			} as Parameters<typeof getCreateEnvFileCommand>[0]);
			runSh(command);

			expect(modeOf(envPath)).toBe(0o600);
			expect(fs.readFileSync(envPath, "utf8")).toContain(
				"DB_PASSWORD=top-secret",
			);
			expect(fs.readdirSync(codeDir)).toEqual([".env"]);
		});

		it("buildPrivateKeyWriteCommand tightens an existing 0644 SSH key to 0600", () => {
			const keyPath = path.join(tempDir, "git-ssh-key");
			fs.writeFileSync(keyPath, "old", { mode: 0o644 });
			fs.chmodSync(keyPath, 0o644);

			const keyMaterial =
				"-----BEGIN OPENSSH PRIVATE KEY-----\ntest\n-----END OPENSSH PRIVATE KEY-----\n";
			runSh(buildPrivateKeyWriteCommand(keyMaterial, keyPath));

			expect(modeOf(keyPath)).toBe(0o600);
			expect(fs.readFileSync(keyPath, "utf8")).toBe(keyMaterial);
			expect(fs.readdirSync(tempDir)).toEqual(["git-ssh-key"]);
		});

		it("getCreateComposeFileCommand writes raw docker-compose.yml with 0600", () => {
			vi.spyOn(process, "cwd").mockReturnValue(tempDir);
			const appName = "raw-compose";
			const codeDir = path.join(tempDir, ".docker", "compose", appName, "code");
			const composeFile =
				"services:\n  app:\n    image: alpine\n    environment:\n      - SECRET=abc\n";

			const command = getCreateComposeFileCommand({
				appName,
				composeFile,
				serverId: null,
			} as Parameters<typeof getCreateComposeFileCommand>[0]);
			runSh(command);

			const composePath = path.join(codeDir, "docker-compose.yml");
			expect(modeOf(composePath)).toBe(0o600);
			expect(fs.readFileSync(composePath, "utf8")).toBe(composeFile);
			expect(fs.readdirSync(codeDir)).toEqual(["docker-compose.yml"]);
		});

		it("buildScheduleScriptCommand tightens an existing 0755 script to 0700", () => {
			const scheduleDir = path.join(tempDir, "sched-app");
			fs.mkdirSync(scheduleDir, { recursive: true });
			const scriptPath = path.join(scheduleDir, "script.sh");
			fs.writeFileSync(scriptPath, "old", { mode: 0o755 });
			fs.chmodSync(scriptPath, 0o755);

			const command = buildScheduleScriptCommand(tempDir, {
				appName: "sched-app",
				scheduleId: "sched-1",
				script: "echo running",
			});
			runSh(command);

			expect(modeOf(scriptPath)).toBe(0o700);
			expect(fs.readFileSync(scriptPath, "utf8")).toContain("echo running");
			expect(fs.readdirSync(scheduleDir)).toEqual(["script.sh"]);
		});

		it("Traefik local writers tighten existing 0644 dynamic files to 0600 and preserve traefik.yml inode", async () => {
			vi.spyOn(process, "cwd").mockReturnValue(tempDir);
			const mainDir = path.join(tempDir, ".docker", "traefik");
			const dynamicDir = path.join(mainDir, "dynamic");
			fs.mkdirSync(dynamicDir, { recursive: true });

			const middlewaresPath = path.join(dynamicDir, "middlewares.yml");
			fs.writeFileSync(middlewaresPath, "old: true\n", { mode: 0o644 });
			fs.chmodSync(middlewaresPath, 0o644);
			writeMiddleware({
				http: {
					middlewares: {
						"auth-app": {
							basicAuth: { users: ["admin:$2b$10$hash"] },
						},
					},
				},
			});
			expect(modeOf(middlewaresPath)).toBe(0o600);
			expect(fs.readFileSync(middlewaresPath, "utf8")).toContain(
				"admin:$2b$10$hash",
			);

			const appConfigPath = path.join(dynamicDir, "my-app.yml");
			fs.writeFileSync(appConfigPath, "old: true\n", { mode: 0o644 });
			fs.chmodSync(appConfigPath, 0o644);
			writeTraefikConfig({ http: { routers: {} } }, "my-app");
			expect(modeOf(appConfigPath)).toBe(0o600);

			fs.chmodSync(appConfigPath, 0o644);
			writeConfig("my-app", "http:\n  routers: {}\n");
			expect(modeOf(appConfigPath)).toBe(0o600);

			fs.chmodSync(appConfigPath, 0o644);
			await writeTraefikConfigInPath(appConfigPath, "http:\n  services: {}\n");
			expect(modeOf(appConfigPath)).toBe(0o600);

			const staticConfigPath = path.join(mainDir, "traefik.yml");
			fs.writeFileSync(staticConfigPath, "api:\n  insecure: true\n", {
				mode: 0o644,
			});
			const originalInode = fs.statSync(staticConfigPath).ino;
			await writeTraefikConfigInPath(
				staticConfigPath,
				"api:\n  insecure: false\n",
			);
			expect(fs.statSync(staticConfigPath).ino).toBe(originalInode);
			expect(fs.readFileSync(staticConfigPath, "utf8")).toBe(
				"api:\n  insecure: false\n",
			);

			expect(fs.readdirSync(dynamicDir).sort()).toEqual([
				"middlewares.yml",
				"my-app.yml",
			]);
		});

		it("createDefaultServerTraefikConfig and createDefaultMiddlewares enforce 0600 on dokploy.yml and middlewares.yml", () => {
			vi.spyOn(process, "cwd").mockReturnValue(tempDir);
			const dynamicDir = path.join(tempDir, ".docker", "traefik", "dynamic");

			createDefaultServerTraefikConfig();
			const dokployPath = path.join(dynamicDir, "dokploy.yml");
			expect(modeOf(dokployPath)).toBe(0o600);

			createDefaultMiddlewares();
			const middlewaresPath = path.join(dynamicDir, "middlewares.yml");
			expect(modeOf(middlewaresPath)).toBe(0o600);

			fs.chmodSync(middlewaresPath, 0o644);
			expect(modeOf(middlewaresPath)).toBe(0o644);
			createDefaultMiddlewares();
			expect(modeOf(middlewaresPath)).toBe(0o600);
		});
	});
});
