import { createHmac } from "node:crypto";
import { promises as fsPromises } from "node:fs";
import path from "node:path";
import { paths } from "@dokploy/server/constants";
import { db } from "@dokploy/server/db";
import {
	type apiCreateDeployment,
	type apiCreateDeploymentBackup,
	type apiCreateDeploymentCompose,
	type apiCreateDeploymentPreview,
	type apiCreateDeploymentSchedule,
	type apiCreateDeploymentServer,
	type apiCreateDeploymentVolumeBackup,
	applications,
	compose,
	deploymentOperations,
	deployments,
	environments,
	projects,
} from "@dokploy/server/db/schema";
import { isBackupScheduleTargetBound } from "@dokploy/server/utils/backups/invariant";
import {
	formatDeployFrozenMessage,
	toDeployFreezeState,
} from "@dokploy/server/utils/deployments/deploy-freeze-shared";
import { getDeploymentLogServerId } from "@dokploy/server/utils/deployments/log-server";
import { encodeBase64 } from "@dokploy/server/utils/docker/utils";
import { removeDirectoryIfExistsContent } from "@dokploy/server/utils/filesystem/directory";
import { quoteShellArg } from "@dokploy/server/utils/filesystem/safe-path";
import {
	ExecError,
	execAsync,
	execAsyncRemote,
} from "@dokploy/server/utils/process/execAsync";
import { trackDeploymentResult } from "@dokploy/server/utils/tracking/posthog";
import { resolveVolumeBackupServerId } from "@dokploy/server/utils/volume-backups/server-id";
import { TRPCError } from "@trpc/server";
import { format } from "date-fns";
import { and, desc, eq, inArray, max, or, sql } from "drizzle-orm";
import type { z } from "zod";
import { betterAuthSecret } from "../lib/auth-secret";
import { getComposeEnvRevision } from "../utils/env-upsert";
import {
	type Application,
	findApplicationById,
	updateApplicationStatus,
} from "./application";
import { findBackupById } from "./backup";
import { type Compose, findComposeById, updateCompose } from "./compose";
import {
	getEffectiveDeploymentFreeze,
	recordSkippedEffectiveDeploymentFreeze,
} from "./deployment-freeze";
import {
	findPreviewDeploymentById,
	type PreviewDeployment,
	updatePreviewDeployment,
} from "./preview-deployment";
import { removeRollbackById } from "./rollbacks";
import {
	findScheduleById,
	getScheduleDeploymentLogPath,
	getScheduleServerId,
} from "./schedule";
import { findServerById, type Server } from "./server";
import { findVolumeBackupById } from "./volume-backups";

// Bounds a removal that a new deployment or a request waits on. ssh2 gives up on
// an unreachable host after its own 20 s handshake timeout.
const LOG_CLEANUP_TIMEOUT_MS = 30_000;

export type ServicePath = { href: string | null; label: string };

export async function resolveServicePath(
	orgId: string,
	data: Record<string, unknown>,
): Promise<ServicePath> {
	try {
		const applicationId = data?.applicationId as string | undefined;
		const composeId = data?.composeId as string | undefined;
		if (applicationId) {
			const app = await findApplicationById(applicationId);
			if (app.environment.project.organizationId !== orgId) {
				return { href: null, label: "Application" };
			}
			return {
				href: `/project/${app.environment.project.projectId}?environmentId=${app.environment.environmentId}&service=${app.applicationId}`,
				label: "Application",
			};
		}
		if (composeId) {
			const comp = await findComposeById(composeId);
			if (comp.environment.project.organizationId !== orgId) {
				return { href: null, label: "Compose" };
			}
			return {
				href: `/project/${comp.environment.project.projectId}?environmentId=${comp.environment.environmentId}&service=${comp.composeId}`,
				label: "Compose",
			};
		}
	} catch {
		// not found or unauthorized
	}
	return { href: null, label: "—" };
}

export type Deployment = typeof deployments.$inferSelect;
export type DeploymentOperation = typeof deploymentOperations.$inferSelect;

const hashDeploymentIdempotencyKey = (idempotencyKey: string) =>
	createHmac("sha256", betterAuthSecret)
		.update("dokploy:deployment-operation-key:v1\0")
		.update(idempotencyKey)
		.digest("base64url");

