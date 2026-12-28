import { createFileRoute, redirect } from "@tanstack/react-router";
import { InfrastructureLayout } from "~/components/dashboard/infrastructure/infrastructure";
import { loadInfrastructure } from "~/components/dashboard/infrastructure/sections";

export const Route = createFileRoute("/_app/infrastructure/$serverId")({
	beforeLoad: async ({ context, params }) => {
		const { hasAccess, found } = await loadInfrastructure(
			context.trpc,
			params.serverId,
		);
		if (!hasAccess || !found) {
			throw redirect({ to: "/infrastructure", replace: true });
		}
	},
	component: Page,
});

function Page() {
	const { serverId } = Route.useParams();
	return <InfrastructureLayout serverParam={serverId} />;
}
