import { ExecError } from "@dokploy/server/utils/process/ExecError";
import { REDACTED_SECRET_VALUE } from "@dokploy/server/utils/security/redaction";
import { TRPCError } from "@trpc/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
	maxJsonBuildArrayArgs,
	POSTGRES_MAX_FUNCTION_ARGS,
	relationalQueryDb,
} from "../helpers/postgres-function-args";

const mocks = vi.hoisted(() => ({
	audit: vi.fn(),
	checkPermission: vi.fn(),
	checkServicePermissionAndAccess: vi.fn(),
	createVolumeBackup: vi.fn(),
	execAsyncRemote: vi.fn(),
	execAsyncStream: vi.fn(),
	findApplicationById: vi.fn(),
	findComposeById: vi.fn(),
	findDestinationById: vi.fn(),
	findEnvironmentById: vi.fn(),
	findLibsqlById: vi.fn(),
	findMariadbById: vi.fn(),
	findMongoById: vi.fn(),
	findMySqlById: vi.fn(),
	findPostgresById: vi.fn(),
	findProjectById: vi.fn(),
	findRedisById: vi.fn(),
	findMemberByUserId: vi.fn(),
	findServerById: vi.fn(),
	findVolumeBackupById: vi.fn(),
	findVolumeBackups: vi.fn(),
	mountFindMany: vi.fn(),
	getAccessibleServerIds: vi.fn(),
	getS3Credentials: vi.fn(),
	paths: vi.fn(),
	removeJob: vi.fn(),
	removeVolumeBackup: vi.fn(),
	removeVolumeBackupJob: vi.fn(),
	restoreVolume: vi.fn(),
	runVolumeBackup: vi.fn(),
	schedule: vi.fn(),
	scheduleVolumeBackup: vi.fn(),
	updateJob: vi.fn(),
	updateVolumeBackup: vi.fn(),
}));

vi.mock("@dokploy/server", () => ({
	IS_CLOUD: false,
	createVolumeBackup: mocks.createVolumeBackup,
	findApplicationById: mocks.findApplicationById,
	findComposeById: mocks.findComposeById,
	findDestinationById: mocks.findDestinationById,
	findEnvironmentById: mocks.findEnvironmentById,
	findLibsqlById: mocks.findLibsqlById,
	findMariadbById: mocks.findMariadbById,
	findMongoById: mocks.findMongoById,
	findMySqlById: mocks.findMySqlById,
	findPostgresById: mocks.findPostgresById,
	findProjectById: mocks.findProjectById,
	findRedisById: mocks.findRedisById,
	getAccessibleServerIds: mocks.getAccessibleServerIds,
	findVolumeBackupById: mocks.findVolumeBackupById,
	getS3Credentials: mocks.getS3Credentials,
	paths: mocks.paths,
	removeVolumeBackup: mocks.removeVolumeBackup,
	removeVolumeBackupJob: mocks.removeVolumeBackupJob,
	restoreVolume: mocks.restoreVolume,
	runVolumeBackup: mocks.runVolumeBackup,
	scheduleVolumeBackup: mocks.scheduleVolumeBackup,
	updateVolumeBackup: mocks.updateVolumeBackup,
}));

vi.mock("@dokploy/server/index", () => ({
	IS_CLOUD: false,
	createVolumeBackup: mocks.createVolumeBackup,
	findApplicationById: mocks.findApplicationById,
	findComposeById: mocks.findComposeById,
	findDestinationById: mocks.findDestinationById,
	findEnvironmentById: mocks.findEnvironmentById,
	findLibsqlById: mocks.findLibsqlById,
	findMariadbById: mocks.findMariadbById,
	findMongoById: mocks.findMongoById,
	findMySqlById: mocks.findMySqlById,
	findPostgresById: mocks.findPostgresById,
	findProjectById: mocks.findProjectById,
	findRedisById: mocks.findRedisById,
	getAccessibleServerIds: mocks.getAccessibleServerIds,
	findVolumeBackupById: mocks.findVolumeBackupById,
	getS3Credentials: mocks.getS3Credentials,
	hasValidLicense: vi.fn().mockResolvedValue(true),
	paths: mocks.paths,
	removeVolumeBackup: mocks.removeVolumeBackup,
	removeVolumeBackupJob: mocks.removeVolumeBackupJob,
	restoreVolume: mocks.restoreVolume,
	runVolumeBackup: mocks.runVolumeBackup,
	scheduleVolumeBackup: mocks.scheduleVolumeBackup,
	updateVolumeBackup: mocks.updateVolumeBackup,
}));

