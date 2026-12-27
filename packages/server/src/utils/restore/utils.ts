import { buildAgeStreamDecryptSnippet } from "../backups/age";
import {
	getComposeContainerCommand,
	getServiceContainerCommand,
} from "../backups/utils";
import {
	normalizeRestoreBackupFile,
	normalizeRestoreDatabaseName,
	normalizeRestoreServiceName,
	quoteRestoreShellArg,
	wrapBashPipefail,
} from "./safe-input";

const getDockerExecShellCommand = (command: string) => {
	return `docker exec -i $CONTAINER_ID sh -c ${quoteRestoreShellArg(command)}`;
};

const RESTORE_PASSWORD_ENV = "DOKPLOY_DB_PASSWORD";

// A failed restore streams its command text to the UI. There the password only
// appears as an env assignment, which redactSensitiveText reliably masks.
const getDockerExecShellCommandWithPassword = (
	command: string,
	databasePassword: string,
) => {
	return `docker exec -e ${RESTORE_PASSWORD_ENV}=${quoteRestoreShellArg(databasePassword)} -i $CONTAINER_ID sh -c ${quoteRestoreShellArg(command)}`;
};

// User-controlled values are passed to the container via `docker exec -e` and
// read as "$VAR" inside a single-quoted inner script, so they never enter the
// inner command text. See the matching note in backups/utils.ts.
export const getPostgresRestoreCommand = (
	database: string,
	databaseUser: string,
) => {
	const safeDatabase = normalizeRestoreDatabaseName(database);
	return getDockerExecShellCommand(
		`pg_restore -U ${quoteRestoreShellArg(databaseUser)} -d ${quoteRestoreShellArg(safeDatabase)} -O --clean --if-exists`,
	);
};

export const getMariadbRestoreCommand = (
	database: string,
	databaseUser: string,
	databasePassword: string,
) => {
	const safeDatabase = normalizeRestoreDatabaseName(database);
	return getDockerExecShellCommandWithPassword(
		`mariadb -u ${quoteRestoreShellArg(databaseUser)} -p"$${RESTORE_PASSWORD_ENV}" ${quoteRestoreShellArg(safeDatabase)}`,
		databasePassword,
	);
};

export const getMysqlRestoreCommand = (
	database: string,
	databasePassword: string,
) => {
	const safeDatabase = normalizeRestoreDatabaseName(database);
	return getDockerExecShellCommandWithPassword(
		`mysql -u root -p"$${RESTORE_PASSWORD_ENV}" ${quoteRestoreShellArg(safeDatabase)}`,
		databasePassword,
	);
};

export const getMongoRestoreCommand = (
	database: string,
	databaseUser: string,
	databasePassword: string,
) => {
	const safeDatabase = normalizeRestoreDatabaseName(database);
	// mongorestore reads `--password -x` as a flag with no value followed by an
	// option, and a password may start with `-`. Only the `=` form takes any value.
	return getDockerExecShellCommandWithPassword(
		`mongorestore --username=${quoteRestoreShellArg(databaseUser)} --password="$${RESTORE_PASSWORD_ENV}" --authenticationDatabase admin --db ${quoteRestoreShellArg(safeDatabase)} --archive --drop`,
		databasePassword,
	);
};

export const getComposeSearchCommand = (
	appName: string,
	type: "stack" | "docker-compose" | "database",
	serviceName?: string,
) => {
	if (type === "database") {
		return getServiceContainerCommand(appName || "");
	}
	return getComposeContainerCommand(
		appName || "",
		normalizeRestoreServiceName(serviceName) || "",
		type,
	);
};

interface DatabaseCredentials {
	database: string;
	databaseUser?: string;
	databasePassword?: string;
}

const generateRestoreCommand = (
	type: "postgres" | "mariadb" | "mysql" | "mongo",
	credentials: DatabaseCredentials,
) => {
	const { database, databaseUser, databasePassword } = credentials;
	const normalizedDatabase = normalizeRestoreDatabaseName(database);
	switch (type) {
		case "postgres":
			return getPostgresRestoreCommand(normalizedDatabase, databaseUser || "");
		case "mariadb":
			return getMariadbRestoreCommand(
				normalizedDatabase,
				databaseUser || "",
				databasePassword || "",
			);
		case "mysql":
			return getMysqlRestoreCommand(normalizedDatabase, databasePassword || "");
		case "mongo":
			return getMongoRestoreCommand(
				normalizedDatabase,
				databaseUser || "",
				databasePassword || "",
			);
	}
};

