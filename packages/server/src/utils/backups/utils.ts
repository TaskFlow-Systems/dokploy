import { createCipheriv, randomBytes } from "node:crypto";
import { appendFile } from "node:fs/promises";
import { IS_CLOUD } from "@dokploy/server/constants";
import { assertRcloneAdditionalFlagsAllowed } from "@dokploy/server/db/validations/destination";
import { assertDecrypted, isEncrypted } from "@dokploy/server/lib/encryption";
import { logger } from "@dokploy/server/lib/logger";
import {
	type BackupSchedule,
	findBackupById,
	findBackupsByDbId,
} from "@dokploy/server/services/backup";
import type { Destination } from "@dokploy/server/services/destination";
import { getWebServerSettings } from "@dokploy/server/services/web-server-settings";
import { guardScheduledRun } from "@dokploy/server/utils/crons/guard";
import {
	assertDestinationEndpointAllowed,
	normalizeDestinationEndpointUrl,
} from "@dokploy/server/utils/destination/endpoint";
import { ExecError } from "@dokploy/server/utils/process/ExecError";
import {
	execAsync,
	execAsyncRemote,
} from "@dokploy/server/utils/process/execAsync";
import {
	normalizeRestoreDatabaseName,
	normalizeRestoreServiceName,
	quoteRestoreShellArg,
	wrapBashPipefail,
} from "@dokploy/server/utils/restore/safe-input";
import { signScheduledQueueJob } from "@dokploy/server/utils/schedules/signed-job";
import { redactSensitiveText } from "@dokploy/server/utils/security/redaction";
import {
	quoteShellArgs,
	quoteShellArgument,
} from "@dokploy/server/utils/shell";
import { TRPCError } from "@trpc/server";
import { scheduledJobs, scheduleJob } from "node-schedule";
import { quote } from "shell-quote";
import { keepLatestNBackups } from ".";
import {
	buildAgeStreamUpload,
	buildAgeVersionPreflight,
	ensureAge,
	isAgeMissingError,
	parseAgeRecipients,
} from "./age";
import { runComposeBackup } from "./compose";
import { isBackupScheduleTargetBound } from "./invariant";
import { postSignedJob } from "./jobs-service";
import { runLibsqlBackup } from "./libsql";
import { runMariadbBackup } from "./mariadb";
import { runMongoBackup } from "./mongo";
import { runMySqlBackup } from "./mysql";
import { runPostgresBackup } from "./postgres";
import { runWebServerBackup } from "./web-server";

export const scheduleBackup = (backup: BackupSchedule) => {
	if (!isBackupScheduleTargetBound(backup)) {
		logger.warn(
			{
				backupId: backup.backupId,
				backupType: backup.backupType,
				databaseType: backup.databaseType,
			},
			"Skipping backup schedule with mismatched service binding",
		);
		return;
	}

	const { schedule, backupId } = backup;
	const run = async () => {
		let freshBackup: BackupSchedule;
		try {
			freshBackup = await findBackupById(backupId);
		} catch (error) {
			if (error instanceof TRPCError && error.code === "NOT_FOUND") {
				// Deleting a service can cascade the backup row without cancelling this job.
				removeScheduleBackup(backupId);
				return;
			}
			throw error;
		}

		if (!freshBackup.enabled) {
			return;
		}

		if (!isBackupScheduleTargetBound(freshBackup)) {
			logger.warn(
				{
					backupId: freshBackup.backupId,
					backupType: freshBackup.backupType,
					databaseType: freshBackup.databaseType,
				},
				"Skipping backup schedule with mismatched service binding",
			);
			return;
		}

		const {
			backupType,
			databaseType,
			postgres,
			mysql,
			mongo,
			mariadb,
			libsql,
			compose,
		} = freshBackup;

		if (backupType === "database") {
			if (databaseType === "postgres" && postgres) {
				await runPostgresBackup(postgres, freshBackup);
				await keepLatestNBackups(freshBackup, postgres.serverId);
			} else if (databaseType === "mysql" && mysql) {
				await runMySqlBackup(mysql, freshBackup);
				await keepLatestNBackups(freshBackup, mysql.serverId);
			} else if (databaseType === "mongo" && mongo) {
				await runMongoBackup(mongo, freshBackup);
				await keepLatestNBackups(freshBackup, mongo.serverId);
			} else if (databaseType === "mariadb" && mariadb) {
				await runMariadbBackup(mariadb, freshBackup);
				await keepLatestNBackups(freshBackup, mariadb.serverId);
			} else if (databaseType === "libsql" && libsql) {
				await runLibsqlBackup(libsql, freshBackup);
				await keepLatestNBackups(freshBackup, libsql.serverId);
			} else if (databaseType === "web-server") {
				await runWebServerBackup(freshBackup);
				await keepLatestNBackups(freshBackup);
			}
		} else if (backupType === "compose" && compose) {
			await runComposeBackup(compose, freshBackup);
			await keepLatestNBackups(freshBackup, compose.serverId);
		}
	};
	scheduleJob(backupId, schedule, guardScheduledRun(backupId, run));
};

