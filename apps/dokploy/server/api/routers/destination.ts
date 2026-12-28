import {
	createDestination,
	execAsync,
	execAsyncRemote,
	findDestinationById,
	findDestinationOptionsByOrganization,
	getAccessibleServerIds,
	IS_CLOUD,
	removeDestinationById,
	updateDestinationById,
} from "@dokploy/server";
import { db } from "@dokploy/server/db";
import { assertDecrypted } from "@dokploy/server/lib/encryption";
import { getS3CredentialsOptions } from "@dokploy/server/utils/backups/utils";
import { runDestinationConnectionTest } from "@dokploy/server/utils/destination/connection-test";
import {
	type DestinationConnectionTestReport,
	formatDestinationConnectionTestReport,
	isDestinationConnectionTestPassed,
} from "@dokploy/server/utils/destination/connection-test-report";
import { assertDestinationEndpointAllowed } from "@dokploy/server/utils/destination/endpoint";
import {
	isRedactedSecretValue,
	redactSecretFields,
	redactSecretFieldsList,
	redactSensitiveText,
} from "@dokploy/server/utils/security/redaction";
import { TRPCError } from "@trpc/server";
import { desc, eq } from "drizzle-orm";
import {
	createTRPCRouter,
	requireSensitiveVerification,
	withPermission,
} from "@/server/api/trpc";
import { audit } from "@/server/api/utils/audit";
import {
	apiCreateDestination,
	apiFindOneDestination,
	apiRemoveDestination,
	apiTestDestinationConnection,
	apiUpdateDestination,
	destinations,
} from "@/server/db/schema";

const assertDestinationServerAccess = async (
	ctx: { session: Parameters<typeof getAccessibleServerIds>[0] },
	serverId?: string,
) => {
	if (!serverId) {
		return;
	}

	const accessibleIds = await getAccessibleServerIds(ctx.session);
	if (!accessibleIds.has(serverId)) {
		throw new TRPCError({
			code: "UNAUTHORIZED",
			message: "You are not authorized to access this server",
		});
	}
};

// The encryption key is a secret like the access key: the API never hands it
// out.
const DESTINATION_SECRET_FIELDS = ["secretAccessKey", "encryptionKey"];

// The fork's backup, restore and retention commands have no encryption path
// yet, so a destination marked as encrypted would still get plain backups;
// neither encryption field is stored.
const withoutBackupEncryption = <
	T extends { encryptionEnabled?: boolean; encryptionKey?: string },
>({
	encryptionEnabled,
	encryptionKey: _encryptionKey,
	...input
}: T) => {
	if (encryptionEnabled) {
		throw new TRPCError({
			code: "BAD_REQUEST",
			message: "Backup encryption is not available in this build yet",
		});
	}
	return input;
};

const normalizeDestinationEndpointInput = async <
	T extends { endpoint: string },
>(
	input: T,
) => {
	const trimmedEndpoint = input.endpoint?.trim() ?? "";
	if (!trimmedEndpoint && !IS_CLOUD) {
		return { ...input, endpoint: "" };
	}
	return {
		...input,
		endpoint: await assertDestinationEndpointAllowed(trimmedEndpoint, {
			allowPrivateNetwork: !IS_CLOUD,
			fieldName: "S3 endpoint",
		}),
	};
};

const assertEnvAuthAllowed = (
	accessKey: string,
	secretAccessKey: string,
	role: string,
) => {
	if (accessKey.trim() || secretAccessKey.trim()) {
		return;
	}
	if (IS_CLOUD) {
		throw new TRPCError({
			code: "BAD_REQUEST",
			message:
				"Access Key ID and Secret Access Key are required on Dokploy Cloud",
		});
	}
	if (role !== "owner") {
		throw new TRPCError({
			code: "FORBIDDEN",
			message:
				"Only the organization owner can use IAM role / environment authentication",
		});
	}
};

const normalizeCredentials = <
	T extends { accessKey?: string; secretAccessKey?: string },
