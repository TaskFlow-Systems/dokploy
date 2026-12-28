import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
	findNotifications: vi.fn(),
	findSchedules: vi.fn(),
	findVolumeBackups: vi.fn(),
	scheduleJob: vi.fn(),
	scheduleVolumeBackup: vi.fn(),
	dbSelect: vi.fn(),
	sendEmailNotification: vi.fn(),
	sendResendNotification: vi.fn(),
	sendDiscordNotification: vi.fn(),
	sendGotifyNotification: vi.fn(),
	sendNtfyNotification: vi.fn(),
	sendTelegramNotification: vi.fn(),
	sendSlackNotification: vi.fn(),
	sendMattermostNotification: vi.fn(),
	sendCustomNotification: vi.fn(),
	sendLarkNotification: vi.fn(),
	sendPushoverNotification: vi.fn(),
	sendTeamsNotification: vi.fn(),
}));

vi.mock("@dokploy/server/db", () => ({
	db: {
		query: {
			notifications: { findMany: mocks.findNotifications },
			schedules: { findMany: mocks.findSchedules },
			volumeBackups: { findMany: mocks.findVolumeBackups },
		},
		select: mocks.dbSelect,
		transaction: vi.fn(async (callback) =>
			callback({
				execute: vi.fn(),
				select: mocks.dbSelect,
				update: vi.fn(),
			}),
		),
	},
}));

vi.mock("@dokploy/server/utils/schedules/utils", () => ({
	scheduleJob: mocks.scheduleJob,
}));

vi.mock("@dokploy/server/utils/volume-backups/utils", () => ({
	scheduleVolumeBackup: mocks.scheduleVolumeBackup,
}));

vi.mock("@dokploy/server/utils/notifications/utils", () => ({
	escapeHtml: (text: string) =>
		text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;"),
	sendEmailNotification: mocks.sendEmailNotification,
	sendResendNotification: mocks.sendResendNotification,
	sendDiscordNotification: mocks.sendDiscordNotification,
	sendGotifyNotification: mocks.sendGotifyNotification,
	sendNtfyNotification: mocks.sendNtfyNotification,
	sendTelegramNotification: mocks.sendTelegramNotification,
	sendSlackNotification: mocks.sendSlackNotification,
	sendMattermostNotification: mocks.sendMattermostNotification,
	sendCustomNotification: mocks.sendCustomNotification,
	sendLarkNotification: mocks.sendLarkNotification,
	sendPushoverNotification: mocks.sendPushoverNotification,
	sendTeamsNotification: mocks.sendTeamsNotification,
}));

vi.mock("@dokploy/server/lib/auth", () => ({
	validateRequest: vi.fn(),
	validateApiRequest: vi.fn(),
}));

vi.mock("@/server/api/utils/audit", () => ({
	audit: vi.fn(async () => undefined),
}));

vi.mock("@/server/queues/queueSetup", () => ({
	cleanAllDeploymentQueue: vi.fn(),
}));

vi.mock("@/server/utils/backup", () => ({
	removeJob: vi.fn(),
	schedule: vi.fn(),
}));

import {
	getEncryptionCheckSummary,
	resetEncryptionCheckSummary,
	runEncryptionCheck,
} from "@dokploy/server/lib/encryption-check";
import { sendDokployRestartNotifications } from "@dokploy/server/utils/notifications/dokploy-restart";
import { initSchedules } from "@dokploy/server/utils/schedules";
import { initCancelDeployments } from "@dokploy/server/utils/startup/cancel-deployments";
import {
	getFailedStartupSteps,
	getStartupStatus,
	getStartupSteps,
	resetStartupSteps,
	runStartupStep,
} from "@dokploy/server/utils/startup/steps";
import { initVolumeBackupsCronJobs } from "@dokploy/server/utils/volume-backups";
import { settingsRouter } from "@/server/api/routers/settings";

const createCaller = (role: "owner" | "admin" | "member") =>
	settingsRouter.createCaller({
		session: { activeOrganizationId: "org-1" },
		user: { id: "user-1", email: "user@example.com", role },
	} as Parameters<typeof settingsRouter.createCaller>[0]);

