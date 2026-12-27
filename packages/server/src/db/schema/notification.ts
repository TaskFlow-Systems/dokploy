import { relations } from "drizzle-orm";
import {
	boolean,
	integer,
	jsonb,
	pgEnum,
	pgTable,
	text,
} from "drizzle-orm/pg-core";
import { createInsertSchema } from "drizzle-zod";
import { nanoid } from "nanoid";
import { z } from "zod";
import { organization } from "./account";
import { encryptedText } from "./utils";

export const notificationType = pgEnum("notificationType", [
	"slack",
	"telegram",
	"discord",
	"email",
	"resend",
	"gotify",
	"ntfy",
	"mattermost",
	"pushover",
	"custom",
	"lark",
	"teams",
]);

export const notifications = pgTable("notification", {
	notificationId: text("notificationId")
		.notNull()
		.primaryKey()
		.$defaultFn(() => nanoid()),
	name: text("name").notNull(),
	appDeploy: boolean("appDeploy").notNull().default(false),
	appBuildError: boolean("appBuildError").notNull().default(false),
	databaseBackup: boolean("databaseBackup").notNull().default(false),
	volumeBackup: boolean("volumeBackup").notNull().default(false),
	dokployRestart: boolean("dokployRestart").notNull().default(false),
	dokployBackup: boolean("dokployBackup").notNull().default(false),
	dokployBackupErrorsOnly: boolean("dokployBackupErrorsOnly")
		.notNull()
		.default(false),
	dockerCleanup: boolean("dockerCleanup").notNull().default(false),
	serverThreshold: boolean("serverThreshold").notNull().default(false),
	// null = every project. Ids of deleted projects are kept on purpose, so the
	// notification never widens to every project.
	projectIds: text("projectIds").array(),
	notificationType: notificationType("notificationType").notNull(),
	createdAt: text("createdAt")
		.notNull()
		.$defaultFn(() => new Date().toISOString()),
	slackId: text("slackId").references(() => slack.slackId, {
		onDelete: "cascade",
	}),
	telegramId: text("telegramId").references(() => telegram.telegramId, {
		onDelete: "cascade",
	}),
	discordId: text("discordId").references(() => discord.discordId, {
		onDelete: "cascade",
	}),
	emailId: text("emailId").references(() => email.emailId, {
		onDelete: "cascade",
	}),
	resendId: text("resendId").references(() => resend.resendId, {
		onDelete: "cascade",
	}),
	gotifyId: text("gotifyId").references(() => gotify.gotifyId, {
		onDelete: "cascade",
	}),
	ntfyId: text("ntfyId").references(() => ntfy.ntfyId, {
		onDelete: "cascade",
	}),
	mattermostId: text("mattermostId").references(() => mattermost.mattermostId, {
		onDelete: "cascade",
	}),
	customId: text("customId").references(() => custom.customId, {
		onDelete: "cascade",
	}),
	larkId: text("larkId").references(() => lark.larkId, {
		onDelete: "cascade",
	}),
	pushoverId: text("pushoverId").references(() => pushover.pushoverId, {
		onDelete: "cascade",
	}),
	teamsId: text("teamsId").references(() => teams.teamsId, {
		onDelete: "cascade",
	}),
	organizationId: text("organizationId")
		.notNull()
		.references(() => organization.id, { onDelete: "cascade" }),
});

export const slack = pgTable("slack", {
	slackId: text("slackId")
		.notNull()
		.primaryKey()
		.$defaultFn(() => nanoid()),
	webhookUrl: encryptedText("webhookUrl").notNull(),
	channel: text("channel"),
});

export const telegram = pgTable("telegram", {
	telegramId: text("telegramId")
		.notNull()
		.primaryKey()
		.$defaultFn(() => nanoid()),
	botToken: encryptedText("botToken").notNull(),
	chatId: text("chatId").notNull(),
	messageThreadId: text("messageThreadId"),
});

export const discord = pgTable("discord", {
	discordId: text("discordId")
		.notNull()
		.primaryKey()
		.$defaultFn(() => nanoid()),
	webhookUrl: encryptedText("webhookUrl").notNull(),
	decoration: boolean("decoration"),
});

export const email = pgTable("email", {
	emailId: text("emailId")
		.notNull()
		.primaryKey()
		.$defaultFn(() => nanoid()),
	smtpServer: text("smtpServer").notNull(),
	smtpPort: integer("smtpPort").notNull(),
	username: text("username").notNull(),
	password: encryptedText("password").notNull(),
	fromAddress: text("fromAddress").notNull(),
	toAddresses: text("toAddress").array().notNull(),
});

