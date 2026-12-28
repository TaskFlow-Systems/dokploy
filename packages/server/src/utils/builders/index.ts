import {
	BUILD_TOKEN_REGEX,
	isSafeBuildPath,
} from "@dokploy/server/db/schema/utils";
import { assertDecrypted } from "@dokploy/server/lib/encryption";
import { resolveServiceNetworks } from "@dokploy/server/services/network";
import { findRegistryByIdWithCredentials } from "@dokploy/server/services/registry";
import { calculateServiceResources } from "@dokploy/server/services/resource-limit-profile";
import type { InferResultType } from "@dokploy/server/types/with";
import type { CreateServiceOptions } from "dockerode";
import { getRegistryTag } from "../cluster/upload";
import { buildDokployLabels } from "../docker/dokploy-labels";
import {
	createOrUpdateSwarmService,
	withNextForceUpdate,
} from "../docker/swarm-service";
import {
	generateBindMounts,
	generateConfigContainer,
	generateFileMounts,
	generateShmMount,
	generateVolumeMounts,
	prepareEnvironmentVariables,
	QUIET_START_ALLOWANCE_MS,
	waitForSwarmServiceConvergence,
} from "../docker/utils";
import { getRemoteDocker } from "../servers/remote-docker";
import { withResolvedVaultRefs } from "../vault";
import { getDockerCommand } from "./docker-file";
import { getHerokuCommand } from "./heroku";
import { preservePinnedDigestOnReload } from "./image-digest";
import { getNixpacksCommand } from "./nixpacks";
import { getPaketoCommand } from "./paketo";
import { getRailpackCommand } from "./railpack";
import { getStaticCommand } from "./static";

// NIXPACKS codeDirectory = where is the path of the code directory
// HEROKU codeDirectory = where is the path of the code directory
// PAKETO codeDirectory = where is the path of the code directory
// DOCKERFILE codeDirectory = where is the exact path of the (Dockerfile)
export type ApplicationNested = InferResultType<
	"applications",
	{
		mounts: true;
		security: true;
		redirects: true;
		ports: true;
		registry: { columns: { password: false } };
		buildRegistry: { columns: { password: false } };
		rollbackRegistry: { columns: { password: false } };
		deployments: true;
		environment: { with: { project: true } };
	}
>;

const assertSafeBuildFields = (application: ApplicationNested) => {
	const paths = {
		buildPath: application.buildPath,
		gitlabBuildPath: application.gitlabBuildPath,
		giteaBuildPath: application.giteaBuildPath,
		azureDevopsBuildPath: application.azureDevopsBuildPath,
		bitbucketBuildPath: application.bitbucketBuildPath,
		customGitBuildPath: application.customGitBuildPath,
		dropBuildPath: application.dropBuildPath,
		dockerfile: application.dockerfile,
		dockerContextPath: application.dockerContextPath,
		publishDirectory: application.publishDirectory,
	};
	const tokens = {
		dockerBuildStage: application.dockerBuildStage,
		railpackVersion: application.railpackVersion,
		herokuVersion: application.herokuVersion,
	};
	const invalid = [
		...Object.entries(paths).filter(([, v]) => v && !isSafeBuildPath(v)),
		...Object.entries(tokens).filter(
			([, v]) => v && !BUILD_TOKEN_REGEX.test(v),
		),
	].map(([field]) => field);
	if (invalid.length > 0) {
		throw new Error(
			`Invalid build settings (${invalid.join(", ")}). Update them and deploy again.`,
		);
	}
};

export const getBuildCommand = async (rawApplication: ApplicationNested) => {
	const application = await withResolvedVaultRefs(rawApplication);
	let command = "";

	if (application.sourceType !== "docker") {
		assertSafeBuildFields(application);
		const { buildType } = application;
		switch (buildType) {
			case "nixpacks":
				command = getNixpacksCommand(application);
				break;
			case "heroku_buildpacks":
				command = getHerokuCommand(application);
				break;
			case "paketo_buildpacks":
				command = getPaketoCommand(application);
				break;
			case "static":
				command = getStaticCommand(application);
				break;
			case "dockerfile":
				command = getDockerCommand(application);
				break;
			case "railpack":
				command = getRailpackCommand(application);
				break;
		}
	}

	return command;
};

// Runs the service create/update and answers `undefined` when it must not
// happen, e.g. a preview removed while it was building.
export type ServiceMutationWrapper = (
	mutate: () => Promise<true>,
) => Promise<true | undefined>;

export type MechanizeOptions = {
	imageOverride?: string;
	preservePinnedDigest?: boolean;
	withServiceMutation?: ServiceMutationWrapper;
};

/**
 * Resolves to `false` when `withServiceMutation` skipped the create/update, so
 * the caller has no rollout to wait for. A bare wrapper as the second argument
 * is accepted for upstream's `mechanizePreviewDockerContainer`.
 */
