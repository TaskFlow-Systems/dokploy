import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => {
	const chain: Record<string, ReturnType<typeof vi.fn>> = {};
	chain.set = vi.fn(() => chain);
	chain.where = vi.fn(() => chain);
	chain.returning = vi.fn().mockResolvedValue([{}]);

	const events: Array<{
		kind:
			| "local-login"
			| "remote-login"
			| "local-exec"
			| "remote-exec"
			| "resolve-digest";
		serverId?: string | null;
		command?: string;
		args?: string[];
		input?: string;
		timeoutMs?: number;
	}> = [];

	return {
		chain,
		events,
		execAsync: vi.fn(),
		execAsyncRemote: vi.fn(),
		execFileAsync: vi.fn(),
		findApplicationFirst: vi.fn(),
		findPreviewFirst: vi.fn(),
		findRegistryFirst: vi.fn(),
		findServerFirst: vi.fn(),
		findWebServerSettingsFirst: vi.fn(),
		findAllDeploymentsByApplicationId: vi.fn(),
		createRollback: vi.fn(),
		updateDeploymentStatus: vi.fn(),
		mechanizeDockerContainer: vi.fn(),
		waitForApplicationRollout: vi.fn(),
		getBuildCommand: vi.fn(),
		getImageName: vi.fn(),
		resolvePushedImageRef: vi.fn(),
		sendBuildErrorNotifications: vi.fn(),
		sendBuildSuccessNotifications: vi.fn(),
	};
});

vi.mock("@dokploy/server/db", () => ({
	db: {
		update: vi.fn(() => mocks.chain),
		query: {
			applications: { findFirst: mocks.findApplicationFirst },
			previewDeployments: { findFirst: mocks.findPreviewFirst },
			registry: { findFirst: mocks.findRegistryFirst },
			server: {
				findFirst: mocks.findServerFirst,
			},
			webServerSettings: {
				findFirst: mocks.findWebServerSettingsFirst,
			},
		},
	},
}));

vi.mock("@dokploy/server/utils/process/execAsync", async (importOriginal) => {
	const actual =
		await importOriginal<
			typeof import("@dokploy/server/utils/process/execAsync")
		>();
	return {
		...actual,
		execAsync: mocks.execAsync,
		execAsyncRemote: mocks.execAsyncRemote,
		execFileAsync: mocks.execFileAsync,
	};
});

vi.mock("@dokploy/server/services/deployment", () => {
	const deployment = {
		deploymentId: "dep-1",
		logPath: "/etc/dokploy/logs/app/dep-1.log",
	};
	return {
		appendDeploymentLog: vi.fn().mockResolvedValue(undefined),
		createDeployment: vi.fn().mockResolvedValue(deployment),
		createDeploymentPreview: vi.fn().mockResolvedValue(deployment),
		findAllDeploymentsByApplicationId: mocks.findAllDeploymentsByApplicationId,
		updateDeployment: vi.fn(),
		updateDeploymentStatus: mocks.updateDeploymentStatus,
	};
});

vi.mock("@dokploy/server/services/rollbacks", () => ({
	createRollback: mocks.createRollback,
}));

vi.mock("@dokploy/server/services/admin", () => ({
	getDokployUrl: vi.fn().mockResolvedValue("https://panel.example.com"),
}));

vi.mock("@dokploy/server/services/github", () => ({
	commentPreviewStatus: vi.fn().mockResolvedValue(undefined),
	issueCommentExists: vi.fn().mockResolvedValue(true),
	createPreviewDeploymentComment: vi.fn(),
	getIssueComment: vi.fn().mockReturnValue(""),
	updateIssueComment: vi.fn(),
	findGithubById: vi.fn(),
}));

vi.mock("@dokploy/server/services/patch", () => ({
	generateApplyPatchesCommand: vi.fn().mockResolvedValue(""),
}));

vi.mock("@dokploy/server/utils/providers/github", async (importOriginal) => {
	const actual =
		await importOriginal<
			typeof import("@dokploy/server/utils/providers/github")
		>();
	return {
		...actual,
		cloneGithubRepository: vi.fn().mockResolvedValue("echo clone;"),
	};
});

