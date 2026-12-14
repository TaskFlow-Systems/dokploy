import { TRPCError } from "@trpc/server";

const IN_FLIGHT_SYMBOL = Symbol.for("dokploy.inFlightRestores");

type GlobalWithInFlightRestores = typeof globalThis & {
	[IN_FLIGHT_SYMBOL]?: Set<string>;
};

const getInFlightSet = (): Set<string> => {
	const g = globalThis as GlobalWithInFlightRestores;
	if (!g[IN_FLIGHT_SYMBOL]) {
		g[IN_FLIGHT_SYMBOL] = new Set<string>();
	}
	return g[IN_FLIGHT_SYMBOL];
};

export const WEB_SERVER_RESTORE_TARGET_KEY = "web-server";

export const dbRestoreTargetKey = (
	databaseType: string,
	databaseId: string,
	databaseName: string,
) => `db:${databaseType}:${databaseId}:${databaseName}`;

export const composeRestoreTargetKey = (
	composeId: string,
	serviceName: string | undefined,
	databaseName: string,
) => `compose:${composeId}:${serviceName || ""}:${databaseName}`;

export const volumeRestoreTargetKey = (
	serverId: string | null | undefined,
	volumeName: string,
) => `volume:${serverId || "local"}:${volumeName}`;

// Prevents duplicate restores on the same target (e.g., when a WebSocket
// reconnects and resubscribes). Released only when runRestore settles.
export const acquireRestoreLock = (targetKey: string): (() => void) => {
	const running = getInFlightSet();
	if (running.has(targetKey)) {
		throw new TRPCError({
			code: "CONFLICT",
			message:
				"A restore is already in progress for this target. Wait for it to finish before starting another one.",
		});
	}
	running.add(targetKey);
	let held = true;
	return () => {
		if (held) {
			held = false;
			running.delete(targetKey);
		}
	};
};

export const isRestoreInFlight = (targetKey: string): boolean =>
	getInFlightSet().has(targetKey);

export const clearInFlightRestores = () => {
	getInFlightSet().clear();
};