export const createComposeDeploymentOperation = async (input: {
	composeId: string;
	sourceRevision: string;
	idempotencyKey: string;
	force?: boolean;
}) => {
	const composeEntity = await findComposeById(input.composeId);
	const idempotencyKeyHash = hashDeploymentIdempotencyKey(input.idempotencyKey);
	if (composeEntity.sourceType === "raw") {
		const operation = await db.query.deploymentOperations.findFirst({
			where: and(
				eq(deploymentOperations.composeId, input.composeId),
				eq(deploymentOperations.idempotencyKeyHash, idempotencyKeyHash),
			),
		});
		if (operation) {
			if (operation.sourceRevision !== input.sourceRevision) {
				throw new TRPCError({
					code: "CONFLICT",
					message:
						"Idempotency key is already bound to another source revision",
				});
			}
			return {
				operation,
				deduplicated: true,
				compose: composeEntity,
				bypassedFreeze: null,
			};
		}
		throw new TRPCError({
			code: "BAD_REQUEST",
			message: "Exact deployment requires a Git-based Compose source",
		});
	}

	const { effective: activeFreeze } = await getEffectiveDeploymentFreeze({
		scopeType: "compose",
		scopeId: input.composeId,
		environmentId: composeEntity.environmentId,
	});
	if (activeFreeze && !input.force) {
		const existingOperation = await db.query.deploymentOperations.findFirst({
			where: and(
				eq(deploymentOperations.composeId, input.composeId),
				eq(deploymentOperations.idempotencyKeyHash, idempotencyKeyHash),
			),
		});
		if (existingOperation) {
			if (existingOperation.sourceRevision !== input.sourceRevision) {
				throw new TRPCError({
					code: "CONFLICT",
					message:
						"Idempotency key is already bound to another source revision",
				});
			}
			return {
				operation: existingOperation,
				deduplicated: true,
				compose: composeEntity,
				bypassedFreeze: null,
			};
		}

		await recordSkippedEffectiveDeploymentFreeze({
			scopeType: "compose",
			scopeId: input.composeId,
			environmentId: composeEntity.environmentId,
			source: "api",
		});
		const freezeState = toDeployFreezeState(activeFreeze, {
			includeActorLabel: false,
		});
		throw new TRPCError({
			code: "PRECONDITION_FAILED",
			message: freezeState
				? formatDeployFrozenMessage(freezeState)
				: activeFreeze.scopeType === "environment"
					? "DEPLOY_FROZEN: Deployments are frozen for this environment"
					: "DEPLOY_FROZEN: Deployments are frozen for this service",
		});
	}

	const bypassedFreeze = activeFreeze
		? toDeployFreezeState(activeFreeze, { includeActorLabel: false })
		: null;

	const inserted = await db
		.insert(deploymentOperations)
		.values({
			composeId: input.composeId,
			idempotencyKeyHash,
			sourceRevision: input.sourceRevision,
			envRevision: getComposeEnvRevision(input.composeId, composeEntity.env),
		})
		.onConflictDoNothing({
			target: [
				deploymentOperations.composeId,
				deploymentOperations.idempotencyKeyHash,
			],
		})
		.returning();

	const operation =
		inserted[0] ??
		(await db.query.deploymentOperations.findFirst({
			where: and(
				eq(deploymentOperations.composeId, input.composeId),
				eq(deploymentOperations.idempotencyKeyHash, idempotencyKeyHash),
			),
		}));

	if (!operation) {
		throw new TRPCError({
			code: "CONFLICT",
			message:
				"Deployment operation could not be resolved after a concurrent insert",
		});
	}
	if (operation.sourceRevision !== input.sourceRevision) {
		throw new TRPCError({
			code: "CONFLICT",
			message: "Idempotency key is already bound to another source revision",
		});
	}

	return {
		operation,
		deduplicated: inserted.length === 0,
		compose: composeEntity,
		bypassedFreeze: inserted.length === 0 ? null : bypassedFreeze,
	};
};

export const findComposeDeploymentOperation = async (
	composeId: string,
	operationId: string,
) => {
	const operation = await db.query.deploymentOperations.findFirst({
		where: and(
			eq(deploymentOperations.composeId, composeId),
			eq(deploymentOperations.operationId, operationId),
		),
		with: { deployment: true },
	});
	if (!operation) {
		throw new TRPCError({
			code: "NOT_FOUND",
			message: "Deployment operation not found",
		});
	}
	return operation;
};

export const markDeploymentOperationDispatched = async (
	operationId: string,
	status: "queued" | "dispatch_unknown",
) => {
	const now = new Date().toISOString();
	return db
		.update(deploymentOperations)
		.set({ status, updatedAt: now })
		.where(
			and(
				eq(deploymentOperations.operationId, operationId),
				inArray(deploymentOperations.status, [
					"accepted",
					"queued",
					"dispatch_unknown",
				]),
			),
		)
		.returning();
};

export const claimDeploymentOperation = async (
	composeId: string,
	operationId: string,
) => {
	const now = new Date().toISOString();
	const claimed = await db
		.update(deploymentOperations)
		.set({ status: "running", startedAt: now, updatedAt: now })
		.where(
			and(
				eq(deploymentOperations.composeId, composeId),
				eq(deploymentOperations.operationId, operationId),
				inArray(deploymentOperations.status, [
					"accepted",
					"queued",
					"dispatch_unknown",
				]),
			),
		)
		.returning({ operationId: deploymentOperations.operationId });
	return claimed.length === 1;
};

export const resolveDeploymentOperationRevision = async (
	operationId: string,
	resolvedRevision: string,
) => {
	const updated = await db
		.update(deploymentOperations)
		.set({ resolvedRevision, updatedAt: new Date().toISOString() })
		.where(
			and(
				eq(deploymentOperations.operationId, operationId),
				eq(deploymentOperations.status, "running"),
				eq(deploymentOperations.sourceRevision, resolvedRevision),
			),
		)
		.returning({ operationId: deploymentOperations.operationId });
	if (updated.length !== 1) {
		throw new TRPCError({
			code: "CONFLICT",
			message: "Resolved Git revision does not match the deployment operation",
		});
	}
};

export const linkDeploymentOperation = async (
	operationId: string,
	deploymentId: string,
) => {
	const updated = await db
		.update(deploymentOperations)
		.set({ deploymentId, updatedAt: new Date().toISOString() })
		.where(
			and(
				eq(deploymentOperations.operationId, operationId),
				eq(deploymentOperations.status, "running"),
			),
		)
		.returning({ operationId: deploymentOperations.operationId });
	if (updated.length !== 1) {
		throw new TRPCError({
			code: "CONFLICT",
			message: "Deployment operation is no longer running",
		});
	}
};

export const finalizeDeploymentOperation = async (
	operationId: string,
	status: "succeeded" | "failed",
) => {
	const now = new Date().toISOString();
	try {
		const updated = await db
			.update(deploymentOperations)
			.set({ status, finishedAt: now, updatedAt: now })
			.where(
				and(
					eq(deploymentOperations.operationId, operationId),
					eq(deploymentOperations.status, "running"),
				),
			)
			.returning();
		if (updated.length === 1) {
			return updated;
		}
	} catch (error) {
		const current = await db.query.deploymentOperations
			.findFirst({
				where: eq(deploymentOperations.operationId, operationId),
			})
			.catch(() => null);
		if (current?.status === status) {
			return [current];
		}
		throw error;
	}

	const current = await db.query.deploymentOperations.findFirst({
		where: eq(deploymentOperations.operationId, operationId),
	});
	if (current?.status === status) {
		return [current];
	}
	throw new TRPCError({
		code: "CONFLICT",
		message: "Deployment operation cannot transition to the requested status",
	});
};

