import { removeServiceStrict } from "@dokploy/server/utils/docker/utils";
import { redactDatabaseServiceSecrets } from "@dokploy/server/utils/security/redaction";
import {
	SERVER_ACTION_TIMEOUT_MS,
	toServerActionError,
} from "@dokploy/server/utils/servers/action-error";
import { TRPCError } from "@trpc/server";
import { audit } from "@/server/api/utils/audit";
import {
	cancelScheduleJobsByOwner,
	cancelVolumeBackupJobsByOwner,
} from "@/server/utils/schedule-jobs";

type RemovableDatabaseService = {
	appName: string;
	serverId: string | null;
	environment: {
		project: {
			organizationId: string;
		};
	};
};

type RemovableDatabaseType =
	| "postgres"
	| "mysql"
	| "mariadb"
	| "mongo"
	| "redis"
	| "libsql";

export const removeDatabaseService = async <
	T extends RemovableDatabaseService,
>(params: {
	ctx: Parameters<typeof audit>[0];
	service: T;
	serviceId: string;
	serviceType: RemovableDatabaseType;
	label: string;
	panelOnly?: boolean;
	cancelBackups?: () => Promise<unknown>;
	removeRecord: () => Promise<unknown>;
}) => {
	const {
		ctx,
		service,
		serviceId,
		serviceType,
		label,
		panelOnly,
		cancelBackups,
		removeRecord,
	} = params;

	if (
		service.environment.project.organizationId !==
		ctx.session.activeOrganizationId
	) {
		throw new TRPCError({
			code: "UNAUTHORIZED",
			message: `You are not authorized to delete this ${label}`,
		});
	}

	if (!panelOnly) {
		try {
			await removeServiceStrict(service.appName, service.serverId, {
				timeoutMs: SERVER_ACTION_TIMEOUT_MS,
			});
		} catch (error) {
			throw toServerActionError(error, `Removing ${label}`);
		}
	}

	if (cancelBackups) {
		try {
			await cancelBackups();
		} catch (error) {
			console.error(
				`Failed to cancel backup jobs for ${service.appName}:`,
				error,
			);
		}
	}

	await cancelScheduleJobsByOwner({ [`${serviceType}Id`]: serviceId });
	await cancelVolumeBackupJobsByOwner({ [`${serviceType}Id`]: serviceId });

	await removeRecord();

	await audit(ctx, {
		action: "delete",
		resourceType: "service",
		resourceId: serviceId,
		resourceName: service.appName,
		...(panelOnly ? { metadata: { panelOnly: true } } : {}),
	});

	return redactDatabaseServiceSecrets(service);
};
