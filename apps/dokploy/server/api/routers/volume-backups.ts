import {
	createVolumeBackup,
	findVolumeBackupById,
	IS_CLOUD,
	removeVolumeBackup,
	removeVolumeBackupJob,
	restoreVolume,
	runVolumeBackup,
	scheduleVolumeBackup,
	updateVolumeBackup,
} from "@dokploy/server";
import { db } from "@dokploy/server/db";
import {
	createVolumeBackupSchema,
	mounts,
	updateVolumeBackupSchema,
	VOLUME_NAME_MESSAGE,
	VOLUME_NAME_REGEX,
	volumeBackups,
} from "@dokploy/server/db/schema";
import { checkServicePermissionAndAccess } from "@dokploy/server/services/permission";
import { ensureAge, isAgeBackupFile } from "@dokploy/server/utils/backups/age";
import { normalizeS3Path } from "@dokploy/server/utils/backups/utils";
import { normalizeRelativeFilePath } from "@dokploy/server/utils/filesystem/safe-path";
import {
	execAsyncRemote,
	execAsyncStream,
} from "@dokploy/server/utils/process/execAsync";
import { formatCommandFailure } from "@dokploy/server/utils/process/failure-message";
import {
	acquireRestoreLock,
	volumeRestoreTargetKey,
} from "@dokploy/server/utils/restore/in-flight";
import { consumeRestoreKey } from "@dokploy/server/utils/restore/key-store";
import { signScheduledQueueJob } from "@dokploy/server/utils/schedules/signed-job";
import {
	redactSensitiveText,
	redactServiceRelationSecrets,
} from "@dokploy/server/utils/security/redaction";
import {
	normalizeDockerVolumeName,
	normalizeVolumeBackupServiceName,
} from "@dokploy/server/utils/volume-backups/safe-input";
import { TRPCError } from "@trpc/server";
import { observable } from "@trpc/server/observable";
import { and, desc, eq } from "drizzle-orm";
import { z } from "zod";
import { audit } from "@/server/api/utils/audit";
import { assertDestinationAccess } from "@/server/api/utils/destination-access";
import {
	assertServicePlacementAccess,
	assertTargetServerAccess,
	type PlacementServiceType,
} from "@/server/api/utils/placement-access";
import { assertVolumeBackupLimit } from "@/server/api/utils/plan-limits";
import {
	removeJob,
	removeSignedJob,
	schedule,
	updateJob,
} from "@/server/utils/backup";
import {
	createTRPCRouter,
	protectedProcedure,
	requireSensitiveVerification,
	withPermission,
} from "../trpc";

type VolumeBackupServiceFields = {
	serviceType?: PlacementServiceType | null;
	applicationId?: string | null;
	postgresId?: string | null;
	mysqlId?: string | null;
	mariadbId?: string | null;
	mongoId?: string | null;
	redisId?: string | null;
	composeId?: string | null;
	libsqlId?: string | null;
};

type VolumeBackupPermissionAction = "create" | "delete" | "read" | "update";

const volumeBackupServiceFields = [
	{ idField: "applicationId", type: "application" },
	{ idField: "postgresId", type: "postgres" },
	{ idField: "mysqlId", type: "mysql" },
	{ idField: "mariadbId", type: "mariadb" },
	{ idField: "mongoId", type: "mongo" },
	{ idField: "redisId", type: "redis" },
	{ idField: "composeId", type: "compose" },
	{ idField: "libsqlId", type: "libsql" },
] as const satisfies readonly {
	idField: keyof VolumeBackupServiceFields;
	type: PlacementServiceType;
}[];

const getVolumeBackupServiceBindings = (
	volumeBackup: VolumeBackupServiceFields,
) => {
	const bindings: { id: string; type: PlacementServiceType }[] = [];
	for (const { idField, type } of volumeBackupServiceFields) {
		const id = volumeBackup[idField];
		if (id) {
			bindings.push({ id, type });
		}
	}
	return bindings;
};