export const removeScheduleBackup = (backupId: string) => {
	const currentJob = scheduledJobs[backupId];
	currentJob?.cancel();
};

export const startBackupSchedules = async (
	databaseId: string,
	type: "postgres" | "mysql" | "mariadb" | "mongo",
	onData?: (data: string) => void,
) => {
	try {
		const backups = await findBackupsByDbId(databaseId, type);
		const results = await Promise.allSettled(
			backups
				.filter(({ enabled }) => enabled)
				.map(async (backup) => {
					if (IS_CLOUD) {
						const signedJob = await signScheduledQueueJob(
							{
								type: "backup",
								cronSchedule: backup.schedule,
								backupId: backup.backupId,
							},
							{ operation: "create" },
						);
						await postSignedJob("/create-backup", signedJob);
					} else if (!scheduledJobs[backup.backupId]) {
						// node-schedule overwrites scheduledJobs[name] without cancelling the prior job.
						scheduleBackup(backup);
					}
				}),
		);
		const failed = results.find((result) => result.status === "rejected");
		if (failed) throw failed.reason;
	} catch (error) {
		console.error(
			"Could not start the backup schedules",
			redactSensitiveText(
				error instanceof Error ? error.message : String(error),
			),
		);
		onData?.("Could not start the backup schedules");
	}
};

export const getBackupTimestamp = () =>
	new Date().toISOString().replace(/[:.]/g, "-");

export const getBackupFileName = (
	customName: string | null | undefined,
	extension: string,
	fixedPrefix?: string,
) =>
	`${[fixedPrefix, customName, getBackupTimestamp()].filter(Boolean).join("-")}.${extension}`;

export const getBackupShortId = (appName?: string | null) =>
	appName ? appName.slice(appName.lastIndexOf("-") + 1) : "";

// files start with the backup's appName or end with its short id; older ones only with the timestamp or custom name
export const getBackupFilesInclude = (backup: BackupSchedule) => {
	if (backup.databaseType === "web-server")
		return "{*.zip,*.zip.bin,*.zip.age}";
	const date = "[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9][T_]*Z";
	const legacy = backup.customName
		? `${date},${backup.customName}-${date}`
		: date;
	const shortId = getBackupShortId(backup.appName);
	const ownPatterns = [
		...(backup.appName ? [`${backup.appName}-*`] : []),
		...(shortId ? [`*-${shortId}`] : []),
		legacy,
	];
	return `{${ownPatterns.join(",")}}.{sql.gz,bson.gz,sql.gz.bin,bson.gz.bin,sql.gz.age,bson.gz.age}`;
};

export const normalizeS3Path = (prefix: string) => {
	// Trim whitespace and remove leading/trailing slashes
	const normalizedPrefix = prefix.trim().replace(/^\/+|\/+$/g, "");
	// Return empty string if prefix is empty, otherwise append trailing slash
	return normalizedPrefix ? `${normalizedPrefix}/` : "";
};

export const shouldRunBackupRetention = (keepLatestCount?: number | null) =>
	Number.isInteger(keepLatestCount) && (keepLatestCount ?? 0) > 0;

export type RcloneS3Destination = Pick<
	Destination,
	| "accessKey"
	| "secretAccessKey"
	| "region"
	| "endpoint"
	| "provider"
	| "additionalFlags"
	| "bucket"
> & { organizationId?: string | null };

export interface S3CredentialsOptions {
	serverId?: string | null;
	hostEnvAuthOrganizationId?: string | null;
}

