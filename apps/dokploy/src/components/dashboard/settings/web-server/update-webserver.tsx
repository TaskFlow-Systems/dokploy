import {
	AlertTriangle,
	CheckCircle2,
	HardDriveDownload,
	Loader2,
	RefreshCw,
	XCircle,
} from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import {
	AlertDialog,
	AlertDialogAction,
	AlertDialogCancel,
	AlertDialogContent,
	AlertDialogDescription,
	AlertDialogFooter,
	AlertDialogHeader,
	AlertDialogTitle,
	AlertDialogTrigger,
} from "~/components/ui/alert-dialog";
import { Button } from "~/components/ui/button";
import { api } from "~/utils/api";
import { FreeDiskSpace } from "./free-disk-space";
import {
	advanceUpdateProgress,
	createUpdateProgress,
	failUpdateProgress,
	isUpdateFinished,
	UPDATE_POLL_MS,
	type UpdateProgress,
	type UpdateProgressEvent,
} from "./update-progress";
import { UpdateStatusPanel } from "./update-status-panel";

type ServiceStatus = {
	status: "healthy" | "unhealthy";
	message?: string;
};

type HealthResult = {
	postgres: ServiceStatus;
	traefik: ServiceStatus;
};

const HEALTH_TIMEOUT_MS = 5000;

type ModalState = "idle" | "checking" | "results" | "updating";

const ServiceStatusItem = ({
	name,
	service,
}: {
	name: string;
	service: ServiceStatus;
}) => (
	<div className="flex items-center justify-between gap-3 px-3.5 py-2.5">
		<span className="text-sm font-medium text-foreground">{name}</span>
		{service.status === "healthy" ? (
			<span className="flex items-center gap-1.5 text-sm text-green-600 dark:text-green-500">
				<CheckCircle2 className="size-3.5" />
				Healthy
			</span>
		) : (
			<span className="flex min-w-0 items-center gap-1.5 text-sm text-destructive">
				<XCircle className="size-3.5 shrink-0" />
				<span className="truncate">{service.message || "Unhealthy"}</span>
			</span>
		)}
	</div>
);

const WarningNote = ({ children }: { children: React.ReactNode }) => (
	<div className="flex items-start gap-2.5 rounded-lg border border-yellow-600/30 bg-yellow-600/10 p-3 text-sm text-yellow-600 dark:border-yellow-500/30 dark:bg-yellow-500/10 dark:text-yellow-500">
		<AlertTriangle className="mt-0.5 size-4 shrink-0" />
		{children}
	</div>
);