export const findDeploymentById = async (deploymentId: string) => {
	// The application table has more than 100 columns. Drizzle puts every
	// selected column of a nested relation into one json_build_array() call,
	// and Postgres rejects calls with more than 100 arguments (54023).
	const deployment = await db.query.deployments.findFirst({
		where: eq(deployments.deploymentId, deploymentId),
		with: {
			application: { columns: { serverId: true } },
			backup: {
				with: {
					compose: true,
					libsql: true,
					mariadb: true,
					mongo: true,
					mysql: true,
					postgres: true,
				},
			},
			compose: true,
			previewDeployment: {
				with: {
					application: { columns: { serverId: true } },
				},
			},
			schedule: {
				with: {
					application: { columns: { serverId: true } },
					compose: true,
					postgres: { columns: { serverId: true } },
					mysql: { columns: { serverId: true } },
					mariadb: { columns: { serverId: true } },
					mongo: { columns: { serverId: true } },
					redis: { columns: { serverId: true } },
					libsql: { columns: { serverId: true } },
				},
			},
			volumeBackup: {
				with: {
					application: { columns: { serverId: true } },
					compose: true,
					libsql: true,
					mariadb: true,
					mongo: true,
					mysql: true,
					postgres: true,
					redis: true,
				},
			},
		},
	});
	if (!deployment) {
		throw new TRPCError({
			code: "NOT_FOUND",
			message: "Deployment not found",
		});
	}
	return deployment;
};

export const findDeploymentByApplicationId = async (applicationId: string) => {
	const deployment = await db.query.deployments.findFirst({
		where: eq(deployments.applicationId, applicationId),
	});

	if (!deployment) {
		throw new TRPCError({
			code: "NOT_FOUND",
			message: "Deployment not found",
		});
	}
	return deployment;
};

export const createDeployment = async (
	deployment: Omit<
		z.infer<typeof apiCreateDeployment>,
		"deploymentId" | "createdAt" | "status" | "logPath"
	>,
) => {
	const application = await findApplicationById(deployment.applicationId);
	await removeLastTenDeployments(
		deployment.applicationId,
		"application",
		application.serverId,
	);
	try {
		const serverId = application.buildServerId || application.serverId;

		const { LOGS_PATH } = paths(!!serverId);
		const formattedDateTime = format(new Date(), "yyyy-MM-dd:HH:mm:ss");
		const fileName = `${application.appName}-${formattedDateTime}.log`;
		const logFilePath = path.join(LOGS_PATH, application.appName, fileName);

		if (serverId) {
			const server = await findServerById(serverId);

			const command = `
				mkdir -p ${LOGS_PATH}/${application.appName};
            	echo "Initializing deployment" >> ${logFilePath};
			    echo "Building on ${serverId ? "Build Server" : "Dokploy Server"}" >> ${logFilePath};
			`;

			await execAsyncRemote(server.serverId, command);
		} else {
			await fsPromises.mkdir(path.join(LOGS_PATH, application.appName), {
				recursive: true,
			});
			await fsPromises.writeFile(logFilePath, "Initializing deployment\n");
		}

		const deploymentCreate = await db
			.insert(deployments)
			.values({
				applicationId: deployment.applicationId,
				title: deployment.title || "Deployment",
				status: "running",
				logPath: logFilePath,
				description: deployment.description || "",
				startedAt: new Date().toISOString(),
				...(application.buildServerId && {
					buildServerId: application.buildServerId,
				}),
			})
			.returning();
		if (deploymentCreate.length === 0 || !deploymentCreate[0]) {
			throw new TRPCError({
				code: "BAD_REQUEST",
				message: "Error creating the deployment",
			});
		}
		return deploymentCreate[0];
	} catch (error) {
		await db
			.insert(deployments)
			.values({
				applicationId: deployment.applicationId,
				title: deployment.title || "Deployment",
				status: "error",
				logPath: "",
				description: deployment.description || "",
				errorMessage: `An error have occurred: ${error instanceof Error ? error.message : error}`,
				startedAt: new Date().toISOString(),
				finishedAt: new Date().toISOString(),
			})
			.returning();
		await updateApplicationStatus(application.applicationId, "error");
		console.log(error);
		throw new TRPCError({
			code: "BAD_REQUEST",
			message: "Error creating the deployment",
		});
	}
};

