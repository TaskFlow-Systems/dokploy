import type { IncomingMessage } from "node:http";
import { apiKey } from "@better-auth/api-key";
import { passkey } from "@better-auth/passkey";
import { scim } from "@better-auth/scim";
import { sso } from "@better-auth/sso";
import * as bcrypt from "bcrypt";
import { betterAuth } from "better-auth";
import { drizzleAdapter } from "better-auth/adapters/drizzle";
import {
	APIError,
	createAuthMiddleware,
	getSessionFromCtx,
	isAPIError,
} from "better-auth/api";
import { admin, organization, twoFactor } from "better-auth/plugins";
import { and, desc, eq } from "drizzle-orm";
import {
	ACCOUNT_DEACTIVATED_MESSAGE,
	getRootAdminIds,
	IS_CLOUD,
} from "../constants";
import { db } from "../db";
import * as schema from "../db/schema";
import { getTrustedOrigins, getUserByToken } from "../services/admin";
import { transferGitProvidersToOrganizationOwner } from "../services/git-provider";
import { checkPermission } from "../services/permission";
import { createAuditLog } from "../services/proprietary/audit-log";
import { resolveOrganizationDefaultRole } from "../services/proprietary/license-key";
import {
	reconcileSCIMOrganizationMembership,
	resolveLegacySCIMUser,
} from "../services/proprietary/scim";
import {
	isSensitiveActionAllowed,
	SENSITIVE_VERIFICATION_REQUIRED,
} from "../services/sensitive-action";
import {
	getWebServerSettings,
	updateWebServerSettings,
} from "../services/web-server-settings";
import {
	DISPOSABLE_EMAIL_MESSAGE,
	isDisposableEmail,
} from "../utils/disposable-email";
import {
	isWeakNewPassword,
	STRONG_PASSWORD_MESSAGE,
} from "../utils/password-validation";
import { getHubSpotUTK, submitToHubSpot } from "../utils/tracking/hubspot";
import { captureEvent, getPostHogSessionId } from "../utils/tracking/posthog";
import {
	sendEmail,
	sendVerificationEmail,
} from "../verification/send-verification-email";
import { getPublicIpWithFallback } from "../wss/utils";
import { ac, adminRole, memberRole, ownerRole } from "./access-control";
import {
	emitAuditEvent,
	isAuditStreamEnabled,
	redactAuditValue,
	requestNetworkFields,
} from "./audit-stream";
import { betterAuthSecret, scimCredentialHashSecret } from "./auth-secret";

export const isEmailPasswordSignInPath = (path: string | undefined) =>
	path === "/sign-in/email" || path?.endsWith("/sign-in/email");

export const shouldBlockEmailPasswordSignIn = async (
	path: string | undefined,
) => {
	if (IS_CLOUD || !isEmailPasswordSignInPath(path)) {
		return false;
	}

	const settings = await getWebServerSettings();
	return settings?.enforceSSO === true;
};

const isSsoRegisterTrustedOriginsRequest = (request: Request | undefined) => {
	if (!request) return false;
	try {
		return new URL(request.url).pathname.endsWith("/sso/register");
	} catch {
		return false;
	}
};

const isProductionBuild = () =>
	process.env.NEXT_PHASE === "phase-production-build" ||
	(process.env.npm_lifecycle_event === "build-next" &&
		process.env.npm_lifecycle_script?.includes("next build"));

export const resolveTrustedOriginsForAuthRequest = async (
	request?: Request,
) => {
	if (isProductionBuild()) {
		return [];
	}

	try {
		const tenantTrustedOrigins = isSsoRegisterTrustedOriginsRequest(request)
			? await getTrustedOrigins()
			: [];

		if (IS_CLOUD) {
			return tenantTrustedOrigins;
		}

		const settings = await getWebServerSettings();
		if (!settings) return tenantTrustedOrigins;
		const devOrigins =
			process.env.NODE_ENV === "development"
				? ["http://localhost:3000", "https://dev.dokploy.cloud"]
				: [];
		return [
			...(settings?.serverIp ? [`http://${settings?.serverIp}:3000`] : []),
			...(settings?.host ? [`https://${settings?.host}`] : []),
			...devOrigins,
			...tenantTrustedOrigins,
		];
	} catch (error) {
		console.error("Failed to resolve trusted origins:", error);
		return [];
	}
};

