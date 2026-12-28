import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import {
	assertDecrypted,
	encryptValue,
	isEncrypted,
} from "@dokploy/server/lib/encryption";
import { TRPCError } from "@trpc/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const UNREADABLE_CIPHERTEXT = "enc:v1:dW5yZWFkYWJsZS1jaXBoZXJ0ZXh0LXRlc3Q=";

const mocks = vi.hoisted(() => ({
	createDockerSshAgent: vi.fn(),
	createTransport: vi.fn(),
	dbSelectRows: new Map<unknown, Record<string, unknown>[]>(),
	findNotifications: vi.fn(),
	findServerById: vi.fn(),
	findSSHKeyById: vi.fn(),
	findSshKeyRow: vi.fn(),
	providerEgressFetch: vi.fn(),
	resendSend: vi.fn(),
	sendMail: vi.fn(),
	sshConnect: vi.fn(),
	undiciFetch: vi.fn(),
	updateSSHKeyById: vi.fn(),
}));

vi.mock("ssh2", async (importOriginal) => {
	const { EventEmitter } = await import("node:events");
	const actual = await importOriginal<typeof import("ssh2")>();
	class Client extends EventEmitter {
		end = vi.fn();
		destroy = vi.fn();
		exec = vi.fn();
		sftp = vi.fn();
		connect(config: unknown) {
			mocks.sshConnect(config);
			// Reject asynchronously so tests against unguarded code fail promptly instead of hanging.
			queueMicrotask(() => {
				this.emit("error", new Error("mock ssh connect attempted"));
			});
			return this;
		}
	}
	return {
		...actual,
		Client,
	};
});

vi.mock("@dokploy/server/services/server", () => ({
	findServerById: mocks.findServerById,
}));

vi.mock("@dokploy/server/utils/servers/destination", () => ({
	assertServerDestinationAllowed: vi.fn(async () => undefined),
	resolveServerDestinationHost: vi.fn(async () => "203.0.113.10"),
}));

vi.mock("@dokploy/server/utils/servers/docker-ssh-agent", () => ({
	createDockerSshAgent: mocks.createDockerSshAgent,
}));

vi.mock("@dokploy/server/services/ssh-key", () => ({
	findSSHKeyById: mocks.findSSHKeyById,
	updateSSHKeyById: mocks.updateSSHKeyById,
}));

vi.mock("@dokploy/server/db", () => ({
	db: {
		query: {
			notifications: { findMany: mocks.findNotifications },
			sshKeys: { findFirst: mocks.findSshKeyRow },
		},
		select: () => ({
			from: async (table: unknown) => mocks.dbSelectRows.get(table) ?? [],
		}),
	},
}));

vi.mock("nodemailer", () => ({
	default: {
		createTransport: mocks.createTransport,
	},
}));

vi.mock("resend", () => ({
	Resend: vi.fn(function (this: Record<string, unknown>) {
		this.emails = { send: mocks.resendSend };
	}),
}));

vi.mock("@dokploy/server/services/logs-and-metrics/provider-fetch", () => ({
	providerEgressFetch: mocks.providerEgressFetch,
}));

vi.mock("@dokploy/server/utils/undici", () => ({
	Agent: vi.fn(function (this: Record<string, unknown>) {
		this.close = vi.fn(async () => undefined);
	}),
	fetch: mocks.undiciFetch,
}));

vi.mock("@dokploy/server/utils/notifications/security", async (original) => {
	const actual =
		await original<
			typeof import("@dokploy/server/utils/notifications/security")
		>();
	return {
		...actual,
		assertNotificationBaseUrlAllowed: vi.fn(async (url: string) =>
			url.replace(/\/$/, ""),
		),
		resolveNotificationSmtpTarget: vi.fn(async (host: string) => ({
			host,
			servername: host,
		})),
	};
});

vi.mock("@dokploy/server/services/permission", () => ({
	checkPermission: vi.fn(),
	findMemberByUserId: vi.fn(),
}));

vi.mock("@/server/api/utils/audit", () => ({
	audit: vi.fn(),
}));

vi.mock("@/server/utils/docker-cleanup", () => ({
	applyDockerCleanupSchedule: vi.fn(),
}));