export const createDeploymentPreview = async (
	deployment: Omit<
		z.infer<typeof apiCreateDeploymentPreview>,
		"deploymentId" | "createdAt" | "status" | "logPath"
	>,
) => {
	const previewDeployment = await findPreviewDeploymentById(
		deployment.previewDeploymentId,
	);
	const { buildServerId } = previewDeployment.application;
	const serverId = buildServerId || previewDeployment.application.serverId;
	await removeLastTenDeployments(
		deployment.previewDeploymentId,
		"previewDeployment",
		previewDeployment.application.serverId,
	);
	try {
		const appName = `${previewDeployment.appName}`;
		const { LOGS_PATH } = paths(!!serverId);
		const formattedDateTime = format(new Date(), "yyyy-MM-dd:HH:mm:ss");
		const fileName = `${appName}-${formattedDateTime}.log`;
		const logFilePath = path.join(LOGS_PATH, appName, fileName);

		if (serverId) {
			const server = await findServerById(serverId);

			const command = `
				mkdir -p ${LOGS_PATH}/${appName};
            	echo "Initializing deployment" >> ${logFilePath};
			`;

			await execAsyncRemote(server.serverId, command);
		} else {
			await fsPromises.mkdir(path.join(LOGS_PATH, appName), {
				recursive: true,
			});
			await fsPromises.writeFile(logFilePath, "Initializing deployment\n");
		}

		const deploymentCreate = await db
			.insert(deployments)
			.values({
				title: deployment.title || "Deployment",
				status: "running",
				logPath: logFilePath,
				description: deployment.description || "",
				previewDeploymentId: deployment.previewDeploymentId,
				startedAt: new Date().toISOString(),
				...(buildServerId && { buildServerId }),
			})
			.returning();
		if (deploymentCreate.length === 0 || !deploymentCreate[0]) {
			throw new TRPCError({
				code: "BAD_REQUEST",
				message: "Error creating the deployment",
			});
		}
		return deploymentCreate[0];
	} catch (error) {
		await db
			.insert(deployments)
			.values({
				previewDeploymentId: deployment.previewDeploymentId,
				title: deployment.title || "Deployment",
				status: "error",
				logPath: "",
				description: deployment.description || "",
				errorMessage: `An error have occurred: ${error instanceof Error ? error.message : error}`,
				startedAt: new Date().toISOString(),
				finishedAt: new Date().toISOString(),
			})
			.returning();
		await updatePreviewDeployment(deployment.previewDeploymentId, {
			previewStatus: "error",
		});
		console.log(error);
		throw new TRPCError({
			code: "BAD_REQUEST",
			message: "Error creating the deployment",
		});
	}
};

export const createDeploymentCompose = async (
	deployment: Omit<
		z.infer<typeof apiCreateDeploymentCompose>,
		"deploymentId" | "createdAt" | "status" | "logPath"
	>,
) => {
	const compose = await findComposeById(deployment.composeId);
	await removeLastTenDeployments(
		deployment.composeId,
		"compose",
		compose.serverId,
	);
	try {
		const { LOGS_PATH } = paths(!!compose.serverId);
		const formattedDateTime = format(new Date(), "yyyy-MM-dd:HH:mm:ss");
		const fileName = `${compose.appName}-${formattedDateTime}.log`;
		const logFilePath = path.join(LOGS_PATH, compose.appName, fileName);

		if (compose.serverId) {
			const server = await findServerById(compose.serverId);

			const command = `
mkdir -p ${LOGS_PATH}/${compose.appName};
echo "Initializing deployment\n" >> ${logFilePath};
`;

			await execAsyncRemote(server.serverId, command);
		} else {
			await fsPromises.mkdir(path.join(LOGS_PATH, compose.appName), {
				recursive: true,
			});
			await fsPromises.writeFile(logFilePath, "Initializing deployment\n");
		}

		const deploymentCreate = await db
			.insert(deployments)
			.values({
				composeId: deployment.composeId,
				title: deployment.title || "Deployment",
				description: deployment.description || "",
				status: "running",
				logPath: logFilePath,
				startedAt: new Date().toISOString(),
			})
			.returning();
		if (deploymentCreate.length === 0 || !deploymentCreate[0]) {
			throw new TRPCError({
				code: "BAD_REQUEST",
				message: "Error creating the deployment",
			});
		}
		return deploymentCreate[0];
	} catch (error) {
		await db
			.insert(deployments)
			.values({
				composeId: deployment.composeId,
				title: deployment.title || "Deployment",
				status: "error",
				logPath: "",
				description: deployment.description || "",
				errorMessage: `An error have occurred: ${error instanceof Error ? error.message : error}`,
				startedAt: new Date().toISOString(),
				finishedAt: new Date().toISOString(),
			})
			.returning();
		await updateCompose(compose.composeId, {
			composeStatus: "error",
		});
		console.log(error);
		throw new TRPCError({
			code: "BAD_REQUEST",
			message: "Error creating the deployment",
		});
	}
};

export const createDeploymentBackup = async (
	deployment: Omit<
		z.infer<typeof apiCreateDeploymentBackup>,
		"deploymentId" | "createdAt" | "status" | "logPath"
	>,
) => {
	const backup = await findBackupById(deployment.backupId);
	if (!isBackupScheduleTargetBound(backup)) {
		throw new TRPCError({
			code: "BAD_REQUEST",
			message: "Backup schedule target is not linked to its backup type.",
		});
	}

	let serverId: string | null | undefined;
	if (backup.backupType === "database") {
		serverId =
			backup.postgres?.serverId ||
			backup.mariadb?.serverId ||
			backup.mysql?.serverId ||
			backup.mongo?.serverId ||
			backup.libsql?.serverId;
	} else if (backup.backupType === "compose") {
		serverId = backup.compose?.serverId;
	}
	await removeLastTenDeployments(deployment.backupId, "backup", serverId);
	try {
		const { LOGS_PATH } = paths(!!serverId);
		const formattedDateTime = format(new Date(), "yyyy-MM-dd:HH:mm:ss");
		const fileName = `${backup.appName}-${formattedDateTime}.log`;
		const logFilePath = path.join(LOGS_PATH, backup.appName, fileName);

		if (serverId) {
			const server = await findServerById(serverId);

			const command = `
mkdir -p ${LOGS_PATH}/${backup.appName};
echo "Initializing backup\n" >> ${logFilePath};
`;

			await execAsyncRemote(server.serverId, command);
		} else {
			await fsPromises.mkdir(path.join(LOGS_PATH, backup.appName), {
				recursive: true,
			});
			await fsPromises.writeFile(logFilePath, "Initializing backup\n");
		}

		const deploymentCreate = await db
			.insert(deployments)
			.values({
				backupId: deployment.backupId,
				title: deployment.title || "Backup",
				description: deployment.description || "",
				status: "running",
				logPath: logFilePath,
				startedAt: new Date().toISOString(),
			})
			.returning();
		if (deploymentCreate.length === 0 || !deploymentCreate[0]) {
			throw new TRPCError({
				code: "BAD_REQUEST",
				message: "Error creating the backup",
			});
		}
		return deploymentCreate[0];
	} catch (error) {
		await db
			.insert(deployments)
			.values({
				backupId: deployment.backupId,
				title: deployment.title || "Backup",
				status: "error",
				logPath: "",
				description: deployment.description || "",
				errorMessage: `An error have occurred: ${error instanceof Error ? error.message : error}`,
				startedAt: new Date().toISOString(),
				finishedAt: new Date().toISOString(),
			})
			.returning();
		throw new TRPCError({
			code: "BAD_REQUEST",
			message: "Error creating the backup",
		});
	}
};