// A link in a verification or reset email must point at the panel itself,
// not at whatever host the request that triggered the email came through.
const rewriteToCanonicalOrigin = async (url: string): Promise<string> => {
	try {
		const configured = process.env.BETTER_AUTH_URL;
		let origin: string | null = configured ?? null;
		if (!origin) {
			const settings = await getWebServerSettings();
			origin = settings?.host
				? `${settings.https ? "https" : "http"}://${settings.host}`
				: settings?.serverIp
					? `http://${settings.serverIp}:3000`
					: null;
		}
		if (!origin) return url;
		const target = new URL(url);
		const canonical = new URL(origin);
		target.protocol = canonical.protocol;
		target.host = canonical.host;
		return target.toString();
	} catch {
		return url;
	}
};

export const canProvisionSsoMembershipForEmail = (
	email: string | undefined,
	provider: {
		domain?: string | null;
		domainVerified?: boolean | null;
		organizationId?: string | null;
	},
): provider is {
	domain: string;
	domainVerified: true;
	organizationId: string;
} => {
	const emailDomain = email?.split("@")[1]?.trim().toLowerCase();
	if (
		!emailDomain ||
		!provider.organizationId ||
		provider.domainVerified !== true ||
		!provider.domain
	) {
		return false;
	}

	return provider.domain
		.split(",")
		.map((domain) => domain.trim().toLowerCase())
		.filter(Boolean)
		.some(
			(domain) => emailDomain === domain || emailDomain.endsWith(`.${domain}`),
		);
};

const recordSessionActivity = async (session: {
	userId: string;
	impersonatedBy?: string | null;
}) => {
	if (session.impersonatedBy) return;
	try {
		await db
			.update(schema.user)
			.set({ lastSessionAt: new Date() })
			.where(eq(schema.user.id, session.userId));
	} catch (error) {
		console.error("Failed to record session activity:", error);
	}
};

const SENSITIVE_AUTH_PATHS = [
	"/organization/remove-member",
	"/organization/cancel-invitation",
	"/organization/leave",
	"/organization/create-role",
	"/organization/update-role",
	"/organization/delete-role",
	"/api-key/delete",
	"/sso/update-provider",
	"/sso/delete-provider",
	"/passkey/generate-register-options",
	"/passkey/verify-registration",
	"/passkey/delete-passkey",
	"/link-social",
	"/unlink-account",
	"/two-factor/enable",
	"/two-factor/disable",
	"/two-factor/get-totp-uri",
	"/two-factor/generate-backup-codes",
	"/change-password",
];

// Read-only, or only lowers privilege (an impersonated session can never pass the check).
const UNGUARDED_ADMIN_PATHS = [
	"/admin/list-users",
	"/admin/stop-impersonating",
];

const SENSITIVE_AUTH_GET_PATHS = [
	"/callback/",
	"/oauth2/callback",
	"/sso/callback",
	"/verify-email",
	"/admin/",
	"/api-key/",
	"/list-sessions",
	"/two-factor/",
];

type AuthHookContext = Parameters<typeof getSessionFromCtx>[0];

