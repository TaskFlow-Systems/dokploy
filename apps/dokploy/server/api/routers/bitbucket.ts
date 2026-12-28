import {
	assertGitProviderAccess,
	assertGitProviderManagementAccess,
	canViewGitProviderSecrets,
	createBitbucket,
	filterExcludedRepositories,
	findBitbucketById,
	findBitbucketGitProviderId,
	getAccessibleGitProviderIds,
	getBitbucketBranches,
	getBitbucketRepositories,
	omitRepositoryExclusions,
	redactBitbucketProvider,
	testBitbucketConnection,
	updateBitbucket,
} from "@dokploy/server";
import { db } from "@dokploy/server/db";
import { TRPCError } from "@trpc/server";
import {
	createTRPCRouter,
	protectedProcedure,
	requireSensitiveVerification,
	withPermission,
} from "@/server/api/trpc";
import { audit } from "@/server/api/utils/audit";
import {
	apiBitbucketTestConnection,
	apiCreateBitbucket,
	apiFindBitbucketBranches,
	apiFindOneBitbucket,
	apiUpdateBitbucket,
} from "@/server/db/schema";

export const bitbucketRouter = createTRPCRouter({
	create: withPermission("gitProviders", "create")
		.use(requireSensitiveVerification)
		.input(apiCreateBitbucket)
		.mutation(async ({ input, ctx }) => {
			try {
				const result = await createBitbucket(
					input,
					ctx.session.activeOrganizationId,
					ctx.session.userId,
				);

				await audit(ctx, {
					action: "create",
					resourceType: "gitProvider",
					resourceName: input.name,
				});

				return result;
			} catch (error) {
				throw new TRPCError({
					code: "BAD_REQUEST",
					message: "Error creating this Bitbucket provider",
					cause: error,
				});
			}
		}),
	one: protectedProcedure
		.input(apiFindOneBitbucket)
		.query(async ({ input, ctx }) => {
			const gitProviderId = await findBitbucketGitProviderId(input.bitbucketId);
			await assertGitProviderAccess(gitProviderId, ctx.session);

			const bitbucket = await findBitbucketById(input.bitbucketId);
			const redacted = redactBitbucketProvider(bitbucket);
			if (
				!(await canViewGitProviderSecrets(ctx.session, bitbucket.gitProvider))
			) {
				return {
					...redacted,
					gitProvider: omitRepositoryExclusions(redacted.gitProvider),
				};
			}

			return redacted;
		}),
	bitbucketProviders: protectedProcedure.query(async ({ ctx }) => {
		const accessibleIds = await getAccessibleGitProviderIds(ctx.session);

		let result = await db.query.bitbucket.findMany({
			with: {
				gitProvider: { columns: { excludedRepositories: false } },
			},
			columns: {
				bitbucketId: true,
			},
		});

		result = result.filter((provider) => {
			return (
				provider.gitProvider.organizationId ===
					ctx.session.activeOrganizationId &&
				accessibleIds.has(provider.gitProvider.gitProviderId)
			);
		});
		return result;
	}),

	getBitbucketRepositories: protectedProcedure
		.input(apiFindOneBitbucket)
		.query(async ({ input, ctx }) => {
			const bitbucket = await findBitbucketById(input.bitbucketId);
			await assertGitProviderAccess(ctx.session, bitbucket.gitProvider);
			return await filterExcludedRepositories(
				bitbucket.gitProvider,
				await getBitbucketRepositories(input.bitbucketId),
				(repo) => repo.uuid,
			);
		}),
	getBitbucketBranches: protectedProcedure
		.input(apiFindBitbucketBranches)
		.query(async ({ input, ctx }) => {
			if (input.bitbucketId) {
				const gitProviderId = await findBitbucketGitProviderId(
					input.bitbucketId,
				);
				await assertGitProviderAccess(gitProviderId, ctx.session);
			}

			return await getBitbucketBranches(input);
		}),
	testConnection: protectedProcedure
		.input(apiBitbucketTestConnection)
		.mutation(async ({ input, ctx }) => {
			const gitProviderId = await findBitbucketGitProviderId(input.bitbucketId);
			await assertGitProviderAccess(gitProviderId, ctx.session);
			await assertGitProviderManagementAccess(gitProviderId, ctx.session);

			try {
				const bitbucket = await findBitbucketById(input.bitbucketId);
				await assertGitProviderAccess(ctx.session, bitbucket.gitProvider);
				const result = await testBitbucketConnection(input);

				return `Found ${result} repositories`;
			} catch (error) {
				if (
					error instanceof TRPCError &&
					error.code === "PRECONDITION_FAILED"
				) {
					throw error;
				}
				throw new TRPCError({
					code: "BAD_REQUEST",
					message: error instanceof Error ? error?.message : `Error: ${error}`,
				});
			}
		}),
	update: withPermission("gitProviders", "create")
		.use(requireSensitiveVerification)
		.input(apiUpdateBitbucket)
		.mutation(async ({ input, ctx }) => {
			const gitProviderId = await findBitbucketGitProviderId(input.bitbucketId);
			await assertGitProviderAccess(gitProviderId, ctx.session);
			await assertGitProviderManagementAccess(gitProviderId, ctx.session);

			const result = await updateBitbucket(input.bitbucketId, {
				...input,
				organizationId: ctx.session.activeOrganizationId,
			});

			await audit(ctx, {
				action: "update",
				resourceType: "gitProvider",
				resourceId: input.bitbucketId,
				resourceName: input.name,
			});

			return redactBitbucketProvider(result);
		}),
});
