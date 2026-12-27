import type { IUpdateData } from "@dokploy/server/index";
import {
	ArrowUpRight,
	CheckCircle2,
	Download,
	Loader2,
	RefreshCcw,
} from "lucide-react";
import { useEffect, useState } from "react";
import { toast } from "sonner";
import { Button } from "~/components/ui/button";
import {
	Dialog,
	DialogContent,
	DialogDescription,
	DialogHeader,
	DialogTitle,
	DialogTrigger,
} from "~/components/ui/dialog";
import {
	Tooltip,
	TooltipContent,
	TooltipProvider,
	TooltipTrigger,
} from "~/components/ui/tooltip";
import { cn } from "~/lib/utils";
import { api } from "~/utils/api";
import { ToggleAutoCheckUpdates } from "./toggle-auto-check-updates";
import { ToggleImageCleanup } from "./toggle-image-cleanup";
import { UpdateWebServer } from "./update-webserver";

interface Props {
	updateData?: IUpdateData;
	children?: React.ReactNode;
	isOpen?: boolean;
	onOpenChange?: (open: boolean) => void;
}

export const UpdateServer = ({
	updateData,
	children,
	isOpen: isOpenProp,
	onOpenChange: onOpenChangeProp,
}: Props) => {
	const [hasCheckedUpdate, setHasCheckedUpdate] = useState(!!updateData);
	const [isUpdateFound, setIsUpdateFound] = useState(
		!!updateData?.updateAvailable,
	);
	const { mutateAsync: getUpdateData, isPending } =
		api.settings.getUpdateData.useMutation();
	const { data: dokployVersionData, refetch: refetchVersionData } =
		api.settings.getDokployVersionData.useQuery();
	const [latestVersion, setLatestVersion] = useState(
		updateData?.latestVersion ?? "",
	);
	const [updateSource, setUpdateSource] = useState(
		updateData?.updateSource ?? "official",
	);
	const [isOpenInternal, setIsOpenInternal] = useState(false);
	const { data: savedKeepImages } =
		api.settings.getDokployImageKeepCount.useQuery();
	const [keepImagesChoice, setKeepImagesChoice] = useState<number | null>();
	// Stays undefined until the saved value loads, so the update leaves it as is.
	const keepImages =
		keepImagesChoice !== undefined ? keepImagesChoice : savedKeepImages;
	const isAgentHitsUpdate =
		updateSource === "agenthits" || dokployVersionData?.isFork;

	const handleCheckUpdates = async () => {
		try {
			const nextUpdateData = await getUpdateData();
			const versionToUpdate = nextUpdateData.latestVersion || "";
			const nextUpdateSource = nextUpdateData.updateSource ?? "official";
			setHasCheckedUpdate(true);
			setIsUpdateFound(nextUpdateData.updateAvailable);
			setLatestVersion(versionToUpdate);
			setUpdateSource(nextUpdateSource);

			if (nextUpdateData.updateAvailable) {
				toast.success(versionToUpdate, {
					description:
						nextUpdateSource === "agenthits"
							? "New AgentHits build available!"
							: "New version available!",
				});
			} else {
				toast.info("No updates available");
			}
		} catch (error) {
			console.error("Error checking for updates:", error);
			setHasCheckedUpdate(true);
			setIsUpdateFound(false);
			toast.error(
				"An error occurred while checking for updates, please try again.",
			);
		}
	};

	// The result may predate an update made since, e.g. from another tab.
	const isUpdateAvailable =
		isUpdateFound && latestVersion !== dokployVersionData?.forkVersion;

	const isOpen = isOpenInternal || isOpenProp;

	useEffect(() => {
		if (isOpen) {
			void refetchVersionData();
		}
	}, [isOpen, refetchVersionData]);

	const onOpenChange = (open: boolean) => {
		setIsOpenInternal(open);
		onOpenChangeProp?.(open);
	};

	const currentVersionLabel = dokployVersionData?.isFork
		? (dokployVersionData.forkVersion ?? dokployVersionData.officialVersion)
		: dokployVersionData?.officialVersion;
	const releaseNotesUrl = isAgentHitsUpdate
		? "https://github.com/TaskFlow-Systems/dokploy/releases"
		: "https://github.com/Dokploy/dokploy/releases";

	return (
		<Dialog open={isOpen} onOpenChange={onOpenChange}>
			<DialogTrigger asChild>
				{children ? (
					children
				) : (
					<TooltipProvider delayDuration={0}>
						<Tooltip>
							<TooltipTrigger asChild>
								<Button
									variant={updateData ? "outline" : "secondary"}
									size="sm"
									onClick={() => onOpenChange?.(true)}
								>
									<Download className="h-4 w-4 shrink-0" />
									{updateData ? (
										<span className="font-medium truncate group-data-[collapsible=icon]:hidden">
											Update Available
										</span>
									) : (
										<span className="font-medium truncate group-data-[collapsible=icon]:hidden">
											Check for updates
										</span>
									)}
									{updateData && (
										<span className="absolute right-2 flex h-2 w-2 group-data-[collapsible=icon]:hidden">
											<span className="animate-ping absolute inline-flex h-full w-full rounded-full bg-green-600 opacity-75 dark:bg-green-500" />
											<span className="relative inline-flex rounded-full h-2 w-2 bg-green-600 dark:bg-green-500" />
										</span>
									)}
								</Button>
							</TooltipTrigger>
							{updateData && (
								<TooltipContent side="right" sideOffset={10}>
									<p>Update Available</p>
								</TooltipContent>
							)}
						</Tooltip>
					</TooltipProvider>
				)}
			</DialogTrigger>
			<DialogContent className="gap-0 p-0 sm:max-w-[560px]">
				<DialogHeader className="gap-1.5 p-5 pb-4">
					<DialogTitle>Web Server Update</DialogTitle>
					<DialogDescription>
						{isAgentHitsUpdate
							? "Check for new AgentHits Dokploy builds and update this server."
							: "Check for new Dokploy releases and update this server."}
					</DialogDescription>
				</DialogHeader>

				<div className="flex flex-col gap-4 px-5 pb-5">
					<div className="divide-y divide-border rounded-lg border border-border bg-card">
						<div className="flex items-center justify-between gap-3 px-3.5 py-3">
							<span className="app-label">Current</span>
							<span className="flex flex-wrap items-center justify-end gap-2 text-sm font-medium">
								{currentVersionLabel ?? "—"}
								{dokployVersionData?.isFork &&
									dokployVersionData.officialVersion && (
										<span className="rounded-md border border-border px-1.5 py-0.5 text-xs font-normal text-muted-foreground">
											base {dokployVersionData.officialVersion}
										</span>
									)}
								{(dokployVersionData?.releaseTag === "canary" ||
									dokployVersionData?.releaseTag === "feature") && (
									<span className="rounded-md border border-border px-1.5 py-0.5 text-xs font-normal text-muted-foreground">
										{dokployVersionData.releaseTag}
									</span>
								)}
							</span>
						</div>
						<div className="flex items-center justify-between gap-3 px-3.5 py-3">
							<span className="app-label">Latest</span>
							{isPending ? (
								<span className="flex items-center gap-2 text-sm text-muted-foreground">
									<Loader2 className="size-3.5 animate-spin" />
									Checking…
								</span>
							) : isUpdateAvailable && latestVersion ? (
								<span className="flex items-center gap-2 text-sm font-medium">
									<span className="rounded-md bg-green-600/10 px-1.5 py-0.5 text-xs font-normal text-green-600 dark:bg-green-500/10 dark:text-green-500">
										New
									</span>
									{latestVersion}
								</span>
							) : hasCheckedUpdate ? (
								<span className="flex items-center gap-1.5 text-sm text-green-600 dark:text-green-500">
									<CheckCircle2 className="size-3.5" />
									Up to date
								</span>
							) : (
								<span className="text-sm text-muted-foreground">
									Not checked yet
								</span>
							)}
						</div>
					</div>

					{isUpdateAvailable && latestVersion ? (
						<p className="text-sm text-muted-foreground">
							Updating brings the latest features and fixes. Review the{" "}
							<a
								href={releaseNotesUrl}
								target="_blank"
								rel="noopener noreferrer"
								className="inline-flex items-center gap-0.5 text-foreground underline underline-offset-3 hover:text-foreground/80"
							>
								release notes
								<ArrowUpRight className="size-3" />
							</a>{" "}
							for breaking changes before updating.
						</p>
					) : hasCheckedUpdate && !isPending ? (
						<p className="text-sm text-muted-foreground">
							Your server is running the latest version.
						</p>
					) : (
						<p className="text-sm text-muted-foreground">
							We recommend checking regularly to get the latest features and
							security fixes.
						</p>
					)}

					<ToggleImageCleanup
						keepImages={keepImages ?? null}
						onChange={setKeepImagesChoice}
						disabled={isPending}
						pendingVersion={
							isUpdateAvailable && latestVersion ? latestVersion : null
						}
						loadImages={Boolean(isOpen)}
					/>
				</div>

				<div className="flex flex-col gap-3 border-t border-border bg-muted/40 px-5 py-3.5 sm:flex-row sm:items-center sm:justify-between">
					<ToggleAutoCheckUpdates disabled={isPending} />
					<div className="flex items-center justify-end gap-2">
						<Button variant="secondary" onClick={() => onOpenChange?.(false)}>
							Cancel
						</Button>
						{isUpdateAvailable ? (
							<UpdateWebServer
								latestVersion={latestVersion}
								keepImages={keepImages}
							/>
						) : (
							<Button onClick={handleCheckUpdates} disabled={isPending}>
								<RefreshCcw
									className={cn("size-4", isPending && "animate-spin")}
								/>
								{isPending ? "Checking" : "Check for updates"}
							</Button>
						)}
					</div>
				</div>
			</DialogContent>
		</Dialog>
	);
};

export default UpdateServer;