export const getS3CredentialsOptions = async (
	serverId?: string | null,
	destination?: Pick<RcloneS3Destination, "accessKey" | "secretAccessKey">,
): Promise<S3CredentialsOptions> => {
	if (
		IS_CLOUD ||
		serverId?.trim() ||
		(destination?.accessKey?.trim() && destination?.secretAccessKey?.trim())
	) {
		return { serverId };
	}
	const settings = await getWebServerSettings();
	return {
		serverId,
		hostEnvAuthOrganizationId: settings?.s3EnvAuthOrganizationId ?? null,
	};
};

const RCLONE_S3_REMOTE_NAME = "dokploys3";

export const getS3CredentialArgs = (
	destination: RcloneS3Destination,
	options?: S3CredentialsOptions,
) => {
	const accessKey = assertDecrypted(
		destination.accessKey,
		"Destination Access Key ID",
	);
	const secretAccessKey = assertDecrypted(
		destination.secretAccessKey,
		"Destination Secret Access Key",
	);
	const { region, endpoint, provider } = destination;
	const hasAccessKey = Boolean(accessKey?.trim());
	const hasSecretAccessKey = Boolean(secretAccessKey?.trim());
	if (hasAccessKey !== hasSecretAccessKey) {
		throw new Error(
			"Both Access Key ID and Secret Access Key must be provided together, or both left empty to use IAM role / environment credentials",
		);
	}
	if (!hasAccessKey && !hasSecretAccessKey && IS_CLOUD) {
		throw new Error(
			"IAM role / environment authentication is not supported on Dokploy Cloud",
		);
	}
	const trimmedEndpoint = endpoint?.trim() ?? "";
	const normalizedEndpoint =
		trimmedEndpoint || IS_CLOUD
			? normalizeDestinationEndpointUrl(trimmedEndpoint, {
					fieldName: "S3 endpoint",
				})
			: "";
	const rcloneArgs: string[] = [];
	if (provider) {
		rcloneArgs.push("--s3-provider", provider);
	}
	if (hasAccessKey && hasSecretAccessKey) {
		rcloneArgs.push(
			"--s3-access-key-id",
			accessKey,
			"--s3-secret-access-key",
			secretAccessKey,
		);
	} else {
		if (IS_CLOUD) {
			throw new Error(
				"IAM role / environment authentication is not supported on Dokploy Cloud",
			);
		}
		const allowedOnHost =
			!!destination.organizationId &&
			destination.organizationId === options?.hostEnvAuthOrganizationId;
		if (!options?.serverId?.trim() && !allowedOnHost) {
			throw new Error(
				"IAM role / environment authentication on the Dokploy server must be enabled by the instance owner in S3 Destinations settings",
			);
		}
		rcloneArgs.push("--s3-env-auth=true");
	}
	if (region) {
		rcloneArgs.push("--s3-region", region);
	}
	if (normalizedEndpoint) {
		rcloneArgs.push("--s3-endpoint", normalizedEndpoint);
	}
	rcloneArgs.push("--s3-no-check-bucket", "--s3-force-path-style");

	if (destination.additionalFlags?.length) {
		assertRcloneAdditionalFlagsAllowed(destination.additionalFlags);
		rcloneArgs.push(...destination.additionalFlags);
	}

	return rcloneArgs;
};

export const getS3Credentials = (
	destination: RcloneS3Destination,
	options?: S3CredentialsOptions,
) => {
	const args = getS3CredentialArgs(destination, options);
	const flags: string[] = [];
	for (let i = 0; i < args.length; i++) {
		const arg = args[i]!;
		if (
			(arg === "--s3-provider" ||
				arg === "--s3-access-key-id" ||
				arg === "--s3-secret-access-key" ||
				arg === "--s3-region" ||
				arg === "--s3-endpoint") &&
			i + 1 < args.length
		) {
			flags.push(`${arg}=${quoteShellArgument(args[i + 1]!)}`);
			i++;
		} else if (
			arg === "--s3-env-auth=true" ||
			arg === "--s3-no-check-bucket" ||
			arg === "--s3-force-path-style"
		) {
			flags.push(arg);
		} else {
			flags.push(quoteShellArgument(arg));
		}
	}
	return flags;
};

export const getRcloneS3Destination = (
	destination: Pick<RcloneS3Destination, "bucket">,
	path?: string,
) => `${RCLONE_S3_REMOTE_NAME}:${destination.bucket}${path ? `/${path}` : ""}`;

