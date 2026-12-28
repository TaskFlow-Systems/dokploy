import { db } from "@dokploy/server/db";
import {
	type apiCreateDestination,
	destinations,
} from "@dokploy/server/db/schema";
import { isEncrypted } from "@dokploy/server/lib/encryption";
import { validateAndNormalizeAgeRecipients } from "@dokploy/server/utils/backups/age";
import { TRPCError } from "@trpc/server";
import { and, desc, eq, isNotNull, sql } from "drizzle-orm";
import type { z } from "zod";

export type Destination = typeof destinations.$inferSelect;

export const createDestination = async (
	input: z.infer<typeof apiCreateDestination>,
	organizationId: string,
) => {
	const ageRecipients =
		input.ageRecipients !== undefined
			? await validateAndNormalizeAgeRecipients(input.ageRecipients)
			: null;
	const newDestination = await db
		.insert(destinations)
		.values({
			...input,
			ageRecipients,
			organizationId: organizationId,
		})
		.returning()
		.then((value) => value[0]);

	if (!newDestination) {
		throw new TRPCError({
			code: "BAD_REQUEST",
			message: "Error input: Inserting destination",
		});
	}

	return newDestination;
};

export const findDestinationById = async (destinationId: string) => {
	const destination = await db.query.destinations.findFirst({
		where: and(eq(destinations.destinationId, destinationId)),
	});
	if (!destination) {
		throw new TRPCError({
			code: "NOT_FOUND",
			message: "Destination not found",
		});
	}
	return destination;
};

export const findDestinationByIdForOrganization = async (
	destinationId: string,
	organizationId: string,
) => {
	const destination = await findDestinationById(destinationId);
	if (destination.organizationId !== organizationId) {
		throw new TRPCError({
			code: "UNAUTHORIZED",
			message: "You don't have access to this destination.",
		});
	}
	return destination;
};

export const removeDestinationById = async (
	destinationId: string,
	organizationId: string,
) => {
	const result = await db
		.delete(destinations)
		.where(
			and(
				eq(destinations.destinationId, destinationId),
				eq(destinations.organizationId, organizationId),
			),
		)
		.returning();

	return result[0];
};

export const updateDestinationById = async (
	destinationId: string,
	destinationData: Partial<Destination>,
) => {
	const nextData: Partial<Destination> = { ...destinationData };
	if (
		"ageRecipients" in destinationData &&
		destinationData.ageRecipients !== undefined
	) {
		nextData.ageRecipients = await validateAndNormalizeAgeRecipients(
			destinationData.ageRecipients,
		);
	}
	const result = await db
		.update(destinations)
		.set({
			...nextData,
		})
		.where(
			and(
				eq(destinations.destinationId, destinationId),
				eq(destinations.organizationId, destinationData.organizationId || ""),
			),
		)
		.returning();

	return result[0];
};

export const findDestinationOptionsByOrganization = (organizationId: string) =>
	db.query.destinations.findMany({
		columns: {
			destinationId: true,
			name: true,
			ageRecipients: true,
			encryptionEnabled: true,
		},
		where: eq(destinations.organizationId, organizationId),
		orderBy: [desc(destinations.createdAt)],
	});

const encryptedDestinationSecretColumns = [
	destinations.accessKey,
	destinations.secretAccessKey,
] as const;

// The columns read plain text through, so rows saved before they were
// encrypted stay readable; this writes each of them once more, encrypted.
export const encryptStoredDestinationSecrets = async () => {
	let encrypted = 0;
	for (const column of encryptedDestinationSecretColumns) {
		const rows = await db
			.select({
				id: sql<string>`${destinations.destinationId}`,
				value: sql<string>`${column}`,
			})
			.from(destinations)
			.where(isNotNull(column));
		for (const row of rows) {
			if (!row.value || isEncrypted(row.value)) {
				continue;
			}
			await db
				.update(destinations)
				.set({ [column.name]: row.value } as never)
				.where(eq(destinations.destinationId, row.id));
			encrypted += 1;
		}
	}
	return encrypted;
};
