import {
	createBackup,
	findBackupById,
	findBackupsByDbId,
	findComposeByBackupId,
	findComposeById,
	findLibsqlByBackupId,
	findLibsqlById,
	findMariadbByBackupId,
	findMariadbById,
	findMongoByBackupId,
	findMongoById,
	findMySqlByBackupId,
	findMySqlById,
	findPostgresByBackupId,
	findPostgresById,
	findServerById,
	getBackupDownloadUrl,
	IS_CLOUD,
	keepLatestNBackups,
	listBackupFilesByBackupId,
	type RcloneFile,
	removeBackupById,
	removeScheduleBackup,
	runLibsqlBackup,
	runMariadbBackup,
	runMongoBackup,
	runMySqlBackup,
	runPostgresBackup,
	runWebServerBackup,
	scheduleBackup,
	updateBackupById,
} from "@dokploy/server";
import { db } from "@dokploy/server/db";
import { backups, volumeBackups } from "@dokploy/server/db/schema";
import {
	checkPermission,
	checkServicePermissionAndAccess,
} from "@dokploy/server/services/permission";
import {
	isAgeBackupFile,
	normalizeAgeSecretKey,
} from "@dokploy/server/utils/backups/age";
import { runComposeBackup } from "@dokploy/server/utils/backups/compose";
import { listRcloneBackupObjects } from "@dokploy/server/utils/backups/files";
import {
	assertRcloneS3DestinationAllowed,
	buildRcloneS3Command,
	getBackupShortId,
	getRcloneS3Destination,
	getS3CredentialsOptions,
	normalizeS3Path,
} from "@dokploy/server/utils/backups/utils";
import { normalizeRelativeFilePath } from "@dokploy/server/utils/filesystem/safe-path";
import {
	execAsync,
	execAsyncRemote,
} from "@dokploy/server/utils/process/execAsync";
import { formatCommandFailure } from "@dokploy/server/utils/process/failure-message";
import {
	restoreComposeBackup,
	restoreLibsqlBackup,
	restoreMariadbBackup,
	restoreMongoBackup,
	restoreMySqlBackup,
	restorePostgresBackup,
	restoreWebServerBackup,
} from "@dokploy/server/utils/restore";
import {
	formatRestoreError,
	reportRestoreFailure,
} from "@dokploy/server/utils/restore/failure";
import {
	acquireRestoreLock,
	composeRestoreTargetKey,
	dbRestoreTargetKey,
	WEB_SERVER_RESTORE_TARGET_KEY,
} from "@dokploy/server/utils/restore/in-flight";
import {
	consumeRestoreKey,
	stageRestoreKey,
} from "@dokploy/server/utils/restore/key-store";
import { normalizeRestoreBackupFile } from "@dokploy/server/utils/restore/safe-input";
import { signScheduledQueueJob } from "@dokploy/server/utils/schedules/signed-job";
import {
	isRedactedSecretValue,
	redactBackupScheduleSecrets,
	redactSensitiveText,
} from "@dokploy/server/utils/security/redaction";
import { TRPCError } from "@trpc/server";
import { and, eq } from "drizzle-orm";
import { z } from "zod";
import {
	createTRPCRouter,
	protectedProcedure,
	requireSensitiveVerification,
	withPermission,
} from "@/server/api/trpc";
import { assertBrowserSession } from "@/server/api/utils/api-key-session";
import { audit } from "@/server/api/utils/audit";
import { assertDestinationAccess } from "@/server/api/utils/destination-access";
import { assertTargetServerAccess } from "@/server/api/utils/placement-access";
import { assertDatabaseBackupLimit } from "@/server/api/utils/plan-limits";
import {
	apiCreateBackup,
	apiFindOneBackup,
	apiRemoveBackup,
	apiRestoreBackup,
	apiStageRestoreKey,
	apiUpdateBackup,
} from "@/server/db/schema";
import {
	removeJob,
	removeSignedJob,
	schedule,
	updateJob,
} from "@/server/utils/backup";

type BackupAction = "create" | "read" | "update" | "delete" | "restore";
type BackupScheduleWithRelations = Awaited<ReturnType<typeof findBackupById>>;
type RestoreBackupInput = z.infer<typeof apiRestoreBackup>;
type BackupAccessCtx = {
	session: { userId: string; activeOrganizationId: string };
	user: { id: string; role: string };
};

type BackupMetadataInput = z.infer<typeof apiUpdateBackup>["metadata"];

const preserveBackupSecretValue = (value: string, existingValue?: string) =>
	isRedactedSecretValue(value) ? (existingValue ?? "") : value;

const preserveBackupMetadataSecrets = (
	metadata: BackupMetadataInput,
	existingMetadata: BackupMetadataInput,
) => {
	if (!metadata) {
		return metadata;
	}

	return {
		...existingMetadata,
		...metadata,
		postgres: metadata.postgres ?? existingMetadata?.postgres,
		mariadb:
			metadata.mariadb || existingMetadata?.mariadb
				? {
						databaseUser:
							metadata.mariadb?.databaseUser ??
							existingMetadata?.mariadb?.databaseUser ??
							"",
						databasePassword: metadata.mariadb
							? preserveBackupSecretValue(
									metadata.mariadb.databasePassword,
									existingMetadata?.mariadb?.databasePassword,
								)
							: (existingMetadata?.mariadb?.databasePassword ?? ""),
					}
				: metadata.mariadb,
		mongo:
			metadata.mongo || existingMetadata?.mongo
				? {
						databaseUser:
							metadata.mongo?.databaseUser ??
							existingMetadata?.mongo?.databaseUser ??
							"",
						databasePassword: metadata.mongo
							? preserveBackupSecretValue(
									metadata.mongo.databasePassword,
									existingMetadata?.mongo?.databasePassword,
								)
							: (existingMetadata?.mongo?.databasePassword ?? ""),
					}
				: metadata.mongo,
		mysql:
			metadata.mysql || existingMetadata?.mysql
				? {
						databaseRootPassword: metadata.mysql
							? preserveBackupSecretValue(
									metadata.mysql.databaseRootPassword,
									existingMetadata?.mysql?.databaseRootPassword,
								)
							: (existingMetadata?.mysql?.databaseRootPassword ?? ""),
					}
				: metadata.mysql,
	};
};