describe("runStartupStep", () => {
	beforeEach(() => {
		vi.clearAllMocks();
		resetStartupSteps();
	});

	afterEach(() => {
		vi.restoreAllMocks();
	});

	it("isolates synchronous and asynchronous failures and never exits the process", async () => {
		const exitSpy = vi
			.spyOn(process, "exit")
			.mockImplementation((() => undefined) as never);
		const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
		const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
		const order: string[] = [];

		await runStartupStep("step-ok-1", () => {
			order.push("step-ok-1");
		});
		await runStartupStep("step-sync-fail", () => {
			order.push("step-sync-fail");
			throw new Error("sync boom");
		});
		await runStartupStep("step-async-fail", async () => {
			order.push("step-async-fail");
			throw new Error("async boom");
		});
		await runStartupStep("step-ok-2", async () => {
			order.push("step-ok-2");
		});

		expect(order).toEqual([
			"step-ok-1",
			"step-sync-fail",
			"step-async-fail",
			"step-ok-2",
		]);
		expect(exitSpy).not.toHaveBeenCalled();

		const steps = getStartupSteps();
		expect(steps).toHaveLength(4);
		expect(steps.map((step) => [step.name, step.status])).toEqual([
			["step-ok-1", "ok"],
			["step-sync-fail", "failed"],
			["step-async-fail", "failed"],
			["step-ok-2", "ok"],
		]);
		expect(getFailedStartupSteps().map((step) => step.name)).toEqual([
			"step-sync-fail",
			"step-async-fail",
		]);
		expect(logSpy).toHaveBeenCalledWith(
			expect.stringMatching(/^\[startup\] step-ok-1 ok \(\d+ms\)$/),
		);
		expect(errSpy).toHaveBeenCalledWith(
			"[startup] step-sync-fail FAILED: sync boom",
		);
		expect(errSpy).toHaveBeenCalledWith(
			"[startup] step-async-fail FAILED: async boom",
		);
	});

	it("redacts secrets from recorded errors and logs", async () => {
		const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
		const secret = "s3cr3t-db-password-999";

		const result = await runStartupStep("initDatabaseBackupCrons", async () => {
			throw new Error(
				`connect failed: postgres://admin:${secret}@db.internal:5432/app API_TOKEN=tok-hidden-value`,
			);
		});

		expect(result.status).toBe("failed");
		expect(result.error).not.toContain(secret);
		expect(result.error).not.toContain("tok-hidden-value");
		expect(result.error).toContain("__DOKPLOY_REDACTED_SECRET__");
		const logged = errSpy.mock.calls.map((args) => args.join(" ")).join("\n");
		expect(logged).not.toContain(secret);
		expect(logged).not.toContain("tok-hidden-value");
	});

	it("uses the underlying cause for Drizzle query errors without SQL or bound params", async () => {
		const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
		const queryError = new Error(
			'Failed query: select "backups"."backupId" from "backup" where "userId" = $1\nparams: user-sensitive-param',
			{ cause: new Error('relation "backup" does not exist') },
		);

		const result = await runStartupStep("initDatabaseBackupCrons", async () => {
			throw queryError;
		});

		expect(result.status).toBe("failed");
		expect(result.error).toBe('relation "backup" does not exist');
		expect(result.error?.toLowerCase()).not.toContain("select");
		expect(result.error).not.toContain("user-sensitive-param");
		expect(errSpy).toHaveBeenCalledWith(
			'[startup] initDatabaseBackupCrons FAILED: relation "backup" does not exist',
		);
	});

	it("truncates long errors to 300 characters with an ellipsis", async () => {
		const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
		const longMessage = `db failure: ${"x".repeat(600)}`;

		const result = await runStartupStep("initSchedules", async () => {
			throw new Error(longMessage);
		});

		expect(result.status).toBe("failed");
		expect(result.error).toHaveLength(300);
		expect(result.error?.endsWith("…")).toBe(true);
		const logged = errSpy.mock.calls.map((args) => args.join(" ")).join("\n");
		expect(logged).toBe(`[startup] initSchedules FAILED: ${result.error}`);
	});

	it("redacts secrets straddling the 300-character truncation boundary before truncating", async () => {
		const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
		const urlMessage = `${"a".repeat(282)} postgres://admin:boundarySecret999@db.internal:5432/app`;
		const tokenMessage = `${"b".repeat(290)} ghp_BoundaryToken1234567890abcdef`;

		const urlResult = await runStartupStep("step-url-check", async () => {
			throw new Error(urlMessage);
		});
		const tokenResult = await runStartupStep("step-token-check", async () => {
			throw new Error(tokenMessage);
		});

		expect(urlResult.error).toHaveLength(300);
		expect(urlResult.error?.endsWith("…")).toBe(true);
		expect(urlResult.error).not.toContain("boundary");
		expect(urlResult.error).not.toContain("Secret");
		expect(urlResult.error).not.toContain("999");

		expect(tokenResult.error).toHaveLength(300);
		expect(tokenResult.error?.endsWith("…")).toBe(true);
		expect(tokenResult.error).not.toContain("ghp_");
		expect(tokenResult.error).not.toContain("Boundary");
		expect(tokenResult.error).not.toContain("Token");

		const logged = errSpy.mock.calls.map((args) => args.join(" ")).join("\n");
		expect(logged).not.toContain("boundary");
		expect(logged).not.toContain("ghp_");
		expect(logged).not.toContain("Boundary");
	});

	it("stores results on globalThis and returns them via getStartupStatus without encryption", async () => {
		vi.spyOn(console, "log").mockImplementation(() => {});
		await runStartupStep("initializeNetwork", async () => undefined);

		const status = getStartupStatus();
		expect(status).toEqual({
			steps: [
				{
					name: "initializeNetwork",
					status: "ok",
					durationMs: expect.any(Number),
				},
			],
		});
		expect("encryption" in status).toBe(false);
		expect(
			(
				globalThis as unknown as {
					__dokployStartupSteps?: unknown[];
				}
			).__dokployStartupSteps,
		).toHaveLength(1);
	});
});

