import {
	applyDomainPatch,
	createDomain,
	findApplicationById,
	findDomainById,
	findDomainCertificateConflicts,
	findDomainsByApplicationId,
	findDomainsByComposeId,
	findPreviewDeploymentById,
	findServerById,
	generateTraefikMeDomain,
	getServerIpCandidates,
	getWebServerSettings,
	manageDomainUnlocked,
	removeDomainById,
	removeDomainUnlocked,
	sanitizeDomainPatch,
	toServerActionError,
	updateDomainById,
	validateDomain,
	withTraefikConfigLock,
} from "@dokploy/server";
import {
	assertDomainAllowed,
	checkServicePermissionAndAccess,
	getDomainRestriction,
} from "@dokploy/server/services/permission";
import { TRPCError } from "@trpc/server";
import { z } from "zod";
import {
	createTRPCRouter,
	protectedProcedure,
	withPermission,
} from "@/server/api/trpc";
import { audit } from "@/server/api/utils/audit";
import { assertTargetServerAccess } from "@/server/api/utils/placement-access";
import {
	apiCreateDomain,
	apiFindCompose,
	apiFindDomain,
	apiFindOneApplication,
	apiUpdateDomain,
} from "@/server/db/schema";

const resolveTraefikTarget = async (domain: {
	applicationId: string | null;
	previewDeploymentId: string | null;
}) => {
	if (domain.applicationId) {
		return findApplicationById(domain.applicationId);
	}
	if (domain.previewDeploymentId) {
		const preview = await findPreviewDeploymentById(domain.previewDeploymentId);
		const application = await findApplicationById(preview.applicationId);
		return { ...application, appName: preview.appName };
	}
	return null;
};

const runForDomain = <T>(
	target: Awaited<ReturnType<typeof resolveTraefikTarget>>,
	fn: () => Promise<T>,
) =>
	target ? withTraefikConfigLock(target.appName, target.serverId, fn) : fn();

