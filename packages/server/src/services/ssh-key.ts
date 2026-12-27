import { db } from "@dokploy/server/db";
import {
	type apiCreateSshKey,
	type apiFindOneSshKey,
	type apiRemoveSshKey,
	type apiUpdateSshKey,
	server,
	sshKeys,
} from "@dokploy/server/db/schema";
import { retireSshConnections } from "@dokploy/server/utils/process/sshPool";
import { TRPCError } from "@trpc/server";
import { eq } from "drizzle-orm";
import type { z } from "zod";

type SshKeySession = {
	activeOrganizationId: string;
};

export const createSshKey = async (input: z.infer<typeof apiCreateSshKey>) => {
	return await db.transaction(async (tx) => {
		const sshKey = await tx
			.insert(sshKeys)
			.values(input)
			.returning()
			.then((response) => response[0])
			.catch((e) => console.error(e));

		if (!sshKey) {
			throw new TRPCError({
				code: "BAD_REQUEST",
				message: "Error creating the SSH Key",
			});
		}
		return sshKey;
	});
};

const retireServersUsingSshKey = async (sshKeyId: string) => {
	const servers = await db.query.server.findMany({
		where: eq(server.sshKeyId, sshKeyId),
		columns: { serverId: true },
	});
	for (const item of servers) {
		retireSshConnections(item.serverId);
	}
};

export const removeSSHKeyById = async (
	sshKeyId: z.infer<typeof apiRemoveSshKey>["sshKeyId"],
) => {
	const affectedServers = await db.query.server.findMany({
		where: eq(server.sshKeyId, sshKeyId),
		columns: { serverId: true },
	});
	const result = await db
		.delete(sshKeys)
		.where(eq(sshKeys.sshKeyId, sshKeyId))
		.returning();

	for (const item of affectedServers) {
		retireSshConnections(item.serverId);
	}
	return result[0];
};

export const updateSSHKeyById = async ({
	sshKeyId,
	...input
}: z.infer<typeof apiUpdateSshKey>) => {
	const result = await db
		.update(sshKeys)
		.set(input)
		.where(eq(sshKeys.sshKeyId, sshKeyId))
		.returning();

	await retireServersUsingSshKey(sshKeyId);
	return result[0];
};

export const findSSHKeyById = async (
	sshKeyId: z.infer<typeof apiFindOneSshKey>["sshKeyId"],
) => {
	const sshKey = await db.query.sshKeys.findFirst({
		where: eq(sshKeys.sshKeyId, sshKeyId),
	});
	if (!sshKey) {
		throw new TRPCError({
			code: "NOT_FOUND",
			message: "SSH Key not found",
		});
	}
	return sshKey;
};

export const assertSshKeyAccess = async (
	sshKeyId: string | null | undefined,
	session: SshKeySession,
) => {
	if (!sshKeyId) {
		throw new TRPCError({
			code: "NOT_FOUND",
			message: "SSH Key not found",
		});
	}

	const sshKey = await findSSHKeyById(sshKeyId);
	if (sshKey.organizationId !== session.activeOrganizationId) {
		throw new TRPCError({
			code: "UNAUTHORIZED",
			message: "You are not authorized to access this SSH key",
		});
	}
};