describe("startup step error propagation", () => {
	beforeEach(() => {
		vi.clearAllMocks();
		resetStartupSteps();
		vi.spyOn(console, "log").mockImplementation(() => {});
		vi.spyOn(console, "error").mockImplementation(() => {});
	});

	afterEach(() => {
		vi.restoreAllMocks();
	});

	it("propagates errors from initSchedules into runStartupStep and summarizes partial failures", async () => {
		mocks.findSchedules.mockResolvedValueOnce([
			{ name: "nightly", scheduleType: "server" },
			{ name: "hourly", scheduleType: "application" },
		]);
		mocks.scheduleJob
			.mockImplementationOnce(() => {
				throw new Error("bad schedule cron");
			})
			.mockImplementationOnce(() => undefined);

		const result = await runStartupStep("initSchedules", () => initSchedules());

		expect(mocks.scheduleJob).toHaveBeenCalledTimes(2);
		expect(result.status).toBe("failed");
		expect(result.error).toBe(
			"1 of 2 schedules failed; first: bad schedule cron",
		);
	});

	it("propagates errors from initCancelDeployments into runStartupStep", async () => {
		mocks.dbSelect.mockImplementation(() => {
			throw new Error("deployments query failed");
		});

		const result = await runStartupStep("initCancelDeployments", () =>
			initCancelDeployments(),
		);

		expect(result.status).toBe("failed");
		expect(result.error).toContain("deployments query failed");
	});

	it("awaits scheduleVolumeBackup and propagates its rejection into runStartupStep", async () => {
		mocks.findVolumeBackups.mockResolvedValue([
			{
				volumeBackupId: "vb-1",
				name: "daily",
				serviceType: "application",
			},
			{
				volumeBackupId: "vb-2",
				name: "weekly",
				serviceType: "compose",
			},
		]);
		mocks.scheduleVolumeBackup
			.mockRejectedValueOnce(new Error("invalid cron expression"))
			.mockResolvedValueOnce(undefined);

		const result = await runStartupStep("initVolumeBackupsCronJobs", () =>
			initVolumeBackupsCronJobs(),
		);

		expect(mocks.scheduleVolumeBackup).toHaveBeenCalledTimes(2);
		expect(mocks.scheduleVolumeBackup).toHaveBeenNthCalledWith(1, "vb-1");
		expect(mocks.scheduleVolumeBackup).toHaveBeenNthCalledWith(2, "vb-2");
		expect(result.status).toBe("failed");
		expect(result.error).toBe(
			"1 of 2 volume backup crons failed; first: invalid cron expression",
		);
	});

	it("keeps first: short and free of SQL in initSchedules and initVolumeBackupsCronJobs summary errors", async () => {
		mocks.findSchedules.mockResolvedValueOnce([
			{ name: "nightly", scheduleType: "server" },
		]);
		mocks.scheduleJob.mockImplementationOnce(() => {
			throw new Error(`bad cron: ${"q".repeat(500)}`);
		});

		let schedErr: unknown;
		try {
			await initSchedules();
		} catch (error) {
			schedErr = error;
		}
		expect(schedErr).toBeInstanceOf(Error);
		const schedFirst = (schedErr as Error).message.split("first: ")[1] ?? "";
		expect(schedFirst).toHaveLength(300);
		expect(schedFirst.endsWith("…")).toBe(true);

		mocks.findVolumeBackups.mockResolvedValueOnce([
			{ volumeBackupId: "vb-1", name: "daily", serviceType: "application" },
		]);
		mocks.scheduleVolumeBackup.mockRejectedValueOnce(
			new Error('Failed query: select * from "volume_backup"\nparams: 1', {
				cause: new Error('relation "volume_backup" does not exist'),
			}),
		);

		await expect(initVolumeBackupsCronJobs()).rejects.toThrow(
			'1 of 1 volume backup crons failed; first: relation "volume_backup" does not exist',
		);
	});
});