export const resend = pgTable("resend", {
	resendId: text("resendId")
		.notNull()
		.primaryKey()
		.$defaultFn(() => nanoid()),
	apiKey: encryptedText("apiKey").notNull(),
	fromAddress: text("fromAddress").notNull(),
	toAddresses: text("toAddress").array().notNull(),
});

export const gotify = pgTable("gotify", {
	gotifyId: text("gotifyId")
		.notNull()
		.primaryKey()
		.$defaultFn(() => nanoid()),
	serverUrl: text("serverUrl").notNull(),
	appToken: encryptedText("appToken").notNull(),
	priority: integer("priority").notNull().default(5),
	decoration: boolean("decoration"),
});

export const ntfy = pgTable("ntfy", {
	ntfyId: text("ntfyId")
		.notNull()
		.primaryKey()
		.$defaultFn(() => nanoid()),
	serverUrl: text("serverUrl").notNull(),
	topic: text("topic").notNull(),
	accessToken: encryptedText("accessToken"),
	priority: integer("priority").notNull().default(3),
});

export const mattermost = pgTable("mattermost", {
	mattermostId: text("mattermostId")
		.notNull()
		.primaryKey()
		.$defaultFn(() => nanoid()),
	webhookUrl: encryptedText("webhookUrl").notNull(),
	channel: text("channel"),
	username: text("username"),
});

export const custom = pgTable("custom", {
	customId: text("customId")
		.notNull()
		.primaryKey()
		.$defaultFn(() => nanoid()),
	endpoint: encryptedText("endpoint").notNull(),
	headers: jsonb("headers").$type<Record<string, string>>(),
});

export const lark = pgTable("lark", {
	larkId: text("larkId")
		.notNull()
		.primaryKey()
		.$defaultFn(() => nanoid()),
	webhookUrl: encryptedText("webhookUrl").notNull(),
});

export const pushover = pgTable("pushover", {
	pushoverId: text("pushoverId")
		.notNull()
		.primaryKey()
		.$defaultFn(() => nanoid()),
	userKey: encryptedText("userKey").notNull(),
	apiToken: encryptedText("apiToken").notNull(),
	priority: integer("priority").notNull().default(0),
	retry: integer("retry"),
	expire: integer("expire"),
});

export const teams = pgTable("teams", {
	teamsId: text("teamsId")
		.notNull()
		.primaryKey()
		.$defaultFn(() => nanoid()),
	webhookUrl: encryptedText("webhookUrl").notNull(),
});

export const notificationsRelations = relations(notifications, ({ one }) => ({
	slack: one(slack, {
		fields: [notifications.slackId],
		references: [slack.slackId],
	}),
	telegram: one(telegram, {
		fields: [notifications.telegramId],
		references: [telegram.telegramId],
	}),
	discord: one(discord, {
		fields: [notifications.discordId],
		references: [discord.discordId],
	}),
	email: one(email, {
		fields: [notifications.emailId],
		references: [email.emailId],
	}),
	resend: one(resend, {
		fields: [notifications.resendId],
		references: [resend.resendId],
	}),
	gotify: one(gotify, {
		fields: [notifications.gotifyId],
		references: [gotify.gotifyId],
	}),
	ntfy: one(ntfy, {
		fields: [notifications.ntfyId],
		references: [ntfy.ntfyId],
	}),
	mattermost: one(mattermost, {
		fields: [notifications.mattermostId],
		references: [mattermost.mattermostId],
	}),
	custom: one(custom, {
		fields: [notifications.customId],
		references: [custom.customId],
	}),
	lark: one(lark, {
		fields: [notifications.larkId],
		references: [lark.larkId],
	}),
	pushover: one(pushover, {
		fields: [notifications.pushoverId],
		references: [pushover.pushoverId],
	}),
	teams: one(teams, {
		fields: [notifications.teamsId],
		references: [teams.teamsId],
	}),
	organization: one(organization, {
		fields: [notifications.organizationId],
		references: [organization.id],
	}),
}));

export const notificationsSchema = createInsertSchema(notifications);

const notificationUpdateSecret = z.string().optional();

// Outside .pick() and after .required(): API clients written before this field
// keep working, and leaving it out of an update keeps the stored value.
const dokployBackupErrorsOnly = z.boolean().optional();

const projectIdsSchema = z.array(z.string().min(1)).min(1).nullish();

// Lets Test on a saved channel use its stored secrets, which the form only
// has as a placeholder.
const testNotificationIdShape = {
	notificationId: z.string().min(1).optional(),
};

