import { randomUUID } from "node:crypto";
import path from "node:path";
import { paths } from "@dokploy/server/constants";
import { findApplicationById } from "@dokploy/server/services/application";
import { findComposeById } from "@dokploy/server/services/compose";
import { findDestinationById } from "@dokploy/server/services/destination";
import {
	buildAgeStreamDecryptSnippet,
	isAgeBackupFile,
} from "@dokploy/server/utils/backups/age";
import {
	assertRcloneS3DestinationAllowed,
	buildRcloneS3Command,
	getRcloneS3Destination,
	getS3CredentialsOptions,
} from "@dokploy/server/utils/backups/utils";
import {
	normalizeRelativeFilePath,
	quoteShellArg,
} from "@dokploy/server/utils/filesystem/safe-path";
import { wrapBashPipefail } from "@dokploy/server/utils/restore/safe-input";
import { normalizeDockerVolumeName } from "./safe-input";

const normalizeBackupObjectPath = (backupFileName: string) => {
	const backupObjectPath = normalizeRelativeFilePath(backupFileName);

	if (
		!backupObjectPath.endsWith(".tar") &&
		!backupObjectPath.endsWith(".tar.age")
	) {
		throw new Error("Invalid backup file path");
	}

	return backupObjectPath;
};

export const buildTarArchivePolicyCommand = (localBackupPath: string) => {
	const quotedLocalBackupPath = quoteShellArg(localBackupPath);
	return `
		echo "Validating backup archive..."
		tar -tf ${quotedLocalBackupPath} </dev/null | awk '
			BEGIN { valid = 1 }
			{
				entry = $0
				if (entry == "" || entry ~ /^\\// || entry ~ /(^|\\/)\\.\\.(\\/|$)/ || entry ~ /\\\\/) {
					print "Unsafe archive member: " entry > "/dev/stderr"
					valid = 0
				}
			}
			END { exit valid ? 0 : 1 }
		'
		tar -tvf ${quotedLocalBackupPath} </dev/null | awk '
			{
				mode = substr($1, 1, 1)
				if (mode != "-" && mode != "d") {
					print "Unsupported archive member: " $0 > "/dev/stderr"
					exit 1
				}
			}
		'
		echo "Backup archive validation completed ✅"
	`;
};

const buildVolumeOccupancyCheck = (safeVolumeName: string) => `
	CONTAINERS_USING_VOLUME=$(docker ps -a --filter ${quoteShellArg(`volume=${safeVolumeName}`)} --format "{{.ID}}|{{.Names}}|{{.State}}|{{.Labels}}" </dev/null)
	if [ -n "$CONTAINERS_USING_VOLUME" ]; then
		echo ""
		echo "⚠️  WARNING: Cannot restore volume as it is currently in use!"
		echo ""
		echo "📋 The following containers are using volume '${safeVolumeName}':"
		echo ""
		echo "$CONTAINERS_USING_VOLUME" | while IFS='|' read container_id container_name container_state labels; do
			echo "   🐳 Container: $container_name ($container_id)"
			echo "      Status: $container_state"
			if echo "$labels" | grep -q "com.docker.swarm.service.name="; then
				SERVICE_NAME=$(echo "$labels" | grep -o "com.docker.swarm.service.name=[^,]*" | cut -d'=' -f2)
				echo "      Type: Docker Swarm Service ($SERVICE_NAME)"
			elif echo "$labels" | grep -q "com.docker.compose.project="; then
				PROJECT_NAME=$(echo "$labels" | grep -o "com.docker.compose.project=[^,]*" | cut -d'=' -f2)
				echo "      Type: Docker Compose ($PROJECT_NAME)"
			else
				echo "      Type: Regular Container"
			fi
			echo ""
		done
		echo ""
		echo "🔧 To restore this volume, please:"
		echo "   1. Stop all containers/services using this volume"
		echo "   2. Remove the existing volume: docker volume rm ${safeVolumeName}"
		echo "   3. Run the restore operation again"
		echo ""
		echo "❌ Volume restore aborted - volume is in use"
		exit 1
	fi
`;