export const createDeploymentSchedule = async (
	deployment: Omit<
		z.infer<typeof apiCreateDeploymentSchedule>,
		"deploymentId" | "createdAt" | "status" | "logPath"
	>,
) => {
	const schedule = await findScheduleById(deployment.scheduleId);

	const serverId = getScheduleServerId(schedule);
	await removeLastTenDeployments(deployment.scheduleId, "schedule", serverId);
	await db
		.update(deployments)
		.set({
			status: "error",
			errorMessage: "Superseded by a new run of this schedule.",
			finishedAt: new Date().toISOString(),
		})
		.where(
			and(
				eq(deployments.scheduleId, deployment.scheduleId),
				eq(deployments.status, "running"),
			),
		);
	try {
		const { SCHEDULES_PATH } = paths(!!serverId);
		const formattedDateTime = format(new Date(), "yyyy-MM-dd:HH:mm:ss");
		const logFilePath = getScheduleDeploymentLogPath(
			SCHEDULES_PATH,
			schedule.appName,
			formattedDateTime,
		);
		const scheduleDirectory = path.dirname(logFilePath);

		if (serverId) {
			const server = await findServerById(serverId);

			const command = `
				mkdir -p ${quoteShellArg(scheduleDirectory)};
				echo "Initializing schedule" >> ${quoteShellArg(logFilePath)};
			`;

			await execAsyncRemote(server.serverId, command);
		} else {
			await fsPromises.mkdir(scheduleDirectory, {
				recursive: true,
			});
			await fsPromises.writeFile(logFilePath, "Initializing schedule\n");
		}

		const deploymentCreate = await db
			.insert(deployments)
			.values({
				scheduleId: deployment.scheduleId,
				title: deployment.title || "Deployment",
				status: "running",
				logPath: logFilePath,
				description: deployment.description || "",
				startedAt: new Date().toISOString(),
			})
			.returning();
		if (deploymentCreate.length === 0 || !deploymentCreate[0]) {
			throw new TRPCError({
				code: "BAD_REQUEST",
				message: "Error creating the deployment",
			});
		}
		return deploymentCreate[0];
	} catch (error) {
		console.log(error);
		await db
			.insert(deployments)
			.values({
				scheduleId: deployment.scheduleId,
				title: deployment.title || "Deployment",
				status: "error",
				logPath: "",
				description: deployment.description || "",
				errorMessage: `An error have occurred: ${error instanceof Error ? error.message : error}`,
				startedAt: new Date().toISOString(),
				finishedAt: new Date().toISOString(),
			})
			.returning();

		throw new TRPCError({
			code: "BAD_REQUEST",
			message: "Error creating the deployment",
		});
	}
};

export const createDeploymentVolumeBackup = async (
	deployment: Omit<
		z.infer<typeof apiCreateDeploymentVolumeBackup>,
		"deploymentId" | "createdAt" | "status" | "logPath"
	>,
) => {
	const volumeBackup = await findVolumeBackupById(deployment.volumeBackupId);

	const serverId = resolveVolumeBackupServerId(volumeBackup);
	await removeLastTenDeployments(
		deployment.volumeBackupId,
		"volumeBackup",
		serverId,
	);
	try {
		const { VOLUME_BACKUPS_PATH } = paths(!!serverId);
		const formattedDateTime = format(new Date(), "yyyy-MM-dd:HH:mm:ss");
		const fileName = `${volumeBackup.appName}-${formattedDateTime}.log`;
		const logFilePath = path.join(
			VOLUME_BACKUPS_PATH,
			volumeBackup.appName,
			fileName,
		);

		if (serverId) {
			const server = await findServerById(serverId);

			const command = `
				mkdir -p ${quoteShellArg(path.join(VOLUME_BACKUPS_PATH, volumeBackup.appName))};
				echo "Initializing volume backup" >> ${quoteShellArg(logFilePath)};
			`;

			await execAsyncRemote(server.serverId, command);
		} else {
			await fsPromises.mkdir(
				path.join(VOLUME_BACKUPS_PATH, volumeBackup.appName),
				{
					recursive: true,
				},
			);
			await fsPromises.writeFile(logFilePath, "Initializing volume backup\n");
		}

		const deploymentCreate = await db
			.insert(deployments)
			.values({
				volumeBackupId: deployment.volumeBackupId,
				title: deployment.title || "Deployment",
				status: "running",
				logPath: logFilePath,
				description: deployment.description || "",
				startedAt: new Date().toISOString(),
			})
			.returning();
		if (deploymentCreate.length === 0 || !deploymentCreate[0]) {
			throw new TRPCError({
				code: "BAD_REQUEST",
				message: "Error creating the deployment",
			});
		}
		return deploymentCreate[0];
	} catch (error) {
		console.log(error);
		await db
			.insert(deployments)
			.values({
				volumeBackupId: deployment.volumeBackupId,
				title: deployment.title || "Deployment",
				status: "error",
				logPath: "",
				description: deployment.description || "",
				errorMessage: `An error have occurred: ${error instanceof Error ? error.message : error}`,
				startedAt: new Date().toISOString(),
				finishedAt: new Date().toISOString(),
			})
			.returning();

		throw new TRPCError({
			code: "BAD_REQUEST",
			message: "Error creating the deployment",
		});
	}
};

