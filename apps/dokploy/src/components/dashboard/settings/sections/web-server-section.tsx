import { ShowBackups } from "~/components/dashboard/database/backups/show-backups";
import { McpServer } from "~/components/dashboard/settings/mcp-server";
import { PanelHostStack } from "~/components/dashboard/settings/servers/panel-host-stack";
import { WebDomain } from "~/components/dashboard/settings/web-domain";
import { WebServer } from "~/components/dashboard/settings/web-server";
import { FreeDiskSpace } from "~/components/dashboard/settings/web-server/free-disk-space";
import { api } from "~/utils/api";

export function WebServerSection() {
	const { data: user } = api.user.get.useQuery();
	const { data: isCloud } = api.settings.isCloud.useQuery();

	return (
		<div className="flex flex-col gap-4">
			<WebDomain />
			<WebServer />
			{!isCloud && user?.role === "owner" && (
				<>
					<PanelHostStack />
					<div className="mx-auto w-full max-w-5xl rounded-xl border border-border p-4">
						<FreeDiskSpace showOldImages />
					</div>
				</>
			)}
			{user?.isInstanceOwner && <McpServer />}
			<ShowBackups
				id={user?.userId ?? ""}
				databaseType="web-server"
				backupType="database"
			/>
		</div>
	);
}