export const restoreVolume = async (
	id: string,
	destinationId: string,
	volumeName: string,
	backupFileName: string,
	serverId: string,
	serviceType: "application" | "compose",
	ageSecretKey?: string,
) => {
	const safeVolumeName = normalizeDockerVolumeName(volumeName);
	const backupObjectPath = normalizeBackupObjectPath(backupFileName);
	const encrypted = isAgeBackupFile(backupObjectPath);
	if (encrypted && !ageSecretKey) {
		throw new Error(
			"Decryption key is required to restore an encrypted volume backup",
		);
	}
	const localBackupFileName = encrypted
		? "plain.tar"
		: path.posix.basename(backupObjectPath);
	const destination = await findDestinationById(destinationId);
	const { VOLUME_BACKUPS_PATH } = paths(!!serverId);
	// Work dir lives inside VOLUME_BACKUPS_PATH so the host Docker daemon can bind-mount it.
	const workDir = path.join(VOLUME_BACKUPS_PATH, `.restore-${randomUUID()}`);
	const safeDestination = await assertRcloneS3DestinationAllowed(destination);
	const s3Options = await getS3CredentialsOptions(serverId, safeDestination);
	const backupPath = getRcloneS3Destination(safeDestination, backupObjectPath);
	const localBackupPath = path.join(workDir, localBackupFileName);
	const backupFileInContainer = `/backup/${localBackupFileName}`;
	const quotedVolumeName = quoteShellArg(safeVolumeName);
	const quotedWorkDir = quoteShellArg(workDir);
	const quotedLocalBackupPath = quoteShellArg(localBackupPath);
	const quotedVolumeMount = quoteShellArg(`${safeVolumeName}:/volume_data`);
	const quotedWorkMount = quoteShellArg(`${workDir}:/backup`);
	const quotedBackupFileInContainer = quoteShellArg(backupFileInContainer);

	const acquireArchiveStep = encrypted
		? `
		echo "Downloading and decrypting backup from S3..."
		WORK_DIR=${quotedWorkDir}
		mkdir -p "$WORK_DIR"
		${buildAgeStreamDecryptSnippet({
			rcloneCatCommand: buildRcloneS3Command(
				"cat",
				safeDestination,
				[backupPath],
				s3Options,
			),
			workDirVar: "WORK_DIR",
			outputPathExpr: quotedLocalBackupPath,
		})}
		echo "Download and decryption completed ✅"
		`
		: `
		echo "Downloading backup from S3..."
		mkdir -p ${quotedWorkDir}
		${buildRcloneS3Command("copyto", safeDestination, [backupPath, localBackupPath], s3Options)} </dev/null
		echo "Download completed ✅"
		`;

	const occupancyCheck = buildVolumeOccupancyCheck(safeVolumeName);

	// Nothing destructive happens until decryption and tar policy validation finish.
	const restoreFlow = `
	set -e
	trap ${quoteShellArg(`rm -rf -- ${quotedWorkDir} || true`)} EXIT
	echo "Volume name: ${safeVolumeName}"
	echo ${quoteShellArg(`Backup file name: ${backupObjectPath}`)}
	echo "Volume backup path: ${workDir}"
	${occupancyCheck}
	${acquireArchiveStep}
	${buildTarArchivePolicyCommand(localBackupPath)}
	${occupancyCheck}
	VOLUME_EXISTS=$(docker volume ls -q --filter ${quoteShellArg(`name=^${safeVolumeName}$`)} </dev/null | wc -l | tr -d ' ')
	echo "Volume exists: $VOLUME_EXISTS"
	if [ "$VOLUME_EXISTS" != "0" ]; then
		echo "Removing existing volume before restoring..."
		docker volume rm ${quotedVolumeName} --force </dev/null
	fi
	echo "Creating new volume and restoring data..."
	docker run --rm \\
		-v ${quotedVolumeMount} \\
		-v ${quotedWorkMount} \\
		ubuntu \\
		tar xvf ${quotedBackupFileInContainer} -C /volume_data </dev/null
	echo "Volume restore completed ✅"
	`;

	if (serviceType === "application") {
		const application = await findApplicationById(id);
		return wrapBashPipefail(`
		echo "=== VOLUME RESTORE FOR APPLICATION ==="
		echo ${quoteShellArg(`Application: ${application.appName}`)}
		${restoreFlow}
		`);
	}

	if (serviceType === "compose") {
		const compose = await findComposeById(id);
		return wrapBashPipefail(`
		echo "=== VOLUME RESTORE FOR COMPOSE ==="
		echo ${quoteShellArg(`Compose: ${compose.appName}`)}
		echo ${quoteShellArg(`Compose Type: ${compose.composeType}`)}
		${restoreFlow}
		`);
	}

	return wrapBashPipefail(restoreFlow);
};