// Only HTTP calls: server-side auth.api calls (getSession, verifyApiKey) have no request.
const auditAuthRequest = async (ctx: AuthHookContext, outcome: unknown) => {
	const method = ctx.request?.method;
	if (!isAuditStreamEnabled() || !method) return;
	if (
		method === "GET" &&
		!SENSITIVE_AUTH_GET_PATHS.some((path) => ctx.path.startsWith(path))
	) {
		return;
	}
	const error = isAPIError(outcome) ? outcome : undefined;
	// OAuth/SSO callbacks redirect on both outcomes; a failure carries ?error= in the Location.
	const location = error?.headers
		? new Headers(error.headers).get("location")
		: null;
	const redirectError = location
		? new URL(location, "http://localhost").searchParams.get("error")
		: null;
	const ok = (!error || error.statusCode < 400) && !redirectError;
	// Before hooks run ahead of sessionMiddleware, so a rejection there has no session yet.
	const actor =
		ctx.context.newSession ??
		ctx.context.session ??
		(error ? await getSessionFromCtx(ctx).catch(() => null) : null);
	emitAuditEvent({
		source: "auth",
		path: ctx.path,
		type: method,
		ok,
		errorCode: ok
			? undefined
			: (redirectError ?? String(error?.statusCode ?? "")),
		userId: actor?.user.id ?? null,
		userEmail: actor?.user.email ?? null,
		userRole: actor?.user.role ?? null,
		organizationId: actor?.session.activeOrganizationId ?? null,
		sessionId: actor?.session.id ?? null,
		impersonatedBy: actor?.session.impersonatedBy ?? null,
		authMethod: actor ? "session" : "anonymous",
		input: redactAuditValue({ body: ctx.body, query: ctx.query }),
		...requestNetworkFields(ctx.request?.headers),
	});
};

// A before-hook rejection skips the after hook, so it is audited on the way out.
const auditRejections =
	(hook: (ctx: AuthHookContext) => Promise<void>) =>
	async (ctx: AuthHookContext) => {
		try {
			await hook(ctx);
		} catch (error) {
			if (isAuditStreamEnabled() && isAPIError(error)) {
				await auditAuthRequest(ctx, error);
			}
			throw error;
		}
	};