vi.mock("@/server/utils/first-server", () => ({
	prepareFirstServer: vi.fn(),
}));

const schema = await import("@dokploy/server/db/schema");
const { getKnownSecretMatcher, resetKnownSecretMatcherCache } = await import(
	"@dokploy/server/services/known-secrets"
);
const { toRuntimeConfig } = await import(
	"@dokploy/server/services/logs-and-metrics/service"
);
const { decryptPayload } = await import(
	"@dokploy/server/services/project-export-import/crypto"
);
const { exportProject } = await import(
	"@dokploy/server/services/project-export-import/export"
);
const { createConnectToken, verifyConnectToken } = await import(
	"@dokploy/server/services/server-connect"
);
const { getDokployKeyFingerprint } = await import(
	"@dokploy/server/services/server-security"
);
const { serverAudit } = await import("@dokploy/server/setup/server-audit");
const { serverValidate } = await import(
	"@dokploy/server/setup/server-validate"
);
const { runSshCommand } = await import("@dokploy/server/setup/ssh-command");
const { buildVectorConfigYaml } = await import(
	"@dokploy/server/setup/vector-setup"
);
const { createLibsqlGrpcCa, issueLibsqlGrpcCertificate } = await import(
	"@dokploy/server/utils/databases/libsql-grpc-tls"
);
const {
	buildRcloneS3Command,
	buildRcloneS3DeleteXargsCommand,
	getS3CredentialArgs,
	getS3Credentials,
} = await import("@dokploy/server/utils/backups/utils");
const { runDestinationConnectionTest } = await import(
	"@dokploy/server/utils/destination/connection-test"
);
const { prepareEnvironmentVariables } = await import(
	"@dokploy/server/utils/docker/utils"
);
const { sendBuildErrorNotifications } = await import(
	"@dokploy/server/utils/notifications/build-error"
);
const {
	sendCustomNotification,
	sendDiscordNotification,
	sendEmailNotification,
	sendGotifyNotification,
	sendLarkNotification,
	sendMattermostNotification,
	sendNtfyNotification,
	sendPushoverNotification,
	sendResendNotification,
	sendSlackNotification,
	sendTeamsNotification,
	sendTelegramNotification,
} = await import("@dokploy/server/utils/notifications/utils");
const { execAsyncRemote, writeFileRemote } = await import(
	"@dokploy/server/utils/process/execAsync"
);
const { openProcessStream } = await import(
	"@dokploy/server/utils/process/remoteStream"
);
const { cloneGitRepository } = await import(
	"@dokploy/server/utils/providers/git"
);
const { buildSandboxContainerOptions, parseSandboxEnvVars } = await import(
	"@dokploy/server/utils/sandbox/container"
);
const { runSandboxExecRemote } = await import(
	"@dokploy/server/utils/sandbox/remote-exec"
);
const { getRemoteDocker } = await import(
	"@dokploy/server/utils/servers/remote-docker"
);
const { redactNotificationSecrets } = await import(
	"@dokploy/server/utils/notifications/security"
);
const { redactSecretFields } = await import(
	"@dokploy/server/utils/security/redaction"
);
const { resolveConnectToken } = await import(
	"../../server/utils/connect-server"
);

const expectPreconditionFailed = (error: unknown) => {
	expect(error).toBeInstanceOf(TRPCError);
	expect((error as TRPCError).code).toBe("PRECONDITION_FAILED");
	expect((error as TRPCError).message).toContain("could not be decrypted");
	expect((error as TRPCError).message).not.toContain(UNREADABLE_CIPHERTEXT);
};

const expectRejectsPreconditionFailed = async (promise: Promise<unknown>) => {
	const error = await promise.then(
		() => null,
		(reason: unknown) => reason,
	);
	expectPreconditionFailed(error);
};

const expectThrowsPreconditionFailed = (fn: () => unknown) => {
	let caught: unknown = null;
	try {
		fn();
	} catch (error) {
		caught = error;
	}
	expectPreconditionFailed(caught);
};

