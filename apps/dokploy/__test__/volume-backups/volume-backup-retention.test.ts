import { quote } from "shell-quote";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
	execAsync: vi.fn(async (_command: string, _options?: unknown) => ({
		stdout: "",
		stderr: "",
	})),
	execAsyncRemote: vi.fn(async (_serverId: string, _command: string) => ({
		stdout: "",
		stderr: "",
	})),
	findDestinationById: vi.fn(),
	findDestinationByIdForOrganization: vi.fn(),
	findVolumeBackupById: vi.fn(),
	getWebServerSettings: vi.fn(),
	backupVolume: vi.fn(async () => "true"),
}));

vi.mock("@dokploy/server/services/destination", () => ({
	findDestinationById: mocks.findDestinationById,
	findDestinationByIdForOrganization: mocks.findDestinationByIdForOrganization,
}));

vi.mock("@dokploy/server/services/deployment", () => ({
	createDeploymentVolumeBackup: vi.fn(async () => ({
		deploymentId: "dep-1",
		logPath: "/tmp/vol.log",
	})),
	updateDeploymentStatus: vi.fn(async () => undefined),
}));

vi.mock("@dokploy/server/services/volume-backups", () => ({
	findVolumeBackupById: mocks.findVolumeBackupById,
}));

vi.mock("@dokploy/server/services/web-server-settings", () => ({
	getWebServerSettings: mocks.getWebServerSettings,
}));

vi.mock("@dokploy/server/utils/notifications/volume-backup", () => ({
	sendVolumeBackupNotifications: vi.fn(async () => undefined),
}));

vi.mock("@dokploy/server/utils/volume-backups/backup", () => ({
	backupVolume: mocks.backupVolume,
	getVolumeServiceAppName: () => "my-app",
	resolveVolumeBackupServerId: () => null,
}));

vi.mock("@dokploy/server/utils/process/execAsync", () => ({
	execAsync: mocks.execAsync,
	execAsyncRemote: mocks.execAsyncRemote,
}));

import {
	getVolumeBackupFilesInclude,
	runVolumeBackup,
} from "@dokploy/server/utils/volume-backups/utils";

describe("volume backup retention include pattern and IAM S3 credentials", () => {
	beforeEach(() => {
		vi.clearAllMocks();
	});

	it("builds an anchored timestamp glob supporting .tar, .tar.bin, and .tar.age", () => {
		const pattern = getVolumeBackupFilesInclude("data");
		expect(pattern.startsWith("/data-")).toBe(true);
		expect(pattern.endsWith(".{tar,tar.bin,tar.age}")).toBe(true);
		expect(getVolumeBackupFilesInclude("app[1]*")).toContain("app\\[1\\]\\*");
	});

	it("uses getVolumeBackupFilesInclude and host IAM S3 options during retention cleanup", async () => {
		const destination = {
			bucket: "my-bucket",
			accessKey: "",
			secretAccessKey: "",
			region: "us-east-1",
			endpoint: "",
			provider: "AWS",
			organizationId: "org-iam",
			ageRecipients: null,
			additionalFlags: [],
		};
		mocks.findDestinationById.mockResolvedValue(destination);
		mocks.findDestinationByIdForOrganization.mockResolvedValue(destination);
		mocks.getWebServerSettings.mockResolvedValue({
			s3EnvAuthOrganizationId: "org-iam",
		});
		mocks.findVolumeBackupById.mockResolvedValue({
			volumeBackupId: "vb-1",
			name: "data",
			appName: "volume-backup-data",
			volumeName: "data",
			prefix: "",
			keepLatestCount: 2,
			destinationId: "dest-1",
			serviceType: "application",
			application: {
				appName: "my-app",
				serverId: null,
				environment: {
					project: { name: "proj", organizationId: "org-iam", projectId: "p1" },
				},
			},
		});

		await runVolumeBackup("vb-1");

		const retentionCall = mocks.execAsync.mock.calls
			.map((call) => String(call[0]))
			.find((cmd) => cmd.includes("rclone") && cmd.includes("lsf"));
		expect(retentionCall).toBeDefined();
		expect(retentionCall).toContain(
			quote([getVolumeBackupFilesInclude("data")]),
		);
		expect(retentionCall).not.toContain("{data-*.tar,data-*.tar.age}");
		expect(retentionCall).toContain("RCLONE_CONFIG_DOKPLOYS3_ENV_AUTH=true");
	});
});
