import { relations } from "drizzle-orm";
import { boolean, pgTable, text, timestamp } from "drizzle-orm/pg-core";
import { createInsertSchema } from "drizzle-zod";
import { nanoid } from "nanoid";
import { z } from "zod";
import {
	ADDITIONAL_FLAG_ERROR,
	ADDITIONAL_FLAG_REGEX,
	getAgeRecipientsValidationError,
	isRcloneAdditionalFlagAllowed,
	RCLONE_ADDITIONAL_FLAG_ERROR,
} from "../validations/destination";
import { organization } from "./account";
import { backups } from "./backups";
import { encryptedText } from "./utils";

export const destinations = pgTable("destination", {
	destinationId: text("destinationId")
		.notNull()
		.primaryKey()
		.$defaultFn(() => nanoid()),
	name: text("name").notNull(),
	provider: text("provider"),
	accessKey: text("accessKey").notNull(),
	secretAccessKey: text("secretAccessKey").notNull(),
	bucket: text("bucket").notNull(),
	region: text("region").notNull(),
	endpoint: text("endpoint").notNull(),
	additionalFlags: text("additionalFlags").array(),
	encryptionEnabled: boolean("encryptionEnabled").notNull().default(false),
	encryptionKey: encryptedText("encryptionKey"),
	ageRecipients: text("ageRecipients"),
	organizationId: text("organizationId")
		.notNull()
		.references(() => organization.id, { onDelete: "cascade" }),
	createdAt: timestamp("createdAt").notNull().defaultNow(),
});

export const destinationsRelations = relations(
	destinations,
	({ many, one }) => ({
		backups: many(backups),
		organization: one(organization, {
			fields: [destinations.organizationId],
			references: [organization.id],
		}),
	}),
);

const createSchema = createInsertSchema(destinations, {
	destinationId: z.string().optional(),
	name: z.string().min(1),
	provider: z.string().nullable().optional(),
	accessKey: z.string(),
	bucket: z.string(),
	endpoint: z.string(),
	secretAccessKey: z.string(),
	region: z.string(),
	additionalFlags: z
		.array(
			z
				.string()
				.regex(ADDITIONAL_FLAG_REGEX, ADDITIONAL_FLAG_ERROR)
				.refine(isRcloneAdditionalFlagAllowed, RCLONE_ADDITIONAL_FLAG_ERROR),
		)
		.default([])
		.nullable()
		.optional(),
});

const ageRecipientsSchema = z
	.string()
	.max(65536, "Age recipients list is too long")
	.nullable()
	.optional()
	.superRefine((value, ctx) => {
		const error = getAgeRecipientsValidationError(value);
		if (error) {
			ctx.addIssue({
				code: z.ZodIssueCode.custom,
				message: error,
			});
		}
	});

const encryptionFields = {
	encryptionEnabled: z.boolean().optional(),
	encryptionKey: z
		.string()
		.min(16, "The encryption key must be at least 16 characters")
		.refine((key) => !key.startsWith("enc:v1:"), "Invalid encryption key")
		.optional(),
	ageRecipients: ageRecipientsSchema,
};

export const apiCreateDestination = createSchema
	.pick({
		name: true,
		provider: true,
		accessKey: true,
		bucket: true,
		region: true,
		endpoint: true,
		secretAccessKey: true,
		additionalFlags: true,
	})
	.required()
	.extend({
		serverId: z.string().optional(),
		...encryptionFields,
	});

export const apiTestDestinationConnection = apiCreateDestination.extend({
	destinationId: z.string().min(1).optional(),
});

export const apiFindOneDestination = z.object({
	destinationId: z.string().min(1),
});

export const apiRemoveDestination = createSchema
	.pick({
		destinationId: true,
	})
	.required();

export const apiUpdateDestination = createSchema
	.pick({
		name: true,
		accessKey: true,
		bucket: true,
		region: true,
		endpoint: true,
		secretAccessKey: true,
		destinationId: true,
		provider: true,
		additionalFlags: true,
	})
	.required()
	.extend({
		serverId: z.string().optional(),
		...encryptionFields,
	});