const backupServiceIdFields = [
	"postgresId",
	"mysqlId",
	"mariadbId",
	"mongoId",
	"libsqlId",
	"composeId",
] as const;
type BackupServiceIdShape = {
	[K in (typeof backupServiceIdFields)[number]]?: string | null;
};

const backupServiceFieldByDatabaseType = {
	libsql: "libsqlId",
	mariadb: "mariadbId",
	mongo: "mongoId",
	mysql: "mysqlId",
	postgres: "postgresId",
} as const;

const getBackupServiceBindings = (backup: BackupServiceIdShape) => {
	const bindings: {
		field: (typeof backupServiceIdFields)[number];
		id: string;
	}[] = [];
	for (const field of backupServiceIdFields) {
		const id = backup[field];
		if (id) {
			bindings.push({ field, id });
		}
	}
	return bindings;
};

const assertBoundBackupService = (
	backup: BackupServiceIdShape & {
		backupType: "database" | "compose";
		databaseType: BackupScheduleWithRelations["databaseType"];
	},
) => {
	const bindings = getBackupServiceBindings(backup);

	if (backup.backupType === "compose") {
		if (
			bindings.length !== 1 ||
			bindings[0]?.field !== "composeId" ||
			!backup.composeId
		) {
			throw new TRPCError({
				code: "BAD_REQUEST",
				message: "Compose backups must be linked only to a compose service.",
			});
		}
		return backup.composeId;
	}

	if (backup.databaseType === "web-server") {
		if (bindings.length !== 0) {
			throw new TRPCError({
				code: "BAD_REQUEST",
				message: "Server backups must not be linked to a service.",
			});
		}
		return null;
	}

	const expectedField = backupServiceFieldByDatabaseType[backup.databaseType];
	const serviceId = backup[expectedField];
	if (
		bindings.length !== 1 ||
		!serviceId ||
		bindings[0]?.field !== expectedField
	) {
		throw new TRPCError({
			code: "BAD_REQUEST",
			message: "Backup must be linked only to the selected service type.",
		});
	}

	return serviceId;
};

const assertOwnerOrAdmin = (
	ctx: { user: { role: string } },
	message: string,
) => {
	if (ctx.user.role !== "owner" && ctx.user.role !== "admin") {
		throw new TRPCError({
			code: "UNAUTHORIZED",
			message,
		});
	}
};

const assertWebServerBackupsAvailable = () => {
	if (IS_CLOUD) {
		throw new TRPCError({
			code: "FORBIDDEN",
			message: "Web-server backups are not available in the cloud version",
		});
	}
};

const assertWebServerBackupAccess = async (
	ctx: BackupAccessCtx,
	backup: Pick<BackupScheduleWithRelations, "destinationId" | "databaseType">,
	action: BackupAction,
) => {
	if (backup.databaseType !== "web-server") {
		throw new TRPCError({
			code: "UNAUTHORIZED",
			message: "Backup is not linked to an accessible service.",
		});
	}

	assertWebServerBackupsAvailable();
	assertOwnerOrAdmin(ctx, `You don't have access to ${action} server backups.`);
	await assertDestinationAccess(
		backup.destinationId,
		ctx.session.activeOrganizationId,
	);
};

const assertBackupAccess = async (
	ctx: BackupAccessCtx,
	backup: BackupScheduleWithRelations,
	action: BackupAction,
) => {
	const serviceId = assertBoundBackupService(backup);
	if (serviceId) {
		await checkServicePermissionAndAccess(ctx, serviceId, {
			backup: [action],
		});
		return;
	}

	await assertWebServerBackupAccess(ctx, backup, action);
};

const assertBackupListingAccess = async (
	ctx: BackupAccessCtx,
	backup: BackupServiceIdShape & {
		destinationId: string;
		databaseType: BackupScheduleWithRelations["databaseType"];
		backupType: "database" | "compose";
	},
) => {
	const serviceId = assertBoundBackupService(backup);
	if (serviceId) {
		await checkServicePermissionAndAccess(ctx, serviceId, {
			backup: ["read"],
		});
		return;
	}

	await assertWebServerBackupAccess(ctx, backup, "read");
};

const getRestoreObjectExtension = (input: RestoreBackupInput) => {
	if (input.backupType === "compose") {
		return input.databaseType === "mongo"
			? [".bson.gz", ".bson.gz.age"]
			: [".sql.gz", ".sql.gz.age"];
	}
	if (input.databaseType === "web-server") {
		return [".zip", ".zip.age"];
	}
	return input.databaseType === "mongo"
		? [".bson.gz", ".bson.gz.age"]
		: [".sql.gz", ".sql.gz.age"];
};

const getRestoreServiceAppName = (
	backup: Pick<
		BackupScheduleWithRelations,
		| "appName"
		| "serviceName"
		| "compose"
		| "postgres"
		| "mysql"
		| "mariadb"
		| "mongo"
		| "libsql"
	>,
) => {
	if (backup.compose?.appName) {
		return backup.serviceName
			? `${backup.compose.appName}_${backup.serviceName}`
			: backup.compose.appName;
	}

	return (
		backup.postgres?.appName ||
		backup.mysql?.appName ||
		backup.mariadb?.appName ||
		backup.mongo?.appName ||
		backup.libsql?.appName ||
		backup.appName
	);
};