export const apiCreateSlack = notificationsSchema
	.pick({
		appBuildError: true,
		databaseBackup: true,
		dokployBackup: true,
		volumeBackup: true,
		dokployRestart: true,
		name: true,
		appDeploy: true,
		dockerCleanup: true,
		serverThreshold: true,
	})
	.extend({
		webhookUrl: z.string().min(1),
		channel: z.string(),
	})
	.required()
	.extend({ dokployBackupErrorsOnly, projectIds: projectIdsSchema });

export const apiUpdateSlack = apiCreateSlack.partial().extend({
	notificationId: z.string().min(1),
	slackId: z.string(),
	webhookUrl: notificationUpdateSecret,
	organizationId: z.string().optional(),
});

export const apiTestSlackConnection = apiCreateSlack
	.pick({
		webhookUrl: true,
		channel: true,
	})
	.extend(testNotificationIdShape);

export const apiCreateTelegram = notificationsSchema
	.pick({
		appBuildError: true,
		databaseBackup: true,
		dokployBackup: true,
		volumeBackup: true,
		dokployRestart: true,
		name: true,
		appDeploy: true,
		dockerCleanup: true,
		serverThreshold: true,
	})
	.extend({
		botToken: z.string().min(1),
		chatId: z.string().min(1),
		messageThreadId: z.string(),
	})
	.required()
	.extend({ dokployBackupErrorsOnly, projectIds: projectIdsSchema });

export const apiUpdateTelegram = apiCreateTelegram.partial().extend({
	notificationId: z.string().min(1),
	telegramId: z.string().min(1),
	botToken: notificationUpdateSecret,
	organizationId: z.string().optional(),
});

export const apiTestTelegramConnection = apiCreateTelegram
	.pick({
		botToken: true,
		chatId: true,
		messageThreadId: true,
	})
	.extend(testNotificationIdShape);

export const apiCreateDiscord = notificationsSchema
	.pick({
		appBuildError: true,
		databaseBackup: true,
		dokployBackup: true,
		volumeBackup: true,
		dokployRestart: true,
		name: true,
		appDeploy: true,
		dockerCleanup: true,
		serverThreshold: true,
	})
	.extend({
		webhookUrl: z.string().min(1),
		decoration: z.boolean(),
	})
	.required()
	.extend({ dokployBackupErrorsOnly, projectIds: projectIdsSchema });

export const apiUpdateDiscord = apiCreateDiscord.partial().extend({
	notificationId: z.string().min(1),
	discordId: z.string().min(1),
	webhookUrl: notificationUpdateSecret,
	organizationId: z.string().optional(),
});

export const apiTestDiscordConnection = apiCreateDiscord
	.pick({
		webhookUrl: true,
	})
	.extend({
		decoration: z.boolean().optional(),
	})
	.extend(testNotificationIdShape);

export const apiCreateEmail = notificationsSchema
	.pick({
		appBuildError: true,
		databaseBackup: true,
		dokployBackup: true,
		volumeBackup: true,
		dokployRestart: true,
		name: true,
		appDeploy: true,
		dockerCleanup: true,
		serverThreshold: true,
	})
	.extend({
		smtpServer: z.string().min(1),
		smtpPort: z.number().min(1),
		username: z.string().min(1),
		password: z.string().min(1),
		fromAddress: z.string().min(1),
		toAddresses: z.array(z.string()).min(1),
	})
	.required()
	.extend({ dokployBackupErrorsOnly, projectIds: projectIdsSchema });

export const apiUpdateEmail = apiCreateEmail.partial().extend({
	notificationId: z.string().min(1),
	emailId: z.string().min(1),
	password: notificationUpdateSecret,
	organizationId: z.string().optional(),
});

export const apiTestEmailConnection = apiCreateEmail
	.pick({
		smtpServer: true,
		smtpPort: true,
		username: true,
		password: true,
		toAddresses: true,
		fromAddress: true,
	})
	.extend(testNotificationIdShape);

export const apiCreateResend = notificationsSchema
	.pick({
		appBuildError: true,
		databaseBackup: true,
		dokployBackup: true,
		volumeBackup: true,
		dokployRestart: true,
		name: true,
		appDeploy: true,
		dockerCleanup: true,
		serverThreshold: true,
	})
	.extend({
		apiKey: z.string().min(1),
		fromAddress: z.string().min(1),
		toAddresses: z.array(z.string()).min(1),
	})
	.required()
	.extend({ dokployBackupErrorsOnly, projectIds: projectIdsSchema });

export const apiUpdateResend = apiCreateResend.partial().extend({
	notificationId: z.string().min(1),
	resendId: z.string().min(1),
	apiKey: notificationUpdateSecret,
	organizationId: z.string().optional(),
});

