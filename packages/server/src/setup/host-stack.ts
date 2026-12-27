import { getDokployVersionData, getUpdateData } from "../services/settings";
import { execAsync } from "../utils/process/execAsync";
import { spawnAsync } from "../utils/process/spawnAsync";
import {
	buildHostStackRows,
	HOST_STACK_UI_COMPONENTS,
	type HostStackRow,
	type HostStackUiComponent,
} from "./host-stack-rows";
import {
	buildComponentUpdateSteps,
	wrapComponentUpdateSteps,
} from "./server-components";

const UPDATE_CHECK_TIMEOUT_MS = 15_000;

const readCommand = async (command: string) => {
	try {
		const { stdout } = await execAsync(command);
		return stdout.trim() || null;
	} catch {
		return null;
	}
};

const checkPanelUpdate = async (currentVersion: string) => {
	let timer: ReturnType<typeof setTimeout> | undefined;
	const timeout = new Promise<null>((resolve) => {
		timer = setTimeout(() => resolve(null), UPDATE_CHECK_TIMEOUT_MS);
	});
	try {
		return await Promise.race([
			getUpdateData(currentVersion).catch(() => null),
			timeout,
		]);
	} finally {
		clearTimeout(timer);
	}
};

export const readHostDockerVersion = () =>
	readCommand("docker version --format '{{.Server.Version}}'");

export const readHostStackRows = async (
	currentVersion: string,
): Promise<HostStackRow[]> => {
	const [docker, traefikImage, postgresImage, update] = await Promise.all([
		readHostDockerVersion(),
		readCommand("docker inspect -f '{{.Config.Image}}' dokploy-traefik"),
		readCommand(
			"docker service inspect dokploy-postgres --format '{{.Spec.TaskTemplate.ContainerSpec.Image}}'",
		),
		checkPanelUpdate(currentVersion),
	]);

	return buildHostStackRows({
		docker,
		traefikImage,
		postgresImage,
		panel: {
			installed: getDokployVersionData(currentVersion).forkVersion,
			latest: update?.latestVersion ?? null,
			updateAvailable: update?.latestVersion ? update.updateAvailable : null,
		},
	});
};

const hostStackSteps = (components: HostStackUiComponent[]) => {
	const selected = HOST_STACK_UI_COMPONENTS.filter((component) =>
		components.includes(component),
	);
	const steps: string[] = [];
	if (selected.includes("traefik")) {
		steps.push(buildComponentUpdateSteps(["traefik"]));
	}
	return steps.join("\n");
};

export const buildHostStackUpdateScript = (
	components: HostStackUiComponent[],
) => wrapComponentUpdateSteps(hostStackSteps(components));

// Callers hold the lock from acquireHostStackUpdateLock for the whole run.
export const updateHostStackComponents = async (
	components: HostStackUiComponent[],
	onData?: (data: string) => void,
) => {
	try {
		await spawnAsync(
			"bash",
			["-c", buildHostStackUpdateScript(components)],
			onData,
			{ stdio: ["ignore", "pipe", "pipe"] },
		);
	} catch (error) {
		const code = (error as { code?: unknown }).code;
		throw new Error(
			typeof code === "number"
				? `Panel host update failed with exit code ${code}`
				: `Panel host update could not start: ${error instanceof Error ? error.message : String(error)}`,
		);
	}
};
