import { createHmac } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createNodeResponse } from "../utils/node-http";

const mocks = vi.hoisted(() => ({
	applicationsFindFirst: vi.fn(),
	queueAdd: vi.fn(),
}));

vi.mock("drizzle-orm", async (importOriginal) => ({
	...(await importOriginal<typeof import("drizzle-orm")>()),
	eq: vi.fn((field: string, value: unknown) => ({ field, value })),
}));

vi.mock("@/server/db/schema", () => ({
	applications: {
		refreshToken: "application.refreshToken",
	},
}));

vi.mock("@dokploy/server/db", () => ({
	db: {
		query: {
			applications: {
				findFirst: mocks.applicationsFindFirst,
			},
		},
	},
}));

vi.mock("@dokploy/server", () => ({
	IS_CLOUD: false,
	shouldDeploy: vi.fn(() => true),
	getBitbucketHeaders: vi.fn(() => ({})),
}));

vi.mock("@/server/queues/queueSetup", () => ({
	myQueue: {
		add: mocks.queueAdd,
	},
}));

vi.mock("@/server/utils/deploy", () => ({
	deploy: vi.fn(),
}));

vi.mock("@dokploy/server/services/deployment-freeze", () => ({
	getActiveDeploymentFreeze: vi.fn(async () => null),
	getEffectiveDeploymentFreeze: vi.fn(async () => ({
		effective: null,
		serviceFreeze: null,
		environmentFreeze: null,
		environmentId: null,
	})),
	recordSkippedDeploymentFreeze: vi.fn(async () => undefined),
	recordSkippedEffectiveDeploymentFreeze: vi.fn(async () => undefined),
}));

import handler from "@/server/routes/deploy/refresh-token";

const IMAGE = "ghcr.io/dokploy/app";

const createResponse = createNodeResponse;

const createRequest = (headers: Record<string, string>, body: unknown) =>
	({
		method: "POST",
		headers,
		body,
	}) as unknown as Parameters<typeof handler>[0];

// The fork accepts GitHub webhooks only with a valid signature.
const WEBHOOK_SECRET = "webhook-secret";

const signBody = (body: unknown) =>
	`sha256=${createHmac("sha256", WEBHOOK_SECRET).update(JSON.stringify(body)).digest("hex")}`;

// Trimmed from real deliveries for a single `docker/github-builder` push:
// per-platform manifests and the index arrive untagged, tags arrive last
const createRegistryPackageRequest = (tag: string, mediaType: string) => {
	const body = {
		action: "published",
		registry_package: {
			package_version: {
				version:
					"sha256:ad66dd7acea330b3e20ca2f172cc7ac170ff094a005c7bc9ef27f5f6019a7c58",
				package_url: `${IMAGE}:${tag}`,
				container_metadata: {
					tag: {
						name: tag,
						digest:
							"sha256:ad66dd7acea330b3e20ca2f172cc7ac170ff094a005c7bc9ef27f5f6019a7c58",
					},
					manifest: { media_type: mediaType },
				},
			},
		},
	};
	return createRequest(
		{
			"x-github-event": "registry_package",
			"x-hub-signature-256": signBody(body),
		},
		body,
	);
};

const MANIFEST = "application/vnd.oci.image.manifest.v1+json";
const INDEX = "application/vnd.oci.image.index.v1+json";

describe("Deploy webhook for docker applications", () => {
	beforeEach(() => {
		vi.clearAllMocks();
		mocks.queueAdd.mockResolvedValue({ id: "job-id" });
		mocks.applicationsFindFirst.mockResolvedValue({
			applicationId: "application-id",
			sourceType: "docker",
			dockerImage: `${IMAGE}:latest`,
			autoDeploy: true,
			serverId: null,
			github: { githubWebhookSecret: WEBHOOK_SECRET },
		});
	});

	it.each([
		["manifest", MANIFEST],
		["index", INDEX],
	])("skips untagged registry_package events (%s)", async (_, mediaType) => {
		const res = createResponse();

		await handler(
			createRegistryPackageRequest("", mediaType),
			res,
			"refresh-token",
		);

		expect(res.status).toHaveBeenCalledExactlyOnceWith(200);
		expect(res.json).toHaveBeenCalledWith({
			message: "Untagged image version, skipping deployment",
		});
		expect(mocks.queueAdd).not.toHaveBeenCalled();
	});

	it("deploys registry_package events for the configured tag", async () => {
		const res = createResponse();

		await handler(
			createRegistryPackageRequest("latest", INDEX),
			res,
			"refresh-token",
		);

		expect(res.status).toHaveBeenCalledExactlyOnceWith(200);
		expect(mocks.queueAdd).toHaveBeenCalledTimes(1);
		expect(mocks.queueAdd.mock.calls[0]?.[1]).toMatchObject({
			applicationId: "application-id",
			type: "deploy",
		});
	});

	it.each([
		"sha-8903ce2",
		"sha256-ad66dd7acea330b3e20ca2f172cc7ac170ff094a005c7bc9ef27f5f6019a7c58",
	])("rejects registry_package events for other tags (%s)", async (tag) => {
		const res = createResponse();

		await handler(
			createRegistryPackageRequest(tag, INDEX),
			res,
			"refresh-token",
		);

		expect(res.status).toHaveBeenCalledExactlyOnceWith(301);
		expect(mocks.queueAdd).not.toHaveBeenCalled();
	});

	it("deploys the configured image when the request has no image info", async () => {
		const res = createResponse();

		await handler(createRequest({}, {}), res, "refresh-token");

		expect(res.status).toHaveBeenCalledExactlyOnceWith(200);
		expect(mocks.queueAdd).toHaveBeenCalledTimes(1);
	});

	it("deploys Docker Hub webhooks for the configured tag", async () => {
		mocks.applicationsFindFirst.mockResolvedValue({
			applicationId: "application-id",
			sourceType: "docker",
			dockerImage: "dokploy/app:latest",
			autoDeploy: true,
			serverId: null,
		});
		const res = createResponse();

		await handler(
			createRequest(
				{ "user-agent": "Go-http-client/1.1" },
				{
					push_data: { tag: "latest" },
					repository: { repo_name: "dokploy/app" },
				},
			),
			res,
			"refresh-token",
		);

		expect(res.status).toHaveBeenCalledExactlyOnceWith(200);
		expect(mocks.queueAdd).toHaveBeenCalledTimes(1);
	});
});