export const buildRcloneCommand = (args: readonly string[]) =>
	quoteShellArgs(["rclone", ...args]);

const getRcloneS3EnvironmentAssignments = (
	destination: RcloneS3Destination,
	options?: S3CredentialsOptions,
) => {
	const accessKey = assertDecrypted(
		destination.accessKey,
		"Destination Access Key ID",
	);
	const secretAccessKey = assertDecrypted(
		destination.secretAccessKey,
		"Destination Secret Access Key",
	);
	const { region, endpoint, provider } = destination;
	const hasAccessKey = Boolean(accessKey?.trim());
	const hasSecretAccessKey = Boolean(secretAccessKey?.trim());
	if (hasAccessKey !== hasSecretAccessKey) {
		throw new Error(
			"Both Access Key ID and Secret Access Key must be provided together, or both left empty to use IAM role / environment credentials",
		);
	}
	if (!hasAccessKey && !hasSecretAccessKey && IS_CLOUD) {
		throw new Error(
			"IAM role / environment authentication is not supported on Dokploy Cloud",
		);
	}
	const trimmedEndpoint = endpoint?.trim() ?? "";
	const normalizedEndpoint =
		trimmedEndpoint || IS_CLOUD
			? normalizeDestinationEndpointUrl(trimmedEndpoint, {
					fieldName: "S3 endpoint",
				})
			: "";
	const configPrefix = `RCLONE_CONFIG_${RCLONE_S3_REMOTE_NAME.toUpperCase()}`;
	const assignments: Array<[string, string]> = [[`${configPrefix}_TYPE`, "s3"]];

	if (hasAccessKey && hasSecretAccessKey) {
		assignments.push(
			[`${configPrefix}_ACCESS_KEY_ID`, accessKey],
			[`${configPrefix}_SECRET_ACCESS_KEY`, secretAccessKey],
		);
	} else {
		if (IS_CLOUD) {
			throw new Error(
				"IAM role / environment authentication is not supported on Dokploy Cloud",
			);
		}
		const allowedOnHost =
			!!destination.organizationId &&
			destination.organizationId === options?.hostEnvAuthOrganizationId;
		if (!options?.serverId?.trim() && !allowedOnHost) {
			throw new Error(
				"IAM role / environment authentication on the Dokploy server must be enabled by the instance owner in S3 Destinations settings",
			);
		}
		assignments.push([`${configPrefix}_ENV_AUTH`, "true"]);
	}

	if (region) {
		assignments.push([`${configPrefix}_REGION`, region]);
	}
	if (normalizedEndpoint) {
		assignments.push([`${configPrefix}_ENDPOINT`, normalizedEndpoint]);
	}
	assignments.push(
		[`${configPrefix}_NO_CHECK_BUCKET`, "true"],
		[`${configPrefix}_FORCE_PATH_STYLE`, "true"],
	);

	if (provider) {
		assignments.push([`${configPrefix}_PROVIDER`, provider]);
	}

	return assignments.map(
		([key, value]) => `${key}=${quoteShellArgument(value)}`,
	);
};

export const getS3RuntimeArgs = (destination: RcloneS3Destination) => {
	assertRcloneAdditionalFlagsAllowed(destination.additionalFlags);
	return destination.additionalFlags ?? [];
};

export const buildRcloneS3Command = (
	command: string,
	destination: RcloneS3Destination,
	args: readonly string[],
	options?: S3CredentialsOptions,
) =>
	[
		...getRcloneS3EnvironmentAssignments(destination, options),
		buildRcloneCommand([command, ...getS3RuntimeArgs(destination), ...args]),
	].join(" ");

export const buildRcloneS3DeleteXargsCommand = (
	destination: RcloneS3Destination,
	pathPrefix: string,
	options?: S3CredentialsOptions,
) =>
	[
		...getRcloneS3EnvironmentAssignments(destination, options),
		`${buildRcloneCommand(["delete", ...getS3RuntimeArgs(destination)])} ${quoteShellArgument(pathPrefix)}"$1"`,
	].join(" ");

