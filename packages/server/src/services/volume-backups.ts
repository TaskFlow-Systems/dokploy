import { TRPCError } from "@trpc/server";
import { and, eq, or } from "drizzle-orm";
import type { z } from "zod";
import { db } from "../db";
import {
	type createVolumeBackupSchema,
	type updateVolumeBackupSchema,
	volumeBackups,
} from "../db/schema";
import { mounts } from "../db/schema/mount";
import { getComposeContainer } from "../utils/docker/utils";
import { findApplicationById } from "./application";
import { findComposeById } from "./compose";

export type VolumeBackupOwner = {
	applicationId?: string;
	composeId?: string;
	postgresId?: string;
	mysqlId?: string;
	mariadbId?: string;
	mongoId?: string;
	redisId?: string;
	libsqlId?: string;
};

export const findVolumeBackupsByOwner = async (owner: VolumeBackupOwner) => {
	const conditions = [
		owner.applicationId
			? eq(volumeBackups.applicationId, owner.applicationId)
			: undefined,
		owner.composeId ? eq(volumeBackups.composeId, owner.composeId) : undefined,
		owner.postgresId
			? eq(volumeBackups.postgresId, owner.postgresId)
			: undefined,
		owner.mysqlId ? eq(volumeBackups.mysqlId, owner.mysqlId) : undefined,
		owner.mariadbId ? eq(volumeBackups.mariadbId, owner.mariadbId) : undefined,
		owner.mongoId ? eq(volumeBackups.mongoId, owner.mongoId) : undefined,
		owner.redisId ? eq(volumeBackups.redisId, owner.redisId) : undefined,
		owner.libsqlId ? eq(volumeBackups.libsqlId, owner.libsqlId) : undefined,
	].filter((condition) => condition !== undefined);
	if (conditions.length === 0) {
		return [];
	}
	return await db.query.volumeBackups.findMany({
		where: or(...conditions),
		columns: {
			volumeBackupId: true,
			cronExpression: true,
		},
	});
};

export const findVolumeBackupById = async (volumeBackupId: string) => {
	const volumeBackup = await db.query.volumeBackups.findFirst({
		where: eq(volumeBackups.volumeBackupId, volumeBackupId),
		with: {
			application: {
				columns: {
					applicationId: true,
					appName: true,
					serverId: true,
				},
				with: {
					environment: {
						with: {
							project: true,
						},
					},
				},
			},
			postgres: {
				with: {
					environment: {
						with: {
							project: true,
						},
					},
				},
			},
			mysql: {
				with: {
					environment: {
						with: {
							project: true,
						},
					},
				},
			},
			mariadb: {
				with: {
					environment: {
						with: {
							project: true,
						},
					},
				},
			},
			mongo: {
				with: {
					environment: {
						with: {
							project: true,
						},
					},
				},
			},
			redis: {
				with: {
					environment: {
						with: {
							project: true,
						},
					},
				},
			},
			compose: {
				with: {
					environment: {
						with: {
							project: true,
						},
					},
				},
			},
			libsql: {
				with: {
					environment: {
						with: {
							project: true,
						},
					},
				},
			},
			destination: {
				columns: {
					accessKey: false,
					secretAccessKey: false,
					encryptionKey: false,
				},
			},
		},
	});

	if (!volumeBackup) {
		throw new TRPCError({
			code: "NOT_FOUND",
			message: "Volume backup not found",
		});
	}

	return volumeBackup;
};

export const createVolumeBackup = async (
	volumeBackup: z.infer<typeof createVolumeBackupSchema>,
) => {
	const newVolumeBackup = await db
		.insert(volumeBackups)
		.values(volumeBackup as typeof volumeBackups.$inferInsert)
		.returning()
		.then((e) => e[0]);

	return newVolumeBackup;
};

export const removeVolumeBackup = async (volumeBackupId: string) => {
	await db
		.delete(volumeBackups)
		.where(eq(volumeBackups.volumeBackupId, volumeBackupId));
};

export const updateVolumeBackup = async (
	volumeBackupId: string,
	volumeBackup: z.infer<typeof updateVolumeBackupSchema>,
) => {
	const { volumeBackupId: _volumeBackupId, ...updateData } = volumeBackup;
	return await db
		.update(volumeBackups)
		.set(updateData as Partial<typeof volumeBackups.$inferInsert>)
		.where(eq(volumeBackups.volumeBackupId, volumeBackupId))
		.returning()
		.then((e) => e[0]);
};

// Compose volumes can be renamed (`name:`) or external, so a volume this
// service already backs up also counts as its own.
export const findServiceOwningVolume = async (
	id: string,
	serviceType: "application" | "compose",
	volumeName: string,
) => {
	const service =
		serviceType === "application"
			? await findApplicationById(id)
			: await findComposeById(id);
	const backedUp = await db.query.volumeBackups.findFirst({
		where: and(
			eq(
				serviceType === "application"
					? volumeBackups.applicationId
					: volumeBackups.composeId,
				id,
			),
			eq(volumeBackups.volumeName, volumeName),
		),
		columns: { volumeBackupId: true },
	});
	const ownsVolume =
		!!backedUp ||
		service.mounts.some(
			(mount) => mount.type === "volume" && mount.volumeName === volumeName,
		) ||
		(serviceType === "compose" && volumeName.startsWith(`${service.appName}_`));
	if (!ownsVolume) {
		throw new TRPCError({
			code: "UNAUTHORIZED",
			message: "This volume does not belong to the service.",
		});
	}
	return service;
};

type VolumeServiceType =
	| "application"
	| "postgres"
	| "mysql"
	| "mariadb"
	| "mongo"
	| "redis"
	| "libsql"
	| "compose";

export const assertVolumeBelongsToService = async ({
	serviceType,
	serviceId,
	volumeName,
	serviceName,
}: {
	serviceType: VolumeServiceType;
	serviceId: string;
	volumeName: string;
	serviceName?: string | null;
}) => {
	const mounted = await db.query.mounts.findFirst({
		where: and(
			eq(mounts[`${serviceType}Id`], serviceId),
			eq(mounts.type, "volume"),
			eq(mounts.volumeName, volumeName),
		),
		columns: { mountId: true },
	});
	if (mounted) return;

	if (serviceType === "compose") {
		const compose = await findComposeById(serviceId);
		if (volumeName.startsWith(`${compose.appName}_`)) return;
		if (serviceName) {
			const container = await getComposeContainer(compose, serviceName);
			if (
				container?.Mounts.some(
					(mount) => mount.Type === "volume" && mount.Name === volumeName,
				)
			) {
				return;
			}
		}
	}

	throw new TRPCError({
		code: "UNAUTHORIZED",
		message: "This volume does not belong to the service.",
	});
};