describe("restart notification with failed startup steps", () => {
	beforeEach(() => {
		vi.clearAllMocks();
		resetStartupSteps();
		vi.spyOn(console, "log").mockImplementation(() => {});
		vi.spyOn(console, "error").mockImplementation(() => {});
	});

	afterEach(() => {
		vi.restoreAllMocks();
	});

	it("sends the warning summary to all 12 channels when steps fail", async () => {
		await runStartupStep("initDatabaseBackupCrons", async () => {
			throw new Error("relation backup does not exist");
		});
		await runStartupStep("initSchedules", async () => {
			throw new Error("db unavailable");
		});
		mocks.findNotifications.mockResolvedValue([
			{
				email: { smtpServer: "smtp.example.com" },
				resend: { apiKey: "re_test" },
				discord: {
					webhookUrl: "https://discord.example.com",
					decoration: true,
				},
				gotify: {
					serverUrl: "https://gotify.example.com",
					appToken: "tok",
					decoration: true,
				},
				ntfy: {
					serverUrl: "https://ntfy.example.com",
					topic: "ops",
				},
				telegram: { botToken: "bot", chatId: "1" },
				slack: { webhookUrl: "https://slack.example.com", channel: "ops" },
				mattermost: { webhookUrl: "https://mm.example.com", channel: "ops" },
				custom: { endpoint: "https://custom.example.com" },
				lark: { webhookUrl: "https://lark.example.com" },
				pushover: { userKey: "u", apiToken: "t" },
				teams: { webhookUrl: "https://teams.example.com" },
			},
		]);

		await sendDokployRestartNotifications(getFailedStartupSteps());

		const shortTitle = "⚠️ Dokploy restarted, 2 start steps failed";
		const expected = `${shortTitle}: initDatabaseBackupCrons, initSchedules`;
		expect(mocks.sendEmailNotification).toHaveBeenCalledWith(
			expect.anything(),
			expected,
			expect.stringContaining(expected),
		);
		expect(mocks.sendResendNotification).toHaveBeenCalledWith(
			expect.anything(),
			expected,
			expect.stringContaining(expected),
		);
		expect(mocks.sendDiscordNotification).toHaveBeenCalledWith(
			expect.anything(),
			expect.objectContaining({
				title: `> ${shortTitle}`,
				fields: expect.arrayContaining([
					expect.objectContaining({
						value: "initDatabaseBackupCrons, initSchedules",
					}),
				]),
			}),
		);
		expect(mocks.sendGotifyNotification).toHaveBeenCalledWith(
			expect.anything(),
			expect.stringContaining(expected),
			expect.stringContaining(expected),
		);
		expect(mocks.sendNtfyNotification).toHaveBeenCalledWith(
			expect.anything(),
			"Dokploy restarted, 2 start steps failed: initDatabaseBackupCrons, initSchedules",
			"warning",
			"",
			expect.stringContaining(expected),
		);
		expect(mocks.sendTelegramNotification).toHaveBeenCalledWith(
			expect.anything(),
			expect.stringContaining(expected),
		);
		expect(mocks.sendSlackNotification).toHaveBeenCalledWith(
			expect.anything(),
			expect.objectContaining({
				attachments: [
					expect.objectContaining({
						pretext: expect.stringContaining(expected),
					}),
				],
			}),
		);
		expect(mocks.sendMattermostNotification).toHaveBeenCalledWith(
			expect.anything(),
			expect.objectContaining({
				text: expect.stringContaining(expected),
			}),
		);
		expect(mocks.sendCustomNotification).toHaveBeenCalledWith(
			expect.anything(),
			expect.objectContaining({
				title: expected,
				message: expected,
				status: "warning",
				failedSteps: ["initDatabaseBackupCrons", "initSchedules"],
			}),
		);
		expect(mocks.sendLarkNotification).toHaveBeenCalledWith(
			expect.anything(),
			expect.objectContaining({
				card: expect.objectContaining({
					header: expect.objectContaining({
						title: expect.objectContaining({ content: expected }),
					}),
				}),
			}),
		);
		expect(mocks.sendPushoverNotification).toHaveBeenCalledWith(
			expect.anything(),
			shortTitle,
			expect.stringContaining(expected),
		);
		expect(mocks.sendTeamsNotification).toHaveBeenCalledWith(
			expect.anything(),
			expect.objectContaining({
				title: expected,
			}),
		);
	});

	it("keeps Discord and Pushover titles and bodies within API limits when all server.ts steps fail", async () => {
		const allServerSteps = [
			"createDefaultMiddlewares",
			"createDefaultProbeShield",
			"initializeNetwork",
			"removeLegacyRedis",
			"restoreInterruptedTraefik",
			"startTraefikAfterFailedBoot",
			"reloadTraefikDynamicConfig",
			"keepTraefikServiceConnected",
			"initPanelDockerCleanupCron",
			"initServerDockerCleanupCrons",
			"initDatabaseBackupCrons",
			"initLogCleanupCron",
			"initSchedules",
			"initCancelDeployments",
			"initVolumeBackupsCronJobs",
			"encryptStoredDestinationSecrets",
			"encryptStoredNotificationSecrets",
			"encryptStoredServiceSecrets",
			"encryptStoredGitProviderSecrets",
			"encryptStoredRollbackContexts",
			"encryptStoredVaultProviderConfigs",
			"encryptionCheck",
			"cleanupOldDokployImages",
			"startDiskHistorySampler",
			"warnAboutInterruptedTraefikDeletion",
			"initEnterpriseBackupCronJobs",
			"initOnboardingEmailJobs",
			"initInactiveAccountsJob",
			"initCloudServerCrons",
			"startDeploymentWorker",
		];
		const failedSteps = allServerSteps.map((name) => ({
			name,
			status: "failed" as const,
			durationMs: 1,
			error: "failed",
		}));
		mocks.findNotifications.mockResolvedValue([
			{
				discord: {
					webhookUrl: "https://discord.example.com",
					decoration: true,
				},
				pushover: { userKey: "u", apiToken: "t" },
			},
		]);

		await sendDokployRestartNotifications(failedSteps);

		const discordEmbed = mocks.sendDiscordNotification.mock.calls[0]?.[1] as {
			title: string;
			fields: Array<{ name: string; value: string }>;
		};
		expect(discordEmbed.title).toBe(
			`> ⚠️ Dokploy restarted, ${allServerSteps.length} start steps failed`,
		);
		expect(discordEmbed.title.length).toBeLessThanOrEqual(256);
		const failedField = discordEmbed.fields.find((field) =>
			field.name.includes("Failed Steps"),
		);
		expect(failedField?.value).toBe(allServerSteps.join(", "));
		expect(failedField?.value.length).toBeLessThanOrEqual(1024);

		const pushoverTitle = mocks.sendPushoverNotification.mock
			.calls[0]?.[1] as string;
		const pushoverMessage = mocks.sendPushoverNotification.mock
			.calls[0]?.[2] as string;
		expect(pushoverTitle).toBe(
			`⚠️ Dokploy restarted, ${allServerSteps.length} start steps failed`,
		);
		expect(pushoverTitle.length).toBeLessThanOrEqual(250);
		expect(pushoverMessage).toContain(allServerSteps.join(", "));
		expect(pushoverMessage.length).toBeLessThanOrEqual(1024);

		// Also verify >1024-char lists truncate cleanly with an ellipsis.
		vi.clearAllMocks();
		const hugeSteps = Array.from({ length: 60 }, (_, idx) => ({
			name: `veryLongStartupStepNameNumber${String(idx).padStart(2, "0")}`,
			status: "failed" as const,
			durationMs: 1,
		}));
		mocks.findNotifications.mockResolvedValue([
			{
				discord: {
					webhookUrl: "https://discord.example.com",
					decoration: true,
				},
				pushover: { userKey: "u", apiToken: "t" },
			},
		]);

		await sendDokployRestartNotifications(hugeSteps);

		const hugeDiscord = mocks.sendDiscordNotification.mock.calls[0]?.[1] as {
			title: string;
			fields: Array<{ name: string; value: string }>;
		};
		const hugeField = hugeDiscord.fields.find((field) =>
			field.name.includes("Failed Steps"),
		);
		expect(hugeDiscord.title.length).toBeLessThanOrEqual(256);
		expect(hugeField?.value.length).toBe(1024);
		expect(hugeField?.value.endsWith("…")).toBe(true);

		const hugePushoverTitle = mocks.sendPushoverNotification.mock
			.calls[0]?.[1] as string;
		const hugePushoverMessage = mocks.sendPushoverNotification.mock
			.calls[0]?.[2] as string;
		expect(hugePushoverTitle.length).toBeLessThanOrEqual(250);
		expect(hugePushoverMessage.length).toBe(1024);
		expect(hugePushoverMessage.endsWith("…")).toBe(true);
	});
});