const isBackupObjectBoundToSchedule = (
	backup: Pick<
		BackupScheduleWithRelations,
		| "appName"
		| "prefix"
		| "serviceName"
		| "compose"
		| "postgres"
		| "mysql"
		| "mariadb"
		| "mongo"
		| "libsql"
	>,
	objectPath: string,
) => {
	const expectedPrefix = `${getRestoreServiceAppName(backup)}/${normalizeS3Path(
		backup.prefix,
	)}`;
	const suffix = objectPath.slice(expectedPrefix.length);
	return objectPath.startsWith(expectedPrefix) && suffix.length > 0;
};

const restoreServiceFieldByDatabaseType = {
	libsql: "libsqlId",
	mariadb: "mariadbId",
	mongo: "mongoId",
	mysql: "mysqlId",
	postgres: "postgresId",
} as const;

// A new panel's schedule writes under a new random appName, so after a move the old
// panel's backups sit in a folder no schedule here points at. A web-server restore
// replaces the whole panel and is open only to owners and admins, so for it a panel
// backup counts in any folder of the destination. That includes a backup another
// panel wrote to the same bucket, which its admins could not reach before.
const WEB_SERVER_BACKUP_FILE_NAME = /^webserver-backup-[^/]*\.zip(\.age)?$/;
const WEB_SERVER_BACKUP_LISTING_LIMIT = 100;

const isWebServerBackupInput = (
	input: Pick<RestoreBackupInput, "backupType" | "databaseType">,
) => input.backupType === "database" && input.databaseType === "web-server";

const assertRestoreBackupObjectBound = async (
	input: RestoreBackupInput,
	databaseId: string,
) => {
	const { fileName, objectPath } = normalizeRestoreBackupFile(
		input.backupFile,
		getRestoreObjectExtension(input),
	);

	if (
		isWebServerBackupInput(input) &&
		WEB_SERVER_BACKUP_FILE_NAME.test(fileName)
	) {
		return objectPath;
	}

	const sharedWhere = [
		eq(backups.destinationId, input.destinationId),
		eq(backups.backupType, input.backupType),
		eq(backups.databaseType, input.databaseType),
	];

	if (input.backupType === "compose") {
		sharedWhere.push(eq(backups.composeId, databaseId));
	} else if (input.databaseType !== "web-server") {
		sharedWhere.push(
			eq(
				backups[restoreServiceFieldByDatabaseType[input.databaseType]],
				databaseId,
			),
		);
	}

	const candidateBackups = await db.query.backups.findMany({
		where: and(...sharedWhere),
		with: {
			compose: true,
			destination: {
				columns: {
					accessKey: false,
					secretAccessKey: false,
				},
			},
			libsql: true,
			mariadb: true,
			mongo: true,
			mysql: true,
			postgres: true,
		},
	});

	if (
		!candidateBackups.some((backup) =>
			isBackupObjectBoundToSchedule(backup, objectPath),
		)
	) {
		throw new TRPCError({
			code: "UNAUTHORIZED",
			message: "Backup file is not linked to this backup schedule.",
		});
	}

	return objectPath;
};

const volumeBackupServiceIdFields = [
	"applicationId",
	"postgresId",
	"mysqlId",
	"mariadbId",
	"mongoId",
	"redisId",
	"libsqlId",
	"composeId",
] as const;
type VolumeBackupServiceIdShape = {
	[K in (typeof volumeBackupServiceIdFields)[number]]?: string | null;
};

const getVolumeBackupServiceId = (backup: VolumeBackupServiceIdShape) => {
	for (const field of volumeBackupServiceIdFields) {
		if (backup[field]) {
			return backup[field];
		}
	}
};

const getVolumeRestoreServiceAppName = (backup: {
	appName: string;
	serviceName?: string | null;
	application?: { appName: string } | null;
	compose?: { appName: string } | null;
}) => {
	if (backup.compose?.appName) {
		return backup.serviceName
			? `${backup.compose.appName}_${backup.serviceName}`
			: backup.compose.appName;
	}

	return backup.application?.appName || backup.appName;
};

const skipInaccessibleSchedule = (error: unknown) => {
	if (
		error instanceof TRPCError &&
		(error.code === "UNAUTHORIZED" ||
			error.code === "FORBIDDEN" ||
			error.code === "NOT_FOUND")
	) {
		return true;
	}
	return false;
};

const getAccessibleBackupListingPrefixes = async (
	ctx: BackupAccessCtx,
	destinationId: string,
) => {
	const prefixes = new Set<string>();
	const backupSchedules = await db.query.backups.findMany({
		where: eq(backups.destinationId, destinationId),
		with: {
			compose: true,
			libsql: true,
			mariadb: true,
			mongo: true,
			mysql: true,
			postgres: true,
		},
	});

	for (const backup of backupSchedules) {
		try {
			await assertBackupListingAccess(ctx, backup);
			prefixes.add(
				`${getRestoreServiceAppName(backup)}/${normalizeS3Path(backup.prefix)}`,
			);
		} catch (error) {
			if (!skipInaccessibleSchedule(error)) {
				throw error;
			}
		}
	}

	// The application table has more than 100 columns, and Drizzle packs every
	// selected column of a nested relation into one json_build_array() call,
	// which Postgres rejects (54023). Only appName is needed for the prefix.
	const volumeBackupSchedules = await db.query.volumeBackups.findMany({
		where: eq(volumeBackups.destinationId, destinationId),
		with: {
			application: { columns: { appName: true } },
			compose: { columns: { appName: true } },
		},
	});

	for (const backup of volumeBackupSchedules) {
		const serviceId = getVolumeBackupServiceId(backup);
		if (!serviceId) {
			continue;
		}
		try {
			await checkServicePermissionAndAccess(ctx, serviceId, {
				volumeBackup: ["read"],
			});
			prefixes.add(
				`${getVolumeRestoreServiceAppName(backup)}/${normalizeS3Path(
					backup.prefix,
				)}`,
			);
		} catch (error) {
			if (!skipInaccessibleSchedule(error)) {
				throw error;
			}
		}
	}

	return [...prefixes];
};

