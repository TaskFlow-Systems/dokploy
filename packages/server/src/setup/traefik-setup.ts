import {
	chmodSync,
	existsSync,
	mkdirSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import path from "node:path";
import type {
	Container,
	ContainerCreateOptions,
	CreateServiceOptions,
} from "dockerode";
import { stringify } from "yaml";
import { paths } from "../constants";
import { DOKPLOY_PANEL_PORT } from "../constants/panel-port";
import { findServerById } from "../services/server";
import { writeSecretFileSync } from "../utils/filesystem/secret-file";
import { sleep } from "../utils/process/execAsync";
import { redactSensitiveText } from "../utils/security/redaction";
import { getRemoteDocker } from "../utils/servers/remote-docker";
import type { FileConfig } from "../utils/traefik/file-types";
import type { MainTraefikConfig } from "../utils/traefik/types";
import { PINNED_VERSIONS } from "./component-versions";
import {
	acquireTraefikOperation,
	listTraefikOperationMarkers,
	removeTraefikOperationMarkerFile,
	runningTraefikOperation,
} from "./traefik-operation-lock";

export const TRAEFIK_SSL_PORT =
	Number.parseInt(process.env.TRAEFIK_SSL_PORT!, 10) || 443;
export const TRAEFIK_PORT =
	Number.parseInt(process.env.TRAEFIK_PORT!, 10) || 80;
export const TRAEFIK_HTTP3_PORT =
	Number.parseInt(process.env.TRAEFIK_HTTP3_PORT!, 10) || 443;
export const TRAEFIK_VERSION =
	process.env.TRAEFIK_VERSION || PINNED_VERSIONS.traefik;

export const TRAEFIK_LOG_MAX_SIZE = "20m";
export const TRAEFIK_LOG_MAX_FILE = "5";
export const TRAEFIK_LOG_CONFIG = {
	Type: "json-file",
	Config: {
		"max-size": TRAEFIK_LOG_MAX_SIZE,
		"max-file": TRAEFIK_LOG_MAX_FILE,
	},
} as const satisfies NonNullable<
	NonNullable<ContainerCreateOptions["HostConfig"]>["LogConfig"]
>;
export const TRAEFIK_SWARM_LOG_DRIVER = {
	Name: "json-file",
	Options: {
		"max-size": TRAEFIK_LOG_MAX_SIZE,
		"max-file": TRAEFIK_LOG_MAX_FILE,
	},
} as const satisfies NonNullable<
	NonNullable<CreateServiceOptions["TaskTemplate"]>["LogDriver"]
>;

const traefikContainerOptions = (
	image: string,
	restart: string,
) => `--name dokploy-traefik \
	--restart ${restart} \
	--log-driver json-file --log-opt max-size=${TRAEFIK_LOG_MAX_SIZE} --log-opt max-file=${TRAEFIK_LOG_MAX_FILE} \
	-v /etc/dokploy/traefik/traefik.yml:/etc/traefik/traefik.yml \
	-v /etc/dokploy/traefik/dynamic:/etc/dokploy/traefik/dynamic \
	-v /var/run/docker.sock:/var/run/docker.sock:ro \
	-p ${TRAEFIK_SSL_PORT}:${TRAEFIK_SSL_PORT} \
	-p ${TRAEFIK_HTTP3_PORT}:${TRAEFIK_HTTP3_PORT}/udp \
	${image}`;

export const buildTraefikRunCommand = (version: string) => `
		$SUDO_CMD docker run -d ${traefikContainerOptions(`traefik:v${version}`, "always")}
		$SUDO_CMD docker network connect dokploy-network dokploy-traefik
`;

// Created with no restart policy and not started: networks are attached before the
// ports are taken, and the policy is raised only after the new container runs.
export const buildTraefikCreateWithImage = (image: string) => `
		$SUDO_CMD docker create ${traefikContainerOptions(image, "no")}
`;

export const buildTraefikCreateCommand = (version: string) =>
	buildTraefikCreateWithImage(`traefik:v${version}`);

export const TRAEFIK_MAIN_CONFIG_PATH = "/etc/dokploy/traefik/traefik.yml";

// Traefik closes its listeners first and then waits this long for open connections, and
// a WebSocket never finishes on its own, so with the default 10s any open one meant 10s
// of refused connections on every host. Requests still running after this are cut.
export const TRAEFIK_GRACE_TIMEOUT = "2s";

// A new object each time: stringify writes one shared by two entry points as a YAML alias.
const entryPointTransport = () => ({
	lifeCycle: {
		graceTimeOut: TRAEFIK_GRACE_TIMEOUT,
	},
});

export const HTTP_CHALLENGE_TO_TLS_AWK = String.raw`/^[[:space:]]*httpChallenge:[[:space:]]*$/ {
	match($0, /[^[:space:]]/)
	indent = RSTART - 1
	print substr($0, 1, indent) "tlsChallenge: {}"
	skipping = 1
	next
}
/^[[:space:]]*httpChallenge:[[:space:]]*\{.*\}[[:space:]]*$/ {
	match($0, /[^[:space:]]/)
	print substr($0, 1, RSTART - 1) "tlsChallenge: {}"
	next
}
skipping && /^[[:space:]]*$/ {
	print
	next
}
skipping && /^[[:space:]]*#/ {
	next
}
skipping {
	if (match($0, /[^[:space:]]/) && RSTART - 1 > indent) next
	skipping = 0
}
{ print }
`;

const TLS_CHILD_CHECK_AWK = String.raw`prev_tls && match($0, /[^[:space:]]/) && RSTART - 1 > tls_indent {
	bad = 1
}
{ prev_tls = 0 }
/^[[:space:]]*tlsChallenge: \{\}[[:space:]]*$/ {
	match($0, /[^[:space:]]/)
	tls_indent = RSTART - 1
	prev_tls = 1
}
END { exit bad }
`;

// The step runs as one command so the caller can branch on its status. The config is
// rewritten in place because the Traefik container bind-mounts that file, and the backup
// is recorded before the write so an interrupted or failed write can still be restored.
export const buildTraefikTlsMigrationStep = (
	configPath = TRAEFIK_MAIN_CONFIG_PATH,
) => `traefik_acme_backup=""
traefik_convert_acme_to_tls() {
	local config="${configPath}"
	local backup converted awk_status=0
	local grep_status=0 exists_status=0
	if ! $SUDO_CMD test -e /; then
		grep -Eq '^[[:space:]]*httpChallenge:' "$config" || grep_status=$?
		if [ "$grep_status" -eq 1 ]; then
			return 0
		fi
		echo "Error: could not run test as root. Nothing was changed." >&2
		return 1
	fi
	$SUDO_CMD test -e "$config" || exists_status=$?
	if [ "$exists_status" -eq 1 ]; then
		return 0
	fi
	if [ "$exists_status" -ne 0 ]; then
		echo "Error: could not check $config. Nothing was changed." >&2
		return 1
	fi
	if ! $SUDO_CMD test -f "$config"; then
		echo "Error: $config is not a regular file. Nothing was changed." >&2
		return 1
	fi
	$SUDO_CMD grep -Eq '^[[:space:]]*httpChallenge:' "$config" || grep_status=$?
	if [ "$grep_status" -eq 1 ]; then
		return 0
	fi
	if [ "$grep_status" -ne 0 ]; then
		echo "Error: could not read $config. Nothing was changed." >&2
		return 1
	fi
	backup="$config.bak-$(date -u +%Y%m%d%H%M%S)"
	if ! $SUDO_CMD cp -p "$config" "$backup"; then
		echo "Error: could not back up $config to $backup. The Traefik config was not changed." >&2
		return 1
	fi
	traefik_acme_backup="$backup"
	if ! converted="$(mktemp "\${TMPDIR:-/tmp}/traefik-tls.XXXXXX")"; then
		echo "Error: could not create a temporary file to convert $config. The original config was left unchanged. Previous config saved to $backup" >&2
		return 1
	fi
	$SUDO_CMD awk '${HTTP_CHALLENGE_TO_TLS_AWK}' "$config" > "$converted" || awk_status=$?
	if [ "$awk_status" -ne 0 ]; then
		rm -f "$converted"
		echo "Error: awk exited with status $awk_status while converting $config to tlsChallenge. The original config was left unchanged. Previous config saved to $backup" >&2
		return 1
	fi
	if grep -Fq httpChallenge "$converted" || ! grep -Fq 'tlsChallenge: {}' "$converted"; then
		rm -f "$converted"
		echo "Error: could not convert $config to tlsChallenge. The original config was left unchanged. Previous config saved to $backup" >&2
		return 1
	fi
	if ! awk '${TLS_CHILD_CHECK_AWK}' "$converted"; then
		rm -f "$converted"
		echo "Error: the converted config for $config has lines under tlsChallenge. The original config was left unchanged. Previous config saved to $backup" >&2
		return 1
	fi
	if ! $SUDO_CMD tee "$config" < "$converted" >/dev/null; then
		rm -f "$converted"
		if $SUDO_CMD cp -p "$backup" "$config"; then
			echo "Error: could not write $config. The previous config was restored from $backup" >&2
		else
			echo "Error: could not write $config, and restoring it from $backup failed. Restore it from the backup before starting Traefik." >&2
		fi
		return 1
	fi
	traefik_tls_converted=1
	rm -f "$converted"
	echo "Certificate renewal now uses port 443 (tlsChallenge). Previous config saved to $backup"
}
traefik_convert_acme_to_tls`;

// Line-based, so a hand-edited file keeps its comments and layout. Only ever adds lines,
// and an entry point that already has lifeCycle stays as it is. Prints nothing and exits
// 3 when there is nothing to add, 2 on a form it does not understand.
const ADD_GRACE_TIMEOUT_AWK = String.raw`function indent_of(text) {
	match(text, /[^ ]/)
	return RSTART - 1
}
function ignorable(text) {
	return text ~ /^[[:space:]]*(#.*)?$/
}
function next_content(from,    index_) {
	for (index_ = from; index_ <= total; index_++) {
		if (!ignorable(lines[index_])) return index_
	}
	return 0
}
function key_of(text) {
	text = tolower(text)
	sub(/^ +/, "", text)
	return text
}
function pad(count,    text) {
	text = ""
	while (length(text) < count) text = text " "
	return text
}
{
	lines[NR] = $0
	total = NR
}
END {
	start = 0
	for (i = 1; i <= total; i++) {
		if (tolower(lines[i]) ~ /^entrypoints:[[:space:]]*(#.*)?$/) {
			start = i
			break
		}
		if (tolower(lines[i]) ~ /^entrypoints:/) exit 2
	}
	if (!start) exit 3
	entry_indent = -1
	entries = 0
	changed = 0
	for (i = start + 1; i <= total; i++) {
		if (ignorable(lines[i])) continue
		level = indent_of(lines[i])
		if (level == 0) break
		if (entry_indent < 0) entry_indent = level
		if (level < entry_indent || lines[i] ~ /<</) exit 2
		if (level > entry_indent) continue
		if (lines[i] !~ /^ +"?[A-Za-z0-9_-]+"?:[[:space:]]*(#.*)?$/) exit 2
		entries++
		first = next_content(i + 1)
		if (!first || indent_of(lines[first]) <= entry_indent) exit 2
		body = indent_of(lines[first])
		step = body - entry_indent
		transport = 0
		for (j = first; j <= total; j++) {
			if (ignorable(lines[j])) continue
			if (indent_of(lines[j]) <= entry_indent) break
			if (indent_of(lines[j]) == body && key_of(lines[j]) ~ /^transport:/) {
				transport = j
				break
			}
		}
		if (!transport) {
			after[i] = pad(body) "transport:\n" pad(body + step) "lifeCycle:\n" pad(body + 2 * step) "graceTimeOut: ${TRAEFIK_GRACE_TIMEOUT}"
			changed = 1
			continue
		}
		if (key_of(lines[transport]) !~ /^transport:[[:space:]]*(#.*)?$/) exit 2
		first = next_content(transport + 1)
		if (!first || indent_of(lines[first]) <= body) exit 2
		child = indent_of(lines[first])
		has_life_cycle = 0
		for (j = first; j <= total; j++) {
			if (ignorable(lines[j])) continue
			if (indent_of(lines[j]) <= body) break
			if (indent_of(lines[j]) == child && key_of(lines[j]) ~ /^lifecycle:/) has_life_cycle = 1
		}
		if (has_life_cycle) continue
		after[transport] = pad(child) "lifeCycle:\n" pad(child + step) "graceTimeOut: ${TRAEFIK_GRACE_TIMEOUT}"
		changed = 1
	}
	if (!entries) exit 2
	if (!changed) exit 3
	for (i = 1; i <= total; i++) {
		print lines[i]
		if (i in after) print after[i]
	}
}
`;

// Traefik reads this file only when it starts, so this needs no restart and changes
// nothing until the next one. The Traefik being stopped then still waits the old 10s;
// the restart after that is the first short one. It fails only when the file is damaged,
// so a Traefik that still holds a good config in memory is not replaced.
export const buildTraefikGraceTimeoutStep = (
	configPath = TRAEFIK_MAIN_CONFIG_PATH,
) => `traefik_add_grace_timeout() {
	local config="${configPath}"
	local backup updated awk_status=0
	if ! $SUDO_CMD test -f "$config"; then
		return 0
	fi
	local manual="Traefik keeps waiting 10s on a restart; to change that, add transport.lifeCycle.graceTimeOut: ${TRAEFIK_GRACE_TIMEOUT} to each entry point by hand."
	if ! updated="$(mktemp "\${TMPDIR:-/tmp}/traefik-grace.XXXXXX")"; then
		echo "Warning: could not create a temporary file to update $config. $manual" >&2
		return 0
	fi
	$SUDO_CMD awk '${ADD_GRACE_TIMEOUT_AWK}' "$config" > "$updated" || awk_status=$?
	if [ "$awk_status" -ne 0 ]; then
		rm -f "$updated"
		if [ "$awk_status" -ne 3 ]; then
			echo "Warning: the entry points in $config have a form that cannot be updated automatically, so it was left unchanged. $manual" >&2
		fi
		return 0
	fi
	backup="$config.bak-grace-$(date -u +%Y%m%d%H%M%S)"
	if ! $SUDO_CMD cp -p "$config" "$backup"; then
		rm -f "$updated"
		echo "Warning: could not back up $config, so it was left unchanged. $manual" >&2
		return 0
	fi
	if ! $SUDO_CMD tee "$config" < "$updated" >/dev/null; then
		rm -f "$updated"
		if $SUDO_CMD cp -p "$backup" "$config"; then
			echo "Warning: could not write $config, so the previous config was restored from $backup. $manual" >&2
			return 0
		fi
		echo "Error: could not write $config, and restoring it from $backup failed. Restore it from the backup before starting Traefik." >&2
		return 1
	fi
	rm -f "$updated"
	echo "Traefik will wait at most ${TRAEFIK_GRACE_TIMEOUT} on a stop, from the restart after next. Previous config saved to $backup"
}
traefik_add_grace_timeout`;

export interface TraefikOptions {
	env?: string[];
	serverId?: string;
	additionalPorts?: {
		targetPort: number;
		publishedPort: number;
		protocol?: string;
	}[];
}

// Host port 80 is never published, even when a stored port list still contains it.
const withoutHostPort80 = (ports: TraefikOptions["additionalPorts"] = []) =>
	ports.filter((port) => port.publishedPort !== 80);

// Overlapping recreates and restores of one server would remove each other's containers;
// kept on globalThis so server.ts (esbuild) and Next.js chunks share one queue.
const globalForTraefikQueue = globalThis as unknown as {
	traefikRecreateQueue?: Map<string, Promise<void>>;
};

if (!globalForTraefikQueue.traefikRecreateQueue) {
	globalForTraefikQueue.traefikRecreateQueue = new Map<string, Promise<void>>();
}

const recreateQueue = globalForTraefikQueue.traefikRecreateQueue;

export const initializeStandaloneTraefik = (options: TraefikOptions = {}) =>
	runQueued(options.serverId, () => recreateStandaloneTraefik(options));

const runQueued = (serverId: string | undefined, task: () => Promise<void>) => {
	const key = serverId ?? "local";
	const run = (recreateQueue.get(key) ?? Promise.resolve()).then(task);
	// So a hung Docker call can't block later recreates.
	const settled = Promise.race([run.catch(() => {}), sleep(5 * 60_000)]).then(
		() => {},
	);
	recreateQueue.set(key, settled);
	void settled.then(() => {
		if (recreateQueue.get(key) === settled) {
			recreateQueue.delete(key);
		}
	});
	return run;
};

const recreateStandaloneTraefik = async ({
	env,
	serverId,
	additionalPorts = [],
}: TraefikOptions) => {
	const { MAIN_TRAEFIK_PATH, DYNAMIC_TRAEFIK_PATH } = paths(!!serverId);
	const imageName = `traefik:v${TRAEFIK_VERSION}`;
	const containerName = "dokploy-traefik";

	const publishable = withoutHostPort80(additionalPorts);

	const exposedPorts: Record<string, {}> = {
		[`${TRAEFIK_SSL_PORT}/tcp`]: {},
		[`${TRAEFIK_HTTP3_PORT}/udp`]: {},
	};

	const portBindings: Record<string, Array<{ HostPort: string }>> = {
		[`${TRAEFIK_SSL_PORT}/tcp`]: [{ HostPort: TRAEFIK_SSL_PORT.toString() }],
		[`${TRAEFIK_HTTP3_PORT}/udp`]: [
			{ HostPort: TRAEFIK_HTTP3_PORT.toString() },
		],
	};

	const enableDashboard = publishable.some((port) => port.targetPort === 8080);

	if (enableDashboard) {
		exposedPorts["8080/tcp"] = {};
		portBindings["8080/tcp"] = [{ HostPort: "8080" }];
	}

	for (const port of publishable) {
		const portKey = `${port.targetPort}/${port.protocol ?? "tcp"}`;
		exposedPorts[portKey] = {};
		portBindings[portKey] = [{ HostPort: port.publishedPort.toString() }];
	}

	const settings: ContainerCreateOptions = {
		name: NEXT_TRAEFIK_CONTAINER,
		Image: imageName,
		NetworkingConfig: {
			EndpointsConfig: {
				"dokploy-network": {},
			},
		},
		ExposedPorts: exposedPorts,
		HostConfig: {
			RestartPolicy: {
				Name: "always",
			},
			LogConfig: {
				Type: TRAEFIK_LOG_CONFIG.Type,
				Config: { ...TRAEFIK_LOG_CONFIG.Config },
			},
			Binds: [
				`${MAIN_TRAEFIK_PATH}/traefik.yml:/etc/traefik/traefik.yml`,
				`${DYNAMIC_TRAEFIK_PATH}:/etc/dokploy/traefik/dynamic`,
				"/var/run/docker.sock:/var/run/docker.sock",
			],
			PortBindings: portBindings,
		},
		Env: env,
	};

	const docker = await getRemoteDocker(serverId);
	await restoreBackupTraefik(serverId);
	await ensureTraefikImage(serverId);

	// Kept until the new container stays up, so it can be restored on failure.
	const currentInfo = await docker
		.getContainer(containerName)
		.inspect()
		.catch(() => null);
	const current = currentInfo ? docker.getContainer(currentInfo.Id) : null;
	const otherNetworks = Object.entries(
		currentInfo?.NetworkSettings?.Networks ?? {},
	).filter(([name]) => name !== "dokploy-network");

	let created: Container | undefined;
	let movedAside = false;
	try {
		// Created first so an interrupted update can be detected.
		created = await docker.createContainer(settings);
		for (const [, endpoint] of otherNetworks) {
			await docker.getNetwork(endpoint.NetworkID).connect({
				Container: created.id,
				EndpointConfig: { Aliases: endpoint.Aliases },
			});
		}
		if (current) {
			await docker
				.getContainer(PREVIOUS_TRAEFIK_CONTAINER)
				.remove({ force: true })
				.catch(() => {});
			// Docker has released the published ports by the time stop returns.
			await current.stop().catch(() => {});
			await current.rename({ name: PREVIOUS_TRAEFIK_CONTAINER });
			movedAside = true;
		}
		await created.rename({ name: containerName });
		await created.start();
		await waitUntilStable(created);
	} catch (error) {
		if (!current) {
			await created?.remove({ force: true }).catch(() => {});
			console.log("Traefik Not Found: Starting ", error);
			return;
		}
		if (!movedAside) {
			const now = await current.inspect().catch(() => null);
			if (currentInfo?.State.Running && !now?.State.Running) {
				await current.start();
			}
			await created?.remove({ force: true }).catch(() => {});
			throw error;
		}
		await created?.remove({ force: true }).catch(() => {});
		const reason = error instanceof Error ? error.message : String(error);
		try {
			await current.rename({ name: containerName });
			if (currentInfo?.State.Running) {
				await current.start();
			}
		} catch (restoreError) {
			throw new Error(
				`${reason}. Restoring the previous Traefik also failed: ${restoreError instanceof Error ? restoreError.message : restoreError}`,
			);
		}
		throw new Error(`${reason}. The previous Traefik was restored.`);
	}

	await current?.remove({ force: true }).catch(() => {});
	console.log("Traefik Started ✅");
};

const NEXT_TRAEFIK_CONTAINER = "dokploy-traefik-next";
const PREVIOUS_TRAEFIK_CONTAINER = "dokploy-traefik-previous";

export const TRAEFIK_STARTUP_RESTORE_SSH_TIMEOUT_MS = 15_000;

export interface RestoreTraefikOptions {
	timeoutMs?: number;
	targetLabel?: string;
	deadlineAt?: number;
}

interface TraefikInspectLike {
	Id: string;
	Created?: string;
	State: {
		Running: boolean;
		Status?: string;
		Error?: string;
	};
	Config?: {
		Image?: string;
		Env?: string[] | null;
	};
	HostConfig?: {
		PortBindings?: Record<string, Array<{ HostPort?: string }> | null> | null;
	};
}

const shortContainerId = (id: string) => id.slice(0, 12);

const formatPortBindings = (
	portBindings?: Record<string, Array<{ HostPort?: string }> | null> | null,
): string[] => {
	if (!portBindings) return [];
	const formatted: string[] = [];
	for (const [containerPort, bindings] of Object.entries(portBindings)) {
		if (!bindings || bindings.length === 0) continue;
		for (const binding of bindings) {
			if (!binding?.HostPort) continue;
			const targetPort = containerPort.split("/")[0];
			formatted.push(
				binding.HostPort === targetPort
					? containerPort
					: `${binding.HostPort}->${containerPort}`,
			);
		}
	}
	return [...new Set(formatted)].sort();
};

const describeUnappliedChanges = (
	abortedInfo: TraefikInspectLike | null,
	activeInfo: TraefikInspectLike | null,
): string => {
	if (!abortedInfo) return "";
	const details: string[] = [];
	const abortedPorts = formatPortBindings(abortedInfo.HostConfig?.PortBindings);
	const activePorts = formatPortBindings(activeInfo?.HostConfig?.PortBindings);
	const activePortSet = new Set(activePorts);
	const abortedPortSet = new Set(abortedPorts);
	const unappliedPorts = abortedPorts.filter(
		(port) => !activePortSet.has(port),
	);
	const keptPorts = activePorts.filter((port) => !abortedPortSet.has(port));
	if (unappliedPorts.length > 0) {
		details.push(`unapplied ports: ${unappliedPorts.join(", ")}`);
	}
	if (keptPorts.length > 0) {
		details.push(`port removals not applied: ${keptPorts.join(", ")}`);
	}
	if (
		abortedInfo.Config?.Image &&
		activeInfo?.Config?.Image &&
		abortedInfo.Config.Image !== activeInfo.Config.Image
	) {
		details.push(`unapplied image: ${abortedInfo.Config.Image}`);
	}
	const abortedEnv = [...(abortedInfo.Config?.Env ?? [])].sort();
	const activeEnv = [...(activeInfo?.Config?.Env ?? [])].sort();
	if (
		abortedEnv.length !== activeEnv.length ||
		abortedEnv.some((entry, idx) => entry !== activeEnv[idx])
	) {
		// Env entries may hold DNS provider tokens, so only note that they differed.
		details.push("environment variables differed");
	}
	return details.length > 0 ? ` Not applied: ${details.join("; ")}.` : "";
};

const withTimeout = async <T>(
	promise: Promise<T>,
	timeoutMs: number,
	message: string,
	onTimeout?: () => void,
): Promise<T> => {
	let timer: ReturnType<typeof setTimeout> | undefined;
	const deadline = new Promise<never>((_, reject) => {
		timer = setTimeout(() => {
			onTimeout?.();
			reject(new Error(message));
		}, timeoutMs);
	});
	return Promise.race([promise, deadline]).finally(() => {
		if (timer !== undefined) {
			clearTimeout(timer);
		}
	});
};

const isServerNotFoundError = (error: unknown): boolean =>
	typeof error === "object" &&
	error !== null &&
	"code" in error &&
	(error as { code?: unknown }).code === "NOT_FOUND";

const isDockerNotFoundError = (error: unknown): boolean =>
	(error as { statusCode?: number } | null)?.statusCode === 404;

export const restoreInterruptedTraefik = (
	serverId?: string,
	options?: RestoreTraefikOptions,
) => {
	const deadlineAt =
		options?.deadlineAt ??
		(options?.timeoutMs !== undefined
			? Date.now() + options.timeoutMs
			: undefined);
	return runQueued(serverId, () =>
		restoreBackupTraefik(serverId, { ...options, deadlineAt }),
	);
};

export const restoreInterruptedTraefikOnStartup = async (options?: {
	sshTimeoutMs?: number;
}) => {
	const sshTimeoutMs =
		options?.sshTimeoutMs ?? TRAEFIK_STARTUP_RESTORE_SSH_TIMEOUT_MS;
	const markers = listTraefikOperationMarkers();
	const remoteMarkers = markers.filter(
		(entry) => entry.marker && entry.marker.serverId !== null,
	);
	const invalidMarkers = markers.filter((entry) => entry.marker === null);

	for (const entry of invalidMarkers) {
		console.warn(
			`[traefik-restore] removing unreadable operation marker ${entry.fileName}`,
		);
		removeTraefikOperationMarkerFile(entry.filePath);
	}

	const errors: string[] = [];

	const releasePanelLock = acquireTraefikOperation(null, "startup recovery", {
		writeMarker: false,
	});
	if (!releasePanelLock) {
		console.log(
			`[traefik-restore] panel: skipping startup restore because Traefik is busy (${runningTraefikOperation(null)})`,
		);
	} else {
		try {
			const currentLocalMarkers = listTraefikOperationMarkers().filter(
				(entry) => entry.marker && entry.marker.serverId === null,
			);
			await restoreInterruptedTraefik(undefined, { targetLabel: "panel" });
			for (const entry of currentLocalMarkers) {
				removeTraefikOperationMarkerFile(entry.filePath);
			}
		} catch (error) {
			const message = redactSensitiveText(
				error instanceof Error ? error.message : String(error),
			);
			console.error(`[traefik-restore] panel: restore failed: ${message}`);
			errors.push(`panel: ${message}`);
		} finally {
			releasePanelLock();
		}
	}

	const remoteServerIds = [
		...new Set(
			remoteMarkers
				.map((entry) => entry.marker?.serverId)
				.filter((id): id is string => Boolean(id)),
		),
	];

	// Recover marked remote servers in parallel so one unreachable host never delays another.
	await Promise.all(
		remoteServerIds.map(async (serverId) => {
			const releaseLock = acquireTraefikOperation(
				serverId,
				"startup recovery",
				{ writeMarker: false },
			);
			if (!releaseLock) {
				console.log(
					`[traefik-restore] server ${serverId}: skipping startup restore because Traefik is busy (${runningTraefikOperation(serverId)})`,
				);
				return;
			}

			let handedToWork = false;
			try {
				const currentEntries = listTraefikOperationMarkers().filter(
					(entry) => entry.marker?.serverId === serverId,
				);
				if (currentEntries.length === 0) {
					return;
				}

				let serverName: string | undefined;
				try {
					const serverRecord = await findServerById(serverId);
					serverName = serverRecord.name;
				} catch (error) {
					if (isServerNotFoundError(error)) {
						for (const entry of currentEntries) {
							console.log(
								`[traefik-restore] removing orphaned operation marker for missing server ${serverId} (${entry.fileName})`,
							);
							removeTraefikOperationMarkerFile(entry.filePath);
						}
						return;
					}
					const message = redactSensitiveText(
						error instanceof Error ? error.message : String(error),
					);
					console.error(
						`[traefik-restore] server ${serverId}: lookup failed: ${message}`,
					);
					errors.push(`server ${serverId}: ${message}`);
					return;
				}

				const targetLabel = serverName
					? `server ${serverName} (${serverId})`
					: `server ${serverId}`;
				const deadlineAt = Date.now() + sshTimeoutMs;
				let timedOut = false;

				const restoreWork = restoreInterruptedTraefik(serverId, {
					timeoutMs: sshTimeoutMs,
					targetLabel,
					deadlineAt,
				})
					.then(
						() => {
							for (const entry of currentEntries) {
								removeTraefikOperationMarkerFile(entry.filePath);
							}
							if (timedOut) {
								console.log(
									`[traefik-restore] ${targetLabel}: restore completed after startup wait timed out; removed operation marker.`,
								);
							}
						},
						(error) => {
							if (timedOut) {
								const message = redactSensitiveText(
									error instanceof Error ? error.message : String(error),
								);
								console.error(
									`[traefik-restore] ${targetLabel}: restore failed after startup wait timed out: ${message}`,
								);
								return;
							}
							throw error;
						},
					)
					.finally(() => {
						releaseLock();
					});
				handedToWork = true;

				try {
					await withTimeout(
						restoreWork,
						sshTimeoutMs,
						`SSH restore timed out after ${sshTimeoutMs}ms`,
						() => {
							timedOut = true;
						},
					);
				} catch (error) {
					const message = redactSensitiveText(
						error instanceof Error ? error.message : String(error),
					);
					console.error(
						`[traefik-restore] ${targetLabel}: restore failed: ${message}`,
					);
					errors.push(`${targetLabel}: ${message}`);
				}
			} finally {
				if (!handedToWork) {
					releaseLock();
				}
			}
		}),
	);

	if (errors.length > 0) {
		throw new Error(errors.join("; "));
	}
};

// At boot Docker starts Traefik once, often before the swarm network exists,
// and never retries (#5960). Dokploy runs on that network, so it exists now.
// A start error tells that failure apart from a Traefik stopped on purpose.
export const startTraefikAfterFailedBoot = () =>
	runQueued(undefined, async () => {
		const docker = await getRemoteDocker();
		const container = docker.getContainer("dokploy-traefik");
		const info = await container.inspect().catch((error: unknown) => {
			if (isDockerNotFoundError(error)) {
				return null;
			}
			throw error;
		});
		if (!info || info.State.Running || !info.State.Error) return;
		await container.start();
		console.log("Started Traefik after it failed to start at boot");
	});

// Undoes an update interrupted by a Dokploy restart.
const restoreBackupTraefik = async (
	serverId?: string,
	options?: RestoreTraefikOptions,
) => {
	const checkDeadlineBeforeMutation = () => {
		if (options?.deadlineAt !== undefined && Date.now() >= options.deadlineAt) {
			throw new Error(
				`SSH restore timed out after ${options.timeoutMs ?? TRAEFIK_STARTUP_RESTORE_SSH_TIMEOUT_MS}ms before applying changes`,
			);
		}
	};
	checkDeadlineBeforeMutation();

	const docker =
		options?.timeoutMs !== undefined
			? await getRemoteDocker(serverId, { timeoutMs: options.timeoutMs })
			: await getRemoteDocker(serverId);
	const target =
		options?.targetLabel ?? (serverId ? `server ${serverId}` : "panel");
	const inspect = (name: string): Promise<TraefikInspectLike | null> =>
		docker
			.getContainer(name)
			.inspect()
			.catch((error: unknown) => {
				if (isDockerNotFoundError(error)) {
					return null;
				}
				throw error;
			}) as Promise<TraefikInspectLike | null>;
	const nextInfo = await inspect(NEXT_TRAEFIK_CONTAINER);
	const backupInfo = await inspect(PREVIOUS_TRAEFIK_CONTAINER);
	if (!nextInfo && !backupInfo) {
		return;
	}
	let currentInfo = await inspect("dokploy-traefik");
	// Check once after reading state and before mutating; stopping mid-way would leave Traefik down.
	checkDeadlineBeforeMutation();
	let removedUnstarted: TraefikInspectLike | null = null;
	if (currentInfo?.State.Status === "created" && backupInfo) {
		removedUnstarted = currentInfo;
		await docker.getContainer(currentInfo.Id).remove({ force: true });
		console.log(
			`[traefik-restore] ${target}: removed unstarted dokploy-traefik (${shortContainerId(currentInfo.Id)}) left by an interrupted recreate.`,
		);
		currentInfo = null;
	}
	if (currentInfo) {
		if (nextInfo) {
			const unapplied = describeUnappliedChanges(nextInfo, currentInfo);
			if (!currentInfo.State.Running) {
				await docker.getContainer(currentInfo.Id).start();
				await docker.getContainer(nextInfo.Id).remove({ force: true });
				console.log(
					`[traefik-restore] ${target}: interrupted recreate aborted; started previous dokploy-traefik (${shortContainerId(currentInfo.Id)}) and removed ${NEXT_TRAEFIK_CONTAINER} (${shortContainerId(nextInfo.Id)}).${unapplied}`,
				);
			} else {
				await docker.getContainer(nextInfo.Id).remove({ force: true });
				console.log(
					`[traefik-restore] ${target}: interrupted recreate aborted before stop; kept running dokploy-traefik (${shortContainerId(currentInfo.Id)}) and removed ${NEXT_TRAEFIK_CONTAINER} (${shortContainerId(nextInfo.Id)}).${unapplied}`,
				);
			}
		} else if (backupInfo && currentInfo.State.Running) {
			await docker.getContainer(backupInfo.Id).remove({ force: true });
			console.log(
				`[traefik-restore] ${target}: recreate already took effect on dokploy-traefik (${shortContainerId(currentInfo.Id)}); removed stale ${PREVIOUS_TRAEFIK_CONTAINER} (${shortContainerId(backupInfo.Id)}).`,
			);
		}
		return;
	}
	if (backupInfo) {
		const backup = docker.getContainer(backupInfo.Id);
		if (backupInfo.State.Running) {
			await backup.stop().catch(() => {});
		}
		try {
			await backup.rename({ name: "dokploy-traefik" });
		} finally {
			await backup.start();
		}
		if (nextInfo) {
			await docker.getContainer(nextInfo.Id).remove({ force: true });
		}
		const unapplied = describeUnappliedChanges(
			nextInfo ?? removedUnstarted,
			backupInfo,
		);
		console.log(
			`[traefik-restore] ${target}: restored ${PREVIOUS_TRAEFIK_CONTAINER} (${shortContainerId(backupInfo.Id)}) as dokploy-traefik and started it${nextInfo ? `; removed ${NEXT_TRAEFIK_CONTAINER} (${shortContainerId(nextInfo.Id)})` : ""}.${unapplied}`,
		);
		return;
	}
	if (nextInfo) {
		await docker.getContainer(nextInfo.Id).remove({ force: true });
		const unapplied = describeUnappliedChanges(nextInfo, null);
		console.log(
			`[traefik-restore] ${target}: removed orphaned ${NEXT_TRAEFIK_CONTAINER} (${shortContainerId(nextInfo.Id)}).${unapplied}`,
		);
	}
};

// docker.pull resolves before the download ends and reports errors in the stream.
export const ensureTraefikImage = async (serverId?: string) => {
	const imageName = `traefik:v${TRAEFIK_VERSION}`;
	const docker = await getRemoteDocker(serverId);
	const image = docker.getImage(imageName);
	if (
		await image.inspect().then(
			() => true,
			() => false,
		)
	) {
		return;
	}
	const stream = await docker.pull(imageName);
	await new Promise<void>((resolve, reject) => {
		docker.modem.followProgress(
			stream,
			(error: Error | null, events: { error?: string }[] = []) => {
				const failed = events.find((event) => event.error);
				if (error || failed) {
					reject(error ?? new Error(failed?.error));
				} else {
					resolve();
				}
			},
		);
	});
	await image.inspect();
};

// restart: always hides a container that exits on start.
const waitUntilStable = async (container: Container) => {
	await sleep(3000);
	const first = await container.inspect();
	await sleep(2000);
	const second = await container.inspect();
	if (
		second.State.Running &&
		second.State.StartedAt === first.State.StartedAt
	) {
		return;
	}
	const logs = await container
		.logs({ stdout: true, stderr: true, tail: 5 })
		.catch(() => null);
	const lastLine = logs ? lastLogLine(logs) : "";
	throw new Error(
		`The new Traefik container stopped right after starting${lastLine ? `: ${lastLine}` : ""}`,
	);
};

const ANSI_COLOR = new RegExp(`${String.fromCharCode(27)}\\[[0-9;]*m`, "g");

// Non-TTY container logs come in frames with an 8-byte header.
export const lastLogLine = (logs: Buffer) => {
	let text = "";
	for (let offset = 0; offset + 8 <= logs.length; ) {
		const size = logs.readUInt32BE(offset + 4);
		text += logs.subarray(offset + 8, offset + 8 + size).toString();
		offset += 8 + size;
	}
	const lines = text.replace(ANSI_COLOR, "").trim().split("\n");
	return (lines.at(-1) ?? "").trim().slice(0, 300);
};

export const initializeTraefikService = async ({
	env,
	additionalPorts = [],
	serverId,
}: TraefikOptions) => {
	const { MAIN_TRAEFIK_PATH, DYNAMIC_TRAEFIK_PATH } = paths(!!serverId);
	const imageName = `traefik:v${TRAEFIK_VERSION}`;
	const appName = "dokploy-traefik";

	const settings: CreateServiceOptions = {
		Name: appName,
		TaskTemplate: {
			ContainerSpec: {
				Image: imageName,
				Env: env,
				Mounts: [
					{
						Type: "bind",
						Source: `${MAIN_TRAEFIK_PATH}/traefik.yml`,
						Target: "/etc/traefik/traefik.yml",
					},
					{
						Type: "bind",
						Source: DYNAMIC_TRAEFIK_PATH,
						Target: "/etc/dokploy/traefik/dynamic",
					},
					{
						Type: "bind",
						Source: "/var/run/docker.sock",
						Target: "/var/run/docker.sock",
					},
				],
			},
			LogDriver: {
				Name: TRAEFIK_SWARM_LOG_DRIVER.Name,
				Options: { ...TRAEFIK_SWARM_LOG_DRIVER.Options },
			},
			Networks: [{ Target: "dokploy-network" }],
			Placement: {
				Constraints: ["node.role==manager"],
			},
		},
		Mode: {
			Replicated: {
				Replicas: 1,
			},
		},
		EndpointSpec: {
			Ports: [
				{
					TargetPort: 443,
					PublishedPort: TRAEFIK_SSL_PORT,
					PublishMode: "host",
					Protocol: "tcp",
				},
				{
					TargetPort: 443,
					PublishedPort: TRAEFIK_SSL_PORT,
					PublishMode: "host",
					Protocol: "udp",
				},

				...withoutHostPort80(additionalPorts).map((port) => ({
					TargetPort: port.targetPort,
					PublishedPort: port.publishedPort,
					Protocol: port.protocol as "tcp" | "udp" | "sctp" | undefined,
					PublishMode: "host" as const,
				})),
			],
		},
	};
	const docker = await getRemoteDocker(serverId);
	try {
		const service = docker.getService(appName);
		const inspect = await service.inspect();

		await service.update({
			version: Number.parseInt(inspect.Version.Index, 10),
			...settings,
			TaskTemplate: {
				...settings.TaskTemplate,
				ForceUpdate: inspect.Spec.TaskTemplate.ForceUpdate + 1,
			},
		});
		console.log("Traefik Updated ✅");
	} catch {
		await docker.createService(settings);
		console.log("Traefik Started ✅");
	}
};

const LOCALHOST_ROUTER_NAME = "dokploy-router-app";
const LOCALHOST_ROUTER = {
	rule: "Host(`dokploy.docker.localhost`) && PathPrefix(`/`)",
	service: "dokploy-service-app",
	entryPoints: ["web"],
};

// An existing dokploy.yml is never read or rewritten here: it may carry the
// owner's own edits, and a rewrite at start would drop its comments.
export const createDefaultServerTraefikConfig = () => {
	const { DYNAMIC_TRAEFIK_PATH } = paths();
	const configFilePath = path.join(DYNAMIC_TRAEFIK_PATH, "dokploy.yml");
	const isProduction = process.env.NODE_ENV === "production";

	if (existsSync(configFilePath)) {
		console.log("Default traefik config already exists");
		return;
	}

	const appName = "dokploy";
	const serviceURLDefault = `http://${appName}:${DOKPLOY_PANEL_PORT}`;
	const config: FileConfig = {
		http: {
			// Traefik rejects an empty `routers: {}` and then loads none of the dynamic files.
			...(isProduction
				? {}
				: { routers: { [LOCALHOST_ROUTER_NAME]: { ...LOCALHOST_ROUTER } } }),
			services: {
				[`${appName}-service-app`]: {
					loadBalancer: {
						servers: [{ url: serviceURLDefault }],
						passHostHeader: true,
					},
				},
			},
		},
	};

	const yamlStr = stringify(config);
	mkdirSync(DYNAMIC_TRAEFIK_PATH, { recursive: true });
	writeSecretFileSync(
		path.join(DYNAMIC_TRAEFIK_PATH, `${appName}.yml`),
		yamlStr,
	);
};

export const getDefaultTraefikConfig = () => {
	const configObject: MainTraefikConfig = {
		global: {
			sendAnonymousUsage: false,
		},
		providers: {
			...(process.env.NODE_ENV === "development"
				? {
						docker: {
							defaultRule:
								"Host(`{{ trimPrefix `/` .Name }}.docker.localhost`)",
						},
					}
				: {
						swarm: {
							exposedByDefault: false,
							watch: true,
						},
						docker: {
							exposedByDefault: false,
							watch: true,
							network: "dokploy-network",
						},
					}),
			file: {
				directory: "/etc/dokploy/traefik/dynamic",
				watch: true,
			},
		},
		entryPoints: {
			web: {
				address: `:${TRAEFIK_PORT}`,
				transport: entryPointTransport(),
			},
			websecure: {
				address: `:${TRAEFIK_SSL_PORT}`,
				transport: entryPointTransport(),
				http3: {
					advertisedPort: TRAEFIK_HTTP3_PORT,
				},
				...(process.env.NODE_ENV === "production" && {
					http: {
						tls: {
							certResolver: "letsencrypt",
						},
					},
				}),
			},
		},
		api: {
			insecure: true,
		},
		...(process.env.NODE_ENV === "production" && {
			certificatesResolvers: {
				letsencrypt: {
					acme: {
						email: "test@localhost.com",
						storage: "/etc/dokploy/traefik/dynamic/acme.json",
						tlsChallenge: {},
					},
				},
			},
		}),
	};

	const yamlStr = stringify(configObject);

	return yamlStr;
};

export const getDefaultServerTraefikConfig = (withSwarmProvider = true) => {
	const configObject: MainTraefikConfig = {
		providers: {
			...(withSwarmProvider && {
				swarm: {
					exposedByDefault: false,
					watch: true,
				},
			}),
			docker: {
				exposedByDefault: false,
				watch: true,
				network: "dokploy-network",
			},
			file: {
				directory: "/etc/dokploy/traefik/dynamic",
				watch: true,
			},
		},
		entryPoints: {
			web: {
				address: `:${TRAEFIK_PORT}`,
				transport: entryPointTransport(),
			},
			websecure: {
				address: `:${TRAEFIK_SSL_PORT}`,
				transport: entryPointTransport(),
				http3: {
					advertisedPort: TRAEFIK_HTTP3_PORT,
				},
				http: {
					tls: {
						certResolver: "letsencrypt",
					},
				},
			},
		},
		api: {
			insecure: true,
		},
		certificatesResolvers: {
			letsencrypt: {
				acme: {
					email: "test@localhost.com",
					storage: "/etc/dokploy/traefik/dynamic/acme.json",
					tlsChallenge: {},
				},
			},
		},
	};

	const yamlStr = stringify(configObject);

	return yamlStr;
};

export const createDefaultTraefikConfig = () => {
	const { MAIN_TRAEFIK_PATH, DYNAMIC_TRAEFIK_PATH } = paths();
	const mainConfig = path.join(MAIN_TRAEFIK_PATH, "traefik.yml");
	const acmeJsonPath = path.join(DYNAMIC_TRAEFIK_PATH, "acme.json");

	if (existsSync(acmeJsonPath)) {
		chmodSync(acmeJsonPath, "600");
	}

	// Create the traefik directory first
	mkdirSync(MAIN_TRAEFIK_PATH, { recursive: true });

	// Check if traefik.yml exists and handle the case where it might be a directory
	if (existsSync(mainConfig)) {
		const stats = statSync(mainConfig);
		if (stats.isDirectory()) {
			// If traefik.yml is a directory, remove it
			console.log("Found traefik.yml as directory, removing it...");
			rmSync(mainConfig, { recursive: true, force: true });
		} else if (stats.isFile()) {
			console.log("Main config already exists");
			return;
		}
	}

	const yamlStr = getDefaultTraefikConfig();
	writeFileSync(mainConfig, yamlStr, "utf8");
	console.log("Traefik config created successfully");
};

export const getDefaultMiddlewares = () => {
	const defaultMiddlewares = {
		http: {
			middlewares: {
				"redirect-to-https": {
					redirectScheme: {
						scheme: "https",
						permanent: true,
					},
				},
			},
		},
	};
	const yamlStr = stringify(defaultMiddlewares);
	return yamlStr;
};
export const createDefaultMiddlewares = () => {
	const { DYNAMIC_TRAEFIK_PATH } = paths();
	const middlewaresPath = path.join(DYNAMIC_TRAEFIK_PATH, "middlewares.yml");
	if (existsSync(middlewaresPath)) {
		chmodSync(middlewaresPath, "600");
		console.log("Default middlewares already exists");
		return;
	}
	const yamlStr = getDefaultMiddlewares();
	mkdirSync(DYNAMIC_TRAEFIK_PATH, { recursive: true });
	writeSecretFileSync(middlewaresPath, yamlStr);
};

export const PROBE_SHIELD_FILE = "probe-shield.yml";

// MaxInt32 - 1000: Traefik reserves the top 1000 priorities for its own routers, and
// this is the highest value a user router may take on 32-bit builds too.
export const PROBE_SHIELD_PRIORITY = 2147482647;

// Traefik keeps %2F encoded in the path it matches and decodes %5C to a backslash,
// but the backend may read either as a separator (/static/..%2F..%2F.env).
// Dots are written as [.] so the rule needs no escaping in YAML or in Traefik's
// backtick strings.
const PROBE_SHIELD_SEPARATOR = String.raw`/|%2f|%5c|[\\]`;

const PROBE_SHIELD_SECRET_NAMES = [
	".git",
	".aws",
	".ssh",
	".svn",
	".hg",
	".docker",
	".kube",
	".git-credentials",
	".gitconfig",
	".DS_Store",
	".htpasswd",
	".htaccess",
	".npmrc",
	".netrc",
	".pgpass",
	".bash_history",
];

export const PROBE_SHIELD_SECRET_REGEXP = `(?i)(${PROBE_SHIELD_SEPARATOR})([.]env|(${PROBE_SHIELD_SECRET_NAMES.map((name) => name.replaceAll(".", "[.]")).join("|")})(${PROBE_SHIELD_SEPARATOR}|$)|proc(${PROBE_SHIELD_SEPARATOR})self(${PROBE_SHIELD_SEPARATOR}))`;

// User and group names never start with a dot, so a dot name is not read as an owner.
const PROBE_SHIELD_OWNER = "/[^/.][^/]*";
const PROBE_SHIELD_SEGMENT = "/[^/]+";

// Routes of products that show or serve repository or synced files, where a dot name
// after the prefix is a file the user asked for. Each prefix is a fixed word chain that
// an ordinary site or a static file tree does not have, so the exemption never covers
// /.env, /src/.env, /raw/.env or /blob/.env.
const PROBE_SHIELD_EXEMPT_PREFIXES = [
	// Gitea and Forgejo web UI.
	`${PROBE_SHIELD_OWNER}${PROBE_SHIELD_SEGMENT}/(?:src|raw|render|commits|blame|media|tree-list|tree-view)/(?:branch|tag|commit)/[^/]+`,
	`${PROBE_SHIELD_OWNER}${PROBE_SHIELD_SEGMENT}/(?:_edit|_new|_delete|_upload|_diffpatch|_preview)/[^/]+`,
	`${PROBE_SHIELD_OWNER}${PROBE_SHIELD_SEGMENT}/(?:lastcommit|_cherrypick)/[^/]+`,
	// Gitea and Forgejo API.
	`/api/v1/repos${PROBE_SHIELD_OWNER}${PROBE_SHIELD_SEGMENT}/(?:contents|contents-ext|raw|media|editorconfig)`,
	// GitLab web UI (the group path can be nested) and Web IDE.
	`(?:${PROBE_SHIELD_OWNER})+/-/(?:blob|raw|tree|blame|edit|new|update|preview|commits)/[^/]+`,
	"/-/ide/project",
	// Nextcloud and ownCloud WebDAV.
	"/(?:remote|public)[.]php/(?:dav|webdav)",
];

export const PROBE_SHIELD_EXEMPT_REGEXP = `(?i)^(?:${PROBE_SHIELD_EXEMPT_PREFIXES.join("|")})/.+$`;

// GitLab's repository files API takes the whole file path as one encoded segment, so
// it is the one exempt route where %2F is expected.
export const PROBE_SHIELD_API_FILES_REGEXP = `(?i)^/api/v4/projects${PROBE_SHIELD_SEGMENT}/repository/files/.+$`;

// Everything a backend could read as a way out of an exempt prefix. Traefik cleans plain
// "..", keeps %2F and %3B encoded and decodes %5C; servers such as Tomcat drop ";..." from
// a segment, so "..;/" climbs there; %25 covers a backend that decodes twice.
const PROBE_SHIELD_CLIMB = [
	"[.][.]",
	";",
	"%3b",
	"%5c",
	"[\\\\]",
	"%25",
	"%00",
];
export const PROBE_SHIELD_EXEMPT_UNSAFE_REGEXP = `(?i)(${["%2f", ...PROBE_SHIELD_CLIMB].join("|")})`;
export const PROBE_SHIELD_API_FILES_UNSAFE_REGEXP = `(?i)(${PROBE_SHIELD_CLIMB.join("|")})`;

export const PROBE_SHIELD_RULE = `PathRegexp(\`${PROBE_SHIELD_SECRET_REGEXP}\`) && (!PathRegexp(\`${PROBE_SHIELD_EXEMPT_REGEXP}\`) || PathRegexp(\`${PROBE_SHIELD_EXEMPT_UNSAFE_REGEXP}\`)) && (!PathRegexp(\`${PROBE_SHIELD_API_FILES_REGEXP}\`) || PathRegexp(\`${PROBE_SHIELD_API_FILES_UNSAFE_REGEXP}\`))`;

const PROBE_SHIELD_HEADER = `# Answers requests for secret files (.env*, .git, .aws, .ssh, .docker, ...) with a 404
# from Traefik itself, on every host, so they never reach a deployed application.
# Dokploy creates this file only when it is missing and never rewrites it.
#
# These routes are let through, so the products behind them work without any edit:
#   Gitea and Forgejo: /{owner}/{repo}/(src|raw|render|commits|blame|media|tree-list|tree-view)/(branch|tag|commit)/{ref}/...
#     /{owner}/{repo}/(_edit|_new|_delete|_upload|_diffpatch|_preview)/{ref}/...
#     /api/v1/repos/{owner}/{repo}/(contents|contents-ext|raw|media|editorconfig)/...
#   GitLab: /{group}/{project}/-/(blob|raw|tree|blame|edit|new|update|preview|commits)/{ref}/...
#     /-/ide/project/... and /api/v4/projects/{id}/repository/files/...
#   Nextcloud and ownCloud: /remote.php/(dav|webdav)/... and /public.php/(dav|webdav)/...
# A path with "..", ";", an encoded slash or backslash, or %25 in it is never let through
# (the GitLab files API alone may use %2F). Git over HTTP on a bare repository
# (/{owner}/{repo}.git/...) is not blocked at all. Git over HTTP on a repository with a
# working tree (/project/.git/info/refs) stays blocked: with a query string, the same URL
# is what a plain file server answers with the file.
#
# Turn it off: replace the whole content of this file with a comment line such as "# off".
# Do not delete the file, it is created again the next time the panel starts.
# Skip one host (for example S3-compatible storage, where an object key can be any path
# such as /bucket/project/.env, or a Git service not listed above): add
# && !Host(\`s3.example.com\`) at the end of the rule below.
`;

export const getDefaultProbeShield = () => {
	const config = {
		http: {
			routers: {
				"probe-shield": {
					rule: PROBE_SHIELD_RULE,
					priority: PROBE_SHIELD_PRIORITY,
					entryPoints: ["websecure"],
					middlewares: ["probe-shield-deny"],
					service: "noop@internal",
					// Explicit, so the entry point's certResolver is not applied to a
					// router that has no Host and so no domain to request.
					tls: {},
				},
			},
			middlewares: {
				// No client has the unspecified address, so every request is rejected
				// with the status below and Traefik needs no backend to answer it.
				"probe-shield-deny": {
					ipAllowList: {
						sourceRange: ["0.0.0.0/32"],
						rejectStatusCode: 404,
					},
				},
			},
		},
	};

	return `${PROBE_SHIELD_HEADER}${stringify(config, { lineWidth: 0 })}`;
};

export const createDefaultProbeShield = () => {
	const { DYNAMIC_TRAEFIK_PATH } = paths();
	const shieldPath = path.join(DYNAMIC_TRAEFIK_PATH, PROBE_SHIELD_FILE);
	try {
		mkdirSync(DYNAMIC_TRAEFIK_PATH, { recursive: true });
		writeFileSync(shieldPath, getDefaultProbeShield(), {
			encoding: "utf8",
			flag: "wx",
		});
		console.log("Default probe shield created");
	} catch (error) {
		if (
			(error as NodeJS.ErrnoException).code === "EEXIST" &&
			existsSync(shieldPath)
		) {
			console.log("Default probe shield already exists");
			return;
		}
		console.error("Could not create the default probe shield", error);
	}
};

export const buildProbeShieldInstallStep = (
	dynamicPath = "/etc/dokploy/traefik/dynamic",
) => {
	const shieldPath = `${dynamicPath}/${PROBE_SHIELD_FILE}`;
	return `
	if $SUDO_CMD test -f "${shieldPath}"; then
		echo "Probe shield config already exists ✅"
	elif ! $SUDO_CMD tee "${shieldPath}" >/dev/null <<'DOKPLOY_PROBE_SHIELD'
${getDefaultProbeShield()}DOKPLOY_PROBE_SHIELD
	then
		echo "Warning: could not create ${shieldPath}; requests for secret files are not blocked on this server." >&2
	fi
	`;
};
