import { findAllDeploymentsByApplicationId } from "@dokploy/server/services/deployment";
import {
	loginRegistryById,
	type Registry,
} from "@dokploy/server/services/registry";
import { createRollback } from "@dokploy/server/services/rollbacks";
import type { ApplicationNested } from "../builders";
import { quoteShellArgs, quoteShellArgument } from "../shell";

const getSourceImageName = (application: ApplicationNested) =>
	application.sourceType === "docker"
		? application.dockerImage || ""
		: `${application.appName}:latest`;

const buildSwarmRegistryCommand = (
	registry: Pick<Registry, "registryType">,
	imageName: string,
	registryTag: string,
) =>
	[
		`echo "📦 [Enabled Registry Swarm]"`,
		getRegistryCommands(registry, imageName, registryTag),
	].join("\n");

const buildBuildRegistryCommand = (
	registry: Pick<Registry, "registryType">,
	imageName: string,
	buildRegistryTag: string,
) =>
	[
		`echo "🔑 [Enabled Build Registry]"`,
		getRegistryCommands(registry, imageName, buildRegistryTag),
		`echo "⚠️ INFO: After the build is finished, you need to wait a few seconds for the server to download the image and run the container."`,
		`echo "📊 Check the Logs tab to see when the container starts running."`,
	].join("\n");

const buildRollbackRegistryCommand = (
	registry: Pick<Registry, "registryType">,
	imageName: string,
	rollbackRegistryTag: string,
) =>
	[
		`echo "🔄 [Enabled Rollback Registry]"`,
		getRegistryCommands(registry, imageName, rollbackRegistryTag),
	].join("\n");

// Authenticates via stdin immediately before each tag+push so credentials never
// enter shell scripts and multiple registries do not overwrite each other.
export const uploadApplicationImages = async ({
	application,
	serverId,
	logPath,
	runBuildCommand,
}: {
	application: ApplicationNested;
	serverId: string | null;
	logPath: string;
	runBuildCommand: ((command: string) => Promise<unknown>) & {
		getRemainingMs?: () => number;
	};
}): Promise<void> => {
	const { appName, registry, buildRegistry, rollbackRegistry } = application;

	if (!registry && !buildRegistry && !rollbackRegistry) {
		return;
	}

	const imageName = getSourceImageName(application);
	const runStep = async (stepCommand: string) => {
		await runBuildCommand(`(set -e;\n${stepCommand}) >> ${logPath} 2>&1`);
	};

	if (registry) {
		const r = await loginRegistryById(
			registry.registryId,
			serverId,
			runBuildCommand.getRemainingMs?.(),
		);
		const registryTag = getRegistryTag(r, imageName);
		if (registryTag) {
			await runStep(buildSwarmRegistryCommand(r, imageName, registryTag));
		}
	}

	if (buildRegistry) {
		const r = await loginRegistryById(
			buildRegistry.registryId,
			serverId,
			runBuildCommand.getRemainingMs?.(),
		);
		const buildRegistryTag = getRegistryTag(r, imageName);
		if (buildRegistryTag) {
			await runStep(buildBuildRegistryCommand(r, imageName, buildRegistryTag));
		}
	}

	if (rollbackRegistry && application.rollbackActive) {
		const deployment = await findAllDeploymentsByApplicationId(
			application.applicationId,
		);
		if (!deployment?.[0]) {
			throw new Error("Deployment not found");
		}
		const r = await loginRegistryById(
			rollbackRegistry.registryId,
			serverId,
			runBuildCommand.getRemainingMs?.(),
		);
		const rollback = await createRollback({
			appName: appName,
			deploymentId: deployment[0].deploymentId,
		});
		const rollbackRegistryTag = getRegistryTag(r, rollback?.image || "");
		if (rollbackRegistryTag) {
			await runStep(
				buildRollbackRegistryCommand(r, imageName, rollbackRegistryTag),
			);
		}
	}
};

/**
 * Extract the repository name from imageName by taking the last part after '/'
 * Examples:
 * - "nginx" -> "nginx"
 * - "nginx:latest" -> "nginx:latest"
 * - "myuser/myrepo" -> "myrepo"
 * - "myuser/myrepo:tag" -> "myrepo:tag"
 * - "docker.io/myuser/myrepo" -> "myrepo"
 */
const extractRepositoryName = (imageName: string): string => {
	const lastSlashIndex = imageName.lastIndexOf("/");

	// If no '/', return the imageName as is
	if (lastSlashIndex === -1) {
		return imageName;
	}

	// Extract everything after the last '/'
	return imageName.substring(lastSlashIndex + 1);
};

export const getRegistryTag = (
	registry: Pick<Registry, "registryUrl" | "imagePrefix" | "username">,
	imageName: string,
) => {
	const { registryUrl, imagePrefix, username } = registry;

	// Extract the repository name (last part after '/')
	const repositoryName = extractRepositoryName(imageName);

	// Build the final tag using registry's username/prefix (must be lowercase for valid image refs)
	const targetPrefix = (imagePrefix || username).toLowerCase();
	const finalRegistry = registryUrl || "";

	return finalRegistry
		? `${finalRegistry}/${targetPrefix}/${repositoryName}`
		: `${targetPrefix}/${repositoryName}`;
};

const getRegistryCommands = (
	registry: Pick<Registry, "registryType">,
	imageName: string,
	registryTag: string,
): string => `
echo ${quoteShellArgument(`📦 [Enabled Registry] Uploading image to '${registry.registryType}' | '${registryTag}'`)} ;
echo "✅ Registry Login Success" ;
${quoteShellArgs(["docker", "tag", imageName, registryTag])} || {
	echo "❌ Error tagging image" ;
	exit 1;
}
echo "✅ Image Tagged" ;
${quoteShellArgs(["docker", "push", registryTag])} || {
	echo "❌ Error pushing image" ;
	exit 1;
}
	echo "✅ Image Pushed" ;
`;