const serverWithUnreadableKey = {
	serverId: "server-1",
	ipAddress: "203.0.113.10",
	port: 22,
	username: "root",
	sshKeyId: "ssh-1",
	sshKey: {
		sshKeyId: "ssh-1",
		privateKey: UNREADABLE_CIPHERTEXT,
		publicKey: "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAITestKey test@example",
	},
};

beforeEach(() => {
	vi.clearAllMocks();
	mocks.dbSelectRows.clear();
	resetKnownSecretMatcherCache();
	mocks.findServerById.mockResolvedValue(serverWithUnreadableKey);
	mocks.findSSHKeyById.mockResolvedValue(serverWithUnreadableKey.sshKey);
	mocks.findSshKeyRow.mockResolvedValue(serverWithUnreadableKey.sshKey);
	mocks.createTransport.mockReturnValue({ sendMail: mocks.sendMail });
	mocks.sendMail.mockResolvedValue(undefined);
	mocks.resendSend.mockResolvedValue({ data: { id: "msg-1" }, error: null });
	mocks.providerEgressFetch.mockResolvedValue(
		new Response("ok", { status: 200 }),
	);
	mocks.undiciFetch.mockResolvedValue(new Response("ok", { status: 200 }));
});

afterEach(() => {
	vi.unstubAllGlobals();
	vi.restoreAllMocks();
});