export const mechanizeDockerContainer = async (
	rawApplication: ApplicationNested,
	optionsOrWrapper?: MechanizeOptions | ServiceMutationWrapper,
) => {
	const options: MechanizeOptions | undefined =
		typeof optionsOrWrapper === "function"
			? { withServiceMutation: optionsOrWrapper }
			: optionsOrWrapper;
	const application = await withResolvedVaultRefs(rawApplication);
	const { appName, env, mounts, shmSize, command, args, ports } = application;

	const resources = await calculateServiceResources(application, "application");

	const volumesMount = generateVolumeMounts(mounts);

	const resolvedNetworks = await resolveServiceNetworks(application);

	const {
		HealthCheck,
		RestartPolicy,
		Placement,
		Labels,
		Mode,
		RollbackConfig,
		UpdateConfig,
		StopGracePeriod,
		EndpointSpec,
		Ulimits,
		LogDriver,
	} = generateConfigContainer(application);

	const bindsMount = generateBindMounts(mounts, {
		appName,
		serverId: application.serverId,
		serviceType: "application",
	});
	const filesMount = generateFileMounts(appName, application);
	const envVariables = prepareEnvironmentVariables(
		env,
		application.environment?.project?.env,
		application.environment?.env,
	);

	const image = options?.imageOverride || (await getImageName(application));
	const authConfig = await getAuthConfig(application);
	const docker = await getRemoteDocker(application.serverId);

	const settings: CreateServiceOptions = {
		authconfig: authConfig,
		Name: appName,
		TaskTemplate: {
			ContainerSpec: {
				HealthCheck,
				Image: image,
				Env: envVariables,
				Mounts: [
					...volumesMount,
					...bindsMount,
					...filesMount,
					...generateShmMount(shmSize, [
						...volumesMount,
						...bindsMount,
						...filesMount,
					]),
				],
				...(StopGracePeriod !== null &&
					StopGracePeriod !== undefined && { StopGracePeriod }),
				...(command && {
					Command: command.split(" "),
				}),
				...(args &&
					args.length > 0 && {
						Args: args,
					}),
				...(Ulimits && { Ulimits }),
				Labels: {
					...Labels,
					...buildDokployLabels({
						organizationId:
							application.environment?.project?.organizationId ?? "",
						projectId: application.environment?.projectId ?? "",
						projectName: application.environment?.project?.name ?? "",
						environmentId: application.environmentId ?? "",
						environmentName: application.environment?.name ?? "",
						applicationId: application.applicationId,
						applicationName: application.name,
					}),
				},
			},
			...(LogDriver && { LogDriver }),
			Networks: resolvedNetworks,
			RestartPolicy,
			Placement,
			Resources: {
				...resources,
			},
		},
		Mode,
		RollbackConfig,
		EndpointSpec: EndpointSpec
			? EndpointSpec
			: {
					Ports: ports.map((port) => ({
						PublishMode: port.publishMode,
						Protocol: port.protocol,
						TargetPort: port.targetPort,
						PublishedPort: port.publishedPort,
					})),
				},
		UpdateConfig,
	};

	const getUpdate = (
		spec: CreateServiceOptions,
		inspect: Parameters<typeof withNextForceUpdate>[1],
	): CreateServiceOptions => {
		const currentImage =
			inspect.Spec?.TaskTemplate && "ContainerSpec" in inspect.Spec.TaskTemplate
				? inspect.Spec.TaskTemplate.ContainerSpec?.Image
				: undefined;
		const preservedImage =
			options?.preservePinnedDigest && application.sourceType !== "docker"
				? preservePinnedDigestOnReload(image, currentImage)
				: undefined;
		const specWithImage: CreateServiceOptions =
			preservedImage &&
			spec.TaskTemplate &&
			"ContainerSpec" in spec.TaskTemplate &&
			spec.TaskTemplate.ContainerSpec
				? {
						...spec,
						TaskTemplate: {
							...spec.TaskTemplate,
							ContainerSpec: {
								...spec.TaskTemplate.ContainerSpec,
								Image: preservedImage,
							},
						},
					}
				: spec;
		return {
			...withNextForceUpdate(specWithImage, inspect),
			// Dokploy sets no service-level labels of its own. A service update
			// replaces the whole spec, so labels added outside Dokploy (e.g.
			// traefik.* for the Swarm provider) are dropped unless carried over.
			Labels: inspect.Spec?.Labels ?? {},
		};
	};

	const mutateService = async () => {
		await createOrUpdateSwarmService({
			docker,
			appName,
			settings,
			authConfig,
			getUpdate,
		});
		return true as const;
	};
	const applied = options?.withServiceMutation
		? await options.withServiceMutation(mutateService)
		: await mutateService();
	if (!applied) return false as const;
};

export const waitForApplicationRollout = (
	appName: string,
	serverId?: string | null,
) =>
	waitForSwarmServiceConvergence(appName, serverId, {
		quietStartAllowanceMs: QUIET_START_ALLOWANCE_MS,
	});

export {
	pickPushedImageDigest,
	preservePinnedDigestOnReload,
	resolvePushedImageRef,
	stripImageTag,
} from "./image-digest";

export const getImageName = async (application: ApplicationNested) => {
	const { appName, sourceType, dockerImage, registry, buildRegistry } =
		application;
	const imageName = `${appName}:latest`;
	if (sourceType === "docker") {
		return dockerImage || "ERROR-NO-IMAGE-PROVIDED";
	}

	if (registry) {
		const r = await findRegistryByIdWithCredentials(registry.registryId);
		return getRegistryTag(r, imageName);
	}
	if (buildRegistry) {
		const r = await findRegistryByIdWithCredentials(buildRegistry.registryId);
		return getRegistryTag(r, imageName);
	}

	return imageName;
};

export const getAuthConfig = async (application: ApplicationNested) => {
	const {
		registry,
		buildRegistry,
		username,
		password,
		sourceType,
		registryUrl,
	} = application;

	if (sourceType === "docker") {
		if (username && password) {
			return {
				password: assertDecrypted(password, "Application registry password"),
				username,
				serveraddress: registryUrl || "",
			};
		}
	} else if (registry) {
		const r = await findRegistryByIdWithCredentials(registry.registryId);
		return {
			password: assertDecrypted(r.password, "Registry password"),
			username: r.username,
			serveraddress: r.registryUrl,
		};
	} else if (buildRegistry) {
		const r = await findRegistryByIdWithCredentials(buildRegistry.registryId);
		return {
			password: assertDecrypted(r.password, "Registry password"),
			username: r.username,
			serveraddress: r.registryUrl,
		};
	}

	return undefined;
};