vi.mock("@dokploy/server/utils/providers/git", async (importOriginal) => {
	const actual =
		await importOriginal<
			typeof import("@dokploy/server/utils/providers/git")
		>();
	return {
		...actual,
		getGitCommitInfo: vi.fn().mockResolvedValue(null),
	};
});

vi.mock("@dokploy/server/utils/builders", async (importOriginal) => {
	const actual =
		await importOriginal<typeof import("@dokploy/server/utils/builders")>();
	return {
		...actual,
		getBuildCommand: mocks.getBuildCommand,
		getImageName: mocks.getImageName,
		mechanizeDockerContainer: mocks.mechanizeDockerContainer,
		resolvePushedImageRef: mocks.resolvePushedImageRef,
		waitForApplicationRollout: mocks.waitForApplicationRollout,
	};
});

vi.mock("@dokploy/server/utils/servers/remote-docker", () => ({
	getRemoteDocker: vi.fn().mockResolvedValue({}),
}));

vi.mock("@dokploy/server/utils/notifications/build-error", () => ({
	sendBuildErrorNotifications: mocks.sendBuildErrorNotifications,
}));

vi.mock("@dokploy/server/utils/notifications/build-success", () => ({
	sendBuildSuccessNotifications: mocks.sendBuildSuccessNotifications,
}));

import {
	deployApplication,
	deployPreviewApplication,
	rebuildApplication,
	rebuildPreviewApplication,
} from "@dokploy/server/services/application";
import * as registryService from "@dokploy/server/services/registry";
import { ExecError } from "@dokploy/server/utils/process/ExecError";
import { CommandTimeoutError } from "@dokploy/server/utils/process/execAsync";

const SOURCE_PASSWORD = "source-pass'\"$(id)\nsecret";
const SWARM_PASSWORD = "swarm-pass'\"$(whoami)\nsecret";
const BUILD_PASSWORD = "build-pass'\"$(uname)\nsecret";
const ROLLBACK_PASSWORD = "rollback-pass'\"$(pwd)\nsecret";
const ALL_PASSWORDS = [
	SOURCE_PASSWORD,
	SWARM_PASSWORD,
	BUILD_PASSWORD,
	ROLLBACK_PASSWORD,
];

const storedRegistries = new Map([
	[
		"reg-swarm",
		{
			registryId: "reg-swarm",
			registryName: "swarm",
			registryType: "cloud" as const,
			registryUrl: "swarm.registry.example.com",
			imagePrefix: "swarm-org",
			username: "swarm-user",
			password: SWARM_PASSWORD,
			organizationId: "org-1",
			createdAt: "2026-01-01T00:00:00.000Z",
		},
	],
	[
		"reg-build",
		{
			registryId: "reg-build",
			registryName: "build",
			registryType: "cloud" as const,
			registryUrl: "build.registry.example.com",
			imagePrefix: "build-org",
			username: "build-user",
			password: BUILD_PASSWORD,
			organizationId: "org-1",
			createdAt: "2026-01-02T00:00:00.000Z",
		},
	],
	[
		"reg-rollback",
		{
			registryId: "reg-rollback",
			registryName: "rollback",
			registryType: "cloud" as const,
			registryUrl: "rollback.registry.example.com",
			imagePrefix: "rollback-org",
			username: "rollback-user",
			password: ROLLBACK_PASSWORD,
			organizationId: "org-1",
			createdAt: "2026-01-03T00:00:00.000Z",
		},
	],
]);

const extractRegistryId = (query: { where?: { queryChunks?: unknown[] } }) => {
	for (const chunk of query?.where?.queryChunks ?? []) {
		if (chunk && typeof chunk === "object" && "value" in chunk) {
			const value = (chunk as { value: unknown }).value;
			if (typeof value === "string") {
				return value;
			}
		}
	}
	return undefined;
};