const removeLogFiles = async (serverId: string | null, logPaths: string[]) => {
	const files = logPaths
		.map((logPath) => path.join(logPath))
		.filter((logPath) => logPath !== ".");
	if (files.length === 0) {
		return;
	}
	const command = `rm -f ${files.map(quoteShellArg).join(" ")}`;
	if (serverId) {
		await execAsyncRemote(serverId, command, undefined, {
			timeoutMs: LOG_CLEANUP_TIMEOUT_MS,
		});
	} else {
		await execAsync(command);
	}
};

export const removeDeployment = async (deploymentId: string) => {
	try {
		const deployment = await findDeploymentById(deploymentId);

		// The row is the only record of where the log lives, so it stays until the
		// file is gone and a failed removal can be repeated.
		await removeLogFiles(getDeploymentLogServerId(deployment), [
			deployment.logPath,
		]);

		const removed = await db
			.delete(deployments)
			.where(eq(deployments.deploymentId, deploymentId))
			.returning()
			.then((result) => result[0]);

		return removed ?? null;
	} catch (error) {
		const message =
			error instanceof Error ? error.message : "Error removing the deployment";
		throw new TRPCError({
			code: "BAD_REQUEST",
			message,
		});
	}
};

export const removeDeploymentsByApplicationId = async (
	applicationId: string,
) => {
	await db
		.delete(deployments)
		.where(eq(deployments.applicationId, applicationId))
		.returning();
};

const getDeploymentsByType = async (
	id: string,
	type:
		| "application"
		| "compose"
		| "server"
		| "schedule"
		| "previewDeployment"
		| "backup"
		| "volumeBackup",
) => {
	const deploymentList = await db.query.deployments.findMany({
		where: eq(deployments[`${type}Id`], id),
		orderBy: desc(deployments.createdAt),
		with: {
			rollback: { columns: { fullContext: false } },
		},
	});
	return deploymentList;
};

export const removeDeployments = async (
	application: Application & {
		deployments: Pick<Deployment, "buildServerId">[];
	},
) => {
	const { appName, applicationId, serverId, buildServerId } = application;
	// Deleting the application has already cascaded to its deployment rows, so the
	// build servers of past deployments come from the rows loaded before that.
	const logServerIds = new Set([
		serverId,
		...[
			buildServerId,
			...application.deployments.map((deployment) => deployment.buildServerId),
		].filter(Boolean),
	]);
	await Promise.all(
		Array.from(logServerIds, async (logServerId) => {
			const logsPath = path.join(paths(!!logServerId).LOGS_PATH, appName);
			try {
				if (logServerId) {
					await execAsyncRemote(logServerId, `rm -rf ${logsPath}`, undefined, {
						timeoutMs: LOG_CLEANUP_TIMEOUT_MS,
					});
				} else {
					await removeDirectoryIfExistsContent(logsPath);
				}
			} catch (error) {
				console.error(
					`Failed to remove the logs of ${appName} on ${logServerId ?? "the panel"}:`,
					error,
				);
			}
		}),
	);
	await removeDeploymentsByApplicationId(applicationId);
};

const removeLastTenDeployments = async (
	id: string,
	type:
		| "application"
		| "compose"
		| "server"
		| "schedule"
		| "previewDeployment"
		| "backup"
		| "volumeBackup",
	serverId?: string | null,
) => {
	const deploymentList = await getDeploymentsByType(id, type);
	const logPathsByServer = new Map<string | null, string[]>();
	for (const oldDeployment of deploymentList.slice(10)) {
		try {
			if (oldDeployment.rollbackId) {
				await removeRollbackById(oldDeployment.rollbackId);
			}
			await db
				.delete(deployments)
				.where(eq(deployments.deploymentId, oldDeployment.deploymentId));
			const logServerId = oldDeployment.buildServerId || serverId || null;
			logPathsByServer.set(logServerId, [
				...(logPathsByServer.get(logServerId) ?? []),
				oldDeployment.logPath,
			]);
		} catch (err) {
			console.error(
				`Failed to remove deployment ${oldDeployment.deploymentId} during cleanup:`,
				err,
			);
		}
	}

	// Unlike removeDeployment, the rows are gone even if a server is out of reach:
	// keeping them would make every later deployment wait for that server again.
	await Promise.all(
		Array.from(logPathsByServer, async ([logServerId, logPaths]) => {
			try {
				await removeLogFiles(logServerId, logPaths);
			} catch (err) {
				console.error(
					`Failed to remove old deployment logs on ${logServerId ?? "the panel"}:`,
					err,
				);
			}
		}),
	);
};

export const removeDeploymentsByPreviewDeploymentId = async (
	previewDeployment: PreviewDeployment,
	serverId: string | null,
) => {
	const { appName } = previewDeployment;
	const { LOGS_PATH } = paths(!!serverId);
	const logsPath = path.join(LOGS_PATH, appName);
	if (serverId) {
		await execAsyncRemote(serverId, `rm -rf ${logsPath}`, undefined, {
			timeoutMs: LOG_CLEANUP_TIMEOUT_MS,
		});
	} else {
		await removeDirectoryIfExistsContent(logsPath);
	}

	await db
		.delete(deployments)
		.where(
			eq(
				deployments.previewDeploymentId,
				previewDeployment.previewDeploymentId,
			),
		)
		.returning();
};

export const removeDeploymentsByComposeId = async (compose: Compose) => {
	const { appName } = compose;
	const { LOGS_PATH } = paths(!!compose.serverId);
	const logsPath = path.join(LOGS_PATH, appName);
	if (compose.serverId) {
		await execAsyncRemote(compose.serverId, `rm -rf ${logsPath}`, undefined, {
			timeoutMs: LOG_CLEANUP_TIMEOUT_MS,
		});
	} else {
		await removeDirectoryIfExistsContent(logsPath);
	}

	await db
		.delete(deployments)
		.where(eq(deployments.composeId, compose.composeId))
		.returning();
};

