import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	statSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
	traefikRoot: "",
}));

vi.mock("@dokploy/server/constants", async (importOriginal) => ({
	...(await importOriginal<typeof import("@dokploy/server/constants")>()),
	paths: () => ({
		BASE_PATH: path.dirname(mocks.traefikRoot),
		MAIN_TRAEFIK_PATH: mocks.traefikRoot,
		DYNAMIC_TRAEFIK_PATH: path.join(mocks.traefikRoot, "dynamic"),
	}),
}));

import {
	acquireTraefikOperation,
	getTraefikOperationMarkerPath,
	listTraefikOperationMarkers,
	runningTraefikOperation,
} from "@dokploy/server/setup/traefik-operation-lock";

describe("traefik operation lock", () => {
	let tempDir = "";

	beforeEach(() => {
		tempDir = mkdtempSync(path.join(tmpdir(), "traefik-lock-test-"));
		mocks.traefikRoot = path.join(tempDir, "traefik");
		mkdirSync(mocks.traefikRoot, { recursive: true });
	});

	afterEach(() => {
		rmSync(tempDir, { recursive: true, force: true });
	});

	it("allows one operation per server, writes a 0600 marker file, and cleans up on release", () => {
		const release = acquireTraefikOperation("server-1", "reload");
		const markerPath = getTraefikOperationMarkerPath("server-1");

		expect(release).not.toBeNull();
		expect(acquireTraefikOperation("server-1", "certificate deletion")).toBe(
			null,
		);
		expect(runningTraefikOperation("server-1")).toBe("reload");
		expect(existsSync(markerPath)).toBe(true);
		expect(statSync(markerPath).mode & 0o777).toBe(0o600);
		expect(JSON.parse(readFileSync(markerPath, "utf8"))).toEqual({
			serverId: "server-1",
			startedAt: expect.any(String),
			operation: "reload",
		});

		release?.();
		expect(runningTraefikOperation("server-1")).toBeNull();
		expect(existsSync(markerPath)).toBe(false);
	});

	it("keeps servers and the local host independent with separate marker files", () => {
		const local = acquireTraefikOperation(null, "port change");
		const remote = acquireTraefikOperation("server-2", "reload");

		expect(local).not.toBeNull();
		expect(remote).not.toBeNull();
		expect(existsSync(getTraefikOperationMarkerPath(null))).toBe(true);
		expect(existsSync(getTraefikOperationMarkerPath("server-2"))).toBe(true);
		expect(
			listTraefikOperationMarkers().map((entry) => entry.fileName),
		).toEqual(["local.json", "server-2.json"]);

		local?.();
		expect(existsSync(getTraefikOperationMarkerPath(null))).toBe(false);
		expect(existsSync(getTraefikOperationMarkerPath("server-2"))).toBe(true);

		remote?.();
		expect(existsSync(getTraefikOperationMarkerPath("server-2"))).toBe(false);
	});

	it("ignores a second release so it cannot free a newer holder or delete its marker", () => {
		const first = acquireTraefikOperation("server-3", "reload");
		first?.();
		const second = acquireTraefikOperation("server-3", "certificate deletion");
		first?.();

		expect(runningTraefikOperation("server-3")).toBe("certificate deletion");
		const markerPath = getTraefikOperationMarkerPath("server-3");
		expect(existsSync(markerPath)).toBe(true);
		expect(JSON.parse(readFileSync(markerPath, "utf8"))).toMatchObject({
			serverId: "server-3",
			operation: "certificate deletion",
		});

		second?.();
		expect(existsSync(markerPath)).toBe(false);
	});

	it("stores the lock map on globalThis and supports memory-only locks without touching markers", () => {
		const release = acquireTraefikOperation("server-mem", "startup recovery", {
			writeMarker: false,
		});
		const markerPath = getTraefikOperationMarkerPath("server-mem");

		expect(release).not.toBeNull();
		expect(runningTraefikOperation("server-mem")).toBe("startup recovery");
		expect(existsSync(markerPath)).toBe(false);
		expect(
			(
				globalThis as unknown as {
					traefikOperationRunning?: Map<string, string>;
				}
			).traefikOperationRunning?.get("server-mem"),
		).toBe("startup recovery");

		release?.();
		expect(runningTraefikOperation("server-mem")).toBeNull();
		expect(existsSync(markerPath)).toBe(false);
	});
});
