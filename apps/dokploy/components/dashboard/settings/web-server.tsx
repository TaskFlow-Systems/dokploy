import copy from "copy-to-clipboard";
import { CopyIcon, ServerIcon } from "lucide-react";
import { toast } from "sonner";
import { AlertBlock } from "@/components/shared/alert-block";
import {
	Card,
	CardContent,
	CardDescription,
	CardHeader,
	CardTitle,
} from "@/components/ui/card";
import { api } from "@/utils/api";
import { ShowDokployActions } from "./servers/actions/show-dokploy-actions";
import { ShowStorageActions } from "./servers/actions/show-storage-actions";
import { ShowTraefikActions } from "./servers/actions/show-traefik-actions";
import { ToggleDockerCleanup } from "./servers/actions/toggle-docker-cleanup";
import { UpdateServer } from "./web-server/update-server";

export const WebServer = () => {
	const { data: webServerSettings } =
		api.settings.getWebServerSettings.useQuery();

	const { data: dokployVersionData } =
		api.settings.getDokployVersionData.useQuery();

	const { data: startupStatus } = api.settings.getStartupStatus.useQuery();
	const failedStartupSteps =
		startupStatus?.steps.filter((step) => step.status === "failed") ?? [];
	const unreadableColumns = startupStatus?.encryption?.unreadable ?? [];
	const hasStartupWarning =
		failedStartupSteps.length > 0 || unreadableColumns.length > 0;

	return (
		<div className="w-full">
			{/* <Card className={cn("rounded-lg w-full bg-transparent p-0", className)}></Card> */}
			<Card className="h-full bg-sidebar  p-1.5 sm:p-2.5 rounded-xl  max-w-5xl mx-auto">
				<div className="rounded-xl bg-background shadow-md ">
					<CardHeader className="">
						<CardTitle className="text-xl flex flex-row gap-2">
							<ServerIcon className="size-6 text-muted-foreground self-center" />
							Web Server
						</CardTitle>
						<CardDescription>Reload or clean the web server.</CardDescription>
					</CardHeader>
					{/* <CardHeader>
						<CardTitle className="text-xl">
							Web Server
						</CardTitle>
						<CardDescription>
							Reload or clean the web server.
						</CardDescription>
					</CardHeader> */}
					<CardContent className="px-3 sm:px-6 space-y-6 py-6 border-t">
						{hasStartupWarning && (
							<AlertBlock type="warning">
								{failedStartupSteps.length > 0 && (
									<span className="block">
										<span className="block font-medium">
											{failedStartupSteps.length}{" "}
											{failedStartupSteps.length === 1
												? "startup step failed"
												: "startup steps failed"}
										</span>
										{failedStartupSteps.map((step) => (
											<span key={step.name} className="block mt-1">
												<code className="font-mono">{step.name}</code>
												{step.error ? `: ${step.error}` : ""}
											</span>
										))}
										<span className="block mt-1 text-xs opacity-90">
											Fix the underlying issue and reload the web server.
										</span>
									</span>
								)}
								{unreadableColumns.length > 0 && (
									<span
										className={
											failedStartupSteps.length > 0 ? "block mt-3" : "block"
										}
									>
										<span className="block font-medium">
											Encrypted secrets could not be decrypted in{" "}
											{unreadableColumns.length}{" "}
											{unreadableColumns.length === 1 ? "column" : "columns"}
										</span>
										{unreadableColumns.map((entry) => (
											<span
												key={`${entry.table}.${entry.column}`}
												className="block mt-1"
											>
												<code className="font-mono">
													{entry.table}.{entry.column}
												</code>
												{`: ${entry.count} ${entry.count === 1 ? "row" : "rows"}`}
											</span>
										))}
										<span className="block mt-1 text-xs opacity-90">
											BETTER_AUTH_SECRET or ENCRYPTION_KEY changed after these
											values were saved. Restore the previous secret or re-enter
											the affected values.
										</span>
									</span>
								)}
							</AlertBlock>
						)}
						<div className="grid md:grid-cols-2 gap-4">
							<ShowDokployActions />
							<ShowTraefikActions />
							<ShowStorageActions />

							<UpdateServer />
						</div>

						<div className="flex items-center flex-wrap justify-between gap-4">
							<span className="text-sm text-muted-foreground flex items-center gap-1.5">
								Server IP: {webServerSettings?.serverIp}
								{webServerSettings?.serverIp && (
									<CopyIcon
										aria-label="Copy server IP"
										className="size-3.5 cursor-pointer hover:text-foreground transition-colors"
										onClick={() => {
											copy(webServerSettings.serverIp ?? "");
											toast.success("Copied to clipboard");
										}}
									/>
								)}
							</span>
							{dokployVersionData && (
								<div className="min-w-0 text-sm text-muted-foreground">
									<div className="flex min-w-0 items-center gap-1.5">
										<span>Official:</span>
										<span className="truncate font-medium">
											{dokployVersionData.officialVersion}
										</span>
									</div>
									<div className="flex min-w-0 items-center gap-1.5">
										<span>Fork:</span>
										<span className="truncate font-medium">
											{dokployVersionData.forkVersion}
										</span>
									</div>
								</div>
							)}

							<ToggleDockerCleanup />
						</div>
					</CardContent>
				</div>
			</Card>
		</div>
	);
};