export const assertRcloneS3DestinationAllowed = async (
	destination: RcloneS3Destination,
) => {
	assertRcloneAdditionalFlagsAllowed(destination.additionalFlags);
	const hasAccessKey = Boolean(destination.accessKey?.trim());
	const hasSecretAccessKey = Boolean(destination.secretAccessKey?.trim());
	if (!hasAccessKey && !hasSecretAccessKey && IS_CLOUD) {
		throw new Error(
			"IAM role / environment authentication is not supported on Dokploy Cloud",
		);
	}
	const trimmedEndpoint = destination.endpoint?.trim() ?? "";
	if (!trimmedEndpoint && !IS_CLOUD) {
		return {
			...destination,
			endpoint: "",
		};
	}
	const endpoint = await assertDestinationEndpointAllowed(trimmedEndpoint, {
		fieldName: "S3 endpoint",
	});

	return {
		...destination,
		endpoint,
	};
};

const RCLONE_OBSCURE_KEY = Buffer.from(
	"9c935b48730a554d6bfd7c63c886a92bd390198eb8128afbf4de162b8b95f638",
	"hex",
);

export const getRcloneFlags = (
	destination: Destination,
	remote: string,
	options?: S3CredentialsOptions,
) => {
	if (!remote.startsWith(":crypt:"))
		return getS3Credentials(destination, options);
	if (!destination.encryptionKey) {
		throw new Error("The destination has no encryption key");
	}
	if (isEncrypted(destination.encryptionKey)) {
		throw new Error("The destination encryption key could not be decrypted");
	}
	const iv = randomBytes(16);
	const cipher = createCipheriv("aes-256-ctr", RCLONE_OBSCURE_KEY, iv);
	const password = Buffer.concat([
		iv,
		cipher.update(destination.encryptionKey),
		cipher.final(),
	]).toString("base64url");
	return [
		...getS3Credentials(destination, options),
		`--crypt-remote=${quote([`:s3:${destination.bucket}`])}`,
		`--crypt-password=${quote([password])}`,
		"--crypt-filename-encryption=off",
	];
};

export const getUploadRemote = (
	destination: Destination,
	objectPath: string,
) =>
	destination.encryptionEnabled
		? `:crypt:${objectPath}`
		: `:s3:${destination.bucket}/${objectPath}`;

export const getDownloadRemote = (
	destination: Destination,
	objectPath: string,
) => {
	if (!objectPath.endsWith(".bin")) {
		return `:s3:${destination.bucket}/${objectPath}`;
	}
	if (!destination.encryptionKey) {
		throw new Error(
			"This backup is encrypted and the destination has no encryption key",
		);
	}
	return `:crypt:${objectPath.replace(/\.bin$/, "")}`;
};

// User-controlled values (database name, user, password) are passed to the
// container as environment variables via `docker exec -e VAR=<escaped>` and
// referenced as "$VAR" inside the inner shell, so they never appear in the
// inner command text. The -e value is escaped for the outer shell with
// shell-quote; the inner script is single-quoted and reads the env vars.
export const getPostgresBackupCommand = (
	database: string,
	databaseUser: string,
) => {
	const safeDatabase = normalizeRestoreDatabaseName(database);
	const innerCommand = `set -o pipefail; pg_dump -Fc --no-acl --no-owner -h localhost -U ${quoteRestoreShellArg(databaseUser)} --no-password ${quoteRestoreShellArg(safeDatabase)} | gzip`;
	return `docker exec -i "$CONTAINER_ID" bash -c ${quoteRestoreShellArg(innerCommand)}`;
};

export const getMariadbBackupCommand = (
	database: string,
	databaseUser: string,
	databasePassword: string,
) => {
	const safeDatabase = normalizeRestoreDatabaseName(database);
	const innerCommand = `set -o pipefail; mariadb-dump --user=${quoteRestoreShellArg(databaseUser)} --password=${quoteRestoreShellArg(databasePassword)} --single-transaction --quick --databases ${quoteRestoreShellArg(safeDatabase)} | gzip`;
	return `docker exec -i "$CONTAINER_ID" bash -c ${quoteRestoreShellArg(innerCommand)}`;
};

export const getMysqlBackupCommand = (
	database: string,
	databasePassword: string,
) => {
	// The name passed normalizeRestoreDatabaseName, so it holds no quote that
	// would break --routines/--events.
	const safeDatabase = normalizeRestoreDatabaseName(database);
	const innerCommand = `set -o pipefail; mysqldump --default-character-set=utf8mb4 -u root --password=${quoteRestoreShellArg(databasePassword)} --single-transaction --no-tablespaces --quick --routines --events ${quoteRestoreShellArg(safeDatabase)} | gzip`;
	return `docker exec -i "$CONTAINER_ID" bash -c ${quoteRestoreShellArg(innerCommand)}`;
};