const isRemoteBackupListingServer = (serverId?: string) => Boolean(serverId);

const assertBackupListingServerAccess = async (
	ctx: BackupAccessCtx,
	serverId?: string,
) => {
	if (IS_CLOUD && !isRemoteBackupListingServer(serverId)) {
		throw new TRPCError({
			code: "BAD_REQUEST",
			message: "Server is required to list backup files on Dokploy Cloud",
		});
	}
	await assertTargetServerAccess(ctx, serverId);

	if (!isRemoteBackupListingServer(serverId)) {
		return;
	}

	await checkPermission(ctx, { server: ["execute"] });
	await checkPermission(ctx, { backup: ["create"] });
};

const listWebServerBackupFiles = async (
	destination: Parameters<typeof buildRcloneS3Command>[1],
	search: string,
) => {
	const files = await listRcloneBackupObjects({
		destination,
		path: getRcloneS3Destination(destination),
		include: "{webserver-backup-*.zip,webserver-backup-*.zip.age}",
		recursive: true,
	});
	const searchTerm = search.trim().toLowerCase();
	return files
		.filter(
			(file) =>
				WEB_SERVER_BACKUP_FILE_NAME.test(file.Name) &&
				(!searchTerm || file.Path.toLowerCase().includes(searchTerm)),
		)
		.slice(0, WEB_SERVER_BACKUP_LISTING_LIMIT);
};

const getBackupListingScopes = (allowedPrefixes: string[], search: string) => {
	const normalizedSearch = search.trim()
		? normalizeRelativeFilePath(search.trim())
		: "";
	const lastSlashIndex = normalizedSearch.lastIndexOf("/");
	const requestedBaseDir =
		lastSlashIndex !== -1 ? normalizedSearch.slice(0, lastSlashIndex + 1) : "";
	const searchTerm =
		lastSlashIndex !== -1
			? normalizedSearch.slice(lastSlashIndex + 1)
			: normalizedSearch;

	const scopes = allowedPrefixes
		.map((prefix) => {
			if (!normalizedSearch?.includes("/")) {
				return { baseDir: prefix, searchTerm: normalizedSearch };
			}
			if (normalizedSearch.startsWith(prefix)) {
				return {
					baseDir:
						requestedBaseDir.length >= prefix.length
							? requestedBaseDir
							: prefix,
					searchTerm,
				};
			}
			if (prefix.startsWith(normalizedSearch)) {
				return { baseDir: prefix, searchTerm: "" };
			}
			return null;
		})
		.filter((scope): scope is { baseDir: string; searchTerm: string } =>
			Boolean(scope),
		);

	if (scopes.length === 0) {
		throw new TRPCError({
			code: "UNAUTHORIZED",
			message:
				"Backup file path is not linked to an accessible backup schedule.",
		});
	}

	return scopes;
};

