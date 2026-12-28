import { relations } from "drizzle-orm";
import { boolean, pgTable, text } from "drizzle-orm/pg-core";
import { createInsertSchema } from "drizzle-zod";
import { nanoid } from "nanoid";
import { z } from "zod";
import { organization } from "./account";
import { server } from "./server";
import { encryptedText, generateAppName, isNotEncryptedPrefix } from "./utils";

export const certificates = pgTable("certificate", {
	certificateId: text("certificateId")
		.notNull()
		.primaryKey()
		.$defaultFn(() => nanoid()),
	name: text("name").notNull(),
	certificateData: text("certificateData").notNull(),
	privateKey: encryptedText("privateKey").notNull(),
	certificatePath: text("certificatePath")
		.notNull()
		.$defaultFn(() => generateAppName("certificate"))
		.unique(),
	// legacy-v032-drop-in-pr2c
	autoRenew: boolean("autoRenew"),
	organizationId: text("organizationId")
		.notNull()
		.references(() => organization.id, { onDelete: "cascade" }),
	serverId: text("serverId").references(() => server.serverId, {
		onDelete: "cascade",
	}),
});

export const certificatesRelations = relations(certificates, ({ one }) => ({
	server: one(server, {
		fields: [certificates.serverId],
		references: [server.serverId],
	}),
	organization: one(organization, {
		fields: [certificates.organizationId],
		references: [organization.id],
	}),
}));

const certificatePrivateKeySchema = z
	.string()
	.min(1)
	.refine(isNotEncryptedPrefix, "Invalid certificate private key");

export const apiCreateCertificate = createInsertSchema(certificates, {
	name: z.string().min(1),
	certificateData: z.string().min(1),
	privateKey: certificatePrivateKeySchema,
	autoRenew: z.boolean().nullable().optional(),
	serverId: z.string().nullable().optional(),
}).omit({ certificatePath: true });

export const apiFindCertificate = z.object({
	certificateId: z.string().min(1),
});

export const apiUpdateCertificate = z.object({
	certificateId: z.string().min(1),
	name: z.string().min(1).optional(),
	certificateData: z.string().min(1).optional(),
	privateKey: certificatePrivateKeySchema.optional(),
});

export const apiDeleteCertificate = z.object({
	certificateId: z.string().min(1),
});
