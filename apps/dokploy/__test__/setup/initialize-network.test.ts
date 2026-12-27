import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
	inspect: vi.fn(),
	createNetwork: vi.fn(),
}));

vi.mock("@dokploy/server/constants", () => ({
	IS_DEMO: false,
	docker: {
		getNetwork: () => ({ inspect: mocks.inspect }),
		createNetwork: mocks.createNetwork,
	},
}));

import { initializeNetwork } from "@dokploy/server/setup/setup";

describe("initializeNetwork", () => {
	beforeEach(() => {
		vi.clearAllMocks();
	});

	afterEach(() => {
		vi.restoreAllMocks();
	});

	it("awaits docker.createNetwork and propagates its error", async () => {
		const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
		mocks.inspect.mockRejectedValue(new Error("network not found"));
		mocks.createNetwork.mockRejectedValue(
			new Error("swarm node is not a manager"),
		);

		await expect(initializeNetwork()).rejects.toThrow(
			"swarm node is not a manager",
		);
		expect(mocks.createNetwork).toHaveBeenCalledWith({
			Attachable: true,
			Name: "dokploy-network",
			Driver: "overlay",
		});
		expect(logSpy).not.toHaveBeenCalledWith("Network was initialized");
	});

	it("resolves after docker.createNetwork finishes", async () => {
		const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
		mocks.inspect.mockRejectedValue(new Error("network not found"));
		let finishCreate!: () => void;
		mocks.createNetwork.mockImplementation(
			() =>
				new Promise<void>((resolve) => {
					finishCreate = resolve;
				}),
		);

		let settled = false;
		const promise = initializeNetwork().then(() => {
			settled = true;
		});
		await Promise.resolve();
		await Promise.resolve();
		expect(settled).toBe(false);

		finishCreate();
		await promise;
		expect(settled).toBe(true);
		expect(logSpy).toHaveBeenCalledWith("Network was initialized");
	});

	it("skips createNetwork when dokploy-network already exists", async () => {
		const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
		mocks.inspect.mockResolvedValue({ Name: "dokploy-network" });

		await initializeNetwork();

		expect(mocks.createNetwork).not.toHaveBeenCalled();
		expect(logSpy).toHaveBeenCalledWith("Network is already initialized");
	});
});