const { handler, api } = betterAuth({
	database: drizzleAdapter(db, {
		provider: "pg",
		schema: schema,
		// SCIM and SSO user resolution need native interactive transactions. Hooks
		// that run inside them must not write through the global `db`: that second
		// connection would wait on locks held by the open transaction.
		transaction: true,
	}),
	disabledPaths: [
		"/sso/register",
		"/organization/create",
		"/organization/update",
		"/organization/delete",
		"/organization/update-member-role",
		"/organization/invite-member",
		// Only check membership and return invitation ids, which are sign-up tokens.
		"/organization/list-invitations",
		"/organization/get-full-organization",
		"/api-key/create",
		"/api-key/update",
		// Let Cloud root admins take over an account without the user's consent.
		"/admin/set-user-password",
		"/admin/update-user",
		"/admin/create-user",
		"/admin/list-user-sessions",
		...(!IS_CLOUD ? ["/verify-email"] : []),
	],
	secret: betterAuthSecret,
	...(!IS_CLOUD
		? {
				advanced: {
					useSecureCookies: false,
					defaultCookieAttributes: {
						sameSite: "lax",
						secure: false,
						httpOnly: true,
						path: "/",
					},
				},
			}
		: {
				advanced: {
					ipAddress: {
						// Traefik rewrites X-Forwarded-For to the Swarm ingress IP; Cloudflare's header survives.
						ipAddressHeaders: ["cf-connecting-ip", "x-forwarded-for"],
					},
				},
			}),

	account: {
		accountLinking: {
			enabled: true,
			trustedProviders: ["github", "google"],
			allowDifferentEmails: false,
		},
	},
	appName: "Dokploy",
	socialProviders: {
		github: {
			clientId: process.env.GITHUB_CLIENT_ID as string,
			clientSecret: process.env.GITHUB_CLIENT_SECRET as string,
		},
		google: {
			clientId: process.env.GOOGLE_CLIENT_ID as string,
			clientSecret: process.env.GOOGLE_CLIENT_SECRET as string,
		},
	},
	logger: {
		disabled: process.env.NODE_ENV === "production",
	},
	hooks: {
		before: createAuthMiddleware(
			auditRejections(async (ctx) => {
				if (
					SENSITIVE_AUTH_PATHS.includes(ctx.path) ||
					(ctx.path.startsWith("/admin/") &&
						!UNGUARDED_ADMIN_PATHS.includes(ctx.path))
				) {
					const current = await getSessionFromCtx(ctx);
					// Calls without a cookie come from server-side auth.api.* usage, already guarded by tRPC.
					if (
						current &&
						!(await isSensitiveActionAllowed({
							sessionId: current.session.id,
							// better-auth authenticates these routes by cookie only, so an x-api-key header must not exempt them.
							isApiKeyRequest: false,
						}))
					) {
						throw new APIError("FORBIDDEN", {
							message: SENSITIVE_VERIFICATION_REQUIRED,
						});
					}
				}

				if (ctx.path === "/admin/impersonate-user") {
					const targetUserId = (ctx.body as { userId?: string } | undefined)
						?.userId;
					const target = targetUserId
						? await db.query.user.findFirst({
								where: eq(schema.user.id, targetUserId),
								columns: { allowImpersonation: true },
							})
						: undefined;
					if (!target?.allowImpersonation) {
						throw new APIError("FORBIDDEN", {
							message: "This user has not allowed impersonation",
						});
					}
				}

				if (ctx.path === "/two-factor/enable") {
					const session = await getSessionFromCtx(ctx);
					if (session && !session.user.twoFactorEnabled) {
						await db
							.update(schema.twoFactor)
							.set({ verified: false })
							.where(
								and(
									eq(schema.twoFactor.userId, session.user.id),
									eq(schema.twoFactor.verified, true),
								),
							);
					}
				}

				if (await shouldBlockEmailPasswordSignIn(ctx.path)) {
					throw new APIError("FORBIDDEN", {
						message:
							"Email and password sign-in is disabled while SSO is enforced",
					});
				}

				if (isWeakNewPassword(ctx.path, ctx.body)) {
					throw new APIError("BAD_REQUEST", {
						message: STRONG_PASSWORD_MESSAGE,
					});
				}
			}),
		),
		after: createAuthMiddleware(async (ctx) => {
			await auditAuthRequest(ctx, ctx.context.returned);
		}),
	},
	async trustedOrigins(request) {
		return resolveTrustedOriginsForAuthRequest(request);
	},
	emailVerification: {
		sendOnSignUp: true,
		autoSignInAfterVerification: true,
		sendOnSignIn: true,
		sendVerificationEmail: async ({ user, url }) => {
			if (IS_CLOUD) {
				await sendVerificationEmail({
					userName: user.name || "User",
					email: user.email,
					verificationUrl: await rewriteToCanonicalOrigin(url),
				});
			}
		},
	},
	emailAndPassword: {
		enabled: true,
		autoSignIn: !IS_CLOUD,
		requireEmailVerification: IS_CLOUD && process.env.NODE_ENV === "production",
		password: {
			async hash(password) {
				return bcrypt.hashSync(password, 10);
			},
			async verify({ hash, password }) {
				return bcrypt.compareSync(password, hash);
			},
		},
		sendResetPassword: async ({ user, url }) => {
			const safeUrl = await rewriteToCanonicalOrigin(url);
			await sendEmail({
				email: user.email,
				subject: "Reset your password",
				text: `
				<p>Click the link to reset your password: <a href="${safeUrl}">Reset Password</a></p>
				`,
			});
		},
	},
	databaseHooks: {
		user: {
			create: {
				before: async (_user, context) => {
					if (context?.path.includes("/scim")) {
						return { data: { emailVerified: true } };
					}
					if (IS_CLOUD && (await isDisposableEmail(_user.email))) {
						throw new APIError("BAD_REQUEST", {
							message: DISPOSABLE_EMAIL_MESSAGE,
						});
					}
					if (!IS_CLOUD) {
						const xDokployToken =
							context?.request?.headers?.get("x-dokploy-token");
						if (xDokployToken) {
							let invitation: Awaited<ReturnType<typeof getUserByToken>>;
							try {
								invitation = await getUserByToken(xDokployToken);
							} catch {
								throw new APIError("BAD_REQUEST", {
									message: "Invalid invitation token",
								});
							}
							if (invitation.isExpired) {
								throw new APIError("BAD_REQUEST", {
									message: "Invitation has expired",
								});
							}
							if (invitation.status !== "pending") {
								throw new APIError("BAD_REQUEST", {
									message: "Invitation has already been used",
								});
							}
							if (
								_user.email.toLowerCase().trim() !==
								invitation.email.toLowerCase().trim()
							) {
								throw new APIError("BAD_REQUEST", {
									message: "Email does not match invitation",
								});
							}
						} else {
							const isSSORequest = context?.path.includes("/sso");
							if (isSSORequest) {
								return;
							}
							const isAdminPresent = await db.query.member.findFirst({
								where: eq(schema.member.role, "owner"),
							});
							if (isAdminPresent) {
								throw new APIError("BAD_REQUEST", {
									message: "Admin is already created",
								});
							}
						}
					}
				},
				after: async (user, context) => {
					const isSSORequest = context?.path.includes("/sso");
					const isSCIMRequest = context?.path.includes("/scim");
					const isAdminPresent = await db.query.member.findFirst({
						where: eq(schema.member.role, "owner"),
					});

					if (!IS_CLOUD && !isAdminPresent) {
						await updateWebServerSettings({
							serverIp: await getPublicIpWithFallback(),
							instanceOwnerId: user.id,
						});
					}

					if (IS_CLOUD) {
						try {
							const hutk = getHubSpotUTK(
								context?.request?.headers?.get("cookie") || undefined,
							);
							// Cast to include additional fields
							const userWithFields = user as typeof user & {
								lastName?: string;
							};
							const hubspotSuccess = await submitToHubSpot(
								{
									email: user.email,
									firstName: user.name || "", // name is mapped to firstName column
									lastName: userWithFields.lastName || "",
								},
								hutk,
							);
							if (!hubspotSuccess) {
								console.error("Failed to submit to HubSpot");
							}
						} catch (error) {
							console.error("Error submitting to HubSpot", error);
						}
					}

					// The SCIM projection owns memberships of provisioned users.
					if (isSCIMRequest) {
						return;
					}

					if (IS_CLOUD || !isAdminPresent) {
						const createdOrganization = await db.transaction(async (tx) => {
							const organization = await tx
								.insert(schema.organization)
								.values({
									name: "My Organization",
									ownerId: user.id,
									createdAt: new Date(),
								})
								.returning()
								.then((res) => res[0]);

							await tx.insert(schema.member).values({
								userId: user.id,
								organizationId: organization?.id || "",
								role: "owner",
								createdAt: new Date(),
								isDefault: true, // Mark first organization as default
							});

							return organization;
						});

						if (IS_CLOUD) {
							void captureEvent({
								distinctId: user.id,
								event: "user_signed_up",
								organizationId: createdOrganization?.id,
								sessionId: getPostHogSessionId(context?.request?.headers),
								properties: {
									method: context?.path,
									$set: { email: user.email, name: user.name },
									$set_once: { signed_up_at: new Date().toISOString() },
								},
							});
						}
					} else if (isSSORequest) {
						const providerId = context?.params?.providerId;
						if (!providerId) {
							throw new APIError("BAD_REQUEST", {
								message: "Provider ID is required",
							});
						}
						const provider = await db.query.ssoProvider.findFirst({
							where: eq(schema.ssoProvider.providerId, providerId),
						});

						if (!provider) {
							throw new APIError("BAD_REQUEST", {
								message: "Provider not found",
							});
						}
						// user.validateUserInfo already rejects these emails before the user
						// exists; SSO callbacks only log errors thrown from after-hooks.
						if (!canProvisionSsoMembershipForEmail(user.email, provider)) {
							throw new APIError("UNAUTHORIZED", {
								message: "SSO email domain is not allowed for this provider",
							});
						}
						const existingMembership = await db.query.member.findFirst({
							where: and(
								eq(schema.member.userId, user.id),
								eq(schema.member.organizationId, provider.organizationId),
							),
							columns: { id: true },
						});
						if (existingMembership) {
							return;
						}
						const defaultRole = await resolveOrganizationDefaultRole(
							provider.organizationId,
						);
						await db.insert(schema.member).values({
							userId: user.id,
							organizationId: provider.organizationId,
							role: defaultRole,
							createdAt: new Date(),
							isDefault: true,
						});
					}
				},
			},
		},
		session: {
			create: {
				before: async (session) => {
					if (IS_CLOUD) {
						const dbUser = await db.query.user.findFirst({
							where: eq(schema.user.id, session.userId),
							columns: { deactivatedAt: true },
						});
						if (dbUser?.deactivatedAt) {
							throw new APIError("FORBIDDEN", {
								message: ACCOUNT_DEACTIVATED_MESSAGE,
								code: "ACCOUNT_DEACTIVATED",
							});
						}
						await recordSessionActivity(session);
					}
					// Find the default organization for this user
					// Priority: 1) isDefault=true, 2) most recently created
					const member = await db.query.member.findFirst({
						where: eq(schema.member.userId, session.userId),
						orderBy: [
							desc(schema.member.isDefault),
							desc(schema.member.createdAt),
						],
						with: {
							organization: true,
						},
					});

					return {
						data: {
							...session,
							activeOrganizationId: member?.organization.id,
						},
					};
				},
			},
			update: {
				after: async (session) => {
					// Session rows can be deleted without hooks (revoke, password change), so record activity while they are used.
					if (IS_CLOUD && session) await recordSessionActivity(session);
				},
			},
			delete: {
				after: async (session) => {
					const orgId = (
						session as typeof session & { activeOrganizationId?: string }
					).activeOrganizationId;
					if (!orgId) return;
					const memberRecord = await db.query.member.findFirst({
						where: and(
							eq(schema.member.userId, session.userId),
							eq(schema.member.organizationId, orgId),
						),
						with: { user: true },
					});
					if (!memberRecord) return;
					await createAuditLog({
						organizationId: orgId,
						userId: session.userId,
						userEmail: memberRecord.user.email,
						userRole: memberRecord.role,
						action: "logout",
						resourceType: "session",
					});
				},
			},
		},
	},
	session: {
		expiresIn: 60 * 60 * 24 * 3,
		updateAge: 60 * 60 * 24,
	},
	user: {
		modelName: "user",
		fields: {
			name: "firstName", // Map better-auth's default 'name' field to 'firstName' column
		},
		// SSO callbacks commit the user, account and session before after-hooks
		// run and only log after-hook errors, so the email domain gate must run
		// here, before an SSO identity is created or linked.
		validateUserInfo: async ({ user, source }) => {
			if (source.method !== "sso-oidc" && source.method !== "sso-saml") {
				return;
			}
			// Returning users keep signing in as before, including through
			// providers whose domain has not been verified yet.
			if (source.action === "sign-in") {
				return;
			}
			const providerId = source.sso?.providerId;
			const provider = providerId
				? await db.query.ssoProvider.findFirst({
						where: eq(schema.ssoProvider.providerId, providerId),
						columns: {
							domain: true,
							domainVerified: true,
							organizationId: true,
						},
					})
				: undefined;
			if (
				!provider ||
				!canProvisionSsoMembershipForEmail(user.email, provider)
			) {
				return {
					error: "sso_email_domain_not_allowed",
					errorDescription: "SSO email domain is not allowed for this provider",
				};
			}
		},
		additionalFields: {
			role: {
				type: "string",
				// required: true,
				input: false,
			},
			allowImpersonation: {
				fieldName: "allowImpersonation",
				type: "boolean",
				defaultValue: false,
			},
			lastName: {
				type: "string",
				required: false,
				input: true,
				defaultValue: "",
			},
			enableEnterpriseFeatures: {
				type: "boolean",
				required: false,
				input: false,
			},
			isValidEnterpriseLicense: {
				type: "boolean",
				required: false,
				input: false,
			},
		},
	},
	plugins: [
		apiKey({
			enableMetadata: true,
			references: "user",
		}),
		sso({
			domainVerification: {
				enabled: true,
			},
			saml: {
				allowIdpInitiated: false,
			},
			organizationProvisioning: {
				getRole: async ({ user, provider }) => {
					if (!canProvisionSsoMembershipForEmail(user.email, provider)) {
						throw new APIError("UNAUTHORIZED", {
							message: "SSO email domain is not allowed for this provider",
						});
					}
					// Better Auth types this as member | admin, but member.role also
					// stores custom roles; keep it equal to the role the user.create
					// hook assigns to new SSO users.
					return (await resolveOrganizationDefaultRole(
						provider.organizationId,
					)) as "member" | "admin";
				},
			},
		}),
		// Connections are created per organization from the Dokploy UI
		// (provisioningDomainId = organization id) through the managed catalog.
		scim({
			connections: [],
			managedConnections: {
				credentialHashSecret: scimCredentialHashSecret,
				maxActiveCredentials: 5,
			},
			identity: {
				resolveUser: resolveLegacySCIMUser,
			},
			projection: {
				reconcileUser: reconcileSCIMOrganizationMembership,
			},
		}),
		passkey(),
		twoFactor(),
		organization({
			ac,
			roles: {
				owner: ownerRole,
				admin: adminRole,
				member: memberRole,
			},
			dynamicAccessControl: {
				enabled: true,
				maximumRolesPerOrganization: 10,
			},
			organizationHooks: {
				beforeRemoveMember: async ({ member, organization }) => {
					await transferGitProvidersToOrganizationOwner(
						member.userId,
						organization.id,
					);
				},
			},
			schema: {
				organization: {
					additionalFields: {
						// Declared so the startup schema check accepts this NOT NULL column.
						// Dokploy creates organizations itself (/organization/create is disabled).
						ownerId: {
							type: "string",
							required: true,
							input: false,
							references: { model: "user", field: "id", onDelete: "cascade" },
						},
					},
				},
			},
		}),
		...(IS_CLOUD
			? [
					admin({
						adminUserIds: getRootAdminIds(),
						// No role grants admin powers, only the listed users do.
						roles: {},
					}),
				]
			: []),
	],
});