export const getMongoBackupCommand = (
	database: string,
	databaseUser: string,
	databasePassword: string,
) => {
	const safeDatabase = normalizeRestoreDatabaseName(database);
	// mongodump reads `-p -x` as a flag with no value followed by an option, and a
	// password may start with `-`. Only the `=` form takes any value.
	// `mongodump -d <name>` exits 0 and writes an empty archive for a database that
	// does not exist, so the name is checked against the server's list first. The
	// name travels in the environment, like the password. Images without `mongosh`
	// (before MongoDB 5) skip the check; any other mongosh failure stops the backup.
	const connection = `--username=${quoteRestoreShellArg(databaseUser)} --password="$DOKPLOY_DB_PASSWORD" --authenticationDatabase admin`;
	const existsCheck = `if command -v mongosh >/dev/null 2>&1; then mongosh --quiet ${connection} --eval 'process.exit(db.getMongo().getDBNames().includes(process.env.DOKPLOY_DB_NAME) ? 0 : 3)' >/dev/null || { code=$?; if [ "$code" -eq 3 ]; then echo "Database $DOKPLOY_DB_NAME does not exist" >&2; fi; exit "$code"; }; fi`;
	// mongodump reads `-p -x` as a flag with no value followed by an option, and a
	// password may start with `-`. Only the `=` form takes any value.
	const innerCommand = `set -o pipefail; ${existsCheck}; mongodump -d ${quoteRestoreShellArg(safeDatabase)} ${connection} --archive --gzip`;
	return `docker exec -e DOKPLOY_DB_NAME=${quoteRestoreShellArg(safeDatabase)} -e DOKPLOY_DB_PASSWORD=${quoteRestoreShellArg(databasePassword)} -i "$CONTAINER_ID" bash -c ${quoteRestoreShellArg(innerCommand)}`;
};

export const getLibsqlBackupCommand = (database: string) => {
	const safeDatabase = normalizeRestoreDatabaseName(database);
	// One process, no pipe: this runs under `sh`, which has no pipefail, and a
	// `tar | gzip` pipe would report gzip's success after tar failed to read the
	// name, uploading an empty archive as a good backup.
	const innerCommand = `tar czf - -C /var/lib/sqld ${quoteRestoreShellArg(safeDatabase)}`;
	return `docker exec -i "$CONTAINER_ID" sh -c ${quoteRestoreShellArg(innerCommand)}`;
};

export const getServiceContainerCommand = (appName: string) => {
	const safeAppName = normalizeRestoreServiceName(appName);
	if (!safeAppName) {
		throw new Error("Invalid service name");
	}
	return `${quoteShellArgs([
		"docker",
		"ps",
		"-q",
		"--filter",
		"status=running",
		"--filter",
		`label=com.docker.swarm.service.name=${safeAppName}`,
	])} | head -n 1`;
};

// The panel reaches the engine of one node, so a database whose task runs on
// another node of the cluster has no container there. Saying which node it is
// tells that apart from a database that is not running.
export const getMissingServiceContainerCommand = (appName: string) => {
	const safeAppName = normalizeRestoreServiceName(appName);
	if (!safeAppName) {
		throw new Error("Invalid service name");
	}
	const nodes = quoteShellArgs([
		"docker",
		"service",
		"ps",
		"--filter",
		"desired-state=running",
		"--format",
		"{{.Node}}",
		safeAppName,
	]);
	const elsewhere = quoteShellArgs([`${safeAppName} runs on node`]);
	const reach = quoteShellArgs([
		", and the panel reaches only the containers of the node it connects to",
	]);
	const missing = quoteShellArgs([
		`No running container found for ${safeAppName}`,
	]);
	return `NODE=$(${nodes} 2>/dev/null | head -n 1); if [ -n "$NODE" ]; then echo ${elsewhere} "$NODE"${reach} >&2; else echo ${missing} >&2; fi`;
};

