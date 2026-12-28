import { createFileRoute, redirect } from "@tanstack/react-router";
import {
	NoInfrastructureAccess,
	NoServers,
} from "~/components/dashboard/infrastructure/infrastructure";
import {
	canAccessInfrastructure,
	LOCAL_SERVER,
	loadInfrastructure,
} from "~/components/dashboard/infrastructure/sections";
import { api } from "~/utils/api";

export const Route = createFileRoute("/_app/infrastructure/")({
	validateSearch: (search: Record<string, unknown>): { addServer?: boolean } =>
		search.addServer === true || search.addServer === "true"
			? { addServer: true }
			: {},
	beforeLoad: async ({ context }) => {
		const { hasAccess, isCloud, servers } = await loadInfrastructure(
			context.trpc,
			LOCAL_SERVER,
		);
		if (!hasAccess) {
			return;
		}
		// Cloud has no local Dokploy server, so it opens the first remote one.
		const serverId = isCloud ? servers[0]?.serverId : LOCAL_SERVER;
		if (serverId) {
			throw redirect({
				to: "/infrastructure/$serverId",
				params: { serverId },
				replace: true,
			});
		}
	},
	component: InfrastructureIndexPage,
});

function InfrastructureIndexPage() {
	const { data: permissions, isPending } = api.user.getPermissions.useQuery();
	if (isPending) {
		return null;
	}
	if (!canAccessInfrastructure(permissions)) {
		return <NoInfrastructureAccess />;
	}
	return <NoServers />;
}