export const backupRouter = createTRPCRouter({
	create: protectedProcedure
		.input(apiCreateBackup)
		.mutation(async ({ input, ctx }) => {
			try {
				const serviceId = assertBoundBackupService({
					...input,
					backupType: input.backupType ?? "database",
				});
				if (serviceId) {
					await checkServicePermissionAndAccess(ctx, serviceId, {
						backup: ["create"],
					});
				} else if (
					input.backupType === "database" &&
					input.databaseType === "web-server"
				) {
					assertWebServerBackupsAvailable();
					assertOwnerOrAdmin(
						ctx,
						"You don't have access to create server backups.",
					);
				} else {
					throw new TRPCError({
						code: "BAD_REQUEST",
						message: "Backup must be linked to a service.",
					});
				}
				await assertDestinationAccess(
					input.destinationId,
					ctx.session.activeOrganizationId,
				);

				if (IS_CLOUD) {
					const dbType = (
						["postgres", "mysql", "mariadb", "mongo", "libsql"] as const
					).find((type) => input[`${type}Id`]);
					if (dbType) {
						const existingBackups = await findBackupsByDbId(
							input[`${dbType}Id`]!,
							dbType,
						);
						await assertDatabaseBackupLimit(
							ctx.session.activeOrganizationId,
							existingBackups.length,
						);
					}
				}

				const newBackup = await createBackup(input);
				const backup = await findBackupById(newBackup.backupId);

				if (IS_CLOUD && backup.enabled) {
					const databaseType = backup.databaseType;
					let serverId = "";
					if (databaseType === "postgres" && backup.postgres?.serverId) {
						serverId = backup.postgres.serverId;
					} else if (databaseType === "mysql" && backup.mysql?.serverId) {
						serverId = backup.mysql.serverId;
					} else if (databaseType === "mongo" && backup.mongo?.serverId) {
						serverId = backup.mongo.serverId;
					} else if (databaseType === "mariadb" && backup.mariadb?.serverId) {
						serverId = backup.mariadb.serverId;
					} else if (databaseType === "libsql" && backup.libsql?.serverId) {
						serverId = backup.libsql.serverId;
					} else if (
						backup.backupType === "compose" &&
						backup.compose?.serverId
					) {
						serverId = backup.compose.serverId;
					}
					const server = await findServerById(serverId);

					if (server.serverStatus === "inactive") {
						throw new TRPCError({
							code: "NOT_FOUND",
							message: "Server is inactive",
						});
					}
					await schedule({
						cronSchedule: backup.schedule,
						backupId: backup.backupId,
						type: "backup",
					});
				} else {
					if (backup.enabled) {
						scheduleBackup(backup);
					}
				}
				await audit(ctx, {
					action: "create",
					resourceType: "backup",
					resourceId: backup.backupId,
				});
				return redactBackupScheduleSecrets(backup);
			} catch (error) {
				if (error instanceof TRPCError) {
					throw error;
				}
				console.error(error);
				throw new TRPCError({
					code: "BAD_REQUEST",
					message:
						error instanceof Error
							? error.message
							: "Error creating the Backup",
					cause: error,
				});
			}
		}),
	one: protectedProcedure
		.input(apiFindOneBackup)
		.query(async ({ input, ctx }) => {
			const backup = await findBackupById(input.backupId);
			await assertBackupAccess(ctx, backup, "read");

			return redactBackupScheduleSecrets(backup);
		}),
	update: protectedProcedure
		.input(apiUpdateBackup)
		.mutation(async ({ input, ctx }) => {
			try {
				const existing = await findBackupById(input.backupId);
				await assertBackupAccess(ctx, existing, "update");
				if (input.databaseType !== existing.databaseType) {
					throw new TRPCError({
						code: "BAD_REQUEST",
						message: "Backup database type cannot be changed.",
					});
				}
				await assertDestinationAccess(
					input.destinationId,
					ctx.session.activeOrganizationId,
				);
				const signedRemovalJob =
					IS_CLOUD && existing.enabled
						? await signScheduledQueueJob(
								{
									cronSchedule: existing.schedule,
									backupId: existing.backupId,
									type: "backup",
								},
								{
									operation: "remove",
									requireEnabled: false,
									requireActiveServer: false,
								},
							)
						: null;

				const updateInput = {
					...input,
					metadata: preserveBackupMetadataSecrets(
						input.metadata,
						existing.metadata as BackupMetadataInput,
					),
				};
				await updateBackupById(input.backupId, updateInput);
				const backup = await findBackupById(input.backupId);

				if (IS_CLOUD) {
					if (backup.enabled) {
						await updateJob({
							cronSchedule: backup.schedule,
							backupId: backup.backupId,
							type: "backup",
						});
					} else if (signedRemovalJob) {
						await removeSignedJob(signedRemovalJob);
					}
				} else {
					if (backup.enabled) {
						removeScheduleBackup(input.backupId);
						scheduleBackup(backup);
					} else {
						removeScheduleBackup(input.backupId);
					}
				}
				await audit(ctx, {
					action: "update",
					resourceType: "backup",
					resourceId: backup.backupId,
				});
			} catch (error) {
				if (error instanceof TRPCError) {
					throw error;
				}
				const message =
					error instanceof Error ? error.message : "Error updating this Backup";
				throw new TRPCError({
					code: "BAD_REQUEST",
					message,
				});
			}
		}),
	remove: protectedProcedure
		.use(requireSensitiveVerification)
		.input(apiRemoveBackup)
		.mutation(async ({ input, ctx }) => {
			try {
				const backup = await findBackupById(input.backupId);
				await assertBackupAccess(ctx, backup, "delete");

				if (IS_CLOUD) {
					await removeJob({
						backupId: input.backupId,
						cronSchedule: backup.schedule,
						type: "backup",
					});
				} else {
					removeScheduleBackup(input.backupId);
				}
				const value = await removeBackupById(input.backupId);
				await audit(ctx, {
					action: "delete",
					resourceType: "backup",
					resourceId: input.backupId,
				});
				return redactBackupScheduleSecrets(value);
			} catch (error) {
				const message =
					error instanceof Error ? error.message : "Error deleting this Backup";
				throw new TRPCError({
					code: "BAD_REQUEST",
					message,
				});
			}
		}),
	manualBackupPostgres: protectedProcedure
		.input(apiFindOneBackup)
		.mutation(async ({ input, ctx }) => {
			try {
				const backup = await findBackupById(input.backupId);
				if (!backup.postgresId) {
					throw new TRPCError({
						code: "BAD_REQUEST",
						message: "Backup is not linked to a Postgres service.",
					});
				}
				await checkServicePermissionAndAccess(ctx, backup.postgresId, {
					backup: ["create"],
				});
				const postgres = await findPostgresByBackupId(backup.backupId);
				await runPostgresBackup(postgres, backup);
				await keepLatestNBackups(backup, postgres?.serverId);
				await audit(ctx, {
					action: "run",
					resourceType: "backup",
					resourceId: backup.backupId,
				});
				return true;
			} catch (error) {
				throw new TRPCError({
					code: "BAD_REQUEST",
					message: formatCommandFailure(error),
				});
			}
		}),

	manualBackupMySql: protectedProcedure
		.input(apiFindOneBackup)
		.mutation(async ({ input, ctx }) => {
			try {
				const backup = await findBackupById(input.backupId);
				if (!backup.mysqlId) {
					throw new TRPCError({
						code: "BAD_REQUEST",
						message: "Backup is not linked to a MySQL service.",
					});
				}
				await checkServicePermissionAndAccess(ctx, backup.mysqlId, {
					backup: ["create"],
				});
				const mysql = await findMySqlByBackupId(backup.backupId);
				await runMySqlBackup(mysql, backup);
				await keepLatestNBackups(backup, mysql?.serverId);
				await audit(ctx, {
					action: "run",
					resourceType: "backup",
					resourceId: backup.backupId,
				});
				return true;
			} catch (error) {
				throw new TRPCError({
					code: "BAD_REQUEST",
					message: formatCommandFailure(error),
					cause: error,
				});
			}
		}),
	manualBackupMariadb: protectedProcedure
		.input(apiFindOneBackup)
		.mutation(async ({ input, ctx }) => {
			try {
				const backup = await findBackupById(input.backupId);
				if (!backup.mariadbId) {
					throw new TRPCError({
						code: "BAD_REQUEST",
						message: "Backup is not linked to a MariaDB service.",
					});
				}
				await checkServicePermissionAndAccess(ctx, backup.mariadbId, {
					backup: ["create"],
				});
				const mariadb = await findMariadbByBackupId(backup.backupId);
				await runMariadbBackup(mariadb, backup);
				await keepLatestNBackups(backup, mariadb?.serverId);
				await audit(ctx, {
					action: "run",
					resourceType: "backup",
					resourceId: backup.backupId,
				});
				return true;
			} catch (error) {
				throw new TRPCError({
					code: "BAD_REQUEST",
					message: formatCommandFailure(error),
					cause: error,
				});
			}
		}),
	manualBackupCompose: protectedProcedure
		.input(apiFindOneBackup)
		.mutation(async ({ input, ctx }) => {
			try {
				const backup = await findBackupById(input.backupId);
				if (!backup.composeId) {
					throw new TRPCError({
						code: "BAD_REQUEST",
						message: "Backup is not linked to a Compose service.",
					});
				}
				await checkServicePermissionAndAccess(ctx, backup.composeId, {
					backup: ["create"],
				});
				const compose = await findComposeByBackupId(backup.backupId);
				await runComposeBackup(compose, backup);
				await keepLatestNBackups(backup, compose?.serverId);
				await audit(ctx, {
					action: "run",
					resourceType: "backup",
					resourceId: backup.backupId,
				});
				return true;
			} catch (error) {
				throw new TRPCError({
					code: "BAD_REQUEST",
					message: formatCommandFailure(error),
					cause: error,
				});
			}
		}),
	manualBackupMongo: protectedProcedure
		.input(apiFindOneBackup)
		.mutation(async ({ input, ctx }) => {
			try {
				const backup = await findBackupById(input.backupId);
				if (!backup.mongoId) {
					throw new TRPCError({
						code: "BAD_REQUEST",
						message: "Backup is not linked to a Mongo service.",
					});
				}
				await checkServicePermissionAndAccess(ctx, backup.mongoId, {
					backup: ["create"],
				});
				const mongo = await findMongoByBackupId(backup.backupId);
				await runMongoBackup(mongo, backup);
				await keepLatestNBackups(backup, mongo?.serverId);
				await audit(ctx, {
					action: "run",
					resourceType: "backup",
					resourceId: backup.backupId,
				});
				return true;
			} catch (error) {
				throw new TRPCError({
					code: "BAD_REQUEST",
					message: formatCommandFailure(error),
					cause: error,
				});
			}
		}),
	manualBackupLibsql: protectedProcedure
		.input(apiFindOneBackup)
		.mutation(async ({ input, ctx }) => {
			try {
				const backup = await findBackupById(input.backupId);
				if (!backup.libsqlId) {
					throw new TRPCError({
						code: "BAD_REQUEST",
						message: "Backup is not linked to a LibSQL service.",
					});
				}
				await checkServicePermissionAndAccess(ctx, backup.libsqlId, {
					backup: ["create"],
				});
				const libsql = await findLibsqlByBackupId(backup.backupId);
				await runLibsqlBackup(libsql, backup);
				await keepLatestNBackups(backup, libsql?.serverId);
				await audit(ctx, {
					action: "run",
					resourceType: "backup",
					resourceId: backup.backupId,
				});
				return true;
			} catch (error) {
				throw new TRPCError({
					code: "BAD_REQUEST",
					message: formatCommandFailure(error),
					cause: error,
				});
			}
		}),
	manualBackupWebServer: withPermission("backup", "create")
		.input(apiFindOneBackup)
		.mutation(async ({ input, ctx }) => {
			const backup = await findBackupById(input.backupId);
			await assertWebServerBackupAccess(ctx, backup, "create");
			await runWebServerBackup(backup);
			await keepLatestNBackups(backup);
			await audit(ctx, {
				action: "run",
				resourceType: "backup",
				resourceId: backup.backupId,
			});
			return true;
		}),
	listBackupFiles: withPermission("backup", "read")
		.input(
			z.object({
				destinationId: z.string(),
				search: z.string(),
				serverId: z.string().optional(),
				webServerBackups: z.boolean().optional(),
			}),
		)
		.query(async ({ input, ctx }) => {
			if (input.webServerBackups) {
				assertWebServerBackupsAvailable();
				assertOwnerOrAdmin(
					ctx,
					"You don't have access to restore server backups.",
				);
				if (input.serverId) {
					throw new TRPCError({
						code: "BAD_REQUEST",
						message: "Server backups are listed by the panel, not by a server.",
					});
				}
			}
			await assertBackupListingServerAccess(ctx, input.serverId);

			const rawDestination = await assertDestinationAccess(
				input.destinationId,
				ctx.session.activeOrganizationId,
			);
			try {
				const destination =
					await assertRcloneS3DestinationAllowed(rawDestination);
				if (input.webServerBackups) {
					return await listWebServerBackupFiles(destination, input.search);
				}
				const allowedPrefixes = await getAccessibleBackupListingPrefixes(
					ctx,
					input.destinationId,
				);
				if (allowedPrefixes.length === 0) {
					throw new TRPCError({
						code: "UNAUTHORIZED",
						message:
							"No accessible backup schedules were found for this destination.",
					});
				}

				const scopes = getBackupListingScopes(allowedPrefixes, input.search);
				const hasStaticKeys = Boolean(
					destination.accessKey?.trim() && destination.secretAccessKey?.trim(),
				);
				const s3Options = hasStaticKeys
					? { serverId: input.serverId }
					: await getS3CredentialsOptions(input.serverId);
				const results: RcloneFile[] = [];

				for (const scope of scopes) {
					const listCommand = `${buildRcloneS3Command(
						"lsjson",
						destination,
						[
							getRcloneS3Destination(destination, scope.baseDir),
							"--no-mimetype",
							"--no-modtime",
						],
						s3Options,
					)} 2>/dev/null`;

					let stdout = "";

					if (isRemoteBackupListingServer(input.serverId)) {
						const result = await execAsyncRemote(
							input.serverId ?? null,
							listCommand,
						);
						stdout = result.stdout;
					} else {
						const result = await execAsync(listCommand);
						stdout = result.stdout;
					}

					let files: RcloneFile[] = [];
					try {
						files = JSON.parse(stdout) as RcloneFile[];
					} catch (error) {
						console.error("Error parsing JSON response:", error);
						console.error("Raw stdout:", stdout);
						throw new Error("Failed to parse backup files list");
					}

					results.push(
						...files.map((file) => ({
							...file,
							Path: `${scope.baseDir}${file.Path}`,
						})),
					);

					if (results.length >= 100) {
						break;
					}
				}

				const searchTerm = scopes[0]?.searchTerm;
				if (!searchTerm) {
					return results.slice(0, 100);
				}

				return results
					.filter((file) =>
						file.Path.toLowerCase().includes(searchTerm.toLowerCase()),
					)
					.slice(0, 100);
			} catch (error) {
				console.error("Error in listBackupFiles:", error);
				if (error instanceof TRPCError) {
					throw error;
				}
				throw new TRPCError({
					code: "BAD_REQUEST",
					message:
						error instanceof Error
							? error.message
							: "Error listing backup files",
					cause: error,
				});
			}
		}),

	listBackupFilesByBackupId: withPermission("backup", "read")
		.input(z.object({ backupId: z.string() }))
		.query(async ({ input, ctx }) => {
			const backup = await findBackupById(input.backupId);
			await assertBackupAccess(ctx, backup, "read");
			return listBackupFilesByBackupId(ctx, input.backupId);
		}),

	getDownloadUrl: withPermission("backup", "read")
		.input(z.object({ backupId: z.string(), fileName: z.string().min(1) }))
		.mutation(async ({ input, ctx }) => {
			const backup = await findBackupById(input.backupId);
			await assertBackupAccess(ctx, backup, "read");
			const result = await getBackupDownloadUrl(
				ctx,
				input.backupId,
				input.fileName,
			);
			await audit(ctx, {
				action: "download",
				resourceType: "backup",
				resourceId: input.backupId,
				metadata: { file: input.fileName },
			});
			return result;
		}),

	stageRestoreKey: protectedProcedure
		.use(requireSensitiveVerification)
		.input(apiStageRestoreKey)
		.mutation(async ({ input, ctx }) => {
			assertBrowserSession(ctx);
			let hasRestorePermission = false;
			try {
				await checkPermission(ctx, { backup: ["restore"] });
				hasRestorePermission = true;
			} catch {
				// Fall through to check volumeBackup:restore permission.
			}
			if (!hasRestorePermission) {
				await checkPermission(ctx, { volumeBackup: ["restore"] });
			}
			const normalizedKey = normalizeAgeSecretKey(input.ageSecretKey);
			const { restoreKeyId } = stageRestoreKey({
				key: normalizedKey,
				userId: ctx.user.id,
				sessionId: ctx.session.id ?? "",
			});
			return { restoreKeyId };
		}),

	restoreBackupWithLogs: withPermission("backup", "restore")
		.use(requireSensitiveVerification)
		.meta({
			openapi: {
				enabled: false,
				path: "/restore-backup-with-logs",
				method: "POST",
				override: true,
			},
		})
		.input(apiRestoreBackup)
		.subscription(async function* ({ input, ctx, signal }) {
			const destination = await assertDestinationAccess(
				input.destinationId,
				ctx.session.activeOrganizationId,
			);

			const isWebServerRestore = isWebServerBackupInput(input);
			const databaseId = input.databaseId.trim();

			if (isWebServerRestore) {
				assertWebServerBackupsAvailable();
				assertOwnerOrAdmin(
					ctx,
					"You don't have access to restore server backups.",
				);
			} else {
				if (!databaseId) {
					throw new TRPCError({
						code: "BAD_REQUEST",
						message: "Database id is required for restore.",
					});
				}
				await checkServicePermissionAndAccess(ctx, databaseId, {
					backup: ["restore"],
				});
			}
			const backupObjectPath = await assertRestoreBackupObjectBound(
				input,
				databaseId,
			);
			const normalizedInput = { ...input, backupFile: backupObjectPath };

			const encrypted = isAgeBackupFile(backupObjectPath);
			if (encrypted && !input.restoreKeyId) {
				throw new TRPCError({
					code: "BAD_REQUEST",
					message: "Decryption key is required to restore an encrypted backup.",
				});
			}

			const assertBackupFileInService = (
				serviceBackups: { appName: string }[],
				filePath: string,
				...folders: string[]
			) => {
				const name = filePath.split("/").at(-1) ?? "";
				const parentFolder = filePath.split("/").at(-2) ?? "";
				const shortId = /Z-([a-z0-9]{6})\.(sql|bson)\.gz(\.age|\.bin)?$/.exec(
					name,
				)?.[1];
				if (
					filePath.split("/").includes("..") ||
					!(
						(serviceBackups ?? []).some(
							(b) =>
								name.startsWith(`${b.appName}-`) ||
								(shortId === getBackupShortId(b.appName) &&
									(folders.includes(parentFolder) ||
										(input.backupType === "compose" &&
											parentFolder.startsWith(`${folders[0]}_`)))),
						) ||
						folders.some(
							(folder) =>
								filePath.startsWith(`${folder}/`) &&
								(filePath === `${folder}/${name}` ||
									(!name.startsWith("backup-") && !shortId)),
						)
					)
				) {
					throw new TRPCError({
						code: "UNAUTHORIZED",
						message: "Backup file does not belong to this service",
					});
				}
			};

			// Resolve service and verify normalized path ownership before acquiring the
			// lock or consuming the one-time restore key so unauthorized requests do not burn it.
			let service: { name: string; environmentId: string } | undefined;
			let executeRestore: (
				onLog: (log: string) => void,
				secretKey: string | undefined,
			) => Promise<void> = async () => undefined;

			if (input.backupType === "database") {
				if (input.databaseType === "postgres") {
					const postgres = await findPostgresById(databaseId);
					service = postgres;
					assertBackupFileInService(
						postgres.backups,
						backupObjectPath,
						postgres.appName,
					);
					executeRestore = (onLog, secretKey) =>
						restorePostgresBackup(
							postgres,
							destination,
							normalizedInput,
							onLog,
							secretKey,
						);
				} else if (input.databaseType === "mysql") {
					const mysql = await findMySqlById(databaseId);
					service = mysql;
					assertBackupFileInService(
						mysql.backups,
						backupObjectPath,
						mysql.appName,
					);
					executeRestore = (onLog, secretKey) =>
						restoreMySqlBackup(
							mysql,
							destination,
							normalizedInput,
							onLog,
							secretKey,
						);
				} else if (input.databaseType === "mariadb") {
					const mariadb = await findMariadbById(databaseId);
					service = mariadb;
					assertBackupFileInService(
						mariadb.backups,
						backupObjectPath,
						mariadb.appName,
					);
					executeRestore = (onLog, secretKey) =>
						restoreMariadbBackup(
							mariadb,
							destination,
							normalizedInput,
							onLog,
							secretKey,
						);
				} else if (input.databaseType === "mongo") {
					const mongo = await findMongoById(databaseId);
					service = mongo;
					assertBackupFileInService(
						mongo.backups,
						backupObjectPath,
						mongo.appName,
					);
					executeRestore = (onLog, secretKey) =>
						restoreMongoBackup(
							mongo,
							destination,
							normalizedInput,
							onLog,
							secretKey,
						);
				} else if (input.databaseType === "libsql") {
					const libsql = await findLibsqlById(databaseId);
					service = libsql;
					assertBackupFileInService(
						libsql.backups,
						backupObjectPath,
						libsql.appName,
					);
					executeRestore = (onLog, secretKey) =>
						restoreLibsqlBackup(
							libsql,
							destination,
							normalizedInput,
							onLog,
							secretKey,
						);
				} else if (input.databaseType === "web-server") {
					executeRestore = (onLog, secretKey) =>
						restoreWebServerBackup(
							destination,
							backupObjectPath,
							onLog,
							secretKey,
						);
				}
			} else if (input.backupType === "compose") {
				const compose = await findComposeById(databaseId);
				service = compose;
				const serviceName = input.metadata?.serviceName;
				assertBackupFileInService(
					compose.backups,
					backupObjectPath,
					compose.appName,
					...(serviceName ? [`${compose.appName}_${serviceName}`] : []),
				);
				executeRestore = (onLog, secretKey) =>
					restoreComposeBackup(
						compose,
						destination,
						normalizedInput,
						onLog,
						secretKey,
					);
			}

			const targetKey = isWebServerRestore
				? WEB_SERVER_RESTORE_TARGET_KEY
				: input.backupType === "compose"
					? composeRestoreTargetKey(
							databaseId,
							input.metadata?.serviceName,
							input.databaseName,
						)
					: dbRestoreTargetKey(
							input.databaseType,
							databaseId,
							input.databaseName,
						);

			const releaseRestoreLock = acquireRestoreLock(targetKey);
			let ageSecretKey: string | undefined;
			try {
				if (encrypted && input.restoreKeyId) {
					ageSecretKey = consumeRestoreKey({
						restoreKeyId: input.restoreKeyId,
						userId: ctx.user.id,
						sessionId: ctx.session.id ?? "",
					});
				}
			} catch (error) {
				releaseRestoreLock();
				throw error;
			}

			const queue: string[] = [];
			let done = false;
			let failure: string | undefined;
			let failureLogged = false;
			const onLog = (log: string) => {
				const safeLog = redactSensitiveText(log);
				if (safeLog.startsWith("Error: ")) {
					failureLogged = true;
				}
				queue.push(safeLog);
			};
			const runRestore = async () => {
				await executeRestore(onLog, ageSecretKey);
			};
			// Lock is released only when runRestore settles so a dropped WebSocket
			// cannot permit a second overlapping restore on the same target.
			runRestore()
				.catch((error) => {
					failure = formatRestoreError(error);
					if (!failureLogged) {
						onLog(`Error: ${failure}`);
					}
					void reportRestoreFailure({
						service,
						databaseType: input.databaseType,
						databaseName: input.databaseName,
						message: failure,
					});
				})
				.finally(() => {
					done = true;
					releaseRestoreLock();
				});
			while (!done || queue.length > 0) {
				if (queue.length > 0) {
					yield queue.shift()!;
				} else {
					await new Promise((r) => setTimeout(r, 50));
				}

				if (signal?.aborted) {
					return;
				}
			}
			if (failure !== undefined) {
				throw new TRPCError({
					code: "INTERNAL_SERVER_ERROR",
					message: failure,
				});
			}
		}),
});
