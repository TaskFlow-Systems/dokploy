import copy from "copy-to-clipboard";
import { CopyIcon, ServerIcon } from "lucide-react";
import { toast } from "sonner";
import { AlertBlock } from "~/components/shared/alert-block";
import {
	Card,
	CardContent,
	CardDescription,
	CardHeader,
	CardTitle,
} from "~/components/ui/card";
import { api } from "~/utils/api";
import { BuildTimeout } from "./servers/actions/build-timeout";
import { ToggleDockerCleanup } from "./servers/actions/toggle-docker-cleanup";
import { UpdateServer } from "./web-server/update-server";

export const WebServer = () => {
	const { data: webServerSettings } =
		api.settings.getWebServerSettings.useQuery();
	const { data: dokployVersionData } =
		api.settings.getDokployVersionData.useQuery();
	const { data: isCloud } = api.settings.isCloud.useQuery();
	const { data: startupStatus } = api.settings.getStartupStatus.useQuery(
		undefined,
		{ enabled: !isCloud },
	);
	const failedStartupSteps =
		startupStatus?.steps?.filter((step) => step.status === "failed") ?? [];
	const unreadableColumns = startupStatus?.encryption?.unreadable ?? [];
	const hasStartupWarning =
		failedStartupSteps.length > 0 || unreadableColumns.length > 0;

	return (
		<div className="w-full">
			<Card className="h-full bg-sidebar  p-1.5 sm:p-2.5 rounded-xl  max-w-5xl mx-auto">
				<div className="rounded-xl bg-background shadow-md ">
					<CardHeader>
						<CardTitle className="text-xl flex flex-row gap-2">
							<ServerIcon className="size-6 text-muted-foreground self-center" />
							Maintenance
						</CardTitle>
						<CardDescription>Version, IP, cleanup and updates.</CardDescription>
					</CardHeader>
					<CardContent className="px-3 sm:px-6 space-y-4 py-6 border-t">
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
						<div className="grid overflow-hidden rounded-lg border sm:grid-cols-3">
							<div className="flex flex-col gap-1.5 border-b p-4 sm:border-r sm:border-b-0">
								<span className="app-label">Version</span>
								{dokployVersionData ? (
									<div className="min-w-0 text-sm text-foreground">
										<div className="flex min-w-0 items-center gap-1.5">
											<span className="text-muted-foreground">Official:</span>
											<span className="truncate font-medium">
												{dokployVersionData.officialVersion}
											</span>
										</div>
										{dokployVersionData.isFork && (
											<div className="flex min-w-0 items-center gap-1.5">
												<span className="text-muted-foreground">Fork:</span>
												<span className="truncate font-medium">
													{dokployVersionData.forkVersion}
												</span>
											</div>
										)}
									</div>
								) : (
									<span className="text-sm text-foreground">—</span>
								)}
							</div>
							<div className="flex flex-col gap-1.5 border-b p-4 sm:border-r sm:border-b-0">
								<span className="app-label">Server IP</span>
								<span className="flex items-center gap-1.5 text-sm text-foreground">
									{webServerSettings?.serverIp ?? "—"}
									{webServerSettings?.serverIp && (
										<button
											type="button"
											aria-label="Copy server IP"
											className="text-muted-foreground transition-colors hover:text-foreground"
											onClick={() => {
												copy(webServerSettings.serverIp ?? "");
												toast.success("Copied to clipboard");
											}}
										>
											<CopyIcon className="size-3.5" />
										</button>
									)}
								</span>
							</div>
							<div className="flex flex-col gap-1.5 p-4">
								<span className="app-label">Docker cleanup</span>
								<ToggleDockerCleanup label="Daily" />
							</div>
						</div>
						<div className="flex flex-wrap items-center justify-between gap-3">
							<BuildTimeout />
							<UpdateServer />
						</div>
					</CardContent>
				</div>
			</Card>
		</div>
	);
};
