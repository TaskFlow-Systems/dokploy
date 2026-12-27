import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
	execAsync: vi.fn(async (_command: string, _options?: unknown) => ({
		stdout: "[]",
		stderr: "",
	})),
	execAsyncRemote: vi.fn(async (_serverId: string, _command: string) => ({
		stdout: "[]",
		stderr: "",
	})),
	findDestinationById: vi.fn(),
	getWebServerSettings: vi.fn(),
}));

vi.mock("@dokploy/server/services/destination", () => ({
	findDestinationById: mocks.findDestinationById,
	findDestinationByIdForOrganization: mocks.findDestinationById,
}));

vi.mock("@dokploy/server/services/web-server-settings", () => ({
	getWebServerSettings: mocks.getWebServerSettings,
}));

vi.mock("@dokploy/server/utils/process/execAsync", () => ({
	execAsync: mocks.execAsync,
	execAsyncRemote: mocks.execAsyncRemote,
}));

vi.mock("@dokploy/server/constants", async (importOriginal) => {
	const actual =
		await importOriginal<typeof import("@dokploy/server/constants")>();
	return {
		...actual,
		IS_CLOUD: false,
	};
});

import { keepLatestNBackups } from "@dokploy/server/utils/backups";
import { listRcloneBackupObjects } from "@dokploy/server/utils/backups/files";
import {
	buildBackupUploadCommands,
	getS3CredentialsOptions,
} from "@dokploy/server/utils/backups/utils";
import { restorePostgresBackup } from "@dokploy/server/utils/restore/postgres";

const keylessDestination = {
	destinationId: "dest-iam",
	organizationId: "org-iam",
	name: "iam-dest",
	provider: "AWS",
	accessKey: "",
	secretAccessKey: "",
	bucket: "iam-bucket",
	region: "us-east-1",
	endpoint: "",
	additionalFlags: [],
	ageRecipients: null,
	encryptionEnabled: false,
	encryptionKey: null,
	createdAt: new Date(),
};

describe("keyless IAM S3 credentials options propagation across backup/restore callers", () => {
	beforeEach(() => {
		vi.clearAllMocks();
		mocks.findDestinationById.mockResolvedValue(keylessDestination);
		mocks.getWebServerSettings.mockResolvedValue({
			s3EnvAuthOrganizationId: "org-iam",
		});
	});

	it("propagates host IAM S3 options in buildBackupUploadCommands", async () => {
		const opts = await getS3CredentialsOptions(null, keylessDestination);
		const { uploadCommand, deleteCommand } = buildBackupUploadCommands(
			keylessDestination,
			"pg-app/test.sql.gz",
			opts,
		);
		expect(uploadCommand).toContain("RCLONE_CONFIG_DOKPLOYS3_ENV_AUTH=true");
		expect(deleteCommand).toContain("RCLONE_CONFIG_DOKPLOYS3_ENV_AUTH=true");
	});

	it("propagates host IAM S3 options in keepLatestNBackups and listRcloneBackupObjects", async () => {
		await keepLatestNBackups(
			{
				appName: "backup-a",
				customName: null,
				keepLatestCount: 2,
				prefix: "/",
				destinationId: "dest-iam",
				databaseType: "postgres",
				backupType: "database",
				postgres: { appName: "pg-app" },
			} as never,
			null,
		);

		expect(mocks.execAsync).toHaveBeenCalledTimes(1);
		expect(String(mocks.execAsync.mock.calls[0]?.[0])).toContain(
			"RCLONE_CONFIG_DOKPLOYS3_ENV_AUTH=true",
		);

		mocks.execAsync.mockClear();
		await listRcloneBackupObjects({
			destination: keylessDestination,
			path: "dokploys3:iam-bucket/pg-app/",
			include: "*.sql.gz",
			serverId: null,
		});
		expect(mocks.execAsync).toHaveBeenCalledTimes(1);
		expect(String(mocks.execAsync.mock.calls[0]?.[0])).toContain(
			"RCLONE_CONFIG_DOKPLOYS3_ENV_AUTH=true",
		);
	});

	it("propagates host IAM S3 options in restorePostgresBackup and rejects unauthorized host org", async () => {
		await restorePostgresBackup(
			{
				appName: "pg-app",
				databaseUser: "postgres",
				serverId: null,
			} as never,
			keylessDestination as never,
			{
				backupFile: "pg-app/dump.sql.gz",
				databaseName: "appdb",
				databaseId: "pg-1",
				destinationId: "dest-iam",
				databaseType: "postgres",
				backupType: "database",
			},
			() => {},
		);

		expect(mocks.execAsync).toHaveBeenCalledTimes(1);
		expect(String(mocks.execAsync.mock.calls[0]?.[0])).toContain(
			"RCLONE_CONFIG_DOKPLOYS3_ENV_AUTH=true",
		);

		mocks.getWebServerSettings.mockResolvedValue({
			s3EnvAuthOrganizationId: "other-org",
		});
		await expect(
			restorePostgresBackup(
				{
					appName: "pg-app",
					databaseUser: "postgres",
					serverId: null,
				} as never,
				keylessDestination as never,
				{
					backupFile: "pg-app/dump.sql.gz",
					databaseName: "appdb",
					databaseId: "pg-1",
					destinationId: "dest-iam",
					databaseType: "postgres",
					backupType: "database",
				},
				() => {},
			),
		).rejects.toThrow("IAM role / environment authentication");
	});
});
