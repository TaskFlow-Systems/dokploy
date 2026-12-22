import { removeServiceStrict } from "../utils/docker/utils";
import {
	removeDirectoryCode,
	removeMonitoringDirectory,
} from "../utils/filesystem/directory";
import { SERVER_ACTION_TIMEOUT_MS } from "../utils/servers/action-error";
import { runBestEffort } from "../utils/servers/best-effort";
import {
	removeTraefikConfigStrict,
	withTraefikConfigLock,
} from "../utils/traefik/application";
import { removeForwardAuthMiddleware } from "../utils/traefik/forward-auth";
import {
	deleteAllMiddlewares,
	removePathMiddlewares,
} from "../utils/traefik/middleware";
import type { findApplicationById } from "./application";
import {
	removeDeployments,
	removeDeploymentsByPreviewDeploymentId,
} from "./deployment";
import type { findPreviewDeploymentsByApplicationId } from "./preview-deployment";

type LoadedApplication = Awaited<ReturnType<typeof findApplicationById>>;
type LoadedPreviewDeployment = Awaited<
	ReturnType<typeof findPreviewDeploymentsByApplicationId>
>[number];

export const cleanupDeletedApplication = async (
	application: LoadedApplication,
	previewDeploymentsList: LoadedPreviewDeployment[],
): Promise<void> => {
	// Previews run one at a time to stay below sshd's default MaxStartups (10).
	for (const previewDeployment of previewDeploymentsList) {
		await runBestEffort(
			`remove preview service ${previewDeployment.appName}`,
			() =>
				removeServiceStrict(previewDeployment.appName, application.serverId, {
					timeoutMs: SERVER_ACTION_TIMEOUT_MS,
				}),
		);
		await runBestEffort(
			`remove preview Traefik config for ${previewDeployment.appName}`,
			() =>
				withTraefikConfigLock(
					previewDeployment.appName,
					application.serverId,
					() =>
						removeTraefikConfigStrict(
							previewDeployment.appName,
							application.serverId,
						),
				),
		);
	}

	// A build that finished between the strict phase and the row delete can
	// recreate the service and, via route sync, the Traefik route file.
	await runBestEffort(`remove service ${application.appName}`, () =>
		removeServiceStrict(application.appName, application.serverId, {
			timeoutMs: SERVER_ACTION_TIMEOUT_MS,
		}),
	);
	await runBestEffort(`remove Traefik config for ${application.appName}`, () =>
		withTraefikConfigLock(application.appName, application.serverId, () =>
			removeTraefikConfigStrict(application.appName, application.serverId),
		),
	);

	for (const previewDeployment of previewDeploymentsList) {
		const previewApplication = {
			...application,
			appName: previewDeployment.appName,
		};
		await Promise.all([
			runBestEffort(
				`remove preview logs for ${previewDeployment.appName}`,
				() =>
					removeDeploymentsByPreviewDeploymentId(
						previewDeployment,
						application.serverId,
					),
			),
			runBestEffort(
				`remove preview code for ${previewDeployment.appName}`,
				() =>
					removeDirectoryCode(previewDeployment.appName, application.serverId),
			),
			...(previewDeployment.domain
				? [
						runBestEffort(
							`remove preview path middlewares for ${previewDeployment.appName}`,
							() =>
								removePathMiddlewares(
									previewApplication,
									previewDeployment.domain!.uniqueConfigKey,
								),
						),
						runBestEffort(
							`remove preview forward-auth middleware for ${previewDeployment.appName}`,
							() =>
								removeForwardAuthMiddleware(
									previewApplication,
									previewDeployment.domain!.uniqueConfigKey,
								),
						),
					]
				: []),
			...(application.buildServerId
				? [
						runBestEffort(
							`remove preview build logs for ${previewDeployment.appName}`,
							() =>
								removeDeploymentsByPreviewDeploymentId(
									previewDeployment,
									application.buildServerId,
								),
						),
						runBestEffort(
							`remove preview build code for ${previewDeployment.appName}`,
							() =>
								removeDirectoryCode(
									previewDeployment.appName,
									application.buildServerId,
								),
						),
					]
				: []),
		]);
	}

	await Promise.all([
		runBestEffort(`delete middlewares for ${application.appName}`, () =>
			deleteAllMiddlewares(application),
		),
		runBestEffort(`remove deployments for ${application.appName}`, () =>
			removeDeployments(application),
		),
		runBestEffort(`remove code directory for ${application.appName}`, () =>
			removeDirectoryCode(application.appName, application.serverId),
		),
		runBestEffort(
			`remove monitoring directory for ${application.appName}`,
			() =>
				removeMonitoringDirectory(application.appName, application.serverId),
		),
	]);
};