export const apiTestResendConnection = apiCreateResend
	.pick({
		apiKey: true,
		fromAddress: true,
		toAddresses: true,
	})
	.extend(testNotificationIdShape);

export const apiCreateGotify = notificationsSchema
	.pick({
		appBuildError: true,
		databaseBackup: true,
		dokployBackup: true,
		volumeBackup: true,
		dokployRestart: true,
		name: true,
		appDeploy: true,
		dockerCleanup: true,
		serverThreshold: true,
	})
	.extend({
		serverUrl: z.string().min(1),
		appToken: z.string().min(1),
		priority: z.number().min(1),
		decoration: z.boolean(),
	})
	.required()
	.extend({ dokployBackupErrorsOnly, projectIds: projectIdsSchema });

export const apiUpdateGotify = apiCreateGotify.partial().extend({
	notificationId: z.string().min(1),
	gotifyId: z.string().min(1),
	appToken: notificationUpdateSecret,
	organizationId: z.string().optional(),
});

export const apiTestGotifyConnection = apiCreateGotify
	.pick({
		serverUrl: true,
		appToken: true,
		priority: true,
	})
	.extend({
		decoration: z.boolean().optional(),
	})
	.extend(testNotificationIdShape);

export const apiCreateNtfy = notificationsSchema
	.pick({
		appBuildError: true,
		databaseBackup: true,
		dokployBackup: true,
		volumeBackup: true,
		dokployRestart: true,
		name: true,
		appDeploy: true,
		dockerCleanup: true,
		serverThreshold: true,
	})
	.extend({
		serverUrl: z.string().min(1),
		topic: z.string().min(1),
		accessToken: z.string().optional(),
		priority: z.number().min(1),
	})
	.required()
	.extend({ dokployBackupErrorsOnly, projectIds: projectIdsSchema });

export const apiUpdateNtfy = apiCreateNtfy.partial().extend({
	notificationId: z.string().min(1),
	ntfyId: z.string().min(1),
	organizationId: z.string().optional(),
});

export const apiTestNtfyConnection = apiCreateNtfy
	.pick({
		serverUrl: true,
		topic: true,
		accessToken: true,
		priority: true,
	})
	.extend(testNotificationIdShape);

export const apiCreateMattermost = notificationsSchema
	.pick({
		appBuildError: true,
		databaseBackup: true,
		dokployBackup: true,
		volumeBackup: true,
		dokployRestart: true,
		name: true,
		appDeploy: true,
		dockerCleanup: true,
		serverThreshold: true,
	})
	.extend({
		projectIds: projectIdsSchema,
		webhookUrl: z.string().url(),
		channel: z.string().optional(),
		username: z.string().optional(),
		dokployBackupErrorsOnly,
	})
	.required({
		name: true,
		webhookUrl: true,
		appBuildError: true,
		databaseBackup: true,
		dokployBackup: true,
		volumeBackup: true,
		dokployRestart: true,
		appDeploy: true,
		dockerCleanup: true,
		serverThreshold: true,
	});

export const apiUpdateMattermost = apiCreateMattermost.partial().extend({
	notificationId: z.string().min(1),
	mattermostId: z.string().min(1),
	webhookUrl: notificationUpdateSecret,
	organizationId: z.string().optional(),
});

export const apiTestMattermostConnection = apiCreateMattermost
	.pick({
		webhookUrl: true,
		channel: true,
		username: true,
	})
	.extend({
		channel: z.string().optional(),
		username: z.string().optional(),
	})
	.extend(testNotificationIdShape);

export const apiFindOneNotification = z.object({
	notificationId: z.string().min(1),
});

export const apiCreateCustom = notificationsSchema
	.pick({
		appBuildError: true,
		databaseBackup: true,
		dokployBackup: true,
		volumeBackup: true,
		dokployRestart: true,
		name: true,
		appDeploy: true,
		dockerCleanup: true,
		serverThreshold: true,
	})
	.extend({
		projectIds: projectIdsSchema,
		endpoint: z.string().min(1),
		headers: z.record(z.string(), z.string()).optional(),
		dokployBackupErrorsOnly,
	});

export const apiUpdateCustom = apiCreateCustom.partial().extend({
	notificationId: z.string().min(1),
	customId: z.string().min(1),
	endpoint: notificationUpdateSecret,
	organizationId: z.string().optional(),
});

export const apiTestCustomConnection = z
	.object({
		endpoint: z.string().min(1),
		headers: z.record(z.string(), z.string()).optional(),
	})
	.extend(testNotificationIdShape);

