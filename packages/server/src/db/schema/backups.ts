import { relations } from "drizzle-orm";
import {
	type AnyPgColumn,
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
import { cronExpressionSchema } from "../validations/cron";
import { generateAppName } from ".";
import { compose } from "./compose";
import { deployments } from "./deployment";
import { destinations } from "./destination";
import { libsql } from "./libsql";
import { mariadb } from "./mariadb";
import { mongo } from "./mongo";
import { mysql } from "./mysql";
import { postgres } from "./postgres";
import { user } from "./user";

const safeBackupShellNamePattern = /^[a-zA-Z0-9_][a-zA-Z0-9_.-]*$/;
const safeBackupShellName = (fieldName: string) =>
	z
		.string()
		.trim()
		.min(1)
		.regex(
			safeBackupShellNamePattern,
			`${fieldName} may only contain letters, numbers, underscores, dots, and dashes, and must start with a letter, number, or underscore`,
		);

const safeBackupRetentionCount = z.number().int().min(0).nullable().optional();

const backupMetadataSchema = z
	.object({
		postgres: z
			.object({
				databaseUser: z.string().min(1),
			})
			.optional(),
		mariadb: z
			.object({
				databaseUser: z.string().min(1),
				databasePassword: z.string(),
			})
			.optional(),
		mongo: z
			.object({
				databaseUser: z.string().min(1),
				databasePassword: z.string(),
			})
			.optional(),
		mysql: z
			.object({
				databaseRootPassword: z.string(),
			})
			.optional(),
	})
	.strict();
const apiBackupMetadata = backupMetadataSchema.nullable().optional();

export const databaseType = pgEnum("databaseType", [
	"postgres",
	"mariadb",
	"mysql",
	"mongo",
	"web-server",
	"libsql",
]);

export const backupType = pgEnum("backupType", ["database", "compose"]);

export const backups = pgTable("backup", {
	backupId: text("backupId")
		.notNull()
		.primaryKey()
		.$defaultFn(() => nanoid()),
	appName: text("appName")
		.notNull()
		.$defaultFn(() => generateAppName("backup"))
		.unique(),
	schedule: text("schedule").notNull(),
	enabled: boolean("enabled"),
	database: text("database").notNull(),
	prefix: text("prefix").notNull(),
	customName: text("customName"),
	serviceName: text("serviceName"),
	destinationId: text("destinationId")
		.notNull()
		.references(() => destinations.destinationId, { onDelete: "cascade" }),
	keepLatestCount: integer("keepLatestCount"),
	includeEncryptionKey: boolean("includeEncryptionKey").notNull().default(true),
	backupType: backupType("backupType").notNull().default("database"),
	databaseType: databaseType("databaseType").notNull(),
	composeId: text("composeId").references(
		(): AnyPgColumn => compose.composeId,
		{
			onDelete: "cascade",
		},
	),
	postgresId: text("postgresId").references(
		(): AnyPgColumn => postgres.postgresId,
		{
			onDelete: "cascade",
		},
	),
	mariadbId: text("mariadbId").references(
		(): AnyPgColumn => mariadb.mariadbId,
		{
			onDelete: "cascade",
		},
	),
	mysqlId: text("mysqlId").references((): AnyPgColumn => mysql.mysqlId, {
		onDelete: "cascade",
	}),
	mongoId: text("mongoId").references((): AnyPgColumn => mongo.mongoId, {
		onDelete: "cascade",
	}),
	libsqlId: text("libsqlId").references((): AnyPgColumn => libsql.libsqlId, {
		onDelete: "cascade",
	}),
	userId: text("userId").references(() => user.id, { onDelete: "set null" }),
	// Only for compose backups
	metadata: jsonb("metadata").$type<
		| {
				postgres?: {
					databaseUser: string;
				};
				mariadb?: {
					databaseUser: string;
					databasePassword: string;
				};
				mongo?: {
					databaseUser: string;
					databasePassword: string;
				};
				mysql?: {
					databaseRootPassword: string;
				};
		  }
		| undefined
	>(),
});

export const backupsRelations = relations(backups, ({ one, many }) => ({
	destination: one(destinations, {
		fields: [backups.destinationId],
		references: [destinations.destinationId],
	}),
	postgres: one(postgres, {
		fields: [backups.postgresId],
		references: [postgres.postgresId],
	}),
	mariadb: one(mariadb, {
		fields: [backups.mariadbId],
		references: [mariadb.mariadbId],
	}),
	mysql: one(mysql, {
		fields: [backups.mysqlId],
		references: [mysql.mysqlId],
	}),
	mongo: one(mongo, {
		fields: [backups.mongoId],
		references: [mongo.mongoId],
	}),
	libsql: one(libsql, {
		fields: [backups.libsqlId],
		references: [libsql.libsqlId],
	}),
	user: one(user, {
		fields: [backups.userId],
		references: [user.id],
	}),
	compose: one(compose, {
		fields: [backups.composeId],
		references: [compose.composeId],
	}),
	deployments: many(deployments),
}));

const customNameSchema = z
	.string()
	.trim()
	.max(100, "Custom name must be 100 characters or less")
	.regex(
		/^([a-zA-Z0-9][a-zA-Z0-9._-]*)?$/,
		"Must start with a letter or number; only letters, numbers, dots, hyphens and underscores are allowed",
	)
	.optional();

const createSchema = createInsertSchema(backups, {
	backupId: z.string().optional(),
	destinationId: z.string(),
	enabled: z.boolean().nullable().optional(),
	prefix: z.string().min(1),
	// Nullable so a saved backup row can be copied as is (project duplication).
	customName: customNameSchema.nullable(),
	database: safeBackupShellName("Database name"),
	serviceName: safeBackupShellName("Service name").nullable().optional(),
	schedule: cronExpressionSchema,
	keepLatestCount: safeBackupRetentionCount,
	databaseType: z.enum([
		"postgres",
		"mariadb",
		"mysql",
		"mongo",
		"web-server",
		"libsql",
	]),
	postgresId: z.string().nullable().optional(),
	mariadbId: z.string().nullable().optional(),
	mysqlId: z.string().nullable().optional(),
	mongoId: z.string().nullable().optional(),
	libsqlId: z.string().nullable().optional(),
	userId: z.string().nullable().optional(),
	includeEncryptionKey: z.boolean().optional(),
	metadata: apiBackupMetadata,
});

export const apiCreateBackup = createSchema
	.pick({
		schedule: true,
		enabled: true,
		prefix: true,
		customName: true,
		destinationId: true,
		keepLatestCount: true,
		database: true,
		mariadbId: true,
		mysqlId: true,
		postgresId: true,
		mongoId: true,
		libsqlId: true,
		databaseType: true,
		userId: true,
		backupType: true,
		composeId: true,
		serviceName: true,
		includeEncryptionKey: true,
		metadata: true,
	})
	.extend({
		metadata: apiBackupMetadata,
		serviceName: safeBackupShellName("Service name").nullable().optional(),
		includeEncryptionKey: z.boolean().optional(),
		backupType: z.enum(["database", "compose"]),
	});

export const apiFindOneBackup = z.object({
	backupId: z.string().min(1),
});

export const apiRemoveBackup = createSchema
	.pick({
		backupId: true,
	})
	.required();

export const apiUpdateBackup = createSchema
	.pick({
		schedule: true,
		enabled: true,
		prefix: true,
		backupId: true,
		destinationId: true,
		database: true,
		keepLatestCount: true,
		serviceName: true,
		metadata: true,
		databaseType: true,
	})
	.required()
	.extend({
		metadata: apiBackupMetadata,
		serviceName: safeBackupShellName("Service name").nullable().optional(),
		includeEncryptionKey: z.boolean().optional(),
		// backup.one returns null for a backup without a name, and a client may send the
		// row back as it was read.
		customName: customNameSchema.nullable(),
	});

const AGE_SECRET_KEY_LINE_PATTERN = /^AGE-SECRET-KEY-(PQ-)?1[0-9A-Z]+$/;

export const apiStageRestoreKey = z.object({
	ageSecretKey: z
		.string()
		.trim()
		.min(1, "Age secret key is required")
		.max(4096, "Age secret key is too long")
		.refine((value) => {
			const lines = value
				.split(/\r?\n/)
				.map((line) => line.trim())
				.filter((line) => line.length > 0 && !line.startsWith("#"));
			return (
				lines.length > 0 &&
				lines.every((line) => AGE_SECRET_KEY_LINE_PATTERN.test(line))
			);
		}, "Invalid age secret key format. Expected AGE-SECRET-KEY-PQ-1... or AGE-SECRET-KEY-1..."),
});

export const apiRestoreBackup = z.object({
	databaseId: z.string(),
	databaseType: z.enum([
		"postgres",
		"mysql",
		"mariadb",
		"mongo",
		"web-server",
		"libsql",
	]),
	backupType: z.enum(["database", "compose"]),
	databaseName: safeBackupShellName("Database name"),
	backupFile: z.string().min(1),
	destinationId: z.string().min(1),
	restoreKeyId: z.string().uuid().optional(),
	metadata: z
		.object({
			serviceName: safeBackupShellName("Service name").optional(),
			postgres: z
				.object({
					databaseUser: z.string().min(1),
				})
				.optional(),
			mariadb: z
				.object({
					databaseUser: z.string().min(1),
					databasePassword: z.string(),
				})
				.optional(),
			mongo: z
				.object({
					databaseUser: z.string().min(1),
					databasePassword: z.string(),
				})
				.optional(),
			mysql: z
				.object({
					databaseRootPassword: z.string(),
				})
				.optional(),
		})
		.optional(),
});