export const UpdateWebServer = ({
	buttonClassName,
	latestVersion,
	keepImages,
}: {
	buttonClassName?: string;
	latestVersion?: string;
	keepImages?: number | null;
}) => {
	const [modalState, setModalState] = useState<ModalState>("idle");
	const [open, setOpen] = useState(false);
	const [healthResult, setHealthResult] = useState<HealthResult | null>(null);
	const [progress, setProgress] = useState<UpdateProgress | null>(null);
	const [now, setNow] = useState(() => Date.now());
	const unmountedRef = useRef(false);

	const utils = api.useUtils();
	const { mutateAsync: updateServer } = api.settings.updateServer.useMutation();
	const { refetch: checkHealth } =
		api.settings.checkInfrastructureHealth.useQuery(undefined, {
			enabled: false,
		});

	const handleVerify = async () => {
		setModalState("checking");
		setHealthResult(null);

		try {
			const result = await checkHealth();
			if (result.data) {
				setHealthResult(result.data);
			}
		} catch {
			// checkHealth failed entirely
		}
		setModalState("results");
	};

	const allHealthy =
		healthResult &&
		healthResult.postgres.status === "healthy" &&
		healthResult.traefik.status === "healthy";

	const isServerUp = async () => {
		try {
			const response = await fetch("/api/health", {
				cache: "no-store",
				signal: AbortSignal.timeout(HEALTH_TIMEOUT_MS),
			});
			return response.ok;
		} catch {
			return false;
		}
	};

	const sleep = (ms: number) =>
		new Promise((resolve) => setTimeout(resolve, ms));

	useEffect(() => {
		unmountedRef.current = false;
		return () => {
			unmountedRef.current = true;
		};
	}, []);

	const isTracking =
		modalState === "updating" &&
		progress !== null &&
		!isUpdateFinished(progress);

	useEffect(() => {
		if (!isTracking) {
			return;
		}
		const interval = setInterval(() => setNow(Date.now()), 1000);
		return () => clearInterval(interval);
	}, [isTracking]);

	// The old server answers the status query while it pulls the image; while
	// Dokploy restarts only /api/health tells when it is back.
	const probe = async (
		current: UpdateProgress,
	): Promise<UpdateProgressEvent> => {
		if (current.phase === "restarting") {
			return (await isServerUp())
				? { type: "up", at: Date.now() }
				: { type: "tick", at: Date.now() };
		}
		try {
			const status = await utils.client.settings.getServerUpdateStatus.query(
				undefined,
				{ signal: AbortSignal.timeout(HEALTH_TIMEOUT_MS) },
			);
			return { type: "status", status, at: Date.now() };
		} catch {
			return (await isServerUp())
				? { type: "tick", at: Date.now() }
				: { type: "down", at: Date.now() };
		}
	};

	const trackUpdate = async () => {
		let current = createUpdateProgress(Date.now());
		setNow(current.startedAt);
		setProgress(current);

		try {
			await updateServer(keepImages === undefined ? undefined : { keepImages });
		} catch (error) {
			console.error("Error updating server:", error);
			current = failUpdateProgress(
				current,
				"downloading",
				error instanceof Error && error.message
					? error.message
					: "Could not start the update.",
				Date.now(),
			);
		}

		while (!isUpdateFinished(current) && !unmountedRef.current) {
			await sleep(UPDATE_POLL_MS);
			const event = await probe(current);
			current = advanceUpdateProgress(advanceUpdateProgress(current, event), {
				type: "tick",
				at: Date.now(),
			});
			setProgress(current);
		}
		setProgress(current);
		setNow(Date.now());
		return current;
	};

	const handleConfirm = async () => {
		setModalState("updating");
		const result = await trackUpdate();

		if (result.phase === "done") {
			toast.success(
				"The server has been updated. The page will be reloaded to reflect the changes...",
			);
			setTimeout(() => {
				window.location.reload();
			}, 2000);
		} else if (result.phase === "failed") {
			toast.error(
				"The server did not restart with the new version. Check the Dokploy service logs and try again.",
			);
		}
	};

	const updateFailed = progress?.phase === "failed";
	const diskFull = updateFailed && !!progress?.server?.diskFull;
	// Nothing changed on the server before the download finished, so it is safe
	// to start over without closing the dialog.
	const canRetry = updateFailed && progress?.failedStep === "downloading";

	const handleClose = () => {
		if (modalState !== "updating" || updateFailed) {
			setOpen(false);
			setModalState("idle");
			setHealthResult(null);
			setProgress(null);
		}
	};

	return (
		<AlertDialog open={open}>
			<AlertDialogTrigger asChild>
				<Button className={buttonClassName} onClick={() => setOpen(true)}>
					<HardDriveDownload className="size-4" />
					{latestVersion ? `Update to ${latestVersion}` : "Update Server"}
				</Button>
			</AlertDialogTrigger>
			<AlertDialogContent>
				<AlertDialogHeader>
					<AlertDialogTitle>
						{modalState === "idle" && "Update the web server?"}
						{modalState === "checking" && "Verifying services"}
						{modalState === "results" &&
							(allHealthy ? "Ready to update" : "Service issues detected")}
						{modalState === "updating" &&
							(updateFailed
								? "Server update failed"
								: progress?.phase === "done"
									? "Server updated"
									: "Server update in progress")}
					</AlertDialogTitle>
					<AlertDialogDescription asChild>
						<div className="flex flex-col gap-3">
							{modalState === "idle" && (
								<>
									<span>
										This will update the web server to the selected latest
										build. AgentHits fork installs update from the AgentHits
										GHCR image. The new image is downloaded first, so the panel
										is unavailable only for about 20 seconds while Dokploy
										restarts. The page will be reloaded once the update is
										finished.
									</span>
									<span>
										We recommend verifying that PostgreSQL and Traefik are
										running first.
									</span>
									<FreeDiskSpace />
								</>
							)}

							{modalState === "checking" && (
								<span className="flex items-center gap-2">
									<Loader2 className="size-4 animate-spin" />
									Checking PostgreSQL and Traefik…
								</span>
							)}

							{modalState === "results" && healthResult && (
								<>
									<div className="divide-y divide-border rounded-lg border border-border bg-card">
										<ServiceStatusItem
											name="PostgreSQL"
											service={healthResult.postgres}
										/>
										<ServiceStatusItem
											name="Traefik"
											service={healthResult.traefik}
										/>
									</div>
									{allHealthy ? (
										<span>All services are running. You can proceed.</span>
									) : (
										<WarningNote>
											Some services are not healthy. You can still proceed with
											the update.
										</WarningNote>
									)}
								</>
							)}

							{modalState === "results" && !healthResult && (
								<WarningNote>
									Could not verify services. You can still proceed with the
									update.
								</WarningNote>
							)}

							{modalState === "updating" && progress && (
								<UpdateStatusPanel progress={progress} now={now} />
							)}

							{modalState === "updating" && diskFull && (
								<FreeDiskSpace diskFull />
							)}
						</div>
					</AlertDialogDescription>
				</AlertDialogHeader>
				{modalState === "idle" && (
					<AlertDialogFooter>
						<AlertDialogCancel onClick={handleClose}>Cancel</AlertDialogCancel>
						<Button variant="secondary" onClick={handleVerify}>
							<RefreshCw className="size-4" />
							Verify Status
						</Button>
						<AlertDialogAction onClick={handleConfirm}>
							Confirm
						</AlertDialogAction>
					</AlertDialogFooter>
				)}
				{modalState === "updating" && updateFailed && (
					<AlertDialogFooter>
						<AlertDialogCancel onClick={handleClose}>Close</AlertDialogCancel>
						{canRetry && (
							<Button onClick={handleConfirm}>
								<RefreshCw className="size-4" />
								Try again
							</Button>
						)}
					</AlertDialogFooter>
				)}
				{modalState === "results" && (
					<AlertDialogFooter>
						<AlertDialogCancel onClick={handleClose}>Cancel</AlertDialogCancel>
						<Button variant="secondary" onClick={handleVerify}>
							<RefreshCw className="size-4" />
							Re-check
						</Button>
						<AlertDialogAction onClick={handleConfirm}>
							{allHealthy ? "Confirm" : "Confirm Anyway"}
						</AlertDialogAction>
					</AlertDialogFooter>
				)}
			</AlertDialogContent>
		</AlertDialog>
	);
};