const _auth = {
	handler,
	createApiKey: api.createApiKey,
	registerSSOProvider: api.registerSSOProvider,
	updateSSOProvider: api.updateSSOProvider,
	createSCIMManagedConnection: api.createSCIMManagedConnection,
	listSCIMManagedConnections: api.listSCIMManagedConnections,
	getSCIMManagedConnection: api.getSCIMManagedConnection,
	rotateSCIMManagedCredential: api.rotateSCIMManagedCredential,
	revokeSCIMManagedCredential: api.revokeSCIMManagedCredential,
	listSCIMManagedConnectionEvents: api.listSCIMManagedConnectionEvents,
	decommissionSCIMManagedConnection: api.decommissionSCIMManagedConnection,
	verifyPassword: api.verifyPassword,
	verifyTOTP: api.verifyTOTP,
};

export type AuthType = typeof _auth;
export const auth: AuthType = _auth;

// The OpenAPI handler and the tRPC context both validate the same request;
// without this an API key's usage counters would be consumed twice per call.
const validatedRequests = new WeakMap<
	IncomingMessage,
	ReturnType<typeof resolveRequest>
>();

export const validateRequest = (request: IncomingMessage) => {
	let result = validatedRequests.get(request);
	if (!result) {
		result = resolveRequest(request);
		validatedRequests.set(request, result);
	}
	return result;
};