describe("settings.getStartupStatus", () => {
	beforeEach(() => {
		resetStartupSteps();
		resetEncryptionCheckSummary();
		vi.spyOn(console, "log").mockImplementation(() => {});
		vi.spyOn(console, "error").mockImplementation(() => {});
		vi.spyOn(console, "warn").mockImplementation(() => {});
	});

	afterEach(() => {
		resetEncryptionCheckSummary();
		vi.restoreAllMocks();
	});

	it("allows owner and admin and rejects members", async () => {
		await runStartupStep("initLogCleanupCron", async () => {
			throw new Error("cron syntax error");
		});

		const ownerResult = await createCaller("owner").getStartupStatus();
		const adminResult = await createCaller("admin").getStartupStatus();

		expect(ownerResult).toEqual({
			steps: [
				{
					name: "initLogCleanupCron",
					status: "failed",
					durationMs: expect.any(Number),
					error: "cron syntax error",
				},
			],
		});
		expect(adminResult).toEqual(ownerResult);
		expect("encryption" in ownerResult).toBe(false);

		await expect(
			createCaller("member").getStartupStatus(),
		).rejects.toMatchObject({
			code: "UNAUTHORIZED",
		});
	});

	it("returns encryption check summary separately while keeping encryptionCheck step ok when unreadable values exist", async () => {
		const fakeDb = {
			transaction: vi.fn(
				async (callback: (tx: unknown) => Promise<unknown>) =>
					await callback({
						execute: vi.fn(async () => undefined),
						select: vi.fn(() => ({
							from: () => ({
								where: () => ({
									limit: async () => [{ value: "enc:v1:dW5yZWFkYWJsZQ==" }],
								}),
							}),
						})),
					}),
			),
		} as unknown as Parameters<typeof runEncryptionCheck>[0];

		const stepResult = await runStartupStep("encryptionCheck", () =>
			runEncryptionCheck(fakeDb),
		);

		expect(stepResult.status).toBe("ok");
		expect(getFailedStartupSteps()).toEqual([]);

		const summary = getEncryptionCheckSummary();
		expect(summary?.unreadable.length).toBeGreaterThan(0);

		const ownerResult = await createCaller("owner").getStartupStatus();
		const adminResult = await createCaller("admin").getStartupStatus();

		expect(ownerResult).toEqual({
			steps: [
				{
					name: "encryptionCheck",
					status: "ok",
					durationMs: expect.any(Number),
				},
			],
			encryption: summary,
		});
		expect(adminResult).toEqual(ownerResult);
	});
});