export const findAllDeploymentsByApplicationId = async (
	applicationId: string,
) => {
	const deploymentsList = await db.query.deployments.findMany({
		where: eq(deployments.applicationId, applicationId),
		orderBy: desc(deployments.createdAt),
	});
	return deploymentsList;
};

export const findAllDeploymentsByComposeId = async (composeId: string) => {
	const deploymentsList = await db.query.deployments.findMany({
		where: eq(deployments.composeId, composeId),
		orderBy: desc(deployments.createdAt),
	});
	return deploymentsList;
};

const centralizedDeploymentsWith = {
	application: {
		columns: { applicationId: true, name: true, appName: true, icon: true },
		with: {
			environment: {
				columns: { environmentId: true, name: true },
				with: {
					project: {
						columns: { projectId: true, name: true },
					},
				},
			},
			server: {
				columns: { serverId: true, name: true, serverType: true },
			},
			buildServer: {
				columns: { serverId: true, name: true, serverType: true },
			},
		},
	},
	compose: {
		columns: { composeId: true, name: true, appName: true, icon: true },
		with: {
			environment: {
				columns: { environmentId: true, name: true },
				with: {
					project: {
						columns: { projectId: true, name: true },
					},
				},
			},
			server: {
				columns: { serverId: true, name: true, serverType: true },
			},
		},
	},
	server: {
		columns: { serverId: true, name: true, serverType: true },
	},
	buildServer: {
		columns: { serverId: true, name: true, serverType: true },
	},
} as const;

async function getApplicationIdsInOrg(
	orgId: string,
	accessedServices: string[] | null,
): Promise<string[]> {
	const rows = await db
		.select({ applicationId: applications.applicationId })
		.from(applications)
		.innerJoin(
			environments,
			eq(applications.environmentId, environments.environmentId),
		)
		.innerJoin(projects, eq(environments.projectId, projects.projectId))
		.where(
			accessedServices !== null
				? and(
						eq(projects.organizationId, orgId),
						inArray(applications.applicationId, accessedServices),
					)
				: eq(projects.organizationId, orgId),
		);
	return rows.map((r) => r.applicationId);
}

async function getComposeIdsInOrg(
	orgId: string,
	accessedServices: string[] | null,
): Promise<string[]> {
	const rows = await db
		.select({ composeId: compose.composeId })
		.from(compose)
		.innerJoin(
			environments,
			eq(compose.environmentId, environments.environmentId),
		)
		.innerJoin(projects, eq(environments.projectId, projects.projectId))
		.where(
			accessedServices !== null
				? and(
						eq(projects.organizationId, orgId),
						inArray(compose.composeId, accessedServices),
					)
				: eq(projects.organizationId, orgId),
		);
	return rows.map((r) => r.composeId);
}

/**
 * All deployments for applications and compose in the org.
 * Pass accessedServices for members (only those services), null for owner/admin.
 */
export const findAllDeploymentsCentralized = async (
	orgId: string,
	accessedServices: string[] | null,
) => {
	if (accessedServices !== null && accessedServices.length === 0) {
		return [];
	}

	const [appIds, compIds] = await Promise.all([
		getApplicationIdsInOrg(orgId, accessedServices),
		getComposeIdsInOrg(orgId, accessedServices),
	]);

	if (appIds.length === 0 && compIds.length === 0) {
		return [];
	}

	const conditions = [
		...(appIds.length > 0 ? [inArray(deployments.applicationId, appIds)] : []),
		...(compIds.length > 0 ? [inArray(deployments.composeId, compIds)] : []),
	];
	const whereClause =
		conditions.length === 0
			? sql`1 = 0`
			: conditions.length === 1
				? conditions[0]
				: or(...conditions);

	return db.query.deployments.findMany({
		where: whereClause,
		orderBy: desc(deployments.createdAt),
		with: centralizedDeploymentsWith,
	});
};

export const findLastDeploymentsByEnvironment = async (
	orgId: string,
	environmentId: string,
	accessedServices: string[] | null,
) => {
	const serviceId = sql<string>`coalesce(${deployments.applicationId}, ${deployments.composeId})`;
	return db
		.select({ serviceId, createdAt: max(deployments.createdAt) })
		.from(deployments)
		.leftJoin(
			applications,
			eq(deployments.applicationId, applications.applicationId),
		)
		.leftJoin(compose, eq(deployments.composeId, compose.composeId))
		.innerJoin(
			environments,
			sql`${environments.environmentId} = coalesce(${applications.environmentId}, ${compose.environmentId})`,
		)
		.innerJoin(projects, eq(environments.projectId, projects.projectId))
		.where(
			and(
				eq(environments.environmentId, environmentId),
				eq(projects.organizationId, orgId),
				accessedServices ? inArray(serviceId, accessedServices) : undefined,
			),
		)
		.groupBy(serviceId);
};

export const updateDeployment = async (
	deploymentId: string,
	deploymentData: Partial<Deployment>,
) => {
	const application = await db
		.update(deployments)
		.set({
			...deploymentData,
		})
		.where(eq(deployments.deploymentId, deploymentId))
		.returning();

	return application;
};

export const updateDeploymentStatus = async (
	deploymentId: string,
	deploymentStatus: Deployment["status"],
) => {
	const application = await db
		.update(deployments)
		.set({
			status: deploymentStatus,
			finishedAt:
				deploymentStatus === "done" || deploymentStatus === "error"
					? new Date().toISOString()
					: null,
		})
		.where(eq(deployments.deploymentId, deploymentId))
		.returning();

	if (deploymentStatus === "done" || deploymentStatus === "error") {
		trackDeploymentResult(deploymentId, deploymentStatus).catch((error) =>
			console.error("Failed to track deployment result", error),
		);
	}

	return application;
};