const getMountServiceColumn = (type: PlacementServiceType) => {
	switch (type) {
		case "application":
			return mounts.applicationId;
		case "postgres":
			return mounts.postgresId;
		case "mysql":
			return mounts.mysqlId;
		case "mariadb":
			return mounts.mariadbId;
		case "mongo":
			return mounts.mongoId;
		case "redis":
			return mounts.redisId;
		case "compose":
			return mounts.composeId;
		case "libsql":
			return mounts.libsqlId;
	}
};

const getVolumeBackupServiceColumn = (type: PlacementServiceType) => {
	switch (type) {
		case "application":
			return volumeBackups.applicationId;
		case "postgres":
			return volumeBackups.postgresId;
		case "mysql":
			return volumeBackups.mysqlId;
		case "mariadb":
			return volumeBackups.mariadbId;
		case "mongo":
			return volumeBackups.mongoId;
		case "redis":
			return volumeBackups.redisId;
		case "compose":
			return volumeBackups.composeId;
		case "libsql":
			return volumeBackups.libsqlId;
	}
};

const throwUnboundVolumeBackup = (): never => {
	throw new TRPCError({
		code: "UNAUTHORIZED",
		message: "Volume backup is not linked to an accessible service.",
	});
};

const assertVolumeBackupServiceAccess = async (
	ctx: Parameters<typeof assertServicePlacementAccess>[0],
	volumeBackup: VolumeBackupServiceFields,
	action: VolumeBackupPermissionAction,
) => {
	const serviceBindings = getVolumeBackupServiceBindings(volumeBackup);
	if (serviceBindings.length === 0) {
		throwUnboundVolumeBackup();
	}

	for (const serviceBinding of serviceBindings) {
		await checkServicePermissionAndAccess(ctx, serviceBinding.id, {
			volumeBackup: [action],
		});
		await assertServicePlacementAccess(
			ctx,
			serviceBinding.id,
			serviceBinding.type,
		);
	}
};

const assertVolumeNameDeclaredByService = async (
	volumeBackup: VolumeBackupServiceFields & { volumeName: string },
) => {
	const safeVolumeName = normalizeDockerVolumeName(volumeBackup.volumeName);
	const serviceBindings = getVolumeBackupServiceBindings(volumeBackup);
	if (serviceBindings.length !== 1) {
		throwUnboundVolumeBackup();
	}

	const serviceBinding = serviceBindings[0] ?? throwUnboundVolumeBackup();
	const serviceColumn = getMountServiceColumn(serviceBinding.type);
	const matchingMounts = await db.query.mounts.findMany({
		where: and(
			eq(mounts.serviceType, serviceBinding.type),
			eq(serviceColumn, serviceBinding.id),
			eq(mounts.type, "volume"),
			eq(mounts.volumeName, safeVolumeName),
		),
		columns: {
			mountId: true,
			volumeName: true,
		},
	});

	if (!matchingMounts.some((mount) => mount.volumeName === safeVolumeName)) {
		throw new TRPCError({
			code: "UNAUTHORIZED",
			message: "Volume name is not declared by the selected service.",
		});
	}
};

const hasVolumeBackupServiceBinding = (
	bindings: { id: string; type: PlacementServiceType }[],
	binding: { id: string; type: PlacementServiceType },
) =>
	bindings.some(
		(existing) => existing.id === binding.id && existing.type === binding.type,
	);

const getVolumeRestoreServiceAppName = (volumeBackup: {
	appName: string;
	application?: { appName: string } | null;
	compose?: { appName: string } | null;
	serviceName?: string | null;
}) => {
	if (volumeBackup.compose?.appName) {
		const safeComposeAppName = normalizeVolumeBackupServiceName(
			volumeBackup.compose.appName,
		);
		return volumeBackup.serviceName
			? `${safeComposeAppName}_${normalizeVolumeBackupServiceName(volumeBackup.serviceName)}`
			: safeComposeAppName;
	}

	return normalizeVolumeBackupServiceName(
		volumeBackup.application?.appName || volumeBackup.appName,
	);
};