vi.mock("@dokploy/server/constants", () => ({
	IS_CLOUD: false,
	IS_DEMO: false,
	paths: mocks.paths,
}));

vi.mock("@dokploy/server/lib/auth", () => ({
	validateRequest: vi.fn(),
	validateApiRequest: vi.fn(),
}));

vi.mock("@dokploy/server/db", () => ({
	db: {
		query: {
			volumeBackups: {
				findMany: mocks.findVolumeBackups,
			},
			mounts: {
				findMany: mocks.mountFindMany,
			},
		},
	},
}));

vi.mock("@dokploy/server/services/application", () => ({
	findApplicationById: mocks.findApplicationById,
}));

vi.mock("@dokploy/server/services/compose", () => ({
	findComposeById: mocks.findComposeById,
}));

vi.mock("@dokploy/server/services/destination", () => ({
	findDestinationById: mocks.findDestinationById,
}));

vi.mock("@dokploy/server/services/sensitive-action", () => ({
	isSensitiveActionAllowed: vi.fn(async () => true),
	SENSITIVE_VERIFICATION_REQUIRED: "SENSITIVE_VERIFICATION_REQUIRED",
}));

vi.mock("@dokploy/server/services/permission", () => ({
	checkPermission: mocks.checkPermission,
	checkServicePermissionAndAccess: mocks.checkServicePermissionAndAccess,
	findMemberByUserId: mocks.findMemberByUserId,
}));

vi.mock("@dokploy/server/services/server", () => ({
	findServerById: mocks.findServerById,
}));

vi.mock("@dokploy/server/utils/backups/utils", async () => {
	const { quote } = await import("shell-quote");

	return {
		assertRcloneS3DestinationAllowed: async <T>(destination: T) => destination,
		getS3CredentialsOptions: async (serverId?: string | null) => ({
			serverId,
		}),
		buildRcloneS3Command: (
			command: string,
			destination: { bucket: string },
			args: string[],
		) =>
			quote([
				"rclone",
				command,
				...mocks.getS3Credentials(destination),
				...args,
			]),
		getRcloneS3Destination: (destination: { bucket: string }, path?: string) =>
			`:s3:${destination.bucket}${path ? `/${path}` : ""}`,
		getS3Credentials: mocks.getS3Credentials,
		normalizeS3Path: (prefix: string) =>
			prefix.trim().replace(/^\/+|\/+$/g, "")
				? `${prefix.trim().replace(/^\/+|\/+$/g, "")}/`
				: "",
	};
});

vi.mock("@dokploy/server/utils/process/execAsync", () => ({
	execAsyncRemote: mocks.execAsyncRemote,
	execAsyncStream: mocks.execAsyncStream,
}));

vi.mock("@/server/api/utils/audit", () => ({
	audit: mocks.audit,
}));

vi.mock("@/server/utils/backup", () => ({
	removeJob: mocks.removeJob,
	schedule: mocks.schedule,
	updateJob: mocks.updateJob,
}));

const { restoreVolume: buildRestoreVolumeCommand } = await import(
	"@dokploy/server/utils/volume-backups/restore"
);
const { volumeBackupsRouter } = await import(
	"../../server/api/routers/volume-backups"
);

const createCaller = () =>
	volumeBackupsRouter.createCaller({
		db: {},
		req: {},
		res: {},
		session: {
			userId: "user-1",
			activeOrganizationId: "org-1",
		},
		user: {
			id: "user-1",
			role: "admin",
		},
	} as never);

const runVolumeRestoreSubscription = async (
	input: Parameters<
		ReturnType<typeof createCaller>["restoreVolumeBackupWithLogs"]
	>[0],
) => {
	const stream = await createCaller().restoreVolumeBackupWithLogs(input);
	await new Promise<void>((resolve, reject) => {
		stream.subscribe({
			complete: resolve,
			error: reject,
			next: () => undefined,
		});
	});
};

const safeCreateVolumeBackupInput = {
	applicationId: "app-1",
	cronExpression: "0 0 * * *",
	destinationId: "destination-1",
	enabled: false,
	keepLatestCount: 3,
	name: "daily volume",
	prefix: "daily",
	serviceName: "app",
	serviceType: "application" as const,
	turnOff: false,
	volumeName: "data_volume",
};

const safeUpdateVolumeBackupInput = {
	...safeCreateVolumeBackupInput,
	volumeBackupId: "volume-backup-1",
};

const project = (organizationId = "org-1") => ({
	projectId: "project-1",
	organizationId,
});

const applicationService = (
	applicationId: string,
	organizationId = "org-1",
	serverId: string | null = null,
) => ({
	applicationId,
	environmentId: "env-1",
	serverId,
	environment: {
		environmentId: "env-1",
		project: project(organizationId),
	},
});

