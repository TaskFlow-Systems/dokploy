import fs, { promises as fsPromises } from "node:fs";
import path from "node:path";
import { paths } from "@dokploy/server/constants";
import type { Application } from "@dokploy/server/services/application";
import { execAsync, execAsyncRemote } from "../process/execAsync";
import { normalizeRelativeFilePath, quoteShellArg } from "./safe-path";

// SSH connect still fails in ~20s on an unreachable host; rm -rf on a large
// tree (e.g. node_modules) on a slow disk can take longer than that.
export const DIRECTORY_CLEANUP_TIMEOUT_MS = 5 * 60_000;

const normalizeOptionalRelativeDirectory = (directoryPath?: string | null) => {
	if (!directoryPath) {
		return "";
	}

	const trimmedPath = directoryPath.trim().replace(/\\/g, "/");
	if (!trimmedPath || trimmedPath === "/" || trimmedPath === ".") {
		return "";
	}

	return normalizeRelativeFilePath(directoryPath);
};

export const recreateDirectory = async (pathFolder: string): Promise<void> => {
	try {
		await removeDirectoryIfExistsContent(pathFolder);
		await fsPromises.mkdir(pathFolder, { recursive: true });
	} catch (error) {
		console.error(`Error recreating directory '${pathFolder}':`, error);
	}
};

export const recreateDirectoryRemote = async (
	pathFolder: string,
	serverId: string | null,
): Promise<void> => {
	try {
		await execAsyncRemote(
			serverId,
			`rm -rf ${pathFolder}; mkdir -p ${pathFolder}`,
		);
	} catch (error) {
		console.error(`Error recreating directory '${pathFolder}':`, error);
	}
};

export const removeDirectoryIfExistsContent = async (
	path: string,
): Promise<void> => {
	if (fs.existsSync(path) && fs.readdirSync(path).length !== 0) {
		await fsPromises.rm(path, { recursive: true, force: true });
	}
};

export const removeFileOrDirectory = async (path: string) => {
	try {
		await fsPromises.rm(path, { recursive: true, force: true });
	} catch (error) {
		console.error(`Error removing ${path}: ${error}`);
		throw error;
	}
};

export const removeDirectoryCode = async (
	appName: string,
	serverId?: string | null,
	options?: { timeoutMs?: number },
) => {
	const { APPLICATIONS_PATH } = paths(!!serverId);
	const directoryPath = path.join(APPLICATIONS_PATH, appName);
	const command = `rm -rf -- ${quoteShellArg(directoryPath)}`;
	const timeoutMs = options?.timeoutMs ?? DIRECTORY_CLEANUP_TIMEOUT_MS;
	try {
		if (serverId) {
			await execAsyncRemote(serverId, command, undefined, { timeoutMs });
		} else {
			await execAsync(command, { timeoutMs });
		}
	} catch (error) {
		console.error(`Error removing ${directoryPath}: ${error}`);
		throw error;
	}
};

export const removeComposeDirectory = async (
	appName: string,
	serverId?: string | null,
	options?: { timeoutMs?: number },
) => {
	const { COMPOSE_PATH } = paths(!!serverId);
	const directoryPath = path.join(COMPOSE_PATH, appName);
	const command = `rm -rf -- ${quoteShellArg(directoryPath)}`;
	const timeoutMs = options?.timeoutMs ?? DIRECTORY_CLEANUP_TIMEOUT_MS;
	try {
		if (serverId) {
			await execAsyncRemote(serverId, command, undefined, { timeoutMs });
		} else {
			await execAsync(command, { timeoutMs });
		}
	} catch (error) {
		console.error(`Error removing ${directoryPath}: ${error}`);
		throw error;
	}
};

export const removeMonitoringDirectory = async (
	appName: string,
	serverId?: string | null,
	options?: { timeoutMs?: number },
) => {
	const { MONITORING_PATH } = paths(!!serverId);
	const directoryPath = path.join(MONITORING_PATH, appName);
	const command = `rm -rf -- ${quoteShellArg(directoryPath)}`;
	const timeoutMs = options?.timeoutMs ?? DIRECTORY_CLEANUP_TIMEOUT_MS;
	try {
		if (serverId) {
			await execAsyncRemote(serverId, command, undefined, { timeoutMs });
		} else {
			await execAsync(command, { timeoutMs });
		}
	} catch (error) {
		console.error(`Error removing ${directoryPath}: ${error}`);
		throw error;
	}
};

export const getBuildAppDirectory = (application: Application) => {
	const serverId = application.buildServerId || application.serverId;
	const { APPLICATIONS_PATH } = paths(!!serverId);
	const { appName, buildType, sourceType, customGitBuildPath, dockerfile } =
		application;
	let buildPath = "";

	if (sourceType === "github") {
		buildPath = application?.buildPath || "";
	} else if (sourceType === "gitlab") {
		buildPath = application?.gitlabBuildPath || "";
	} else if (sourceType === "bitbucket") {
		buildPath = application?.bitbucketBuildPath || "";
	} else if (sourceType === "gitea") {
		buildPath = application?.giteaBuildPath || "";
	} else if (sourceType === "drop") {
		buildPath = application?.dropBuildPath || "";
	} else if (sourceType === "git") {
		buildPath = customGitBuildPath || "";
	}
	const safeBuildPath = normalizeOptionalRelativeDirectory(buildPath);
	if (buildType === "dockerfile") {
		const safeDockerfile = normalizeRelativeFilePath(
			dockerfile || "Dockerfile",
		);
		return path.join(
			APPLICATIONS_PATH,
			appName,
			"code",
			safeBuildPath,
			safeDockerfile,
		);
	}

	return path.join(APPLICATIONS_PATH, appName, "code", safeBuildPath);
};

export const getDockerContextPath = (application: Application) => {
	const { APPLICATIONS_PATH } = paths(!!application.serverId);
	const { appName, dockerContextPath } = application;

	if (!dockerContextPath) {
		return null;
	}
	return path.join(
		APPLICATIONS_PATH,
		appName,
		"code",
		normalizeOptionalRelativeDirectory(dockerContextPath),
	);
};