export const apiCreateLark = notificationsSchema
	.pick({
		appBuildError: true,
		databaseBackup: true,
		dokployBackup: true,
		volumeBackup: true,
		dokployRestart: true,
		name: true,
		appDeploy: true,
		dockerCleanup: true,
		serverThreshold: true,
	})
	.extend({
		webhookUrl: z.string().min(1),
	})
	.required()
	.extend({ dokployBackupErrorsOnly, projectIds: projectIdsSchema });

export const apiUpdateLark = apiCreateLark.partial().extend({
	notificationId: z.string().min(1),
	larkId: z.string().min(1),
	webhookUrl: notificationUpdateSecret,
	organizationId: z.string().optional(),
});

export const apiTestLarkConnection = apiCreateLark
	.pick({
		webhookUrl: true,
	})
	.extend(testNotificationIdShape);

export const apiCreateTeams = notificationsSchema
	.pick({
		appBuildError: true,
		databaseBackup: true,
		dokployBackup: true,
		volumeBackup: true,
		dokployRestart: true,
		name: true,
		appDeploy: true,
		dockerCleanup: true,
		serverThreshold: true,
	})
	.extend({
		webhookUrl: z.string().min(1),
	})
	.required()
	.extend({ dokployBackupErrorsOnly, projectIds: projectIdsSchema });

export const apiUpdateTeams = apiCreateTeams.partial().extend({
	notificationId: z.string().min(1),
	teamsId: z.string().min(1),
	webhookUrl: notificationUpdateSecret,
	organizationId: z.string().optional(),
});

export const apiTestTeamsConnection = apiCreateTeams
	.pick({
		webhookUrl: true,
	})
	.extend(testNotificationIdShape);

export const apiCreatePushover = notificationsSchema
	.pick({
		appBuildError: true,
		databaseBackup: true,
		dokployBackup: true,
		volumeBackup: true,
		dokployRestart: true,
		name: true,
		appDeploy: true,
		dockerCleanup: true,
		serverThreshold: true,
	})
	.extend({
		projectIds: projectIdsSchema,
		userKey: z.string().min(1),
		apiToken: z.string().min(1),
		priority: z.number().min(-2).max(2).default(0),
		dokployBackupErrorsOnly,
		retry: z.number().min(30).nullish(),
		expire: z.number().min(1).max(10800).nullish(),
	})
	.refine(
		(data) =>
			data.priority !== 2 || (data.retry != null && data.expire != null),
		{
			message: "Retry and expire are required for emergency priority (2)",
			path: ["retry"],
		},
	);

export const apiUpdatePushover = z.object({
	notificationId: z.string().min(1),
	pushoverId: z.string().min(1),
	organizationId: z.string().optional(),
	userKey: notificationUpdateSecret,
	apiToken: notificationUpdateSecret,
	priority: z.number().min(-2).max(2).optional(),
	retry: z.number().min(30).nullish(),
	expire: z.number().min(1).max(10800).nullish(),
	appBuildError: z.boolean().optional(),
	databaseBackup: z.boolean().optional(),
	dokployBackup: z.boolean().optional(),
	dokployBackupErrorsOnly,
	volumeBackup: z.boolean().optional(),
	dokployRestart: z.boolean().optional(),
	name: z.string().optional(),
	appDeploy: z.boolean().optional(),
	dockerCleanup: z.boolean().optional(),
	serverThreshold: z.boolean().optional(),
	projectIds: projectIdsSchema,
});

export const apiTestPushoverConnection = z
	.object({
		...testNotificationIdShape,
		userKey: z.string().min(1),
		apiToken: z.string().min(1),
		priority: z.number().min(-2).max(2),
		retry: z.number().min(30).nullish(),
		expire: z.number().min(1).max(10800).nullish(),
	})
	.refine(
		(data) =>
			data.priority !== 2 || (data.retry != null && data.expire != null),
		{
			message: "Retry and expire are required for emergency priority (2)",
			path: ["retry"],
		},
	);

export const apiSendTest = notificationsSchema
	.extend({
		botToken: z.string(),
		chatId: z.string(),
		webhookUrl: z.string(),
		channel: z.string(),
		smtpServer: z.string(),
		smtpPort: z.number(),
		fromAddress: z.string(),
		username: z.string(),
		password: z.string(),
		toAddresses: z.array(z.string()),
		apiKey: z.string(),
		serverUrl: z.string(),
		topic: z.string(),
		appToken: z.string(),
		accessToken: z.string().optional(),
		priority: z.number(),
		endpoint: z.string(),
		headers: z.string(),
	})
	.partial();
