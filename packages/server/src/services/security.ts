import { db } from "@dokploy/server/db";
import { type apiCreateSecurity, security } from "@dokploy/server/db/schema";
import { assertDecrypted } from "@dokploy/server/lib/encryption";
import {
	isSecretPlaceholderValue,
	secretUpdateValue,
} from "@dokploy/server/utils/security/redaction";
import {
	createSecurityMiddleware,
	removeSecurityMiddleware,
} from "@dokploy/server/utils/traefik/security";
import { TRPCError } from "@trpc/server";
import { eq } from "drizzle-orm";
import type { z } from "zod";
import { findApplicationById } from "./application";
export type Security = typeof security.$inferSelect;

export const findSecurityById = async (securityId: string) => {
	const application = await db.query.security.findFirst({
		where: eq(security.securityId, securityId),
	});
	if (!application) {
		throw new TRPCError({
			code: "NOT_FOUND",
			message: "Security not found",
		});
	}
	return application;
};

export const createSecurity = async (
	data: z.infer<typeof apiCreateSecurity>,
) => {
	try {
		if (isSecretPlaceholderValue(data.password)) {
			throw new TRPCError({
				code: "BAD_REQUEST",
				message: "Invalid basic auth password",
			});
		}
		return await db.transaction(async (tx) => {
			const application = await findApplicationById(data.applicationId);

			const securityResponse = await tx
				.insert(security)
				.values({
					...data,
				})
				.returning()
				.then((res) => res[0]);

			if (!securityResponse) {
				throw new TRPCError({
					code: "BAD_REQUEST",
					message: "Error creating the security",
				});
			}
			await createSecurityMiddleware(application, securityResponse);
			return true;
		});
	} catch (error) {
		if (error instanceof TRPCError) {
			throw error;
		}
		throw new TRPCError({
			code: "BAD_REQUEST",
			message:
				error instanceof Error ? error.message : "Error creating this security",
			cause: error,
		});
	}
};

export const deleteSecurityById = async (securityId: string) => {
	try {
		const result = await db
			.delete(security)
			.where(eq(security.securityId, securityId))
			.returning()
			.then((res) => res[0]);

		if (!result) {
			throw new TRPCError({
				code: "NOT_FOUND",
				message: "Security not found",
			});
		}

		const application = await findApplicationById(result.applicationId);

		await removeSecurityMiddleware(application, result);
		return result;
	} catch (error) {
		if (error instanceof TRPCError) {
			throw error;
		}
		const message =
			error instanceof Error ? error.message : "Error removing this security";
		throw new TRPCError({
			code: "BAD_REQUEST",
			message,
		});
	}
};

export const updateSecurityById = async (
	securityId: string,
	data: Partial<Security>,
) => {
	try {
		await db.transaction(async (tx) => {
			const securityResponse = await findSecurityById(securityId);

			const application = await findApplicationById(
				securityResponse.applicationId,
			);

			const { password: rawPassword, securityId: _securityId, ...rest } = data;
			const password = secretUpdateValue(rawPassword);
			if (password === undefined) {
				assertDecrypted(securityResponse.password, "Basic auth password");
			}
			const updateData = Object.fromEntries(
				Object.entries({
					...rest,
					...(password !== undefined && { password }),
				}).filter(([, value]) => value !== undefined),
			) as Partial<Security>;
			if (Object.keys(updateData).length === 0) {
				return securityResponse;
			}

			await removeSecurityMiddleware(application, securityResponse);

			const response = await tx
				.update(security)
				.set(updateData)
				.where(eq(security.securityId, securityId))
				.returning()
				.then((res) => res[0]);

			if (!response) {
				throw new TRPCError({
					code: "NOT_FOUND",
					message: "Security not found",
				});
			}

			await createSecurityMiddleware(application, response);

			return response;
		});
	} catch (error) {
		if (error instanceof TRPCError) {
			throw error;
		}
		const message =
			error instanceof Error ? error.message : "Error updating this security";
		throw new TRPCError({
			code: "BAD_REQUEST",
			message,
		});
	}
};