const assertVolumeRestoreObjectBound = async (input: {
	backupFileName: string;
	destinationId: string;
	id: string;
	serviceType: "application" | "compose";
	volumeName: string;
}) => {
	const backupObjectPath = normalizeRelativeFilePath(input.backupFileName);
	if (
		!backupObjectPath.endsWith(".tar") &&
		!backupObjectPath.endsWith(".tar.age")
	) {
		throw new TRPCError({
			code: "BAD_REQUEST",
			message: "Invalid backup file path",
		});
	}

	const safeVolumeName = normalizeDockerVolumeName(input.volumeName);
	const serviceIdColumn =
		input.serviceType === "application"
			? volumeBackups.applicationId
			: volumeBackups.composeId;
	// The application table has more than 100 columns. Drizzle puts every
	// selected column of a nested relation into one json_build_array() call,
	// and Postgres rejects calls with more than 100 arguments (54023).
	const candidateBackups = await db.query.volumeBackups.findMany({
		where: and(
			eq(volumeBackups.destinationId, input.destinationId),
			eq(volumeBackups.serviceType, input.serviceType),
			eq(volumeBackups.volumeName, safeVolumeName),
			eq(serviceIdColumn, input.id),
		),
		with: {
			application: { columns: { appName: true } },
			compose: { columns: { appName: true } },
			destination: {
				columns: {
					accessKey: false,
					secretAccessKey: false,
				},
			},
		},
	});

	if (
		!candidateBackups.some((volumeBackup) => {
			const expectedPrefix = `${getVolumeRestoreServiceAppName(
				volumeBackup,
			)}/${normalizeS3Path(volumeBackup.prefix || "")}`;
			const suffix = backupObjectPath.slice(expectedPrefix.length);
			return (
				backupObjectPath.startsWith(expectedPrefix) &&
				suffix.startsWith(`${safeVolumeName}-`) &&
				(suffix.endsWith(".tar") || suffix.endsWith(".tar.age")) &&
				!suffix.includes("/")
			);
		})
	) {
		throw new TRPCError({
			code: "UNAUTHORIZED",
			message: "Backup file is not linked to this volume backup schedule.",
		});
	}

	return backupObjectPath;
};

const normalizeRestoreServerId = (serverId?: string | null) => serverId || null;

const assertVolumeRestoreServerBinding = async (
	ctx: Parameters<typeof assertServicePlacementAccess>[0],
	input: {
		id: string;
		serverId?: string;
		serviceType: "application" | "compose";
	},
) => {
	const service = await assertServicePlacementAccess(
		ctx,
		input.id,
		input.serviceType,
	);
	const boundServerId = normalizeRestoreServerId(service.serverId);
	const requestedServerId = normalizeRestoreServerId(input.serverId);

	if (requestedServerId && requestedServerId !== boundServerId) {
		throw new TRPCError({
			code: "UNAUTHORIZED",
			message: "Volume restore server must match the service placement server.",
		});
	}

	await assertTargetServerAccess(ctx, boundServerId ?? undefined);

	return boundServerId;
};

