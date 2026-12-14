import { randomUUID } from "node:crypto";
import { TRPCError } from "@trpc/server";

export const RESTORE_KEY_TTL_MS = 10 * 60 * 1000;
export const RESTORE_KEY_MAX_TOTAL = 64;
export const RESTORE_KEY_MAX_PER_USER = 4;

interface StagedRestoreKey {
	key: string;
	userId: string;
	sessionId: string;
	expiresAt: number;
}

const STORE_SYMBOL = Symbol.for("dokploy.restoreKeyStore");
const SWEEP_SYMBOL = Symbol.for("dokploy.restoreKeyStoreSweep");

type GlobalWithRestoreKeyStore = typeof globalThis & {
	[STORE_SYMBOL]?: Map<string, StagedRestoreKey>;
	[SWEEP_SYMBOL]?: ReturnType<typeof setInterval>;
};

const getStore = (): Map<string, StagedRestoreKey> => {
	const g = globalThis as GlobalWithRestoreKeyStore;
	if (!g[STORE_SYMBOL]) {
		g[STORE_SYMBOL] = new Map<string, StagedRestoreKey>();
	}
	if (!g[SWEEP_SYMBOL]) {
		const timer = setInterval(() => {
			pruneExpired(Date.now());
		}, 60_000);
		timer.unref?.();
		g[SWEEP_SYMBOL] = timer;
	}
	return g[STORE_SYMBOL];
};

const pruneExpired = (now: number) => {
	const store = getStore();
	for (const [id, entry] of store.entries()) {
		if (entry.expiresAt <= now) {
			store.delete(id);
		}
	}
};

export const stageRestoreKey = ({
	key,
	userId,
	sessionId,
	now = Date.now(),
}: {
	key: string;
	userId: string;
	sessionId: string;
	now?: number;
}): { restoreKeyId: string; expiresAt: number } => {
	pruneExpired(now);
	const store = getStore();

	let userCount = 0;
	for (const entry of store.values()) {
		if (entry.userId === userId) {
			userCount += 1;
		}
	}
	if (userCount >= RESTORE_KEY_MAX_PER_USER) {
		throw new TRPCError({
			code: "TOO_MANY_REQUESTS",
			message:
				"Too many staged restore keys for this user. Wait for an existing restore to start or expire.",
		});
	}
	if (store.size >= RESTORE_KEY_MAX_TOTAL) {
		throw new TRPCError({
			code: "TOO_MANY_REQUESTS",
			message:
				"Too many staged restore keys in memory. Try again once pending restores finish.",
		});
	}

	const restoreKeyId = randomUUID();
	const expiresAt = now + RESTORE_KEY_TTL_MS;
	store.set(restoreKeyId, { key, userId, sessionId, expiresAt });
	return { restoreKeyId, expiresAt };
};

export const consumeRestoreKey = ({
	restoreKeyId,
	userId,
	sessionId,
	now = Date.now(),
}: {
	restoreKeyId: string;
	userId: string;
	sessionId: string;
	now?: number;
}): string => {
	pruneExpired(now);
	const store = getStore();
	const entry = store.get(restoreKeyId);
	if (!entry) {
		throw new TRPCError({
			code: "BAD_REQUEST",
			message:
				"Decryption key is missing, expired, or has already been used. Re-enter the key and try again.",
		});
	}
	if (entry.userId !== userId || entry.sessionId !== sessionId) {
		throw new TRPCError({
			code: "UNAUTHORIZED",
			message: "Restore decryption key does not belong to this session.",
		});
	}
	store.delete(restoreKeyId);
	return entry.key;
};

export const clearRestoreKeyStore = () => {
	getStore().clear();
};