// Mirrors findApplicationById, which excludes registry.password.
const makeApplication = (overrides: Record<string, unknown> = {}) => ({
	applicationId: "app-1",
	name: "Web",
	appName: "web-app",
	sourceType: "docker",
	buildType: "dockerfile",
	dockerImage: "source.registry.example.com/team/app:1.0",
	registryUrl: "source.registry.example.com",
	username: "source-user",
	password: SOURCE_PASSWORD,
	serverId: "deploy-server",
	buildServerId: "build-server",
	registry: {
		registryId: "reg-swarm",
		registryType: "cloud",
		registryUrl: "swarm.registry.example.com",
		imagePrefix: "swarm-org",
		username: "swarm-user",
	},
	buildRegistry: {
		registryId: "reg-build",
		registryType: "cloud",
		registryUrl: "build.registry.example.com",
		imagePrefix: "build-org",
		username: "build-user",
	},
	rollbackRegistry: {
		registryId: "reg-rollback",
		registryType: "cloud",
		registryUrl: "rollback.registry.example.com",
		imagePrefix: "rollback-org",
		username: "rollback-user",
	},
	rollbackActive: true,
	owner: "org",
	repository: "repo",
	githubId: "gh-1",
	previewEnv: "",
	previewBuildArgs: "",
	previewBuildSecrets: "",
	domains: [],
	environmentId: "env-1",
	environment: {
		name: "production",
		projectId: "proj-1",
		project: { name: "Project", organizationId: "org-1" },
	},
	...overrides,
});

const decodeLoggedLines = (commands: string[]) =>
	commands
		.flatMap((cmd) => {
			const matches = [...cmd.matchAll(/echo "([^"]+)" \| base64 -d >>/g)];
			return matches.map((m) =>
				Buffer.from(m[1] ?? "", "base64").toString("utf8"),
			);
		})
		.join("\n");

const assertNoSecretInAnyCommandOrScript = () => {
	const commandTexts: string[] = [
		...mocks.execAsync.mock.calls.map(([cmd]) => String(cmd)),
		...mocks.execAsyncRemote.mock.calls.map(([, cmd]) => String(cmd)),
		...mocks.execFileAsync.mock.calls.map(([bin, args]) =>
			[String(bin), ...((args as string[]) ?? [])].join(" "),
		),
	];

	const buildExecInputs: string[] = [
		...mocks.execAsync.mock.calls
			.filter(([cmd]) => String(cmd).includes(": dokploy-build:"))
			.map(([, options]) =>
				String((options as { input?: string } | undefined)?.input ?? ""),
			),
		...mocks.execAsyncRemote.mock.calls
			.filter(([, cmd]) => String(cmd).includes(": dokploy-build:"))
			.map(([, , , options]) =>
				String((options as { input?: string } | undefined)?.input ?? ""),
			),
	];

	for (const text of commandTexts) {
		expect(text).not.toContain("DOCKER_CONFIG");
		for (const secret of ALL_PASSWORDS) {
			expect(text).not.toContain(secret);
		}
	}

	const buildScripts = commandTexts.filter((cmd) =>
		cmd.includes(": dokploy-build:"),
	);
	expect(buildScripts.length).toBeGreaterThan(0);
	expect(buildExecInputs.length).toBe(buildScripts.length);
	for (const script of buildExecInputs) {
		expect(script).not.toContain("docker login");
		expect(script).not.toContain("DOCKER_CONFIG");
		for (const secret of ALL_PASSWORDS) {
			expect(script).not.toContain(secret);
		}
	}
};