describe("SSH privateKey source guard", () => {
	const repoRoot = path.resolve(__dirname, "../../../..");
	const scanRoots = [
		path.join(repoRoot, "packages/server/src"),
		path.join(repoRoot, "apps/dokploy/server"),
	];

	const collectTsFiles = (dir: string): string[] => {
		const results: string[] = [];
		for (const entry of readdirSync(dir, { withFileTypes: true })) {
			const full = path.join(dir, entry.name);
			if (entry.isDirectory()) {
				results.push(...collectTsFiles(full));
			} else if (
				entry.name.endsWith(".ts") &&
				!entry.name.endsWith(".test.ts")
			) {
				results.push(full);
			}
		}
		return results;
	};

	it("guards every sshKey privateKey read with assertDecrypted", () => {
		const unguarded: string[] = [];
		let checkedReads = 0;

		for (const root of scanRoots) {
			for (const file of collectTsFiles(root)) {
				const source = readFileSync(file, "utf8");
				const pattern = /(?:^|[^\w$])((?:server\.)?sshKey\??\.privateKey)\b/gm;
				for (const match of source.matchAll(pattern)) {
					checkedReads += 1;
					const expr = match[1]!;
					const index = (match.index ?? 0) + match[0].indexOf(expr);
					const prefix = source.slice(Math.max(0, index - 64), index);
					if (!/assertDecrypted\(\s*$/.test(prefix)) {
						const line = source.slice(0, index).split("\n").length;
						unguarded.push(
							`${path.relative(repoRoot, file)}:${line} (${expr})`,
						);
					}
				}
			}
		}

		expect(checkedReads).toBeGreaterThanOrEqual(16);
		expect(unguarded).toEqual([]);
	});
});

describe("assertDecrypted guards on SSH paths", () => {
	it("rejects undecryptable SSH keys in runSshCommand before connecting", async () => {
		await expectRejectsPreconditionFailed(runSshCommand("server-1", "echo hi"));
		expect(mocks.sshConnect).not.toHaveBeenCalled();
	});

	it("rejects undecryptable SSH keys in execAsyncRemote and writeFileRemote", async () => {
		await expectRejectsPreconditionFailed(
			execAsyncRemote("server-1", "echo hi"),
		);
		await expectRejectsPreconditionFailed(
			writeFileRemote("server-1", "/tmp/test", "content"),
		);
		expect(mocks.sshConnect).not.toHaveBeenCalled();
	});

	it("rejects undecryptable SSH keys in openProcessStream", async () => {
		await expectRejectsPreconditionFailed(
			openProcessStream("server-1", "echo hi"),
		);
		expect(mocks.sshConnect).not.toHaveBeenCalled();
	});

	it("rejects undecryptable SSH keys in getRemoteDocker", async () => {
		await expectRejectsPreconditionFailed(getRemoteDocker("server-1"));
		expect(mocks.createDockerSshAgent).not.toHaveBeenCalled();
	});

	it("rejects undecryptable SSH keys in serverAudit and serverValidate", async () => {
		await expectRejectsPreconditionFailed(serverAudit("server-1"));
		await expectRejectsPreconditionFailed(serverValidate("server-1"));
		expect(mocks.sshConnect).not.toHaveBeenCalled();
	});

	it("rejects undecryptable SSH keys in runSandboxExecRemote", async () => {
		await expectRejectsPreconditionFailed(
			runSandboxExecRemote("server-1", "container-1", {
				cmd: "echo hi",
				timeoutMs: 5_000,
			}),
		);
		expect(mocks.sshConnect).not.toHaveBeenCalled();
	});

	it("rejects undecryptable SSH keys in cloneGitRepository before updating key", async () => {
		await expectRejectsPreconditionFailed(
			cloneGitRepository({
				appName: "demo-app",
				customGitUrl: "git@example.com:org/repo.git",
				customGitBranch: "main",
				customGitSSHKeyId: "ssh-1",
				serverId: null,
			}),
		);
		expect(mocks.updateSSHKeyById).not.toHaveBeenCalled();
	});

	it("rejects undecryptable SSH keys in getDokployKeyFingerprint", () => {
		expectThrowsPreconditionFailed(() =>
			getDokployKeyFingerprint(serverWithUnreadableKey.sshKey),
		);
	});

	it("rejects undecryptable SSH keys in connect tokens and resolveConnectToken", async () => {
		const payload = {
			sshKeyId: "ssh-1",
			userId: "user-1",
			expiresAt: Math.floor(Date.now() / 1000) + 3600,
			serverType: "deploy" as const,
			enableDockerCleanup: false,
		};
		const validToken = createConnectToken(payload, "plain-ssh-private-key");

		expectThrowsPreconditionFailed(() =>
			createConnectToken(payload, UNREADABLE_CIPHERTEXT),
		);
		expectThrowsPreconditionFailed(() =>
			verifyConnectToken(validToken, UNREADABLE_CIPHERTEXT),
		);
		await expectRejectsPreconditionFailed(resolveConnectToken(validToken));
	});
});

describe("assertDecrypted guards on notification senders", () => {
	it("rejects unreadable secrets in all 12 senders before touching SMTP or HTTP", async () => {
		const fetchMock = vi.fn(async () => new Response("ok", { status: 200 }));
		vi.stubGlobal("fetch", fetchMock);

		await expectRejectsPreconditionFailed(
			sendEmailNotification(
				{
					smtpServer: "smtp.example.test",
					smtpPort: 587,
					username: "alerts@example.test",
					password: UNREADABLE_CIPHERTEXT,
					fromAddress: "alerts@example.test",
					toAddresses: ["ops@example.test"],
				},
				"subject",
				"<p>body</p>",
			),
		);
		await expectRejectsPreconditionFailed(
			sendResendNotification(
				{
					apiKey: UNREADABLE_CIPHERTEXT,
					fromAddress: "alerts@example.test",
					toAddresses: ["ops@example.test"],
				},
				"subject",
				"<p>body</p>",
			),
		);
		await expectRejectsPreconditionFailed(
			sendDiscordNotification(
				{ webhookUrl: UNREADABLE_CIPHERTEXT, decoration: false },
				{ title: "test" },
			),
		);
		await expectRejectsPreconditionFailed(
			sendTelegramNotification(
				{
					botToken: UNREADABLE_CIPHERTEXT,
					chatId: "42",
					messageThreadId: "",
				},
				"hello",
			),
		);
		await expectRejectsPreconditionFailed(
			sendSlackNotification(
				{ webhookUrl: UNREADABLE_CIPHERTEXT, channel: "#ops" },
				{ text: "hello" },
			),
		);
		await expectRejectsPreconditionFailed(
			sendGotifyNotification(
				{
					serverUrl: "https://gotify.example.test",
					appToken: UNREADABLE_CIPHERTEXT,
					priority: 5,
					decoration: false,
				},
				"title",
				"body",
			),
		);
		await expectRejectsPreconditionFailed(
			sendNtfyNotification(
				{
					serverUrl: "https://ntfy.example.test",
					topic: "alerts",
					accessToken: UNREADABLE_CIPHERTEXT,
					priority: 3,
				},
				"title",
				"",
				"",
				"body",
			),
		);
		await expectRejectsPreconditionFailed(
			sendMattermostNotification(
				{ webhookUrl: UNREADABLE_CIPHERTEXT, channel: "ops" },
				{ text: "hello" },
			),
		);
		await expectRejectsPreconditionFailed(
			sendCustomNotification(
				{ endpoint: UNREADABLE_CIPHERTEXT, headers: {} },
				{ event: "test" },
			),
		);
		await expectRejectsPreconditionFailed(
			sendLarkNotification(
				{ webhookUrl: UNREADABLE_CIPHERTEXT },
				{ msg_type: "text" },
			),
		);
		await expectRejectsPreconditionFailed(
			sendTeamsNotification(
				{ webhookUrl: UNREADABLE_CIPHERTEXT },
				{ title: "hello" },
			),
		);
		await expectRejectsPreconditionFailed(
			sendPushoverNotification(
				{
					userKey: "valid-user-key",
					apiToken: UNREADABLE_CIPHERTEXT,
					priority: 0,
				},
				"title",
				"body",
			),
		);
		await expectRejectsPreconditionFailed(
			sendPushoverNotification(
				{
					userKey: UNREADABLE_CIPHERTEXT,
					apiToken: "valid-api-token",
					priority: 0,
				},
				"title",
				"body",
			),
		);

		expect(mocks.createTransport).not.toHaveBeenCalled();
		expect(mocks.sendMail).not.toHaveBeenCalled();
		expect(mocks.resendSend).not.toHaveBeenCalled();
		expect(mocks.providerEgressFetch).not.toHaveBeenCalled();
		expect(mocks.undiciFetch).not.toHaveBeenCalled();
		expect(fetchMock).not.toHaveBeenCalled();
	});

	it("keeps delivering other channels when one notification channel has an unreadable secret", async () => {
		vi.spyOn(console, "log").mockImplementation(() => {});
		mocks.findNotifications.mockResolvedValue([
			{
				notificationId: "broken-lark",
				organizationId: "org-1",
				lark: { webhookUrl: UNREADABLE_CIPHERTEXT },
			},
			{
				notificationId: "healthy-gotify",
				organizationId: "org-1",
				gotify: {
					serverUrl: "https://gotify.example.test",
					appToken: "valid-gotify-token",
					priority: 5,
					decoration: false,
				},
			},
		]);

		await expect(
			sendBuildErrorNotifications({
				projectName: "proj",
				projectId: "proj-1",
				applicationName: "app",
				applicationType: "application",
				errorMessage: "boom",
				buildLink: "https://panel.example.test",
				organizationId: "org-1",
			}),
		).resolves.toBeUndefined();

		expect(mocks.providerEgressFetch).toHaveBeenCalledTimes(1);
		expect(String(mocks.providerEgressFetch.mock.calls[0]?.[0])).toBe(
			"https://gotify.example.test/message",
		);
	});
});

describe("assertDecrypted guards on sandbox, libSQL, telemetry and env", () => {
	it("rejects undecryptable sandbox envVars even though base64 contains '='", () => {
		expectThrowsPreconditionFailed(() =>
			parseSandboxEnvVars(UNREADABLE_CIPHERTEXT),
		);
		expectThrowsPreconditionFailed(() =>
			buildSandboxContainerOptions({
				sandboxId: "sb-1",
				organizationId: "org-1",
				image: "python:3.12-slim",
				cpu: 1,
				memoryMb: 512,
				pidsLimit: 128,
				networkMode: "isolated",
				envVars: UNREADABLE_CIPHERTEXT,
				workdir: "/home/user",
				timeoutMs: 60_000,
				deadlineAt: new Date("2027-01-01T00:00:00.000Z"),
			}),
		);
	});

	it("rejects undecryptable libSQL gRPC CA privateKey", async () => {
		const ca = await createLibsqlGrpcCa("org-1");

		await expectRejectsPreconditionFailed(
			issueLibsqlGrpcCertificate(
				{ certificate: ca.certificate, privateKey: UNREADABLE_CIPHERTEXT },
				"libsql-app",
			),
		);
	});

	it("rejects undecryptable telemetry provider credentials in toRuntimeConfig and skips them in vector.yaml", () => {
		vi.spyOn(console, "error").mockImplementation(() => {});
		const baseProvider = {
			telemetryProviderId: "tp-1",
			name: "datadog-prod",
			providerType: "datadog" as const,
			organizationId: "org-1",
			enabled: true,
			signals: ["logs" as const],
			endpoint: "https://http-intake.logs.datadoghq.com",
			apiKey: "valid-api-key",
			apiSecret: null,
			extraConfig: { site: "datadoghq.com" },
			createdAt: "2026-01-01T00:00:00.000Z",
		};

		expectThrowsPreconditionFailed(() =>
			toRuntimeConfig({ ...baseProvider, endpoint: UNREADABLE_CIPHERTEXT }),
		);
		expectThrowsPreconditionFailed(() =>
			toRuntimeConfig({ ...baseProvider, apiKey: UNREADABLE_CIPHERTEXT }),
		);
		expectThrowsPreconditionFailed(() =>
			toRuntimeConfig({ ...baseProvider, apiSecret: UNREADABLE_CIPHERTEXT }),
		);

		const yaml = buildVectorConfigYaml({
			logProviders: [
				{
					...baseProvider,
					telemetryProviderId: "tp-broken",
					apiKey: UNREADABLE_CIPHERTEXT,
				},
			],
			metricsProviders: [],
			serverName: "panel",
		});

		expect(yaml).not.toContain(UNREADABLE_CIPHERTEXT);
		expect(yaml).not.toContain("sink_tp-broken");
	});

	it("uses shared assertDecrypted TRPCError in prepareEnvironmentVariables", () => {
		expectThrowsPreconditionFailed(() =>
			prepareEnvironmentVariables(UNREADABLE_CIPHERTEXT, "", ""),
		);
		expectThrowsPreconditionFailed(() =>
			prepareEnvironmentVariables(`FOO=1\n${UNREADABLE_CIPHERTEXT}`, "", ""),
		);
		expectThrowsPreconditionFailed(() =>
			prepareEnvironmentVariables("FOO=1", UNREADABLE_CIPHERTEXT, ""),
		);
		expectThrowsPreconditionFailed(() =>
			prepareEnvironmentVariables("FOO=1", "", UNREADABLE_CIPHERTEXT),
		);
	});
});

describe("assertDecrypted guards on S3 destination credentials", () => {
	const baseDestination = {
		accessKey: "AKIA_PLAIN",
		secretAccessKey: "SECRET_PLAIN",
		bucket: "my-bucket",
		region: "us-east-1",
		endpoint: "https://s3.example.com",
		provider: "AWS",
		additionalFlags: [],
		organizationId: "org-1",
	};

	it("throws PRECONDITION_FAILED on unreadable accessKey or secretAccessKey without leaking ciphertext", async () => {
		const brokenVariants = [
			{ ...baseDestination, accessKey: UNREADABLE_CIPHERTEXT },
			{ ...baseDestination, secretAccessKey: UNREADABLE_CIPHERTEXT },
			{
				...baseDestination,
				accessKey: UNREADABLE_CIPHERTEXT,
				secretAccessKey: "",
			},
			{
				...baseDestination,
				accessKey: "",
				secretAccessKey: UNREADABLE_CIPHERTEXT,
			},
		];
		const run = vi.fn(async () => undefined);

		for (const destination of brokenVariants) {
			expectThrowsPreconditionFailed(() => getS3CredentialArgs(destination));
			expectThrowsPreconditionFailed(() => getS3Credentials(destination));
			expectThrowsPreconditionFailed(() =>
				buildRcloneS3Command("ls", destination, ["dokploys3:my-bucket"]),
			);
			expectThrowsPreconditionFailed(() =>
				buildRcloneS3DeleteXargsCommand(destination, "dokploys3:my-bucket/"),
			);
			await expectRejectsPreconditionFailed(
				runDestinationConnectionTest(destination, run),
			);
		}

		expect(run).not.toHaveBeenCalled();
	});
});

describe("places that must keep working with undecryptable values", () => {
	it("preserves a standalone ciphertext in encryptValue without double-encrypting, and encrypts mixed text", () => {
		expect(encryptValue(UNREADABLE_CIPHERTEXT)).toBe(UNREADABLE_CIPHERTEXT);
		const mixed = `${UNREADABLE_CIPHERTEXT}\nNEW_SECRET=value`;
		expect(isEncrypted(mixed)).toBe(false);
		const stored = encryptValue(mixed);
		expect(isEncrypted(stored)).toBe(true);
		expect(stored).not.toBe(mixed);
		expect(stored).not.toContain("NEW_SECRET");
	});

	it("exports a project containing undecryptable env without throwing and preserves ciphertext", async () => {
		const fakeDb = {
			query: {
				projects: {
					findFirst: async () => ({
						projectId: "proj-1",
						name: "My Project",
						description: null,
						env: UNREADABLE_CIPHERTEXT,
						organizationId: "org-1",
						createdAt: "2026-01-01T00:00:00.000Z",
						projectTags: [],
						environments: [
							{
								environmentId: "env-1",
								name: "production",
								description: null,
								env: UNREADABLE_CIPHERTEXT,
								projectId: "proj-1",
								isDefault: true,
								createdAt: "2026-01-01T00:00:00.000Z",
								compose: [],
								postgres: [],
								mysql: [],
								mariadb: [],
								mongo: [],
								redis: [],
								libsql: [],
							},
						],
					}),
				},
				applications: {
					findMany: async () => [
						{
							applicationId: "app-1",
							environmentId: "env-1",
							name: "api",
							appName: "api-1",
							env: UNREADABLE_CIPHERTEXT,
							buildArgs: null,
							buildSecrets: null,
							webhookSecret: UNREADABLE_CIPHERTEXT,
							domains: [],
							mounts: [],
							ports: [],
							redirects: [],
							security: [],
							watchPaths: [],
						},
					],
				},
			},
		};

		const { content } = await exportProject(fakeDb as never, {
			projectId: "proj-1",
			passphrase: "export-passphrase-123",
		});
		const envelope = JSON.parse(content);
		const payload = JSON.parse(
			await decryptPayload(envelope, "export-passphrase-123"),
		);

		expect(payload.project.env).toBe(UNREADABLE_CIPHERTEXT);
		expect(payload.environments[0]?.env).toBe(UNREADABLE_CIPHERTEXT);
		expect(payload.services[0]?.env).toBe(UNREADABLE_CIPHERTEXT);
		expect(payload.services[0]?.webhookSecret).toBe(UNREADABLE_CIPHERTEXT);
	});

	it("loads getKnownSecretMatcher without throwing on undecryptable rows", async () => {
		mocks.dbSelectRows.set(schema.applications, [
			{
				env: UNREADABLE_CIPHERTEXT,
				previewEnv: UNREADABLE_CIPHERTEXT,
				buildArgs: UNREADABLE_CIPHERTEXT,
				buildSecrets: UNREADABLE_CIPHERTEXT,
				previewBuildArgs: null,
				previewBuildSecrets: null,
				password: null,
			},
		]);

		await expect(getKnownSecretMatcher()).resolves.toBeDefined();
	});

	it("redacts unreadable secrets in read/list helpers without throwing", () => {
		const redactedKey = redactSecretFields(serverWithUnreadableKey.sshKey, [
			"privateKey",
		]);
		expect(redactedKey.privateKey).not.toContain(UNREADABLE_CIPHERTEXT);

		const redactedNotification = redactNotificationSecrets({
			notificationId: "n-1",
			notificationType: "telegram",
			telegram: { botToken: UNREADABLE_CIPHERTEXT, chatId: "42" },
		});
		expect(redactedNotification.telegram?.botToken).not.toContain(
			UNREADABLE_CIPHERTEXT,
		);
	});

	it("keeps assertDecrypted tolerant of null, empty and plaintext values", () => {
		expect(assertDecrypted(null, "Secret")).toBeNull();
		expect(assertDecrypted(undefined, "Secret")).toBeUndefined();
		expect(assertDecrypted("", "Secret")).toBe("");
		expect(assertDecrypted("FOO=bar", "Secret")).toBe("FOO=bar");
	});
});