export const getComposeContainerCommand = (
	appName: string,
	serviceName: string,
	composeType: "stack" | "docker-compose" | undefined,
) => {
	const safeAppName = normalizeRestoreServiceName(appName);
	const safeServiceName = normalizeRestoreServiceName(serviceName);
	if (!safeAppName || !safeServiceName) {
		throw new Error("Invalid service name");
	}
	if (composeType === "stack") {
		return `${quoteShellArgs([
			"docker",
			"ps",
			"-q",
			"--filter",
			"status=running",
			"--filter",
			`label=com.docker.stack.namespace=${safeAppName}`,
			"--filter",
			`label=com.docker.swarm.service.name=${safeAppName}_${safeServiceName}`,
		])} | head -n 1`;
	}
	return `${quoteShellArgs([
		"docker",
		"ps",
		"-q",
		"--filter",
		"status=running",
		"--filter",
		`label=com.docker.compose.project=${safeAppName}`,
		"--filter",
		`label=com.docker.compose.service=${safeServiceName}`,
	])} | head -n 1`;
};

const getContainerSearchCommand = (backup: BackupSchedule) => {
	const {
		backupType,
		postgres,
		mysql,
		mariadb,
		mongo,
		libsql,
		compose,
		serviceName,
	} = backup;

	if (backupType === "database") {
		const appName =
			postgres?.appName ||
			mysql?.appName ||
			mariadb?.appName ||
			mongo?.appName ||
			libsql?.appName;
		return getServiceContainerCommand(appName || "");
	}
	if (backupType === "compose") {
		const { appName, composeType } = compose || {};
		return getComposeContainerCommand(
			appName || "",
			serviceName || "",
			composeType,
		);
	}
};

export const generateBackupCommand = (backup: BackupSchedule) => {
	const { backupType, databaseType } = backup;
	switch (databaseType) {
		case "postgres": {
			const postgres = backup.postgres;
			if (backupType === "database" && postgres) {
				return getPostgresBackupCommand(backup.database, postgres.databaseUser);
			}
			if (backupType === "compose" && backup.metadata?.postgres) {
				return getPostgresBackupCommand(
					backup.database,
					backup.metadata.postgres.databaseUser,
				);
			}
			break;
		}
		case "mysql": {
			const mysql = backup.mysql;
			if (backupType === "database" && mysql) {
				return getMysqlBackupCommand(
					backup.database,
					mysql.databaseRootPassword,
				);
			}
			if (backupType === "compose" && backup.metadata?.mysql) {
				return getMysqlBackupCommand(
					backup.database,
					backup.metadata?.mysql?.databaseRootPassword || "",
				);
			}
			break;
		}
		case "mariadb": {
			const mariadb = backup.mariadb;
			if (backupType === "database" && mariadb) {
				return getMariadbBackupCommand(
					backup.database,
					mariadb.databaseUser,
					mariadb.databasePassword,
				);
			}
			if (backupType === "compose" && backup.metadata?.mariadb) {
				return getMariadbBackupCommand(
					backup.database,
					backup.metadata.mariadb.databaseUser,
					backup.metadata.mariadb.databasePassword,
				);
			}
			break;
		}
		case "mongo": {
			const mongo = backup.mongo;
			if (backupType === "database" && mongo) {
				return getMongoBackupCommand(
					backup.database,
					mongo.databaseUser,
					mongo.databasePassword,
				);
			}
			if (backupType === "compose" && backup.metadata?.mongo) {
				return getMongoBackupCommand(
					backup.database,
					backup.metadata.mongo.databaseUser,
					backup.metadata.mongo.databasePassword,
				);
			}
			break;
		}
		case "libsql": {
			if (backupType === "database") {
				return getLibsqlBackupCommand(backup.database);
			}
			break;
		}
		default:
			throw new Error(`Database type not supported: ${databaseType}`);
	}

	return null;
};

export const buildBackupUploadCommands = (
	destination: RcloneS3Destination & { ageRecipients?: string | null },
	bucketDestination: string,
	options?: S3CredentialsOptions,
) =>
	buildAgeStreamUpload({
		recipients: parseAgeRecipients(destination.ageRecipients),
		bucketDestination,
		buildRcat: (objectPath) =>
			buildRcloneS3Command(
				"rcat",
				destination,
				[getRcloneS3Destination(destination, objectPath)],
				options,
			),
		buildDelete: (objectPath) =>
			buildRcloneS3Command(
				"deletefile",
				destination,
				[getRcloneS3Destination(destination, objectPath)],
				options,
			),
	});

