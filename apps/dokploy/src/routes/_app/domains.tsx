import { createFileRoute, redirect } from "@tanstack/react-router";
import { ShowDomainOverview } from "~/components/dashboard/domains/show-domain-overview";
import { HeaderTitle } from "~/components/layouts/header";

export const Route = createFileRoute("/_app/domains")({
	beforeLoad: async ({ context }) => {
		const permissions = await context.trpc.user.getPermissions
			.fetch()
			.catch(() => null);
		if (!permissions?.traefikFiles.read) {
			throw redirect({ to: "/projects" });
		}
	},
	component: DomainsPage,
});

function DomainsPage() {
	return (
		<div className="mx-auto w-full max-w-[1400px] p-5 md:p-6">
			<HeaderTitle>Domains</HeaderTitle>
			<ShowDomainOverview />
		</div>
	);
}
