import { useLocation } from "@tanstack/react-router";
import { api } from "~/utils/api";
import {
	canAccessInfrastructure,
	INFRA_SECTIONS,
	mergeServers,
	toServerId,
	visibleSections,
} from "./sections";

export const useActiveSection = () =>
	useLocation({
		select: (location) => {
			const last = location.pathname.split("/").filter(Boolean).at(-1);
			return INFRA_SECTIONS.find((section) => section === last);
		},
	});

export const useInfrastructure = (serverParam: string) => {
	const { data: isCloud } = api.settings.isCloud.useQuery();
	const permissionsQuery = api.user.getPermissions.useQuery();
	const permissions = permissionsQuery.data;
	const hasAccess = canAccessInfrastructure(permissions);
	const { data: user } = api.user.get.useQuery();
	const deploy = api.server.withSSHKey.useQuery(undefined, {
		enabled: hasAccess,
	});
	const build = api.server.buildServers.useQuery(undefined, {
		enabled: hasAccess,
	});

	const servers = hasAccess ? mergeServers(deploy.data, build.data) : [];
	const serverId = toServerId(serverParam);
	const server = servers.find((s) => s.serverId === serverId);
	return {
		isPending:
			permissionsQuery.isPending ||
			(hasAccess && (deploy.isPending || build.isPending)),
		hasAccess,
		servers,
		server,
		serverId,
		sections: visibleSections({
			permissions,
			role: user?.role,
			isCloud,
			server,
		}),
	};
};
