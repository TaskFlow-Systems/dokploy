import { randomUUID } from "node:crypto";
import path from "node:path";
import { paths } from "@dokploy/server/constants";
import { findComposeById } from "@dokploy/server/services/compose";
import { findDestinationById } from "@dokploy/server/services/destination";
import type { findVolumeBackupById } from "@dokploy/server/services/volume-backups";
import {
	AGE_FILE_EXTENSION,
	buildAgeVersionPreflight,
	buildAgeVolumeEncryptCommand,
	parseAgeRecipients,
} from "../backups/age";
import {
	assertRcloneS3DestinationAllowed,
	buildRcloneS3Command,
	getBackupTimestamp,
	getRcloneS3Destination,
	getS3CredentialsOptions,
	normalizeS3Path,
} from "../backups/utils";
import { quoteShellArgs } from "../shell";
import {
	normalizeDockerVolumeName,
	normalizeVolumeBackupServiceName,
	quoteVolumeBackupShellArg,
} from "./safe-input";
import { resolveVolumeBackupServerId } from "./server-id";

export { resolveVolumeBackupServerId };

interface RestartSafeBackupCommandOptions {
	stopCommand: string;
	backupCommand: string;
	startCommand: string;
	uploadCommand: string;
}

export const createRestartSafeBackupCommand = ({
	stopCommand,
	backupCommand,
	startCommand,
	uploadCommand,
}: RestartSafeBackupCommandOptions) => `
	${stopCommand}
	set +e
	(
		${backupCommand}
	)
	DOKPLOY_VOLUME_BACKUP_STATUS=$?
	(
		set -e
		${startCommand}
	)
	DOKPLOY_VOLUME_RESTART_STATUS=$?
	set -e
	if [ "$DOKPLOY_VOLUME_BACKUP_STATUS" -ne 0 ]; then
		if [ "$DOKPLOY_VOLUME_RESTART_STATUS" -ne 0 ]; then
			echo "Service restart also failed with exit code $DOKPLOY_VOLUME_RESTART_STATUS"
		fi
		exit "$DOKPLOY_VOLUME_BACKUP_STATUS"
	fi
	if [ "$DOKPLOY_VOLUME_RESTART_STATUS" -ne 0 ]; then
		exit "$DOKPLOY_VOLUME_RESTART_STATUS"
	fi
	${uploadCommand}
`;

export const getVolumeServiceAppName = (
	volumeBackup: Awaited<ReturnType<typeof findVolumeBackupById>>,
): string => {
	if (volumeBackup.compose?.appName) {
		const safeComposeAppName = normalizeVolumeBackupServiceName(
			volumeBackup.compose.appName,
		);
		return volumeBackup.serviceName
			? `${safeComposeAppName}_${normalizeVolumeBackupServiceName(volumeBackup.serviceName)}`
			: safeComposeAppName;
	}
	const serviceAppName =
		volumeBackup.application?.appName ||
		volumeBackup.postgres?.appName ||
		volumeBackup.mysql?.appName ||
		volumeBackup.mariadb?.appName ||
		volumeBackup.mongo?.appName ||
		volumeBackup.redis?.appName ||
		volumeBackup.libsql?.appName;
	return normalizeVolumeBackupServiceName(
		serviceAppName || volumeBackup.appName,
	);
};