beforeEach(() => {
	vi.clearAllMocks();
	mocks.events.length = 0;
	vi.spyOn(console, "error").mockImplementation(() => {});

	mocks.chain.set?.mockImplementation(() => mocks.chain);
	mocks.chain.where?.mockImplementation(() => mocks.chain);
	mocks.chain.returning?.mockResolvedValue([{}]);

	mocks.findRegistryFirst.mockImplementation(async (query) => {
		const id = extractRegistryId(query);
		return id ? storedRegistries.get(id) : undefined;
	});
	mocks.findServerFirst.mockResolvedValue({ buildTimeoutMinutes: 60 });
	mocks.findWebServerSettingsFirst.mockResolvedValue({
		buildTimeoutMinutes: 60,
	});
	mocks.findAllDeploymentsByApplicationId.mockResolvedValue([
		{ deploymentId: "dep-1" },
	]);
	mocks.createRollback.mockResolvedValue({ image: "web-app:rollback-1" });
	mocks.getBuildCommand.mockImplementation(async (app) =>
		app.sourceType === "docker" ? "" : "echo build;",
	);
	mocks.getImageName.mockResolvedValue(
		"swarm.registry.example.com/swarm-org/web-app:latest",
	);
	mocks.resolvePushedImageRef.mockImplementation(async () => {
		mocks.events.push({ kind: "resolve-digest" });
		return undefined;
	});
	mocks.mechanizeDockerContainer.mockResolvedValue(undefined);
	mocks.waitForApplicationRollout.mockResolvedValue(undefined);

	mocks.execFileAsync.mockImplementation(async (bin, args, options) => {
		mocks.events.push({
			kind: "local-login",
			args: [String(bin), ...((args as string[]) ?? [])],
			input: options?.input,
			timeoutMs: options?.timeoutMs,
		});
		return { stdout: "Login Succeeded", stderr: "" };
	});
	mocks.execAsync.mockImplementation(async (command, options) => {
		mocks.events.push({
			kind: "local-exec",
			command: String(command),
			input: options?.input ? String(options.input) : undefined,
		});
		return { stdout: "", stderr: "" };
	});
	mocks.execAsyncRemote.mockImplementation(
		async (serverId, command, _onData, options) => {
			if (
				options?.input !== undefined &&
				String(command).includes("docker login")
			) {
				mocks.events.push({
					kind: "remote-login",
					serverId,
					command: String(command),
					input: String(options.input),
					timeoutMs: options.timeoutMs,
				});
			} else {
				mocks.events.push({
					kind: "remote-exec",
					serverId,
					command: String(command),
					input: options?.input ? String(options.input) : undefined,
				});
			}
			return { stdout: "", stderr: "" };
		},
	);
});