describe("server startup ordering", () => {
	it("runs initCancelDeployments once through runStartupStep before server.listen in production self-hosted mode", () => {
		const serverSource = readFileSync(
			join(__dirname, "../../server/server.ts"),
			"utf8",
		);
		const callMatches = serverSource.match(/initCancelDeployments\s*\(/g) ?? [];
		expect(callMatches).toHaveLength(1);

		const listenIndex = serverSource.indexOf("server.listen(");
		expect(listenIndex).toBeGreaterThan(-1);

		const beforeListen = serverSource.slice(0, listenIndex);
		expect(beforeListen).toMatch(
			/if\s*\(\s*isProd\s*&&\s*!IS_CLOUD\s*\)\s*\{[^}]*await\s+runStartupStep\(\s*"initCancelDeployments"\s*,\s*\(\)\s*=>\s*initCancelDeployments\(\)\s*,?\s*\)/,
		);
		expect(serverSource.slice(listenIndex)).not.toContain(
			"initCancelDeployments",
		);
	});

	it("runs encryptionCheck once through runStartupStep after server.listen in production self-hosted mode", () => {
		const serverSource = readFileSync(
			join(__dirname, "../../server/server.ts"),
			"utf8",
		);
		const callMatches = serverSource.match(/runEncryptionCheck\s*\(/g) ?? [];
		expect(callMatches).toHaveLength(1);

		const listenIndex = serverSource.indexOf("server.listen(");
		expect(listenIndex).toBeGreaterThan(-1);

		expect(serverSource.slice(0, listenIndex)).not.toMatch(
			/runEncryptionCheck\s*\(/,
		);
		const afterListen = serverSource.slice(listenIndex);
		expect(afterListen).toMatch(
			/await\s+runStartupStep\(\s*"encryptionCheck"\s*,\s*\(\)\s*=>\s*runEncryptionCheck\(\)\s*,?\s*\)/,
		);
	});

	it("runs encryptStoredDestinationSecrets once through runStartupStep after server.listen and before encryptionCheck", () => {
		const serverSource = readFileSync(
			join(__dirname, "../../server/server.ts"),
			"utf8",
		);
		const callMatches =
			serverSource.match(/encryptStoredDestinationSecrets\s*\(/g) ?? [];
		expect(callMatches).toHaveLength(1);

		const listenIndex = serverSource.indexOf("server.listen(");
		const encryptIndex = serverSource.indexOf(
			'"encryptStoredDestinationSecrets"',
		);
		const checkIndex = serverSource.indexOf('"encryptionCheck"');

		expect(listenIndex).toBeGreaterThan(-1);
		expect(encryptIndex).toBeGreaterThan(listenIndex);
		expect(encryptIndex).toBeLessThan(checkIndex);
		expect(serverSource.slice(listenIndex)).toMatch(
			/await\s+runStartupStep\(\s*"encryptStoredDestinationSecrets"\s*,\s*\(\)\s*=>\s*encryptStoredDestinationSecrets\(\)\s*,?\s*\)/,
		);
	});

	it("runs encryptStoredServiceSecrets once through runStartupStep after server.listen and before encryptionCheck", () => {
		const serverSource = readFileSync(
			join(__dirname, "../../server/server.ts"),
			"utf8",
		);
		const callMatches =
			serverSource.match(/encryptStoredServiceSecrets\s*\(/g) ?? [];
		expect(callMatches).toHaveLength(1);

		const listenIndex = serverSource.indexOf("server.listen(");
		const encryptIndex = serverSource.indexOf('"encryptStoredServiceSecrets"');
		const checkIndex = serverSource.indexOf('"encryptionCheck"');

		expect(listenIndex).toBeGreaterThan(-1);
		expect(encryptIndex).toBeGreaterThan(listenIndex);
		expect(encryptIndex).toBeLessThan(checkIndex);
		expect(serverSource.slice(listenIndex)).toMatch(
			/await\s+runStartupStep\(\s*"encryptStoredServiceSecrets"\s*,\s*\(\)\s*=>\s*encryptStoredServiceSecrets\(\)\s*,?\s*\)/,
		);
	});

	it("runs encryptStoredGitProviderSecrets once through runStartupStep after server.listen and before encryptionCheck", () => {
		const serverSource = readFileSync(
			join(__dirname, "../../server/server.ts"),
			"utf8",
		);
		const callMatches =
			serverSource.match(/encryptStoredGitProviderSecrets\s*\(/g) ?? [];
		expect(callMatches).toHaveLength(1);

		const listenIndex = serverSource.indexOf("server.listen(");
		const encryptIndex = serverSource.indexOf(
			'"encryptStoredGitProviderSecrets"',
		);
		const checkIndex = serverSource.indexOf('"encryptionCheck"');

		expect(listenIndex).toBeGreaterThan(-1);
		expect(encryptIndex).toBeGreaterThan(listenIndex);
		expect(encryptIndex).toBeLessThan(checkIndex);
		expect(serverSource.slice(listenIndex)).toMatch(
			/await\s+runStartupStep\(\s*"encryptStoredGitProviderSecrets"\s*,\s*\(\)\s*=>\s*encryptStoredGitProviderSecrets\(\)\s*,?\s*\)/,
		);
	});

	it("runs encryptStoredRollbackContexts once through runStartupStep after server.listen and before encryptionCheck", () => {
		const serverSource = readFileSync(
			join(__dirname, "../../server/server.ts"),
			"utf8",
		);
		const callMatches =
			serverSource.match(/encryptStoredRollbackContexts\s*\(/g) ?? [];
		expect(callMatches).toHaveLength(1);

		const listenIndex = serverSource.indexOf("server.listen(");
		const encryptIndex = serverSource.indexOf(
			'"encryptStoredRollbackContexts"',
		);
		const checkIndex = serverSource.indexOf('"encryptionCheck"');

		expect(listenIndex).toBeGreaterThan(-1);
		expect(encryptIndex).toBeGreaterThan(listenIndex);
		expect(encryptIndex).toBeLessThan(checkIndex);
		expect(serverSource.slice(listenIndex)).toMatch(
			/await\s+runStartupStep\(\s*"encryptStoredRollbackContexts"\s*,\s*\(\)\s*=>\s*encryptStoredRollbackContexts\(\)\s*,?\s*\)/,
		);
	});

	it("runs encryptStoredVaultProviderConfigs once through runStartupStep after server.listen and before encryptionCheck", () => {
		const serverSource = readFileSync(
			join(__dirname, "../../server/server.ts"),
			"utf8",
		);
		const callMatches =
			serverSource.match(/encryptStoredVaultProviderConfigs\s*\(/g) ?? [];
		expect(callMatches).toHaveLength(1);

		const listenIndex = serverSource.indexOf("server.listen(");
		const encryptIndex = serverSource.indexOf(
			'"encryptStoredVaultProviderConfigs"',
		);
		const checkIndex = serverSource.indexOf('"encryptionCheck"');

		expect(listenIndex).toBeGreaterThan(-1);
		expect(encryptIndex).toBeGreaterThan(listenIndex);
		expect(encryptIndex).toBeLessThan(checkIndex);
		expect(serverSource.slice(listenIndex)).toMatch(
			/await\s+runStartupStep\(\s*"encryptStoredVaultProviderConfigs"\s*,\s*\(\)\s*=>\s*encryptStoredVaultProviderConfigs\(\)\s*,?\s*\)/,
		);
	});
});