export const writeDeploymentErrorLog = async (
	deployment: Pick<Deployment, "deploymentId" | "logPath">,
	serverId: string | null | undefined,
	error: unknown,
) => {
	const message = error instanceof Error ? error.message : String(error);
	let command = "";
	if (!(error instanceof ExecError)) {
		command += `echo "${encodeBase64(message)}" | base64 -d >> "${deployment.logPath}";`;
	}

	command += `echo "\nError occurred ❌, check the logs for details." >> ${deployment.logPath};`;
	try {
		if (serverId) {
			await execAsyncRemote(serverId, command);
		} else {
			await execAsync(command);
		}
	} catch (logError) {
		console.error("Failed to write the deployment error log", logError);
		await updateDeployment(deployment.deploymentId, { errorMessage: message });
	}
};

export const appendDeploymentLog = async (
	deployment: Pick<Deployment, "logPath">,
	serverId: string | null | undefined,
	lines: string[],
) => {
	if (lines.length === 0) return;
	const command = `echo "${encodeBase64(`${lines.join("\n")}\n`)}" | base64 -d >> "${deployment.logPath}";`;
	if (serverId) {
		await execAsyncRemote(serverId, command);
	} else {
		await execAsync(command);
	}
};
export const createServerDeployment = async (
	deployment: Omit<
		z.infer<typeof apiCreateDeploymentServer>,
		"deploymentId" | "createdAt" | "status" | "logPath"
	>,
) => {
	try {
		const { LOGS_PATH } = paths();

		const server = await findServerById(deployment.serverId);
		await removeLastFiveDeployments(deployment.serverId);
		const formattedDateTime = format(new Date(), "yyyy-MM-dd:HH:mm:ss");
		const fileName = `${server.appName}-${formattedDateTime}.log`;
		const logFilePath = path.join(LOGS_PATH, server.appName, fileName);
		await fsPromises.mkdir(path.join(LOGS_PATH, server.appName), {
			recursive: true,
		});
		await fsPromises.writeFile(logFilePath, "Initializing Setup Server");
		const deploymentCreate = await db
			.insert(deployments)
			.values({
				serverId: server.serverId,
				title: deployment.title || "Deployment",
				description: deployment.description || "",
				status: "running",
				logPath: logFilePath,
			})
			.returning();
		if (deploymentCreate.length === 0 || !deploymentCreate[0]) {
			throw new TRPCError({
				code: "BAD_REQUEST",
				message: "Error creating the deployment",
			});
		}
		return deploymentCreate[0];
	} catch (error) {
		const message =
			error instanceof Error ? error.message : "Error creating the deployment";
		throw new TRPCError({
			code: "BAD_REQUEST",
			message,
		});
	}
};

export const removeLastFiveDeployments = async (serverId: string) => {
	const deploymentList = await db.query.deployments.findMany({
		where: eq(deployments.serverId, serverId),
		orderBy: desc(deployments.createdAt),
	});
	if (deploymentList.length >= 5) {
		const deploymentsToDelete = deploymentList.slice(4);
		for (const oldDeployment of deploymentsToDelete) {
			await removeDeployment(oldDeployment.deploymentId);
		}
	}
};

export const removeDeploymentsByServerId = async (server: Server) => {
	const { LOGS_PATH } = paths();
	const { appName } = server;
	const logsPath = path.join(LOGS_PATH, appName);
	await removeDirectoryIfExistsContent(logsPath);
	await db
		.delete(deployments)
		.where(eq(deployments.serverId, server.serverId))
		.returning();
};

export const findAllDeploymentsByServerId = async (serverId: string) => {
	const deploymentsList = await db.query.deployments.findMany({
		where: eq(deployments.serverId, serverId),
		orderBy: desc(deployments.createdAt),
	});
	return deploymentsList;
};

export const clearOldDeployments = async (
	appName: string,
	serverId: string | null,
) => {
	const { LOGS_PATH } = paths(!!serverId);
	const folder = path.join(LOGS_PATH, appName);
	const command = `
		rm -rf ${folder};
	`;
	if (serverId) {
		await execAsyncRemote(serverId, command);
	} else {
		await execAsync(command);
	}
};

const deploymentOwnerQuery = {
	columns: { applicationId: true, composeId: true },
	with: {
		server: { columns: { organizationId: true } },
		schedule: {
			columns: {
				organizationId: true,
				scheduleType: true,
				applicationId: true,
				composeId: true,
				postgresId: true,
				mysqlId: true,
				mariadbId: true,
				mongoId: true,
				redisId: true,
				libsqlId: true,
			},
			with: { server: { columns: { organizationId: true } } },
		},
		previewDeployment: { columns: { applicationId: true } },
		backup: {
			columns: {
				postgresId: true,
				mysqlId: true,
				mariadbId: true,
				mongoId: true,
				libsqlId: true,
				composeId: true,
			},
			with: { destination: { columns: { organizationId: true } } },
		},
		volumeBackup: {
			columns: {
				applicationId: true,
				postgresId: true,
				mysqlId: true,
				mariadbId: true,
				mongoId: true,
				redisId: true,
				libsqlId: true,
				composeId: true,
			},
		},
	},
} as const;

export const findDeploymentByLogPath = async (logPath: string) => {
	return db.query.deployments.findFirst({
		where: (fields, { eq }) => eq(fields.logPath, logPath),
		...deploymentOwnerQuery,
	});
};

export const findDeploymentOwnerById = async (deploymentId: string) => {
	return db.query.deployments.findFirst({
		where: (fields, { eq }) => eq(fields.deploymentId, deploymentId),
		...deploymentOwnerQuery,
	});
};

export type DeploymentOwner = NonNullable<
	Awaited<ReturnType<typeof findDeploymentOwnerById>>
>;