export const volumeBackupsRouter = createTRPCRouter({
	list: protectedProcedure
		.input(
			z.object({
				id: z.string().min(1),
				volumeBackupType: z.enum([
					"application",
					"postgres",
					"mysql",
					"mariadb",
					"mongo",
					"redis",
					"compose",
					"libsql",
				]),
			}),
		)
		.query(async ({ input, ctx }) => {
			await checkServicePermissionAndAccess(ctx, input.id, {
				volumeBackup: ["read"],
			});
			await assertServicePlacementAccess(ctx, input.id, input.volumeBackupType);
			return await db.query.volumeBackups.findMany({
				where: eq(volumeBackups[`${input.volumeBackupType}Id`], input.id),
				with: {
					application: {
						columns: { applicationId: true, appName: true, serverId: true },
					},
					postgres: {
						columns: { postgresId: true, appName: true, serverId: true },
					},
					mysql: { columns: { mysqlId: true, appName: true, serverId: true } },
					mariadb: {
						columns: { mariadbId: true, appName: true, serverId: true },
					},
					mongo: { columns: { mongoId: true, appName: true, serverId: true } },
					redis: { columns: { redisId: true, appName: true, serverId: true } },
					compose: {
						columns: { composeId: true, appName: true, serverId: true },
					},
					libsql: {
						columns: { libsqlId: true, appName: true, serverId: true },
					},
				},
				orderBy: [desc(volumeBackups.createdAt)],
			});
		}),
	create: protectedProcedure
		.input(createVolumeBackupSchema)
		.mutation(async ({ input, ctx }) => {
			await assertVolumeBackupServiceAccess(ctx, input, "create");
			await assertDestinationAccess(
				input.destinationId,
				ctx.session.activeOrganizationId,
			);
			await assertVolumeNameDeclaredByService(input);
			if (IS_CLOUD) {
				const serviceBindings = getVolumeBackupServiceBindings(input);
				if (serviceBindings.length !== 1) {
					throwUnboundVolumeBackup();
				}
				const serviceBinding = serviceBindings[0] ?? throwUnboundVolumeBackup();
				const existingVolumeBackups = await db.query.volumeBackups.findMany({
					where: eq(
						getVolumeBackupServiceColumn(serviceBinding.type),
						serviceBinding.id,
					),
				});
				await assertVolumeBackupLimit(
					ctx.session.activeOrganizationId,
					existingVolumeBackups.length,
				);
			}
			const { appName: _appName, ...volumeBackupInput } = input;
			const newVolumeBackup = await createVolumeBackup(volumeBackupInput);

			if (newVolumeBackup?.enabled) {
				if (IS_CLOUD) {
					await schedule({
						cronSchedule: newVolumeBackup.cronExpression,
						volumeBackupId: newVolumeBackup.volumeBackupId,
						type: "volume-backup",
					});
				} else {
					await scheduleVolumeBackup(newVolumeBackup.volumeBackupId);
				}
			}
			await audit(ctx, {
				action: "create",
				resourceType: "volumeBackup",
				resourceId: newVolumeBackup?.volumeBackupId,
			});
			return newVolumeBackup;
		}),
	one: protectedProcedure
		.input(
			z.object({
				volumeBackupId: z.string().min(1),
			}),
		)
		.query(async ({ input, ctx }) => {
			const vb = await findVolumeBackupById(input.volumeBackupId);
			await assertVolumeBackupServiceAccess(ctx, vb, "read");
			return redactServiceRelationSecrets(vb);
		}),
	delete: protectedProcedure
		.use(requireSensitiveVerification)
		.input(
			z.object({
				volumeBackupId: z.string().min(1),
			}),
		)
		.mutation(async ({ input, ctx }) => {
			const vb = await findVolumeBackupById(input.volumeBackupId);
			await assertVolumeBackupServiceAccess(ctx, vb, "delete");
			if (IS_CLOUD) {
				await removeJob({
					cronSchedule: vb.cronExpression,
					volumeBackupId: vb.volumeBackupId,
					type: "volume-backup",
				});
			} else {
				removeVolumeBackupJob(input.volumeBackupId);
			}
			const result = await removeVolumeBackup(input.volumeBackupId);
			await audit(ctx, {
				action: "delete",
				resourceType: "volumeBackup",
				resourceId: input.volumeBackupId,
			});
			return result;
		}),
	update: protectedProcedure
		.input(updateVolumeBackupSchema)
		.mutation(async ({ input, ctx }) => {
			const existingVb = await findVolumeBackupById(input.volumeBackupId);
			const existingServiceBindings =
				getVolumeBackupServiceBindings(existingVb);
			if (existingServiceBindings.length === 0) {
				throwUnboundVolumeBackup();
			}
			for (const existingServiceBinding of existingServiceBindings) {
				await checkServicePermissionAndAccess(ctx, existingServiceBinding.id, {
					volumeBackup: ["update"],
				});
				await assertServicePlacementAccess(
					ctx,
					existingServiceBinding.id,
					existingServiceBinding.type,
				);
			}

			const inputServiceBindings = getVolumeBackupServiceBindings(input);
			for (const inputServiceBinding of inputServiceBindings) {
				if (
					hasVolumeBackupServiceBinding(
						existingServiceBindings,
						inputServiceBinding,
					)
				) {
					continue;
				}
				await checkServicePermissionAndAccess(ctx, inputServiceBinding.id, {
					volumeBackup: ["update"],
				});
				await assertServicePlacementAccess(
					ctx,
					inputServiceBinding.id,
					inputServiceBinding.type,
				);
			}
			// Moving or adding a service would leave one row bound to two services.
			if (
				volumeBackupServiceFields.some(
					({ idField }) =>
						input[idField] !== undefined &&
						input[idField] !== existingVb[idField],
				)
			) {
				throw new TRPCError({
					code: "BAD_REQUEST",
					message: "A volume backup cannot be moved to another service",
				});
			}
			await assertDestinationAccess(
				input.destinationId,
				ctx.session.activeOrganizationId,
			);
			await assertVolumeNameDeclaredByService(input);
			const signedRemovalJob =
				IS_CLOUD && existingVb.enabled
					? await signScheduledQueueJob(
							{
								cronSchedule: existingVb.cronExpression,
								volumeBackupId: existingVb.volumeBackupId,
								type: "volume-backup",
							},
							{
								operation: "remove",
								requireEnabled: false,
								requireActiveServer: false,
							},
						)
					: null;
			const { appName: _appName, ...volumeBackupInput } = input;
			const updatedVolumeBackup = await updateVolumeBackup(
				input.volumeBackupId,
				volumeBackupInput,
			);

			if (!updatedVolumeBackup) {
				throw new TRPCError({
					code: "NOT_FOUND",
					message: "Volume backup not found",
				});
			}

			if (IS_CLOUD) {
				if (updatedVolumeBackup.enabled) {
					await updateJob({
						cronSchedule: updatedVolumeBackup.cronExpression,
						volumeBackupId: updatedVolumeBackup.volumeBackupId,
						type: "volume-backup",
					});
				} else if (signedRemovalJob) {
					await removeSignedJob(signedRemovalJob);
				}
			} else {
				if (updatedVolumeBackup?.enabled) {
					removeVolumeBackupJob(updatedVolumeBackup.volumeBackupId);
					scheduleVolumeBackup(updatedVolumeBackup.volumeBackupId);
				} else {
					removeVolumeBackupJob(updatedVolumeBackup.volumeBackupId);
				}
			}
			await audit(ctx, {
				action: "update",
				resourceType: "volumeBackup",
				resourceId: updatedVolumeBackup.volumeBackupId,
			});
			return updatedVolumeBackup;
		}),

	runManually: protectedProcedure
		.input(z.object({ volumeBackupId: z.string().min(1) }))
		.mutation(async ({ input, ctx }) => {
			const vb = await findVolumeBackupById(input.volumeBackupId);
			await assertVolumeBackupServiceAccess(ctx, vb, "create");
			try {
				await runVolumeBackup(input.volumeBackupId);
			} catch (error) {
				console.error(error);
				throw new TRPCError({
					code: "INTERNAL_SERVER_ERROR",
					message: `Volume backup failed: ${formatCommandFailure(error)}`,
				});
			}
			await audit(ctx, {
				action: "run",
				resourceType: "volumeBackup",
				resourceId: input.volumeBackupId,
			});
			return true;
		}),
	restoreVolumeBackupWithLogs: withPermission("volumeBackup", "restore")
		.use(requireSensitiveVerification)
		.meta({
			openapi: {
				enabled: false,
				path: "/restore-volume-backup-with-logs",
				method: "POST",
				override: true,
			},
		})
		.input(
			z.object({
				backupFileName: z
					.string()
					.min(1)
					.refine(
						(name) =>
							!name.startsWith("/") &&
							!name.split("/").includes("..") &&
							!/[\0\r\n]/.test(name),
						"Invalid backup file name",
					),
				destinationId: z.string().min(1),
				volumeName: z
					.string()
					.min(1)
					.regex(VOLUME_NAME_REGEX, VOLUME_NAME_MESSAGE),
				id: z.string().min(1),
				serviceType: z.enum(["application", "compose"]),
				serverId: z.string().optional(),
				restoreKeyId: z.string().uuid().optional(),
			}),
		)
		.subscription(async ({ input, ctx }) => {
			await assertDestinationAccess(
				input.destinationId,
				ctx.session.activeOrganizationId,
			);
			await checkServicePermissionAndAccess(ctx, input.id, {
				volumeBackup: ["restore"],
			});
			const restoreServerId = await assertVolumeRestoreServerBinding(
				ctx,
				input,
			);
			const backupObjectPath = await assertVolumeRestoreObjectBound(input);

			const encrypted = isAgeBackupFile(backupObjectPath);
			if (encrypted && !input.restoreKeyId) {
				throw new TRPCError({
					code: "BAD_REQUEST",
					message:
						"Decryption key is required to restore an encrypted volume backup.",
				});
			}

			const targetKey = volumeRestoreTargetKey(
				restoreServerId,
				input.volumeName,
			);

			return observable<string>((emit) => {
				const emitLog = (line: string) => emit.next(redactSensitiveText(line));
				// Lock and key consumption happen on subscribe so an unsubscribed observable cannot leak the lock.
				let releaseRestoreLock: (() => void) | undefined;
				let ageSecretKey: string | undefined;
				try {
					releaseRestoreLock = acquireRestoreLock(targetKey);
					if (encrypted && input.restoreKeyId) {
						ageSecretKey = consumeRestoreKey({
							restoreKeyId: input.restoreKeyId,
							userId: ctx.user.id,
							sessionId: ctx.session.id ?? "",
						});
					}
				} catch (error) {
					releaseRestoreLock?.();
					emit.error(
						error instanceof TRPCError
							? error
							: new TRPCError({
									code: "INTERNAL_SERVER_ERROR",
									message: formatCommandFailure(error),
								}),
					);
					return;
				}

				const releaseLock = releaseRestoreLock;
				const runRestore = async () => {
					let failed = false;
					try {
						emitLog("🚀 Starting volume restore process...");
						emitLog(`📂 Backup File: ${backupObjectPath}`);
						emitLog(`🔧 Volume Name: ${input.volumeName}`);
						emitLog(`🏷️ Service Type: ${input.serviceType}`);
						emitLog("");

						if (encrypted && restoreServerId) {
							emitLog("Ensuring age is installed on remote server...");
							await ensureAge(restoreServerId, (data) => emitLog(data));
						}

						// Generate the restore command
						const restoreCommand =
							ageSecretKey !== undefined
								? await restoreVolume(
										input.id,
										input.destinationId,
										input.volumeName,
										backupObjectPath,
										restoreServerId ?? "",
										input.serviceType,
										ageSecretKey,
									)
								: await restoreVolume(
										input.id,
										input.destinationId,
										input.volumeName,
										backupObjectPath,
										restoreServerId ?? "",
										input.serviceType,
									);

						emitLog("📋 Generated restore command:");
						emitLog("▶️ Executing restore...");
						emitLog("");

						// Execute the restore command with real-time output
						if (restoreServerId) {
							emitLog(`🌐 Executing on remote server: ${restoreServerId}`);
							if (encrypted) {
								await execAsyncRemote(
									restoreServerId,
									restoreCommand,
									(data) => {
										emitLog(data);
									},
									{ input: ageSecretKey },
								);
							} else {
								await execAsyncRemote(
									restoreServerId,
									restoreCommand,
									(data) => {
										emitLog(data);
									},
								);
							}
						} else {
							emitLog("🖥️ Executing on local server");
							if (encrypted) {
								await execAsyncStream(
									restoreCommand,
									(data) => {
										emitLog(data);
									},
									{ input: ageSecretKey },
								);
							} else {
								await execAsyncStream(restoreCommand, (data) => {
									emitLog(data);
								});
							}
						}

						emitLog("");
						emitLog(
							"ℹ️ Services were not started automatically. Start them manually to use the restored volume.",
						);
						emitLog("✅ Volume restore completed successfully!");
					} catch (error) {
						const failure = formatCommandFailure(error);
						emitLog("");
						emitLog("❌ Volume restore failed!");
						// The client ends its "restoring" state and shows the cause.
						failed = true;
						emit.error(
							new TRPCError({
								code: "INTERNAL_SERVER_ERROR",
								message: failure,
							}),
						);
					} finally {
						releaseLock();
						if (!failed) {
							emit.complete();
						}
					}
				};

				// Lock is released only in runRestore().finally so unsubscribe cannot permit an overlapping restore.
				runRestore();
			});
		}),
});