export const backupVolume = async (
	volumeBackup: Awaited<ReturnType<typeof findVolumeBackupById>>,
) => {
	const { serviceType, volumeName, turnOff, prefix } = volumeBackup;
	const safeVolumeName = normalizeDockerVolumeName(volumeName);
	const safeBackupAppName = normalizeVolumeBackupServiceName(
		volumeBackup.appName,
	);
	const destination = await findDestinationById(volumeBackup.destinationId);
	const ageRecipients = parseAgeRecipients(destination.ageRecipients);
	const isEncrypted = ageRecipients.length > 0;
	const serverId = resolveVolumeBackupServerId(volumeBackup);
	const { VOLUME_BACKUPS_PATH, VOLUME_BACKUP_LOCK_PATH } = paths(!!serverId);
	const s3AppName = getVolumeServiceAppName(volumeBackup);
	const backupFileName = `${safeVolumeName}-${getBackupTimestamp()}.tar${isEncrypted ? AGE_FILE_EXTENSION : ""}`;
	const bucketDestination = `${s3AppName}/${normalizeS3Path(prefix || "")}${backupFileName}`;
	const volumeBackupPath = path.join(VOLUME_BACKUPS_PATH, safeBackupAppName);
	// Each run writes an archive of its own, so the cleanup of one run never
	// removes the archive another run of the same schedule is still uploading.
	const archiveName = `${randomUUID()}.tar${isEncrypted ? AGE_FILE_EXTENSION : ""}`;
	const archivePath = path.join(volumeBackupPath, archiveName);
	const backupFileInContainer = `/backup/${archiveName}`;
	const quotedVolumeMount = quoteVolumeBackupShellArg(
		`${safeVolumeName}:/volume_data`,
	);
	const quotedBackupMount = quoteVolumeBackupShellArg(
		`${volumeBackupPath}:/backup`,
	);
	const tarBackupCommand = quoteVolumeBackupShellArg(
		`cd /volume_data && tar cvf ${quoteVolumeBackupShellArg(backupFileInContainer)} . || [ $? -eq 1 ]`,
	);
	const quotedArchivePath = quoteVolumeBackupShellArg(archivePath);
	const volumePreflight = `
	# docker run -v auto-creates a missing volume, which would upload an empty tar
	if ! docker volume inspect ${quoteVolumeBackupShellArg(safeVolumeName)} >/dev/null; then
		echo ${quoteVolumeBackupShellArg(`Error: volume "${safeVolumeName}" does not exist on this server or could not be inspected. Check the stack volume prefix (e.g. "<appName>_${safeVolumeName}") and confirm the service is on this Swarm node.`)}
		exit 1
	fi
	`;
	const agePreflight = isEncrypted ? buildAgeVersionPreflight() : "";
	const withArchiveCleanup = (command: string) => `
		set -e
		${agePreflight}
		trap ${quoteVolumeBackupShellArg(`rm -f -- ${quotedArchivePath} || true`)} EXIT
		(
			${command}
		)
	`;

	const safeDestination = await assertRcloneS3DestinationAllowed(destination);
	const s3Options = await getS3CredentialsOptions(serverId, safeDestination);
	const rcloneCommand = buildRcloneS3Command(
		"copyto",
		safeDestination,
		[archivePath, getRcloneS3Destination(safeDestination, bucketDestination)],
		s3Options,
	);

	// GNU tar exits 1 when a file changes while being read, which is expected on a live volume
	const tarStep = isEncrypted
		? buildAgeVolumeEncryptCommand({
				recipients: ageRecipients,
				quotedVolumeMount,
				quotedOutputPath: quotedArchivePath,
				outputPath: archivePath,
			})
		: `docker run --rm \\
  -v ${quotedVolumeMount} \\
  -v ${quotedBackupMount} \\
  ubuntu \\
  bash -c ${tarBackupCommand}`;
	const backupCommand = `
	set -e
	echo "Volume name: ${safeVolumeName}"
	echo "Backup file name: ${backupFileName}"
	echo "Turning off volume backup: ${turnOff ? "Yes" : "No"}"
	echo "Starting volume backup" 
	echo ${quoteVolumeBackupShellArg(`Dir: ${volumeBackupPath}`)}
    ${tarStep}
  echo "Volume backup done ✅"
  `;

	const uploadCommand = `
  echo "Starting upload to S3..."
  ${rcloneCommand}
  echo "Upload to S3 done ✅"
  `;

	if (!turnOff) {
		return withArchiveCleanup(`
			${volumePreflight}
			${backupCommand}
			${uploadCommand}
		`);
	}

	const serviceLockId =
		serviceType === "application"
			? normalizeVolumeBackupServiceName(
					volumeBackup.application?.appName || "",
				)
			: `${normalizeVolumeBackupServiceName(volumeBackup.compose?.appName || "")}_${normalizeVolumeBackupServiceName(volumeBackup.serviceName || "")}`;

	const lockPath = `${VOLUME_BACKUP_LOCK_PATH}-${serviceLockId}`;
	const quotedLockPath = quoteVolumeBackupShellArg(lockPath);

	const lockWrapper = (body: string) => `
		set -e

		LOCK_PATH=${quotedLockPath}

		echo "Waiting for volume backup lock: $LOCK_PATH"

		if command -v flock >/dev/null 2>&1; then
			exec 9>"$LOCK_PATH"
			flock 9
		else
			LOCK_DIR="$LOCK_PATH.dir"
			while ! mkdir "$LOCK_DIR" 2>/dev/null; do
				echo "Waiting for volume backup lock: $LOCK_PATH"
				sleep 5
			done
			trap 'rm -rf "$LOCK_DIR"' EXIT
		fi

		echo "Volume backup lock acquired"

		${volumePreflight}
		${body}

		echo "Volume backup lock released"
	`;

	if (serviceType === "application") {
		const serviceName = normalizeVolumeBackupServiceName(
			volumeBackup.application?.appName || "",
		);
		return withArchiveCleanup(
			lockWrapper(
				createRestartSafeBackupCommand({
					stopCommand: `
				echo "Stopping application to 0 replicas"
				ACTUAL_REPLICAS=$(docker service inspect ${quoteVolumeBackupShellArg(serviceName)} --format "{{.Spec.Mode.Replicated.Replicas}}")
				echo "Actual replicas: $ACTUAL_REPLICAS"
				docker service update --replicas=0 ${quoteVolumeBackupShellArg(serviceName)}`,
					backupCommand,
					startCommand: `
				echo "Starting application to $ACTUAL_REPLICAS replicas"
				docker service update --replicas=$ACTUAL_REPLICAS --with-registry-auth ${quoteVolumeBackupShellArg(serviceName)}`,
					uploadCommand,
				}),
			),
		);
	}
	if (serviceType === "compose") {
		const compose = await findComposeById(
			volumeBackup.compose?.composeId || "",
		);
		let stopCommand = "";
		let startCommand = "";
		const composeAppName = normalizeVolumeBackupServiceName(compose.appName);
		const composeServiceName = normalizeVolumeBackupServiceName(
			volumeBackup.serviceName || "",
		);
		const stackServiceName = `${composeAppName}_${composeServiceName}`;
		const quotedStackServiceName = quoteVolumeBackupShellArg(stackServiceName);

		if (compose.composeType === "stack") {
			stopCommand = `
			echo "Stopping compose to 0 replicas"
			echo "Service name: ${stackServiceName}"
            ACTUAL_REPLICAS=$(docker service inspect ${quotedStackServiceName} --format "{{.Spec.Mode.Replicated.Replicas}}")
            echo "Actual replicas: $ACTUAL_REPLICAS"
            docker service update --replicas=0 ${quotedStackServiceName}`;

			startCommand = `
			echo "Starting compose to $ACTUAL_REPLICAS replicas"
			docker service update --replicas=$ACTUAL_REPLICAS --with-registry-auth ${quotedStackServiceName}`;
		} else {
			const containerLookupCommand = quoteShellArgs([
				"docker",
				"ps",
				"-q",
				"--filter",
				`label=com.docker.compose.project=${composeAppName}`,
				"--filter",
				`label=com.docker.compose.service=${composeServiceName}`,
			]);
			stopCommand = `
			echo "Stopping compose container"
            ID=$(${containerLookupCommand})
            docker stop $ID`;

			startCommand = `
            echo "Starting compose container"
            docker start $ID
			echo "Compose container started"
			`;
		}
		return withArchiveCleanup(
			lockWrapper(
				createRestartSafeBackupCommand({
					stopCommand,
					backupCommand,
					startCommand,
					uploadCommand,
				}),
			),
		);
	}
};