export const getBackupCommand = (
	backup: BackupSchedule,
	rcloneCommand: string,
	rcloneDeleteCommand: string,
	logPath: string,
	options?: { encrypted?: boolean },
) => {
	if (!isBackupScheduleTargetBound(backup)) {
		throw new Error("Backup schedule target is not linked to its backup type.");
	}

	const containerSearch = getContainerSearchCommand(backup);
	const backupCommand = generateBackupCommand(backup);

	if (!containerSearch || !backupCommand) {
		throw new Error("Backup command could not be generated.");
	}

	logger.info(
		{
			containerSearch,
			backupCommand: redactSensitiveText(backupCommand),
			rcloneCommand: redactSensitiveText(rcloneCommand),
			logPath,
		},
		`Executing backup command: ${backup.databaseType} ${backup.backupType}`,
	);

	const agePreflight = options?.encrypted ? buildAgeVersionPreflight() : "";

	// The script uses bash features (set -o pipefail) and execAsyncRemote hands
	// it to the SSH user's login shell, which can be dash and rejects them.
	const script = `
	set -eo pipefail;
	${agePreflight}
	echo "[$(date)] Starting backup process..." >> ${logPath};
	echo "[$(date)] Executing backup command..." >> ${logPath};
	CONTAINER_ID=$(${containerSearch});

	if [ -z "$CONTAINER_ID" ]; then
		echo "[$(date)] ❌ Error: Container not found" >> ${logPath};
		exit 1;
	fi;

	echo "[$(date)] Container Up: $CONTAINER_ID" >> ${logPath};
	echo "[$(date)] Starting backup and upload to S3..." >> ${logPath};

	UPLOAD_OUTPUT=$({ ${backupCommand} | ${rcloneCommand}; } 2>&1 >/dev/null) || {
		echo "[$(date)] ❌ Error: Backup failed" >> ${logPath};
		${rcloneDeleteCommand} >/dev/null 2>&1 || true;
		printf '%s\\n' "$UPLOAD_OUTPUT" >&2;
		exit 1;
	};

	echo "[$(date)] ✅ Backup uploaded to S3 successfully" >> ${logPath};
	echo "Backup done ✅" >> ${logPath};
	`;

	return wrapBashPipefail(script);
};

export const appendBackupErrorOutput = async (
	error: unknown,
	logPath: string,
	serverId?: string | null,
) => {
	const output =
		error instanceof ExecError ? redactSensitiveText(error.stderr)?.trim() : "";
	if (!output) {
		return;
	}

	const logLine = `Error: ${output}`;
	try {
		if (serverId) {
			await execAsyncRemote(
				serverId,
				`printf '%s\\n' ${quoteShellArgument(logLine)} >> ${quoteShellArgument(logPath)}`,
			);
		} else {
			await appendFile(logPath, `${logLine}\n`);
		}
	} catch (appendError) {
		logger.error(
			{ logPath, error: redactSensitiveText(String(appendError)) },
			"Failed to append backup error output to the deployment log",
		);
	}
};

// The backup script never writes command output to the log itself: it prints
// it to stderr, and it is masked here before it reaches the deployment log.
export const runBackupCommand = async (
	command: string,
	logPath: string,
	serverId?: string | null,
	options?: { encrypted?: boolean },
) => {
	const executeOnce = async () => {
		if (serverId) {
			const remoteCommand = command.startsWith(
				"bash -c \"$(cat <<'DOKPLOY_SCRIPT_END'\n",
			)
				? command
				: wrapBashPipefail(command);
			await execAsyncRemote(serverId, remoteCommand);
		} else {
			await execAsync(command, {
				shell: "/bin/bash",
			});
		}
	};

	try {
		try {
			await executeOnce();
		} catch (error) {
			if (serverId && options?.encrypted && isAgeMissingError(error)) {
				await ensureAge(serverId);
				await executeOnce();
			} else {
				throw error;
			}
		}
	} catch (error) {
		await appendBackupErrorOutput(error, logPath, serverId);
		throw error;
	}
};
const getServiceAppName = (backup: BackupSchedule) => {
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

export const getBackupFolder = (backup: BackupSchedule) =>
	`${getServiceAppName(backup)}/${normalizeS3Path(backup.prefix)}`;