const resolveRequest = async (request: IncomingMessage) => {
	const apiKey = request.headers["x-api-key"] as string;
	if (apiKey) {
		try {
			const { valid, key, error } = await api.verifyApiKey({
				body: {
					key: apiKey,
				},
			});

			if (error?.code === "RATE_LIMITED" || error?.code === "USAGE_EXCEEDED") {
				const tryAgainIn = (error as { details?: { tryAgainIn?: number } })
					.details?.tryAgainIn;
				return {
					session: null,
					user: null,
					rateLimited: {
						retryAfterSeconds: tryAgainIn ? Math.ceil(tryAgainIn / 1000) : null,
					},
				};
			}

			if (error) {
				throw new Error(error.message?.toString() || "Error verifying API key");
			}
			if (!valid || !key) {
				return {
					session: null,
					user: null,
				};
			}

			const apiKeyRecord = await db.query.apikey.findFirst({
				where: eq(schema.apikey.id, key.id),
				with: {
					user: true,
				},
			});

			if (!apiKeyRecord || apiKeyRecord.user.deactivatedAt) {
				return {
					session: null,
					user: null,
				};
			}

			const organizationId = (
				JSON.parse(apiKeyRecord.metadata || "{}") as {
					organizationId?: string;
				}
			).organizationId;

			if (!organizationId) {
				return {
					session: null,
					user: null,
				};
			}

			const member = await db.query.member.findFirst({
				where: and(
					eq(schema.member.userId, apiKeyRecord.user.id),
					eq(schema.member.organizationId, organizationId),
				),
				with: {
					organization: true,
				},
			});

			if (!member) {
				return {
					session: null,
					user: null,
				};
			}

			await checkPermission(
				{
					user: { id: apiKeyRecord.user.id },
					session: { activeOrganizationId: organizationId },
				},
				{ api: ["read"] },
			);

			// When accessing from DB, use actual column names
			const userFromDb = apiKeyRecord.user as typeof apiKeyRecord.user & {
				firstName: string;
				lastName: string;
			};

			const mockSession = {
				session: {
					userId: apiKeyRecord.user.id,
					activeOrganizationId: organizationId || "",
					authMethod: "api-key" as const,
					apiKeyId: apiKeyRecord.id,
				},
				user: {
					id: userFromDb.id,
					name: userFromDb.firstName, // Map firstName back to name for better-auth
					email: userFromDb.email,
					emailVerified: userFromDb.emailVerified,
					image: userFromDb.image,
					createdAt: userFromDb.createdAt,
					updatedAt: userFromDb.updatedAt,
					twoFactorEnabled: userFromDb.twoFactorEnabled,
					role: member.role,
					ownerId: member.organization.ownerId,
					enableEnterpriseFeatures: userFromDb.enableEnterpriseFeatures,
					isValidEnterpriseLicense: userFromDb.isValidEnterpriseLicense,
				},
			};

			return mockSession;
		} catch (error) {
			console.error("Error verifying API key", error);
			return {
				session: null,
				user: null,
			};
		}
	}

	// If no API key, proceed with normal session validation
	const session = await api.getSession({
		headers: new Headers({
			cookie: request.headers.cookie || "",
		}),
	});

	if (!session?.session || !session.user) {
		return {
			session: null,
			user: null,
		};
	}

	const member = await db.query.member.findFirst({
		where: and(
			eq(schema.member.userId, session.user.id),
			...(session.session.activeOrganizationId
				? [
						eq(
							schema.member.organizationId,
							session.session.activeOrganizationId || "",
						),
					]
				: []),
		),
		orderBy: [desc(schema.member.isDefault), desc(schema.member.createdAt)],
		with: {
			organization: true,
			user: true,
		},
	});

	if (member?.user.deactivatedAt) {
		return {
			session: null,
			user: null,
		};
	}

	return {
		session: {
			...session.session,
			activeOrganizationId: member?.organization.id || "",
			authMethod: "session" as const,
		},
		user: {
			...session.user,
			role: member?.role || "member",
			// Not a better-auth user field (there is no column): it is the owner of
			// the active organization.
			ownerId: member ? member.organization.ownerId : session.user.id,
			enableEnterpriseFeatures: member?.user.enableEnterpriseFeatures || false,
			isValidEnterpriseLicense: member?.user.isValidEnterpriseLicense || false,
		},
	};
};
