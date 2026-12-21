import { mkdirSync, readdirSync, readFileSync, rmSync } from "node:fs";
import path from "node:path";
import { paths } from "../constants";
import { writeSecretFileSync } from "../utils/filesystem/secret-file";

export const TRAEFIK_OPERATIONS_DIR_NAME = "operations";

// Path relative to BASE_PATH excluded from panel backups so in-flight markers
// never trigger spurious recovery after restoring a backup.
export const TRAEFIK_OPERATIONS_BACKUP_EXCLUDES = [
	`/traefik/${TRAEFIK_OPERATIONS_DIR_NAME}/`,
];

export interface TraefikOperationMarker {
	serverId: string | null;
	startedAt: string;
	operation: string;
}

export interface TraefikOperationMarkerEntry {
	filePath: string;
	fileName: string;
	marker: TraefikOperationMarker | null;
}

// Shared on globalThis because server.ts (esbuild) and Next.js router chunks
// load separate copies of this module in production.
const globalForTraefikLock = globalThis as unknown as {
	traefikOperationRunning?: Map<string, string>;
};

if (!globalForTraefikLock.traefikOperationRunning) {
	globalForTraefikLock.traefikOperationRunning = new Map<string, string>();
}

const running = globalForTraefikLock.traefikOperationRunning;

const SAFE_MARKER_KEY = /^[A-Za-z0-9._-]+$/;

const keyOf = (serverId: string | null) => serverId ?? "local";

const markerKeyOf = (serverId: string | null) => {
	const key = keyOf(serverId);
	if (!SAFE_MARKER_KEY.test(key) || key === "." || key === "..") {
		throw new Error("Invalid Traefik operation serverId");
	}
	return key;
};

export const getTraefikOperationsDir = () =>
	path.join(paths().MAIN_TRAEFIK_PATH, TRAEFIK_OPERATIONS_DIR_NAME);

export const getTraefikOperationMarkerPath = (serverId: string | null) =>
	path.join(getTraefikOperationsDir(), `${markerKeyOf(serverId)}.json`);

const parseMarker = (raw: string): TraefikOperationMarker | null => {
	try {
		const parsed: unknown = JSON.parse(raw);
		if (!parsed || typeof parsed !== "object") {
			return null;
		}
		const record = parsed as Record<string, unknown>;
		if (
			(record.serverId !== null && typeof record.serverId !== "string") ||
			typeof record.startedAt !== "string" ||
			typeof record.operation !== "string"
		) {
			return null;
		}
		return {
			serverId: record.serverId,
			startedAt: record.startedAt,
			operation: record.operation,
		};
	} catch {
		return null;
	}
};

export const listTraefikOperationMarkers =
	(): TraefikOperationMarkerEntry[] => {
		const dir = getTraefikOperationsDir();
		let entries: string[];
		try {
			entries = readdirSync(dir);
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") {
				return [];
			}
			throw error;
		}
		return entries
			.filter((name) => name.endsWith(".json") && !name.startsWith("."))
			.sort()
			.map((fileName) => {
				const filePath = path.join(dir, fileName);
				try {
					const raw = readFileSync(filePath, "utf8");
					return { filePath, fileName, marker: parseMarker(raw) };
				} catch {
					return { filePath, fileName, marker: null };
				}
			});
	};

export const removeTraefikOperationMarkerFile = (filePath: string): void => {
	try {
		rmSync(filePath, { force: true });
	} catch (error) {
		console.error(
			"[traefik-operation-lock] Failed to remove operation marker:",
			error,
		);
	}
};

// Reloading Traefik and rewriting its certificate store must not overlap on
// one server: a reload in the middle of the stop-edit-start sequence would
// start Traefik with the old file. The disk marker survives a panel restart
// so interrupted operations on remote servers are recovered at startup.
export const acquireTraefikOperation = (
	serverId: string | null,
	label: string,
	options?: { writeMarker?: boolean },
): (() => void) | null => {
	const key = keyOf(serverId);
	if (running.has(key)) {
		return null;
	}
	const writeMarker = options?.writeMarker ?? true;
	const markerPath = writeMarker
		? getTraefikOperationMarkerPath(serverId)
		: null;
	running.set(key, label);
	if (markerPath) {
		try {
			mkdirSync(getTraefikOperationsDir(), { recursive: true });
			const payload: TraefikOperationMarker = {
				serverId,
				startedAt: new Date().toISOString(),
				operation: label,
			};
			writeSecretFileSync(markerPath, JSON.stringify(payload));
		} catch (error) {
			console.error(
				"[traefik-operation-lock] Failed to write operation marker:",
				error,
			);
		}
	}
	let held = true;
	return () => {
		if (held) {
			held = false;
			running.delete(key);
			if (markerPath) {
				removeTraefikOperationMarkerFile(markerPath);
			}
		}
	};
};

export const runningTraefikOperation = (serverId: string | null) =>
	running.get(keyOf(serverId)) ?? null;