const composeService = (
	composeId: string,
	organizationId = "org-1",
	serverId: string | null = null,
) => ({
	composeId,
	environmentId: "env-1",
	serverId,
	environment: {
		environmentId: "env-1",
		project: project(organizationId),
	},
});

describe("volume backup destination ownership boundary", () => {
	beforeEach(() => {
		vi.clearAllMocks();

		mocks.checkServicePermissionAndAccess.mockResolvedValue(undefined);
		mocks.findMemberByUserId.mockResolvedValue({
			role: "admin",
			accessedEnvironments: [],
			accessedProjects: [],
			accessedServices: [],
		});
		mocks.findApplicationById.mockImplementation((applicationId: string) =>
			Promise.resolve(applicationService(applicationId)),
		);
		mocks.createVolumeBackup.mockResolvedValue({
			...safeCreateVolumeBackupInput,
			volumeBackupId: "volume-backup-1",
		});
		mocks.findDestinationById.mockResolvedValue({
			bucket: "dokploy-backups",
			organizationId: "org-2",
		});
		mocks.mountFindMany.mockResolvedValue([
			{ volumeName: safeCreateVolumeBackupInput.volumeName },
		]);
		mocks.findVolumeBackupById.mockResolvedValue({
			...safeUpdateVolumeBackupInput,
		});
		mocks.updateVolumeBackup.mockResolvedValue({
			...safeUpdateVolumeBackupInput,
		});
	});

	it("rejects cross-organization destinations on volume-backup create before persistence", async () => {
		await expect(
			createCaller().create(safeCreateVolumeBackupInput),
		).rejects.toMatchObject({ code: "UNAUTHORIZED" });

		expect(mocks.createVolumeBackup).not.toHaveBeenCalled();
		expect(mocks.scheduleVolumeBackup).not.toHaveBeenCalled();
		expect(mocks.schedule).not.toHaveBeenCalled();
	});

	it("rejects cross-organization destinations on volume-backup update before persistence", async () => {
		await expect(
			createCaller().update(safeUpdateVolumeBackupInput),
		).rejects.toMatchObject({ code: "UNAUTHORIZED" });

		expect(mocks.updateVolumeBackup).not.toHaveBeenCalled();
		expect(mocks.scheduleVolumeBackup).not.toHaveBeenCalled();
		expect(mocks.updateJob).not.toHaveBeenCalled();
	});

	it("allows same-organization destinations on volume-backup create", async () => {
		mocks.findDestinationById.mockResolvedValue({
			bucket: "dokploy-backups",
			organizationId: "org-1",
		});

		await expect(
			createCaller().create(safeCreateVolumeBackupInput),
		).resolves.toMatchObject({ volumeBackupId: "volume-backup-1" });

		expect(mocks.createVolumeBackup).toHaveBeenCalledWith(
			safeCreateVolumeBackupInput,
		);
	});

	it("allows same-organization destinations on volume-backup update", async () => {
		mocks.findDestinationById.mockResolvedValue({
			bucket: "dokploy-backups",
			organizationId: "org-1",
		});

		await expect(
			createCaller().update(safeUpdateVolumeBackupInput),
		).resolves.toMatchObject({ volumeBackupId: "volume-backup-1" });

		expect(mocks.updateVolumeBackup).toHaveBeenCalledWith(
			"volume-backup-1",
			safeUpdateVolumeBackupInput,
		);
	});

	it("rejects volume-backup creates for Docker volumes not declared by the selected service", async () => {
		mocks.findDestinationById.mockResolvedValue({
			bucket: "dokploy-backups",
			organizationId: "org-1",
		});
		mocks.mountFindMany.mockResolvedValue([{ volumeName: "data_volume" }]);

		await expect(
			createCaller().create({
				...safeCreateVolumeBackupInput,
				volumeName: "foreign_volume",
			}),
		).rejects.toMatchObject({ code: "UNAUTHORIZED" });

		expect(mocks.createVolumeBackup).not.toHaveBeenCalled();
		expect(mocks.scheduleVolumeBackup).not.toHaveBeenCalled();
	});

	it("rejects volume-backup updates for Docker volumes not declared by the selected service", async () => {
		mocks.findDestinationById.mockResolvedValue({
			bucket: "dokploy-backups",
			organizationId: "org-1",
		});
		mocks.mountFindMany.mockResolvedValue([{ volumeName: "data_volume" }]);

		await expect(
			createCaller().update({
				...safeUpdateVolumeBackupInput,
				volumeName: "foreign_volume",
			}),
		).rejects.toMatchObject({ code: "UNAUTHORIZED" });

		expect(mocks.updateVolumeBackup).not.toHaveBeenCalled();
		expect(mocks.updateJob).not.toHaveBeenCalled();
		expect(mocks.scheduleVolumeBackup).not.toHaveBeenCalled();
	});

	it("rejects volume-backup updates that reassign to a service outside the active organization", async () => {
		mocks.findDestinationById.mockResolvedValue({
			bucket: "dokploy-backups",
			organizationId: "org-1",
		});
		mocks.findApplicationById.mockImplementation((applicationId: string) =>
			Promise.resolve(
				applicationId === "app-2"
					? applicationService("app-2", "org-2")
					: applicationService(applicationId),
			),
		);

		await expect(
			createCaller().update({
				...safeUpdateVolumeBackupInput,
				applicationId: "app-2",
			}),
		).rejects.toMatchObject({ code: "UNAUTHORIZED" });

		expect(mocks.updateVolumeBackup).not.toHaveBeenCalled();
		expect(mocks.updateJob).not.toHaveBeenCalled();
		expect(mocks.scheduleVolumeBackup).not.toHaveBeenCalled();
	});

	it("rejects volume-backup updates that include a foreign secondary service binding", async () => {
		mocks.findDestinationById.mockResolvedValue({
			bucket: "dokploy-backups",
			organizationId: "org-1",
		});
		mocks.findComposeById.mockResolvedValue(
			composeService("compose-2", "org-2"),
		);

		await expect(
			createCaller().update({
				...safeUpdateVolumeBackupInput,
				composeId: "compose-2",
			}),
		).rejects.toMatchObject({ code: "UNAUTHORIZED" });

		expect(mocks.findComposeById).toHaveBeenCalledWith("compose-2");
		expect(mocks.updateVolumeBackup).not.toHaveBeenCalled();
		expect(mocks.updateJob).not.toHaveBeenCalled();
		expect(mocks.scheduleVolumeBackup).not.toHaveBeenCalled();
	});

	it("rejects cross-organization volume-backup reads for owner and admin roles", async () => {
		mocks.findVolumeBackupById.mockResolvedValue({
			...safeUpdateVolumeBackupInput,
			applicationId: "app-2",
		});
		mocks.findApplicationById.mockResolvedValue(
			applicationService("app-2", "org-2"),
		);

		await expect(
			createCaller().one({ volumeBackupId: "volume-backup-1" }),
		).rejects.toMatchObject({ code: "UNAUTHORIZED" });
	});

	it("rejects cross-organization volume-backup lists for owner and admin roles", async () => {
		mocks.findApplicationById.mockResolvedValue(
			applicationService("app-2", "org-2"),
		);

		await expect(
			createCaller().list({
				id: "app-2",
				volumeBackupType: "application",
			}),
		).rejects.toMatchObject({ code: "UNAUTHORIZED" });

		expect(mocks.findVolumeBackups).not.toHaveBeenCalled();
	});

	it("rejects cross-organization volume-backup deletes before persistence", async () => {
		mocks.findVolumeBackupById.mockResolvedValue({
			...safeUpdateVolumeBackupInput,
			applicationId: "app-2",
		});
		mocks.findApplicationById.mockResolvedValue(
			applicationService("app-2", "org-2"),
		);

		await expect(
			createCaller().delete({ volumeBackupId: "volume-backup-1" }),
		).rejects.toMatchObject({ code: "UNAUTHORIZED" });

		expect(mocks.removeVolumeBackup).not.toHaveBeenCalled();
	});

	it("rejects cross-organization manual volume-backup runs before execution", async () => {
		mocks.findVolumeBackupById.mockResolvedValue({
			...safeUpdateVolumeBackupInput,
			applicationId: "app-2",
		});
		mocks.findApplicationById.mockResolvedValue(
			applicationService("app-2", "org-2"),
		);

		await expect(
			createCaller().runManually({ volumeBackupId: "volume-backup-1" }),
		).rejects.toMatchObject({ code: "UNAUTHORIZED" });

		expect(mocks.runVolumeBackup).not.toHaveBeenCalled();
	});

	it("fails closed for volume backups with no owning service binding", async () => {
		mocks.findVolumeBackupById.mockResolvedValue({
			volumeBackupId: "volume-backup-1",
		});

		await expect(
			createCaller().one({ volumeBackupId: "volume-backup-1" }),
		).rejects.toMatchObject({ code: "UNAUTHORIZED" });
	});
});