// Dumps taken with `--databases` carry `USE`/`CREATE DATABASE` statements that
// would redirect the restore away from the database selected in the dialog.
export const stripDatabaseSwitchCommand = `grep -viE '^[[:space:]]*(use|create[[:space:]]+database)[[:space:]]'`;

export const getMongoDecompressedFileName = (backupFile: string) => {
	const { fileName } = normalizeRestoreBackupFile(backupFile, [
		".bson.gz",
		".bson.gz.age",
	]);
	const plainFileName = fileName.replace(/\.age$/, "");
	return {
		plainFileName,
		decompressedFileName: plainFileName.replace(/\.gz$/, ""),
	};
};

const getMongoSpecificCommand = (
	rcloneCommand: string,
	restoreCommand: string,
	backupFile: string,
): string => {
	const { plainFileName, decompressedFileName } =
		getMongoDecompressedFileName(backupFile);
	const quotedPlainFileName = quoteRestoreShellArg(plainFileName);
	const quotedDecompressedName = quoteRestoreShellArg(decompressedFileName);

	return `
set -e
T=$(mktemp -d)
trap 'rm -rf -- "$T" || true' EXIT
${rcloneCommand} "$T/"${quotedPlainFileName} && \
gunzip -f "$T/"${quotedPlainFileName} && \
${restoreCommand} < "$T/"${quotedDecompressedName}
	`;
};

interface RestoreOptions {
	appName: string;
	type: "postgres" | "mariadb" | "mysql" | "mongo";
	restoreType: "stack" | "docker-compose" | "database";
	credentials: DatabaseCredentials;
	serviceName?: string;
	rcloneCommand: string;
	backupFile?: string;
	encrypted?: boolean;
}

export const getRestoreCommand = ({
	appName,
	type,
	restoreType,
	credentials,
	serviceName,
	rcloneCommand,
	backupFile,
	encrypted = false,
}: RestoreOptions) => {
	const containerSearch = getComposeSearchCommand(
		appName,
		restoreType,
		serviceName,
	);
	const restoreCommand = generateRestoreCommand(type, credentials);

	if (encrypted) {
		if (type === "mongo") {
			const { plainFileName, decompressedFileName } =
				getMongoDecompressedFileName(backupFile || "");
			const quotedPlainFileName = quoteRestoreShellArg(plainFileName);
			const quotedDecompressedName = quoteRestoreShellArg(decompressedFileName);
			// Decrypt and decompress before resolving container and restoring, so a
			// bad key or truncated archive never touches the database.
			return wrapBashPipefail(`
set -e
T=$(mktemp -d)
trap 'rm -rf -- "$T" || true' EXIT
${buildAgeStreamDecryptSnippet({
	rcloneCatCommand: rcloneCommand,
	workDirVar: "T",
	outputPathExpr: `"$T/"${quotedPlainFileName}`,
})}
gunzip -f "$T/"${quotedPlainFileName}
CONTAINER_ID=$(${containerSearch} </dev/null)
if [ -z "$CONTAINER_ID" ]; then
	echo "No running container found" >&2
	exit 1
fi
${restoreCommand} < "$T/"${quotedDecompressedName}
			`);
		}

		const pipeToRestore =
			type === "mysql" || type === "mariadb"
				? `gunzip -c "$T/plain.sql.gz" | ${stripDatabaseSwitchCommand} | ${restoreCommand}`
				: `gunzip -c "$T/plain.sql.gz" | ${restoreCommand}`;

		return wrapBashPipefail(`
set -e
T=$(mktemp -d)
trap 'rm -rf -- "$T" || true' EXIT
${buildAgeStreamDecryptSnippet({
	rcloneCatCommand: rcloneCommand,
	workDirVar: "T",
	outputPathExpr: '"$T/plain.sql.gz"',
})}
gzip -t "$T/plain.sql.gz"
CONTAINER_ID=$(${containerSearch} </dev/null)
if [ -z "$CONTAINER_ID" ]; then
	echo "No running container found" >&2
	exit 1
fi
${pipeToRestore}
		`);
	}

	let cmd = `CONTAINER_ID=$(${containerSearch})`;

	if (type === "mysql" || type === "mariadb") {
		cmd = `bash -c ${quoteRestoreShellArg(`set -o pipefail; ${cmd} && ${rcloneCommand} | ${stripDatabaseSwitchCommand} | ${restoreCommand}`)}`;
	} else if (type !== "mongo") {
		cmd += ` && ${rcloneCommand} | ${restoreCommand}`;
	} else {
		cmd += ` && ${getMongoSpecificCommand(rcloneCommand, restoreCommand, backupFile || "")}`;
	}

	return wrapBashPipefail(cmd);
};