>(
	input: T,
): T => ({
	...input,
	...(input.accessKey !== undefined
		? { accessKey: input.accessKey.trim() ? input.accessKey : "" }
		: {}),
	...(input.secretAccessKey !== undefined
		? {
				secretAccessKey: input.secretAccessKey.trim()
					? input.secretAccessKey
					: "",
			}
		: {}),
});

export const destinationRouter = createTRPCRouter({
	create: withPermission("destination", "create")
		.use(requireSensitiveVerification)
		.input(apiCreateDestination)
		.mutation(async ({ input, ctx }) => {
			const plainInput = withoutBackupEncryption(input);
			assertEnvAuthAllowed(
				plainInput.accessKey,
				plainInput.secretAccessKey,
				ctx.user.role,
			);
			try {
				const destinationInput =
					await normalizeDestinationEndpointInput(plainInput);
				const result = await createDestination(
					normalizeCredentials(destinationInput),
					ctx.session.activeOrganizationId,
				);
				await audit(ctx, {
					action: "create",
					resourceType: "destination",
					resourceId: result.destinationId,
					resourceName: input.name,
				});
				return redactSecretFields(result, DESTINATION_SECRET_FIELDS);
			} catch (error) {
				if (error instanceof TRPCError) {
					throw error;
				}
				throw new TRPCError({
					code: "BAD_REQUEST",
					message: "Error creating the destination",
					cause: error,
				});
			}
		}),
	testConnection: withPermission("destination", "create")
		.input(apiTestDestinationConnection)
		.mutation(async ({ input, ctx }) => {
			// The cloud form's server picker sends "none" for no server.
			const serverId = input.serverId === "none" ? undefined : input.serverId;
			if (IS_CLOUD && !serverId) {
				throw new TRPCError({
					code: "NOT_FOUND",
					message: "Server not found",
				});
			}
			const { destinationId, ...connectionInput } = input;
			if (!isRedactedSecretValue(connectionInput.secretAccessKey)) {
				assertEnvAuthAllowed(
					connectionInput.accessKey,
					connectionInput.secretAccessKey,
					ctx.user.role,
				);
			}
			await assertDestinationServerAccess(ctx, serverId);

			if (isRedactedSecretValue(connectionInput.secretAccessKey)) {
				if (!destinationId) {
					throw new TRPCError({
						code: "BAD_REQUEST",
						message:
							"The secret access key is hidden. Enter it again or pass destinationId to test the saved destination.",
					});
				}
				const destination = await findDestinationById(destinationId);
				if (destination.organizationId !== ctx.session.activeOrganizationId) {
					throw new TRPCError({
						code: "UNAUTHORIZED",
						message: "You are not allowed to access this destination",
					});
				}
				connectionInput.accessKey = assertDecrypted(
					connectionInput.accessKey,
					"Destination Access Key ID",
				);
				connectionInput.secretAccessKey = assertDecrypted(
					destination.secretAccessKey,
					"Destination Secret Access Key",
				);
				assertEnvAuthAllowed(
					connectionInput.accessKey,
					connectionInput.secretAccessKey,
					ctx.user.role,
				);
			}

			let report: DestinationConnectionTestReport;
			try {
				const destinationInput =
					await normalizeDestinationEndpointInput(connectionInput);
				const hasStaticKeys = Boolean(
					destinationInput.accessKey?.trim() &&
						destinationInput.secretAccessKey?.trim(),
				);
				const s3Options = hasStaticKeys
					? { serverId }
					: await getS3CredentialsOptions(serverId);
				report = await runDestinationConnectionTest(
					{
						...destinationInput,
						organizationId: ctx.session.activeOrganizationId,
					},
					(command) =>
						serverId ? execAsyncRemote(serverId, command) : execAsync(command),
					s3Options,
				);
			} catch (error) {
				if (error instanceof TRPCError) {
					throw error;
				}
				throw new TRPCError({
					code: "BAD_REQUEST",
					message:
						error instanceof Error
							? redactSensitiveText(error.message)
							: "Error connecting to bucket",
					cause: error,
				});
			}

			if (!isDestinationConnectionTestPassed(report)) {
				throw new TRPCError({
					code: "BAD_REQUEST",
					message: formatDestinationConnectionTestReport(report),
				});
			}
			return report;
		}),
	one: withPermission("destination", "read")
		.input(apiFindOneDestination)
		.query(async ({ input, ctx }) => {
			const destination = await findDestinationById(input.destinationId);
			if (destination.organizationId !== ctx.session.activeOrganizationId) {
				throw new TRPCError({
					code: "UNAUTHORIZED",
					message: "You are not allowed to access this destination",
				});
			}
			return redactSecretFields(destination, DESTINATION_SECRET_FIELDS);
		}),
	all: withPermission("destination", "read").query(async ({ ctx }) => {
		const destinationList = await db.query.destinations.findMany({
			where: eq(destinations.organizationId, ctx.session.activeOrganizationId),
			orderBy: [desc(destinations.createdAt)],
		});
		return redactSecretFieldsList(destinationList, DESTINATION_SECRET_FIELDS);
	}),
	backupOptions: withPermission("backup", "read").query(({ ctx }) =>
		findDestinationOptionsByOrganization(ctx.session.activeOrganizationId),
	),
	volumeBackupOptions: withPermission("volumeBackup", "read").query(({ ctx }) =>
		findDestinationOptionsByOrganization(ctx.session.activeOrganizationId),
	),
	remove: withPermission("destination", "delete")
		.use(requireSensitiveVerification)
		.input(apiRemoveDestination)
		.mutation(async ({ input, ctx }) => {
			try {
				const destination = await findDestinationById(input.destinationId);

				if (destination.organizationId !== ctx.session.activeOrganizationId) {
					throw new TRPCError({
						code: "UNAUTHORIZED",
						message: "You are not allowed to delete this destination",
					});
				}
				const result = await removeDestinationById(
					input.destinationId,
					ctx.session.activeOrganizationId,
				);
				await audit(ctx, {
					action: "delete",
					resourceType: "destination",
					resourceId: input.destinationId,
					resourceName: destination.name,
				});
				return redactSecretFields(result, DESTINATION_SECRET_FIELDS);
			} catch (error) {
				throw error;
			}
		}),
	update: withPermission("destination", "create")
		.use(requireSensitiveVerification)
		.input(apiUpdateDestination)
		.mutation(async ({ input: requestInput, ctx }) => {
			const input = withoutBackupEncryption(requestInput);
			try {
				const destination = await findDestinationById(input.destinationId);
				if (destination.organizationId !== ctx.session.activeOrganizationId) {
					throw new TRPCError({
						code: "UNAUTHORIZED",
						message: "You are not allowed to update this destination",
					});
				}
				const nextAccessKey =
					input.accessKey !== undefined
						? input.accessKey.trim()
							? input.accessKey
							: ""
						: destination.accessKey;
				const nextSecretAccessKey = isRedactedSecretValue(input.secretAccessKey)
					? destination.secretAccessKey
					: input.secretAccessKey !== undefined
						? input.secretAccessKey.trim()
							? input.secretAccessKey
							: ""
						: destination.secretAccessKey;
				assertEnvAuthAllowed(nextAccessKey, nextSecretAccessKey, ctx.user.role);
				const destinationInput = await normalizeDestinationEndpointInput(input);
				const normalized = normalizeCredentials(destinationInput);
				const result = await updateDestinationById(input.destinationId, {
					...normalized,
					...(isRedactedSecretValue(input.secretAccessKey)
						? { secretAccessKey: destination.secretAccessKey }
						: {}),
					organizationId: ctx.session.activeOrganizationId,
				});
				await audit(ctx, {
					action: "update",
					resourceType: "destination",
					resourceId: input.destinationId,
					resourceName: input.name,
				});
				return redactSecretFields(result, DESTINATION_SECRET_FIELDS);
			} catch (error) {
				if (error instanceof TRPCError) {
					throw error;
				}
				throw new TRPCError({
					code: "BAD_REQUEST",
					message:
						error instanceof Error
							? error?.message
							: "Error connecting to bucket",
					cause: error,
				});
			}
		}),
});