describe("volume backup read redaction", () => {
	const sharedEnvironment = {
		environmentId: "env-1",
		env: "ENVIRONMENT_SHARED=environment-secret",
		project: { ...project(), env: "PROJECT_SHARED=project-secret" },
	};

	const expectNoSecrets = (value: unknown) => {
		const serialized = JSON.stringify(value);
		for (const secret of [
			"db-password",
			"db-root-password",
			"db-env-secret",
			"compose-env-secret",
			"file-secret",
			"repo-token",
			"compose-refresh-token",
			"environment-secret",
			"project-secret",
		]) {
			expect(serialized).not.toContain(secret);
		}
	};

	beforeEach(() => {
		vi.clearAllMocks();
		mocks.checkServicePermissionAndAccess.mockResolvedValue(undefined);
		mocks.findMemberByUserId.mockResolvedValue({
			role: "admin",
			accessedEnvironments: [],
			accessedProjects: [],
			accessedServices: [],
		});
	});

	it("redacts database credentials and shared env of the bound database", async () => {
		mocks.findPostgresById.mockResolvedValue({
			postgresId: "postgres-1",
			environmentId: "env-1",
			serverId: null,
			environment: { environmentId: "env-1", project: project() },
		});
		mocks.findVolumeBackupById.mockResolvedValue({
			volumeBackupId: "volume-backup-1",
			name: "daily volume",
			serviceType: "postgres",
			postgresId: "postgres-1",
			volumeName: "data_volume",
			postgres: {
				postgresId: "postgres-1",
				appName: "postgres-one",
				databaseUser: "app",
				databasePassword: "db-password",
				databaseRootPassword: "db-root-password",
				env: "POSTGRES_EXTRA=db-env-secret",
				environment: sharedEnvironment,
			},
		});

		const volumeBackup = await createCaller().one({
			volumeBackupId: "volume-backup-1",
		});

		expect(volumeBackup).toMatchObject({
			name: "daily volume",
			volumeName: "data_volume",
			postgres: {
				appName: "postgres-one",
				databaseUser: "app",
				databasePassword: REDACTED_SECRET_VALUE,
				databaseRootPassword: REDACTED_SECRET_VALUE,
				env: REDACTED_SECRET_VALUE,
				environment: {
					env: REDACTED_SECRET_VALUE,
					project: { env: REDACTED_SECRET_VALUE, organizationId: "org-1" },
				},
			},
		});
		expectNoSecrets(volumeBackup);
	});

	it("redacts env, compose file and source credentials of the bound compose", async () => {
		mocks.findComposeById.mockResolvedValue(composeService("compose-1"));
		mocks.findVolumeBackupById.mockResolvedValue({
			volumeBackupId: "volume-backup-1",
			name: "daily volume",
			serviceType: "compose",
			composeId: "compose-1",
			volumeName: "data_volume",
			compose: {
				composeId: "compose-1",
				appName: "compose-one",
				env: "COMPOSE_SECRET=compose-env-secret",
				composeFile:
					"services:\n  api:\n    environment:\n      TOKEN: file-secret",
				customGitUrl: "https://repo-user:repo-token@example.com/org/repo.git",
				refreshToken: "compose-refresh-token",
				environment: sharedEnvironment,
			},
		});

		const volumeBackup = await createCaller().one({
			volumeBackupId: "volume-backup-1",
		});

		expect(volumeBackup.compose).toMatchObject({
			appName: "compose-one",
			env: REDACTED_SECRET_VALUE,
			composeFile: REDACTED_SECRET_VALUE,
			customGitUrl: `https://${REDACTED_SECRET_VALUE}@example.com/org/repo.git`,
			refreshToken: REDACTED_SECRET_VALUE,
		});
		expectNoSecrets(volumeBackup);
	});
});