export const domainRouter = createTRPCRouter({
	create: protectedProcedure
		.input(apiCreateDomain)
		.mutation(async ({ input, ctx }) => {
			try {
				if (
					!input.applicationId &&
					!input.composeId &&
					!input.previewDeploymentId
				) {
					throw new TRPCError({
						code: "BAD_REQUEST",
						message: "A target service is required",
					});
				}
				if (input.composeId) {
					await checkServicePermissionAndAccess(ctx, input.composeId, {
						domain: ["create"],
					});
				}
				if (input.applicationId) {
					await checkServicePermissionAndAccess(ctx, input.applicationId, {
						domain: ["create"],
					});
				}
				if (input.previewDeploymentId) {
					const preview = await findPreviewDeploymentById(
						input.previewDeploymentId,
					);
					await checkServicePermissionAndAccess(ctx, preview.applicationId, {
						domain: ["create"],
					});
				}
				assertDomainAllowed(await getDomainRestriction(ctx), input);
				const domain =
					input.previewDeploymentId && !input.applicationId
						? await createDomain(input, { syncPreviewTraefik: true })
						: await createDomain(input);
				await audit(ctx, {
					action: "create",
					resourceType: "domain",
					resourceId: domain.domainId,
					resourceName: domain.host,
				});
				return {
					...domain,
					certificateConflicts: await findDomainCertificateConflicts(domain),
				};
			} catch (error) {
				if (
					error instanceof TRPCError &&
					(error.code === "FORBIDDEN" ||
						error.code === "PRECONDITION_FAILED" ||
						error.code === "NOT_FOUND" ||
						error.code === "UNAUTHORIZED")
				) {
					throw error;
				}
				throw new TRPCError({
					code: "BAD_REQUEST",
					message:
						error instanceof Error
							? error.message
							: "Error creating the domain",
					cause: error,
				});
			}
		}),
	byApplicationId: protectedProcedure
		.input(apiFindOneApplication)
		.query(async ({ input, ctx }) => {
			await checkServicePermissionAndAccess(ctx, input.applicationId, {
				domain: ["read"],
			});
			return await findDomainsByApplicationId(input.applicationId);
		}),
	byComposeId: protectedProcedure
		.input(apiFindCompose)
		.query(async ({ input, ctx }) => {
			await checkServicePermissionAndAccess(ctx, input.composeId, {
				domain: ["read"],
			});
			return await findDomainsByComposeId(input.composeId);
		}),
	generateDomain: withPermission("domain", "create")
		.input(z.object({ appName: z.string(), serverId: z.string().optional() }))
		.mutation(async ({ input, ctx }) => {
			await assertTargetServerAccess(ctx, input.serverId);
			return generateTraefikMeDomain(
				input.appName,
				ctx.user.ownerId,
				input.serverId,
			);
		}),
	restriction: protectedProcedure.query(({ ctx }) => getDomainRestriction(ctx)),
	canGenerateTraefikMeDomains: withPermission("domain", "read")
		.input(z.object({ serverId: z.string() }))
		.query(async ({ input, ctx }) => {
			if (input.serverId) {
				await assertTargetServerAccess(ctx, input.serverId);
				const server = await findServerById(input.serverId);
				return server.ipAddress;
			}
			const settings = await getWebServerSettings();
			return settings?.serverIp || "";
		}),

	update: protectedProcedure
		.input(apiUpdateDomain)
		.mutation(async ({ input, ctx }) => {
			const initialDomain = await findDomainById(input.domainId);
			const serviceId = initialDomain.applicationId || initialDomain.composeId;
			if (serviceId) {
				await checkServicePermissionAndAccess(ctx, serviceId, {
					domain: ["create"],
				});
			} else if (initialDomain.previewDeploymentId) {
				const preview = await findPreviewDeploymentById(
					initialDomain.previewDeploymentId,
				);
				await checkServicePermissionAndAccess(ctx, preview.applicationId, {
					domain: ["create"],
				});
			}

			const restriction = await getDomainRestriction(ctx);
			const checkRestriction = (current: typeof initialDomain) => {
				if (!restriction) return;
				const next = {
					host: input.host ?? current.host,
					https: input.https ?? current.https,
				};
				const enabling = input.enabled === true && !current.enabled;
				if (next.host !== current.host || enabling) {
					assertDomainAllowed(restriction, next);
				} else if (restriction.requireHttps && current.https && !next.https) {
					throw new TRPCError({
						code: "FORBIDDEN",
						message: "Your role requires HTTPS on domains",
					});
				}
			};
			checkRestriction(initialDomain);

			const patch = sanitizeDomainPatch(input);
			const target = await resolveTraefikTarget(initialDomain);

			const { result, domain } = await runForDomain(target, async () => {
				const currentDomain = await findDomainById(input.domainId);
				checkRestriction(currentDomain);
				if (target) {
					const nextDomain = applyDomainPatch(currentDomain, patch);
					try {
						await manageDomainUnlocked(target, nextDomain);
					} catch (error) {
						throw toServerActionError(error, "Update domain");
					}
				}
				const updated = await updateDomainById(input.domainId, patch);
				const fresh = await findDomainById(input.domainId);
				return { result: updated, domain: fresh };
			});

			await audit(ctx, {
				action: "update",
				resourceType: "domain",
				resourceId: domain.domainId,
				resourceName: domain.host,
			});
			return {
				...result,
				certificateConflicts: await findDomainCertificateConflicts(domain),
			};
		}),
	toggleEnable: protectedProcedure
		.input(apiFindDomain)
		.mutation(async ({ input, ctx }) => {
			const initialDomain = await findDomainById(input.domainId);
			const serviceId = initialDomain.applicationId || initialDomain.composeId;
			if (serviceId) {
				await checkServicePermissionAndAccess(ctx, serviceId, {
					domain: ["create"],
				});
			} else if (initialDomain.previewDeploymentId) {
				const preview = await findPreviewDeploymentById(
					initialDomain.previewDeploymentId,
				);
				await checkServicePermissionAndAccess(ctx, preview.applicationId, {
					domain: ["create"],
				});
			}

			const restriction = await getDomainRestriction(ctx);
			if (!initialDomain.enabled) {
				assertDomainAllowed(restriction, initialDomain);
			}

			// Applications apply instantly through the traefik file provider:
			// manageDomainUnlocked creates the router when enabled and removes it
			// when disabled. Compose domains are docker labels and only change on
			// the next deployment, so we skip locks and SSH for them.
			const target = await resolveTraefikTarget(initialDomain);

			const { result, domain } = await runForDomain(target, async () => {
				const currentDomain = await findDomainById(input.domainId);
				const nextEnabled = !currentDomain.enabled;
				if (nextEnabled) {
					assertDomainAllowed(restriction, currentDomain);
				}
				if (target) {
					const nextDomain = applyDomainPatch(currentDomain, {
						enabled: nextEnabled,
					});
					try {
						await manageDomainUnlocked(target, nextDomain);
					} catch (error) {
						throw toServerActionError(error, "Toggle domain");
					}
				}
				const updated = await updateDomainById(input.domainId, {
					enabled: nextEnabled,
				});
				const fresh = await findDomainById(input.domainId);
				return { result: updated, domain: fresh };
			});

			await audit(ctx, {
				action: "update",
				resourceType: "domain",
				resourceId: domain.domainId,
				resourceName: domain.host,
			});

			return {
				...result,
				requiresRedeploy: domain.domainType === "compose",
			};
		}),
	one: protectedProcedure.input(apiFindDomain).query(async ({ input, ctx }) => {
		const domain = await findDomainById(input.domainId);
		const serviceId = domain.applicationId || domain.composeId;
		if (serviceId) {
			await checkServicePermissionAndAccess(ctx, serviceId, {
				domain: ["read"],
			});
		} else if (domain.previewDeploymentId) {
			const preview = await findPreviewDeploymentById(
				domain.previewDeploymentId,
			);
			await checkServicePermissionAndAccess(ctx, preview.applicationId, {
				domain: ["read"],
			});
		}
		return domain;
	}),
	delete: protectedProcedure
		.input(apiFindDomain)
		.mutation(async ({ input, ctx }) => {
			const initialDomain = await findDomainById(input.domainId);
			const serviceId = initialDomain.applicationId || initialDomain.composeId;
			if (serviceId) {
				await checkServicePermissionAndAccess(ctx, serviceId, {
					domain: ["delete"],
				});
			} else if (initialDomain.previewDeploymentId) {
				const preview = await findPreviewDeploymentById(
					initialDomain.previewDeploymentId,
				);
				await checkServicePermissionAndAccess(ctx, preview.applicationId, {
					domain: ["delete"],
				});
			}

			const target = await resolveTraefikTarget(initialDomain);

			const { result, domain } = await runForDomain(target, async () => {
				const currentDomain = await findDomainById(input.domainId);
				if (target) {
					try {
						await removeDomainUnlocked(target, currentDomain.uniqueConfigKey);
					} catch (error) {
						throw toServerActionError(error, "Delete domain");
					}
				}
				const removed = await removeDomainById(input.domainId);
				return { result: removed, domain: currentDomain };
			});

			await audit(ctx, {
				action: "delete",
				resourceType: "domain",
				resourceId: domain.domainId,
				resourceName: domain.host,
			});

			return result;
		}),

	validateDomain: withPermission("domain", "read")
		.input(
			z.object({
				domain: z.string(),
				serverId: z.string().optional(),
			}),
		)
		.mutation(async ({ input, ctx }) => {
			if (input.serverId) {
				const server = await findServerById(input.serverId);
				if (server.organizationId !== ctx.session.activeOrganizationId) {
					throw new TRPCError({
						code: "UNAUTHORIZED",
						message: "You are not authorized to access this server",
					});
				}
			}

			const expectedIps = await getServerIpCandidates(input.serverId);
			return validateDomain(input.domain, expectedIps);
		}),
});
