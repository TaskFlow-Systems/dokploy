import { relations } from "drizzle-orm";
import { integer, pgTable, text } from "drizzle-orm/pg-core";
import { createInsertSchema } from "drizzle-zod";
import { nanoid } from "nanoid";
import { z } from "zod";
import { gitProvider } from "./git-provider";
import { encryptedText, isNotEncryptedPrefix } from "./utils";

export const gitea = pgTable("gitea", {
	giteaId: text("giteaId")
		.notNull()
		.primaryKey()
		.$defaultFn(() => nanoid()),
	giteaUrl: text("giteaUrl").default("https://gitea.com").notNull(),
	giteaInternalUrl: text("giteaInternalUrl"),
	redirectUri: text("redirect_uri"),
	clientId: text("client_id"),
	clientSecret: encryptedText("client_secret"),
	webhookSecret: encryptedText("webhook_secret"),
	organizationName: text("organization_name"),
	gitProviderId: text("gitProviderId")
		.notNull()
		.references(() => gitProvider.gitProviderId, { onDelete: "cascade" }),
	accessToken: encryptedText("access_token"),
	refreshToken: encryptedText("refresh_token"),
	expiresAt: integer("expires_at"),
	scopes: text("scopes").default("repo,repo:status,read:user,read:org"),
	// legacy-v032-drop-in-pr2c
	lastAuthenticatedAt: integer("last_authenticated_at"),
});

export const giteaProviderRelations = relations(gitea, ({ one }) => ({
	gitProvider: one(gitProvider, {
		fields: [gitea.gitProviderId],
		references: [gitProvider.gitProviderId],
	}),
}));

const giteaSecretSchema = z
	.string()
	.refine(isNotEncryptedPrefix, "Invalid Gitea secret");

const createSchema = createInsertSchema(gitea, {
	clientSecret: giteaSecretSchema.nullable().optional(),
	webhookSecret: giteaSecretSchema.nullable().optional(),
	accessToken: giteaSecretSchema.nullable().optional(),
	refreshToken: giteaSecretSchema.nullable().optional(),
});

export const apiCreateGitea = createSchema.extend({
	clientId: z.string().optional(),
	clientSecret: giteaSecretSchema.optional(),
	webhookSecret: giteaSecretSchema.optional(),
	gitProviderId: z.string().optional(),
	redirectUri: z.string().optional(),
	name: z.string().min(1),
	giteaUrl: z.string().min(1),
	giteaInternalUrl: z.string().optional().nullable(),
	giteaUsername: z.string().optional(),
	accessToken: giteaSecretSchema.optional(),
	refreshToken: giteaSecretSchema.optional(),
	expiresAt: z.number().optional(),
	organizationName: z.string().optional(),
	scopes: z.string().optional(),
});

export const apiFindOneGitea = createSchema
	.extend({
		giteaId: z.string().min(1),
	})
	.pick({ giteaId: true });

export const apiGiteaTestConnection = createSchema
	.extend({
		organizationName: z.string().optional(),
	})
	.pick({ giteaId: true, organizationName: true });

export type ApiGiteaTestConnection = z.infer<typeof apiGiteaTestConnection>;

export const apiFindGiteaBranches = z.object({
	owner: z.string().min(1),
	repositoryName: z.string().min(1),
	giteaId: z.string().optional(),
});

export const apiUpdateGitea = createSchema.extend({
	clientId: z.string().optional(),
	clientSecret: giteaSecretSchema.optional(),
	webhookSecret: giteaSecretSchema.optional(),
	redirectUri: z.string().optional(),
	name: z.string().min(1),
	giteaId: z.string().min(1),
	giteaUrl: z.string().min(1),
	giteaInternalUrl: z.string().optional().nullable(),
	giteaUsername: z.string().optional(),
	accessToken: giteaSecretSchema.optional(),
	refreshToken: giteaSecretSchema.optional(),
	expiresAt: z.number().optional(),
	organizationName: z.string().optional(),
	scopes: z.string().optional(),
});