describe("volume backup restore command safety", () => {
	beforeEach(() => {
		vi.clearAllMocks();
		mocks.findApplicationById.mockResolvedValue({ appName: "app-one" });
		mocks.findComposeById.mockResolvedValue({
			appName: "compose-one",
			composeType: "docker-compose",
		});
		mocks.findDestinationById.mockResolvedValue({
			bucket: "dokploy-backups",
			organizationId: "org-1",
		});
		mocks.getS3Credentials.mockReturnValue([
			"--s3-provider",
			"AWS",
			"--s3-access-key-id",
			"key",
		]);
		mocks.paths.mockReturnValue({
			VOLUME_BACKUPS_PATH: "/srv/dokploy/volume-backups",
		});
	});

	it("rejects unsafe Docker volume names before command generation", async () => {
		await expect(
			buildRestoreVolumeCommand(
				"app-1",
				"destination-1",
				"data;id",
				"app-one/prefix/data-2026-06-22.tar",
				"",
				"application",
			),
		).rejects.toThrow("Invalid Docker volume name");
	});

	it("rejects unsafe backup object paths before command generation", async () => {
		await expect(
			buildRestoreVolumeCommand(
				"app-1",
				"destination-1",
				"data",
				"../secret.tar",
				"",
				"application",
			),
		).rejects.toThrow("Invalid file path");
	});

	it("supports safe prefixed S3 backup paths without nesting local tar paths", async () => {
		const command = await buildRestoreVolumeCommand(
			"app-1",
			"destination-1",
			"data_volume",
			"app-one/prefix/data_volume-2026-06-22.tar",
			"",
			"application",
		);
		const unescapedCommand = command.replace(/\\/g, "");

		expect(unescapedCommand).toContain(
			":s3:dokploy-backups/app-one/prefix/data_volume-2026-06-22.tar",
		);
		expect(unescapedCommand.indexOf("tar -tf")).toBeGreaterThan(-1);
		expect(unescapedCommand.indexOf("tar -tf")).toBeLessThan(
			unescapedCommand.indexOf("tar xvf"),
		);
		expect(unescapedCommand).toContain("Unsafe archive member");
		expect(unescapedCommand).toContain("Unsupported archive member");
		expect(unescapedCommand).toContain("/backup/data_volume-2026-06-22.tar");
		expect(unescapedCommand).not.toContain("/backup/app-one/prefix");
		expect(unescapedCommand).not.toContain("../");
		expect(unescapedCommand).not.toContain(";id");
		// Volume removal must happen strictly after archive policy validation.
		const removeVolumeCmd = "docker volume rm data_volume --force";
		expect(unescapedCommand.indexOf("tar -tf")).toBeLessThan(
			unescapedCommand.indexOf(removeVolumeCmd),
		);
		expect(unescapedCommand.indexOf(removeVolumeCmd)).toBeLessThan(
			unescapedCommand.indexOf("tar xvf"),
		);
	});

	it("decrypts and validates .tar.age before docker volume rm --force", async () => {
		const command = await buildRestoreVolumeCommand(
			"app-1",
			"destination-1",
			"data_volume",
			"app-one/prefix/data_volume-2026-12-14.tar.age",
			"",
			"application",
			"AGE-SECRET-KEY-PQ-1TESTKEY",
		);
		const unescapedCommand = command.replace(/\\/g, "");

		expect(unescapedCommand).not.toContain("AGE-SECRET-KEY-PQ-1TESTKEY");
		expect(unescapedCommand).toContain("/usr/local/bin/age -d");
		expect(unescapedCommand).toContain("AGE_PQC_REQUIRED=ALLOW_ONLY_DECRYPT");
		const decryptIdx = unescapedCommand.indexOf("/usr/local/bin/age -d");
		const validateIdx = unescapedCommand.indexOf("tar -tf");
		const removeIdx = unescapedCommand.indexOf(
			"docker volume rm data_volume --force",
		);
		const extractIdx = unescapedCommand.indexOf("tar xvf");
		expect(decryptIdx).toBeGreaterThan(-1);
		expect(decryptIdx).toBeLessThan(validateIdx);
		expect(validateIdx).toBeLessThan(removeIdx);
		expect(removeIdx).toBeLessThan(extractIdx);
	});
});