describe("build registry login via stdin", () => {
	it("removes safeDockerLoginCommand from registry service", () => {
		expect("safeDockerLoginCommand" in registryService).toBe(false);
	});

	it("logs in via stdin before pull and before each tag+push on a remote build server", async () => {
		mocks.findApplicationFirst.mockResolvedValue(makeApplication());

		await deployApplication({
			applicationId: "app-1",
			titleLog: "Deploy",
			descriptionLog: "",
		});

		const relevant = mocks.events.filter(
			(e) =>
				e.kind === "remote-login" ||
				(e.kind === "remote-exec" && e.command?.includes(": dokploy-build:")),
		);

		expect(relevant.map((e) => e.kind)).toEqual([
			"remote-login",
			"remote-exec",
			"remote-login",
			"remote-exec",
			"remote-login",
			"remote-exec",
			"remote-login",
			"remote-exec",
		]);

		// Every phase runs on the build server, never the deploy server.
		expect(relevant.every((e) => e.serverId === "build-server")).toBe(true);

		expect(relevant[0]?.command).toContain("source.registry.example.com");
		expect(relevant[0]?.input).toBe(SOURCE_PASSWORD);
		expect(relevant[1]?.input).toContain("docker pull");

		expect(relevant[2]?.command).toContain("swarm.registry.example.com");
		expect(relevant[2]?.input).toBe(SWARM_PASSWORD);
		expect(relevant[3]?.input).toContain(
			"docker push swarm.registry.example.com/swarm-org/app\\:1.0",
		);

		expect(relevant[4]?.command).toContain("build.registry.example.com");
		expect(relevant[4]?.input).toBe(BUILD_PASSWORD);
		expect(relevant[5]?.input).toContain(
			"docker push build.registry.example.com/build-org/app\\:1.0",
		);

		expect(relevant[6]?.command).toContain("rollback.registry.example.com");
		expect(relevant[6]?.input).toBe(ROLLBACK_PASSWORD);
		expect(relevant[7]?.input).toContain(
			"docker push rollback.registry.example.com/rollback-org/web-app\\:rollback-1",
		);

		expect(mocks.findRegistryFirst).toHaveBeenCalledTimes(3);
		assertNoSecretInAnyCommandOrScript();
	});

	it("passes local login passwords strictly via execFileAsync input", async () => {
		mocks.findApplicationFirst.mockResolvedValue(
			makeApplication({ serverId: null, buildServerId: null }),
		);

		await deployApplication({
			applicationId: "app-1",
			titleLog: "Deploy",
			descriptionLog: "",
		});

		const relevant = mocks.events.filter(
			(e) =>
				e.kind === "local-login" ||
				(e.kind === "local-exec" && e.command?.includes(": dokploy-build:")),
		);

		expect(relevant.map((e) => e.kind)).toEqual([
			"local-login",
			"local-exec",
			"local-login",
			"local-exec",
			"local-login",
			"local-exec",
			"local-login",
			"local-exec",
		]);
		expect(relevant[0]?.input).toBe(SOURCE_PASSWORD);
		expect(relevant[2]?.input).toBe(SWARM_PASSWORD);
		expect(relevant[4]?.input).toBe(BUILD_PASSWORD);
		expect(relevant[6]?.input).toBe(ROLLBACK_PASSWORD);
		expect(mocks.execAsyncRemote).not.toHaveBeenCalled();
		assertNoSecretInAnyCommandOrScript();
	});

	it("skips rollback registry login and push when rollbackActive is false", async () => {
		mocks.findApplicationFirst.mockResolvedValue(
			makeApplication({ rollbackActive: false }),
		);

		await deployApplication({
			applicationId: "app-1",
			titleLog: "Deploy",
			descriptionLog: "",
		});

		const loginInputs = mocks.events
			.filter((e) => e.kind === "remote-login")
			.map((e) => e.input);

		expect(loginInputs).toEqual([
			SOURCE_PASSWORD,
			SWARM_PASSWORD,
			BUILD_PASSWORD,
		]);
		expect(mocks.createRollback).not.toHaveBeenCalled();
		expect(mocks.findRegistryFirst).toHaveBeenCalledTimes(2);
		assertNoSecretInAnyCommandOrScript();
	});

	it("skips source pull login in rebuildApplication while still logging in before pushes", async () => {
		mocks.findApplicationFirst.mockResolvedValue(makeApplication());

		await rebuildApplication({
			applicationId: "app-1",
			titleLog: "Rebuild",
			descriptionLog: "",
		});

		const relevant = mocks.events.filter(
			(e) =>
				e.kind === "remote-login" ||
				(e.kind === "remote-exec" && e.command?.includes(": dokploy-build:")),
		);

		expect(relevant.map((e) => e.kind)).toEqual([
			"remote-exec",
			"remote-login",
			"remote-exec",
			"remote-login",
			"remote-exec",
			"remote-login",
			"remote-exec",
		]);
		const loginInputs = relevant
			.filter((e) => e.kind === "remote-login")
			.map((e) => e.input);
		expect(loginInputs).toEqual([
			SWARM_PASSWORD,
			BUILD_PASSWORD,
			ROLLBACK_PASSWORD,
		]);
		assertNoSecretInAnyCommandOrScript();
	});

	it.each([
		[
			"deployPreviewApplication",
			() =>
				deployPreviewApplication({
					applicationId: "app-1",
					titleLog: "Preview",
					descriptionLog: "",
					previewDeploymentId: "preview-1",
				}),
		],
		[
			"rebuildPreviewApplication",
			() =>
				rebuildPreviewApplication({
					applicationId: "app-1",
					titleLog: "Rebuild Preview",
					descriptionLog: "",
					previewDeploymentId: "preview-1",
				}),
		],
	])(
		"logs in before each upload and skips rollback registry in %s",
		async (_name, run) => {
			const app = makeApplication({
				sourceType: "github",
				username: null,
				password: null,
			});
			mocks.findApplicationFirst.mockResolvedValue(structuredClone(app));
			mocks.findPreviewFirst.mockResolvedValue({
				previewDeploymentId: "preview-1",
				appName: "preview-web-app",
				branch: "feature",
				pullRequestNumber: "1",
				pullRequestCommentId: "1",
				domain: { host: "preview.example.com", https: false },
				application: app,
			});

			await run();

			const loginInputs = mocks.events
				.filter((e) => e.kind === "remote-login")
				.map((e) => e.input);
			expect(loginInputs).toEqual([SWARM_PASSWORD, BUILD_PASSWORD]);
			expect(mocks.createRollback).not.toHaveBeenCalled();
			assertNoSecretInAnyCommandOrScript();
		},
	);

	it("does not call docker login or extra runBuildCommand when no registries are configured", async () => {
		mocks.findApplicationFirst.mockResolvedValue(
			makeApplication({
				sourceType: "github",
				username: null,
				password: null,
				registry: null,
				buildRegistry: null,
				rollbackRegistry: null,
				rollbackActive: false,
			}),
		);

		await deployApplication({
			applicationId: "app-1",
			titleLog: "Deploy",
			descriptionLog: "",
		});

		const loginEvents = mocks.events.filter(
			(e) => e.kind === "local-login" || e.kind === "remote-login",
		);
		const buildCommands = mocks.events.filter(
			(e) =>
				(e.kind === "local-exec" || e.kind === "remote-exec") &&
				e.command?.includes(": dokploy-build:"),
		);

		expect(loginEvents).toHaveLength(0);
		expect(mocks.findRegistryFirst).not.toHaveBeenCalled();
		expect(buildCommands).toHaveLength(1);
		expect(buildCommands[0]?.command).not.toContain("echo build;");
		expect(buildCommands[0]?.input).toContain("echo build;");
	});

	it("calls resolvePushedImageRef strictly after the last docker push", async () => {
		mocks.findApplicationFirst.mockResolvedValue(
			makeApplication({
				sourceType: "github",
				username: null,
				password: null,
			}),
		);

		await deployApplication({
			applicationId: "app-1",
			titleLog: "Deploy",
			descriptionLog: "",
		});

		const pushIndices = mocks.events
			.map((e, index) =>
				e.kind === "remote-exec" && e.input?.includes("docker push")
					? index
					: -1,
			)
			.filter((index) => index !== -1);
		const resolveIndex = mocks.events.findIndex(
			(e) => e.kind === "resolve-digest",
		);

		expect(pushIndices).toHaveLength(3);
		expect(resolveIndex).toBeGreaterThan(pushIndices.at(-1) ?? -1);
	});

	it("writes sanitized '❌ Login failed' to local deployment.logPath on local login failure", async () => {
		mocks.findApplicationFirst.mockResolvedValue(
			makeApplication({ serverId: null, buildServerId: null }),
		);
		mocks.execFileAsync.mockRejectedValueOnce(
			new Error(
				`Command failed with code 1. Stderr: invalid token ${SOURCE_PASSWORD}`,
			),
		);

		await expect(
			deployApplication({
				applicationId: "app-1",
				titleLog: "Deploy",
				descriptionLog: "",
			}),
		).rejects.toThrow("❌ Login failed:");

		const localCommands = mocks.execAsync.mock.calls.map(([cmd]) =>
			String(cmd),
		);
		expect(localCommands.some((cmd) => cmd.includes("docker pull"))).toBe(
			false,
		);
		const logged = decodeLoggedLines(localCommands);
		expect(logged).toContain("❌ Login failed:");
		expect(logged).toContain("invalid token ***");
		expect(logged).not.toContain(SOURCE_PASSWORD);
		expect(mocks.updateDeploymentStatus).toHaveBeenCalledWith("dep-1", "error");
		expect(mocks.mechanizeDockerContainer).not.toHaveBeenCalled();
		expect(mocks.execAsyncRemote).not.toHaveBeenCalled();
	});

	it("bounds login timeout to 60s or remaining build budget and reports local timeout as error", async () => {
		mocks.findWebServerSettingsFirst.mockResolvedValue({
			buildTimeoutMinutes: 0.25,
		});
		mocks.findApplicationFirst.mockResolvedValue(
			makeApplication({ serverId: null, buildServerId: null }),
		);
		mocks.execFileAsync.mockImplementationOnce(async (_bin, _args, options) => {
			mocks.events.push({
				kind: "local-login",
				input: options?.input,
				timeoutMs: options?.timeoutMs,
			});
			throw new Error(`Command timed out after ${options?.timeoutMs} ms`);
		});

		await expect(
			deployApplication({
				applicationId: "app-1",
				titleLog: "Deploy",
				descriptionLog: "",
			}),
		).rejects.toThrow(/❌ Login failed: Registry login timed out after \d+s/);

		const loginEvent = mocks.events.find((e) => e.kind === "local-login");
		expect(loginEvent?.timeoutMs).toBeDefined();
		expect(loginEvent?.timeoutMs).toBeGreaterThan(0);
		expect(loginEvent?.timeoutMs).toBeLessThanOrEqual(15_000);

		const localCommands = mocks.execAsync.mock.calls.map(([cmd]) =>
			String(cmd),
		);
		expect(localCommands.some((cmd) => cmd.includes("docker pull"))).toBe(
			false,
		);
		const logged = decodeLoggedLines(localCommands);
		expect(logged).toMatch(
			/❌ Login failed: Registry login timed out after \d+s/,
		);
		expect(mocks.updateDeploymentStatus).toHaveBeenCalledWith("dep-1", "error");
		expect(mocks.mechanizeDockerContainer).not.toHaveBeenCalled();
	});

	it("forwards timeoutMs to remote dockerLogin and reports remote timeout as error", async () => {
		mocks.findServerFirst.mockResolvedValue({ buildTimeoutMinutes: 60 });
		mocks.findApplicationFirst.mockResolvedValue(makeApplication());
		mocks.execAsyncRemote.mockImplementation(
			async (serverId, command, _onData, options) => {
				if (options?.input === SOURCE_PASSWORD) {
					mocks.events.push({
						kind: "remote-login",
						serverId,
						command: String(command),
						input: options.input,
						timeoutMs: options.timeoutMs,
					});
					throw new CommandTimeoutError(options.timeoutMs ?? 60_000);
				}
				return { stdout: "", stderr: "" };
			},
		);

		await expect(
			deployApplication({
				applicationId: "app-1",
				titleLog: "Deploy",
				descriptionLog: "",
			}),
		).rejects.toThrow("❌ Login failed: Registry login timed out after 60s");

		const loginEvent = mocks.events.find((e) => e.kind === "remote-login");
		expect(loginEvent?.timeoutMs).toBe(
			registryService.REGISTRY_LOGIN_TIMEOUT_MS,
		);

		const remoteCommands = mocks.execAsyncRemote.mock.calls
			.filter(([serverId]) => serverId === "build-server")
			.map(([, cmd]) => String(cmd));
		expect(remoteCommands.some((cmd) => cmd.includes("docker pull"))).toBe(
			false,
		);
		const logged = decodeLoggedLines(remoteCommands);
		expect(logged).toContain(
			"❌ Login failed: Registry login timed out after 60s",
		);
		expect(mocks.updateDeploymentStatus).toHaveBeenCalledWith("dep-1", "error");
		expect(mocks.mechanizeDockerContainer).not.toHaveBeenCalled();
	});

	it("fails immediately when remaining build time budget is already exhausted", async () => {
		await expect(
			registryService.loginRegistryById("reg-swarm", "build-server", 0),
		).rejects.toThrow(
			"❌ Login failed: Registry login timed out (build time budget exhausted)",
		);
		expect(mocks.execAsyncRemote).not.toHaveBeenCalled();
		expect(mocks.execFileAsync).not.toHaveBeenCalled();
	});

	it("masks raw, shell-escaped, and JSON-escaped forms of passwords containing quotes and backslashes", () => {
		const trickyPassword = 'p@ss"with\\slash\nend';
		const jsonEscaped = JSON.stringify(trickyPassword).slice(1, -1);
		const error = new Error(
			`raw=${trickyPassword} json={"password":"${jsonEscaped}"} Authorization: Bearer secret-token-123`,
		);

		const sanitized = registryService.sanitizeRegistryError(
			error,
			trickyPassword,
		);

		expect(sanitized).not.toContain(trickyPassword);
		expect(sanitized).not.toContain(jsonEscaped);
		expect(sanitized).not.toContain("secret-token-123");
		expect(sanitized).toContain("***");
	});

	it("writes sanitized '❌ Login failed' to deployment.logPath when source pull login fails", async () => {
		mocks.findApplicationFirst.mockResolvedValue(makeApplication());
		mocks.execAsyncRemote.mockImplementation(
			async (serverId, command, _onData, options) => {
				if (options?.input === SOURCE_PASSWORD) {
					throw new ExecError(`denied ${SOURCE_PASSWORD}`, {
						command: String(command),
						stderr: `unauthorized for ${SOURCE_PASSWORD}`,
						serverId,
					});
				}
				return { stdout: "", stderr: "" };
			},
		);

		await expect(
			deployApplication({
				applicationId: "app-1",
				titleLog: "Deploy",
				descriptionLog: "",
			}),
		).rejects.toThrow("❌ Login failed:");

		const remoteCommands = mocks.execAsyncRemote.mock.calls
			.filter(([serverId]) => serverId === "build-server")
			.map(([, cmd]) => String(cmd));
		expect(remoteCommands.some((cmd) => cmd.includes("docker pull"))).toBe(
			false,
		);
		const logged = decodeLoggedLines(remoteCommands);
		expect(logged).toContain("❌ Login failed:");
		expect(logged).toContain("unauthorized for ***");
		expect(logged).not.toContain(SOURCE_PASSWORD);
		expect(mocks.updateDeploymentStatus).toHaveBeenCalledWith("dep-1", "error");
		expect(mocks.mechanizeDockerContainer).not.toHaveBeenCalled();
	});

	it.each([
		[
			"deployApplication",
			() =>
				deployApplication({
					applicationId: "app-1",
					titleLog: "Deploy",
					descriptionLog: "",
				}),
		],
		[
			"rebuildApplication",
			() =>
				rebuildApplication({
					applicationId: "app-1",
					titleLog: "Rebuild",
					descriptionLog: "",
				}),
		],
		[
			"deployPreviewApplication",
			() =>
				deployPreviewApplication({
					applicationId: "app-1",
					titleLog: "Preview",
					descriptionLog: "",
					previewDeploymentId: "preview-1",
				}),
		],
		[
			"rebuildPreviewApplication",
			() =>
				rebuildPreviewApplication({
					applicationId: "app-1",
					titleLog: "Rebuild Preview",
					descriptionLog: "",
					previewDeploymentId: "preview-1",
				}),
		],
	])(
		"writes sanitized '❌ Login failed' to deployment.logPath on upload login failure in %s",
		async (_name, run) => {
			const app = makeApplication({
				sourceType: "github",
				username: null,
				password: null,
			});
			mocks.findApplicationFirst.mockResolvedValue(structuredClone(app));
			mocks.findPreviewFirst.mockResolvedValue({
				previewDeploymentId: "preview-1",
				appName: "preview-web-app",
				branch: "feature",
				pullRequestNumber: "1",
				pullRequestCommentId: "1",
				domain: { host: "preview.example.com", https: false },
				application: app,
			});

			mocks.execAsyncRemote.mockImplementation(
				async (serverId, command, _onData, options) => {
					if (options?.input === SWARM_PASSWORD) {
						throw new ExecError(`login error ${SWARM_PASSWORD}`, {
							command: String(command),
							stderr: `bad credentials ${SWARM_PASSWORD}`,
							serverId,
						});
					}
					return { stdout: "", stderr: "" };
				},
			);

			await expect(run()).rejects.toThrow("❌ Login failed:");

			const remoteCommands = mocks.execAsyncRemote.mock.calls
				.filter(([serverId]) => serverId === "build-server")
				.map(([, cmd]) => String(cmd));
			expect(remoteCommands.some((cmd) => cmd.includes("docker push"))).toBe(
				false,
			);
			const logged = decodeLoggedLines(remoteCommands);
			expect(logged).toContain("❌ Login failed:");
			expect(logged).toContain("bad credentials ***");
			expect(logged).not.toContain(SWARM_PASSWORD);
			expect(mocks.updateDeploymentStatus).toHaveBeenCalledWith(
				"dep-1",
				"error",
			);
			expect(mocks.mechanizeDockerContainer).not.toHaveBeenCalled();
		},
	);
});
