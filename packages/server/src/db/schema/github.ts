import { VALID_BRANCH_REGEX } from "@dokploy/server/utils/git-branch-validation";
import { relations } from "drizzle-orm";
import { integer, pgTable, text } from "drizzle-orm/pg-core";
import { nanoid } from "nanoid";
import { z } from "zod";
import { gitProvider } from "./git-provider";
import { encryptedText, isNotEncryptedPrefix } from "./utils";

export const github = pgTable("github", {
	githubId: text("githubId")
		.notNull()
		.primaryKey()
		.$defaultFn(() => nanoid()),
	githubAppName: text("githubAppName"),
	githubAppId: integer("githubAppId"),
	githubClientId: text("githubClientId"),
	githubClientSecret: encryptedText("githubClientSecret"),
	githubInstallationId: text("githubInstallationId"),
	githubPrivateKey: encryptedText("githubPrivateKey"),
	githubWebhookSecret: encryptedText("githubWebhookSecret"),
	githubUrl: text("githubUrl").default("https://github.com").notNull(),
	gitProviderId: text("gitProviderId")
		.notNull()
		.references(() => gitProvider.gitProviderId, { onDelete: "cascade" }),
});

export const githubProviderRelations = relations(github, ({ one }) => ({
	gitProvider: one(gitProvider, {
		fields: [github.gitProviderId],
		references: [gitProvider.gitProviderId],
	}),
}));

const githubSecretSchema = z
	.string()
	.refine(isNotEncryptedPrefix, "Invalid GitHub secret");

export const apiCreateGithub = z.object({
	githubAppName: z.string().optional(),
	githubAppId: z.number().optional(),
	githubClientId: z.string().optional(),
	githubClientSecret: githubSecretSchema.optional(),
	githubInstallationId: z.string().optional(),
	githubPrivateKey: githubSecretSchema.optional(),
	githubWebhookSecret: githubSecretSchema.nullable(),
	githubUrl: z
		.url()
		.startsWith("https://", "Only https is supported for GitHub instances")
		.optional(),
	gitProviderId: z.string().optional(),
	name: z.string().min(1),
});

export const apiFindGithubBranches = z.object({
	repo: z.string().min(1),
	owner: z.string().min(1),
	githubId: z.string().optional(),
});

export const apiFindGithubComposeFiles = z.object({
	repo: z.string().min(1),
	owner: z.string().min(1),
	branch: z.string().min(1).regex(VALID_BRANCH_REGEX, "Invalid branch name"),
	githubId: z.string().min(1),
});

export const apiFindOneGithub = z.object({
	githubId: z.string().min(1),
});

export const apiUpdateGithub = z.object({
	githubId: z.string().min(1),
	name: z.string().min(1),
	gitProviderId: z.string().min(1),
	githubAppName: z.string().min(1),
});
