import { REDACTED_SECRET_VALUE } from "@dokploy/server/utils/security/redaction";
import { describe, expect, it, vi } from "vitest";

vi.mock("@dokploy/server/db", () => ({
	db: {},
}));

vi.mock("@dokploy/server/services/proprietary/license-key", () => ({
	hasValidLicense: vi.fn(),
}));

const { redactServer, redactServers, resolveServerAgentConfigUpdate } =
	await import("@dokploy/server/services/server");

const agentConfig = {
	token: "stored-token",
	interval: 60,
	retentionDays: 7,
	thresholds: {
		cpu: 80,
		memory: 80,
	},
};

describe("server secret redaction helpers", () => {
	it("redacts monitoring tokens and SSH private keys", () => {
		const redacted = redactServer({
			serverId: "server-1",
			command: "curl https://example.com/install.sh | sh",
			agentConfig,
			sshKey: {
				sshKeyId: "ssh-1",
				privateKey: "private-key",
				publicKey: "public-key",
			},
		});

		expect(redacted.command).toBe(REDACTED_SECRET_VALUE);
		expect(redacted.agentConfig?.token).toBe(REDACTED_SECRET_VALUE);
		expect(redacted.sshKey?.privateKey).toBe(REDACTED_SECRET_VALUE);
		expect(redacted.sshKey?.publicKey).toBe("public-key");
	});

	it("redacts lists of server rows", () => {
		const [redacted] = redactServers([
			{
				serverId: "server-1",
				agentConfig,
			},
		]);

		expect(redacted).toBeDefined();
		if (!redacted) {
			throw new Error("Expected redacted server row");
		}
		expect(redacted.agentConfig?.token).toBe(REDACTED_SECRET_VALUE);
	});

	it("preserves the existing monitoring token when the update payload is redacted", () => {
		const resolved = resolveServerAgentConfigUpdate(
			{
				...agentConfig,
				token: REDACTED_SECRET_VALUE,
			},
			agentConfig,
		);

		expect(resolved.token).toBe("stored-token");
	});
});