describe("volume backup restore access boundary", () => {
	beforeEach(() => {
		vi.clearAllMocks();
		mocks.checkPermission.mockResolvedValue(undefined);
		mocks.checkServicePermissionAndAccess.mockResolvedValue(undefined);
		mocks.findMemberByUserId.mockResolvedValue({
			role: "admin",
			accessedEnvironments: [],
			accessedProjects: [],
			accessedServices: [],
		});
		mocks.findApplicationById.mockResolvedValue(applicationService("app-1"));
		mocks.findDestinationById.mockResolvedValue({
			bucket: "dokploy-backups",
			organizationId: "org-1",
		});
		mocks.findServerById.mockResolvedValue({
			organizationId: "org-1",
			serverId: "server-1",
		});
		mocks.getAccessibleServerIds.mockResolvedValue(new Set(["server-1"]));
		mocks.findVolumeBackups.mockResolvedValue([
			{
				application: { appName: "app-one" },
				applicationId: "app-1",
				destinationId: "destination-1",
				prefix: "prefix",
				serviceType: "application",
				volumeName: "data_volume",
			},
		]);
		mocks.restoreVolume.mockResolvedValue("echo restore");
		mocks.execAsyncStream.mockResolvedValue(undefined);
		mocks.execAsyncRemote.mockResolvedValue(undefined);
	});

	it("denies inaccessible services before restore command side effects", async () => {
		mocks.checkServicePermissionAndAccess.mockRejectedValue(
			new TRPCError({
				code: "UNAUTHORIZED",
				message: "Service access denied",
			}),
		);

		await expect(
			createCaller().restoreVolumeBackupWithLogs({
				backupFileName: "app-one/prefix/data_volume-2026-06-22.tar",
				destinationId: "destination-1",
				volumeName: "data_volume",
				id: "app-1",
				serviceType: "application",
			}),
		).rejects.toMatchObject({ code: "UNAUTHORIZED" });

		expect(mocks.restoreVolume).not.toHaveBeenCalled();
		expect(mocks.execAsyncRemote).not.toHaveBeenCalled();
		expect(mocks.execAsyncStream).not.toHaveBeenCalled();
	});

	it("denies inaccessible restore execution servers before command generation", async () => {
		mocks.findApplicationById.mockResolvedValue(
			applicationService("app-1", "org-1", "server-1"),
		);
		mocks.getAccessibleServerIds.mockResolvedValue(new Set(["server-2"]));

		await expect(
			createCaller().restoreVolumeBackupWithLogs({
				backupFileName: "app-one/prefix/data_volume-2026-06-22.tar",
				destinationId: "destination-1",
				volumeName: "data_volume",
				id: "app-1",
				serviceType: "application",
				serverId: "server-1",
			}),
		).rejects.toMatchObject({ code: "UNAUTHORIZED" });

		expect(mocks.restoreVolume).not.toHaveBeenCalled();
		expect(mocks.execAsyncRemote).not.toHaveBeenCalled();
		expect(mocks.execAsyncStream).not.toHaveBeenCalled();
	});

	it("rejects caller-selected servers that differ from service placement", async () => {
		mocks.findApplicationById.mockResolvedValue(
			applicationService("app-1", "org-1", "server-1"),
		);
		mocks.getAccessibleServerIds.mockResolvedValue(
			new Set(["server-1", "server-2"]),
		);

		await expect(
			createCaller().restoreVolumeBackupWithLogs({
				backupFileName: "app-one/prefix/data_volume-2026-06-22.tar",
				destinationId: "destination-1",
				volumeName: "data_volume",
				id: "app-1",
				serviceType: "application",
				serverId: "server-2",
			}),
		).rejects.toMatchObject({ code: "UNAUTHORIZED" });

		expect(mocks.restoreVolume).not.toHaveBeenCalled();
		expect(mocks.execAsyncRemote).not.toHaveBeenCalled();
		expect(mocks.execAsyncStream).not.toHaveBeenCalled();
	});

	it("rejects caller-selected servers for local service placement", async () => {
		await expect(
			createCaller().restoreVolumeBackupWithLogs({
				backupFileName: "app-one/prefix/data_volume-2026-06-22.tar",
				destinationId: "destination-1",
				volumeName: "data_volume",
				id: "app-1",
				serviceType: "application",
				serverId: "server-1",
			}),
		).rejects.toMatchObject({ code: "UNAUTHORIZED" });

		expect(mocks.restoreVolume).not.toHaveBeenCalled();
		expect(mocks.execAsyncRemote).not.toHaveBeenCalled();
		expect(mocks.execAsyncStream).not.toHaveBeenCalled();
	});

	it("restores on the service placement server when caller omits serverId", async () => {
		mocks.findApplicationById.mockResolvedValue(
			applicationService("app-1", "org-1", "server-1"),
		);

		await expect(
			runVolumeRestoreSubscription({
				backupFileName: "app-one/prefix/data_volume-2026-06-22.tar",
				destinationId: "destination-1",
				volumeName: "data_volume",
				id: "app-1",
				serviceType: "application",
			}),
		).resolves.toBe(undefined);

		expect(mocks.restoreVolume).toHaveBeenCalledWith(
			"app-1",
			"destination-1",
			"data_volume",
			"app-one/prefix/data_volume-2026-06-22.tar",
			"server-1",
			"application",
		);
		expect(mocks.execAsyncRemote).toHaveBeenCalledWith(
			"server-1",
			"echo restore",
			expect.any(Function),
		);
		expect(mocks.execAsyncStream).not.toHaveBeenCalled();
	});

	it("denies restore objects outside the matching volume-backup schedule", async () => {
		await expect(
			createCaller().restoreVolumeBackupWithLogs({
				backupFileName: "other-app/prefix/data_volume-2026-06-22.tar",
				destinationId: "destination-1",
				volumeName: "data_volume",
				id: "app-1",
				serviceType: "application",
			}),
		).rejects.toMatchObject({ code: "UNAUTHORIZED" });

		expect(mocks.restoreVolume).not.toHaveBeenCalled();
		expect(mocks.execAsyncRemote).not.toHaveBeenCalled();
		expect(mocks.execAsyncStream).not.toHaveBeenCalled();
	});

	it.each([
		["local", undefined, "execAsyncStream"],
		["remote", "server-1", "execAsyncRemote"],
	])(
		"ends a failed %s volume restore with an error carrying the redacted cause",
		async (_name, serverId, mockName) => {
			mocks.findApplicationById.mockResolvedValue(
				applicationService("app-1", "org-1", serverId ?? null),
			);
			mocks.restoreVolume.mockResolvedValue(
				"echo restore --secret-access-key=cmd-secret",
			);
			const failure = new ExecError("Remote command failed with exit code 1", {
				command: "echo restore --secret-access-key=cmd-secret",
				stderr:
					'NOTICE: Config file "/x/rclone.conf" not found - using defaults\nvolume is in use\nRCLONE_CONFIG_DOKPLOYS3_SECRET_ACCESS_KEY=err-secret',
				exitCode: 1,
			});
			mocks[
				mockName as "execAsyncStream" | "execAsyncRemote"
			].mockRejectedValue(failure);

			const error = await runVolumeRestoreSubscription({
				backupFileName: "app-one/prefix/data_volume-2026-06-22.tar",
				destinationId: "destination-1",
				volumeName: "data_volume",
				id: "app-1",
				serviceType: "application",
				...(serverId ? { serverId } : {}),
			}).then(
				() => undefined,
				(e) => e,
			);

			expect(error).toMatchObject({ code: "INTERNAL_SERVER_ERROR" });
			expect(error.message).toContain("volume is in use");
			expect(error.message).not.toContain("Config file");
			expect(error.message).not.toContain("err-secret");
			expect(error.message).not.toContain("cmd-secret");
		},
	);

	it("keeps the restore schedule lookup within the Postgres function argument limit", async () => {
		let compiledSql = "";
		mocks.findVolumeBackups.mockImplementation(async (config) => {
			compiledSql = relationalQueryDb.query.volumeBackups
				.findMany(config)
				.toSQL().sql;
			return [
				{
					application: { appName: "app-one" },
					applicationId: "app-1",
					destinationId: "destination-1",
					prefix: "prefix",
					serviceType: "application",
					volumeName: "data_volume",
				},
			];
		});

		await expect(
			runVolumeRestoreSubscription({
				backupFileName: "app-one/prefix/data_volume-2026-06-22.tar",
				destinationId: "destination-1",
				volumeName: "data_volume",
				id: "app-1",
				serviceType: "application",
			}),
		).resolves.toBe(undefined);

		expect(mocks.findVolumeBackups).toHaveBeenCalledTimes(1);
		expect(compiledSql).toContain("json_build_array(");
		expect(maxJsonBuildArrayArgs(compiledSql)).toBeLessThanOrEqual(
			POSTGRES_MAX_FUNCTION_ARGS,
		);
		expect(mocks.restoreVolume).toHaveBeenCalledTimes(1);
	});

	it("allows restore objects bound to the matching volume-backup schedule", async () => {
		await expect(
			runVolumeRestoreSubscription({
				backupFileName: "app-one/prefix/data_volume-2026-06-22.tar",
				destinationId: "destination-1",
				volumeName: "data_volume",
				id: "app-1",
				serviceType: "application",
			}),
		).resolves.toBe(undefined);

		expect(mocks.restoreVolume).toHaveBeenCalledWith(
			"app-1",
			"destination-1",
			"data_volume",
			"app-one/prefix/data_volume-2026-06-22.tar",
			"",
			"application",
		);
	});

	it("emits honest completion logs without falsely claiming services were restarted", async () => {
		const lines: string[] = [];
		const stream = await createCaller().restoreVolumeBackupWithLogs({
			backupFileName: "app-one/prefix/data_volume-2026-06-22.tar",
			destinationId: "destination-1",
			volumeName: "data_volume",
			id: "app-1",
			serviceType: "application",
		});
		await new Promise<void>((resolve, reject) => {
			stream.subscribe({
				complete: resolve,
				error: reject,
				next: (line) => lines.push(line),
			});
		});

		expect(lines).toContain("✅ Volume restore completed successfully!");
		expect(lines).toContain(
			"ℹ️ Services were not started automatically. Start them manually to use the restored volume.",
		);
		expect(lines.join("\n")).not.toContain("have been restarted");
	});
});
