import { MoreHorizontal, SquareTerminal } from "lucide-react";
import { useState } from "react";
import { toast } from "sonner";
import { DockerTerminalModal } from "~/components/dashboard/settings/web-server/docker-terminal-modal";
import { DialogAction } from "~/components/shared/dialog-action";
import {
	AlertDialog,
	AlertDialogAction,
	AlertDialogCancel,
	AlertDialogContent,
	AlertDialogDescription,
	AlertDialogFooter,
	AlertDialogHeader,
	AlertDialogTitle,
} from "~/components/ui/alert-dialog";
import { Button } from "~/components/ui/button";
import {
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuItem,
	DropdownMenuSeparator,
	DropdownMenuTrigger,
} from "~/components/ui/dropdown-menu";
import { api } from "~/utils/api";
import { useServiceActions } from "~/utils/hooks/use-service-actions";
import { DatabaseDeploy, isDatabaseType } from "./database-deploy";
import { DeleteServiceDialog } from "./delete-service";
import { RelocateServiceDialog } from "./relocate-service";
import type { CanvasService } from "./services";

interface Props {
	service: CanvasService;
	appName?: string;
	serverId?: string | null;
	composeType?: "docker-compose" | "stack";
	isFrozen?: boolean;
	isEnvFrozen?: boolean;
	environmentName?: string | null;
}

export const ServiceActions = ({
	service,
	appName,
	serverId,
	composeType,
	isFrozen = false,
	isEnvFrozen = false,
	environmentName,
}: Props) => {
	const utils = api.useUtils();
	const { data: permissions } = api.user.getPermissions.useQuery();
	const { runServiceAction } = useServiceActions();
	const redeployApplication = api.application.redeploy.useMutation();
	const redeployCompose = api.compose.redeploy.useMutation();
	const reloadMutations = {
		application: api.application.reload.useMutation(),
		postgres: api.postgres.reload.useMutation(),
		mysql: api.mysql.reload.useMutation(),
		mariadb: api.mariadb.reload.useMutation(),
		mongo: api.mongo.reload.useMutation(),
		redis: api.redis.reload.useMutation(),
		libsql: api.libsql.reload.useMutation(),
	};

	const run = async (
		label: string,
		action: () => Promise<unknown> | undefined,
	) => {
		await action()
			?.then(() => toast.success(`${label} requested`))
			.catch((error: Error) => toast.error(error.message));
		await Promise.all([
			utils.environment.one.invalidate(),
			utils[service.type].one.invalidate(),
		]);
	};

	const frozenDeployWarning = isEnvFrozen
		? `Deploys are currently frozen for environment ${environmentName ?? ""} — confirming will run a one-off forced deploy without unfreezing.`
		: "Deploys are currently frozen — confirming will run a one-off forced deploy without unfreezing.";

	const redeploy =
		service.type === "application"
			? () =>
					redeployApplication.mutateAsync({
						applicationId: service.id,
						...(isFrozen ? { force: true } : {}),
					})
			: service.type === "compose"
				? () =>
						redeployCompose.mutateAsync({
							composeId: service.id,
							...(isFrozen ? { force: true } : {}),
						})
				: undefined;

	const reload =
		appName && service.type !== "compose"
			? () =>
					reloadMutations[
						service.type as keyof typeof reloadMutations
					].mutateAsync({
						[service.type === "application"
							? "applicationId"
							: `${service.type}Id`]: service.id,
						appName,
					} as never)
			: undefined;

	const [confirm, setConfirm] = useState<{
		label: string;
		description: string;
		destructive?: boolean;
		action: () => Promise<unknown> | undefined;
	} | null>(null);

	const [deleting, setDeleting] = useState(false);
	const [relocating, setRelocating] = useState<"move" | "duplicate">();
	const canDeploy = !!permissions?.deployment.create;
	const canDelete = !!permissions?.service.delete;
	const canMove = !!permissions?.service.create;
	const canDuplicate = !!permissions?.project.create;

	if (!canDeploy && !canDelete && !canMove && !canDuplicate) {
		return null;
	}

	return (
		<>
			{canDeploy && appName && (
				<DockerTerminalModal
					appName={appName}
					serverId={serverId ?? ""}
					serviceId={service.id}
					appType={service.type === "compose" ? composeType : undefined}
				>
					<Button
						variant="ghost"
						size="icon-sm"
						className="size-8 text-muted-foreground"
						aria-label="Open terminal"
					>
						<SquareTerminal className="size-4" />
					</Button>
				</DockerTerminalModal>
			)}
			<DropdownMenu>
				<DropdownMenuTrigger asChild>
					<Button
						variant="ghost"
						size="icon-sm"
						className="size-8 text-muted-foreground"
						aria-label="More actions"
					>
						<MoreHorizontal className="size-4" />
					</Button>
				</DropdownMenuTrigger>
				<DropdownMenuContent align="end" className="w-44">
					{canDeploy && redeploy && (
						<DropdownMenuItem
							onSelect={() =>
								setConfirm({
									label: isFrozen ? "Force redeploy" : "Redeploy",
									description: isFrozen
										? frozenDeployWarning
										: "Rebuilds and restarts the service with its current settings.",
									action: redeploy,
								})
							}
						>
							{isFrozen ? "Force redeploy" : "Redeploy"}
						</DropdownMenuItem>
					)}
					{canDeploy && reload && (
						<DropdownMenuItem
							onSelect={() =>
								setConfirm({
									label: "Reload",
									description: "Restarts the service without rebuilding it.",
									action: reload,
								})
							}
						>
							Reload
						</DropdownMenuItem>
					)}
					{canDeploy && (
						<>
							<DropdownMenuItem
								onSelect={() =>
									run("Start", () => runServiceAction("start", service))
								}
							>
								Start
							</DropdownMenuItem>
							<DropdownMenuSeparator />
							<DropdownMenuItem
								className="text-destructive focus:text-destructive focus:**:text-destructive!"
								onSelect={() =>
									setConfirm({
										label: "Stop",
										description:
											"The service will stop serving traffic until it is started again.",
										destructive: true,
										action: () => runServiceAction("stop", service),
									})
								}
							>
								Stop
							</DropdownMenuItem>
						</>
					)}
					{(canMove || canDuplicate) && (
						<>
							{canDeploy && <DropdownMenuSeparator />}
							{canMove && (
								<DropdownMenuItem onSelect={() => setRelocating("move")}>
									Move to…
								</DropdownMenuItem>
							)}
							{canDuplicate && (
								<DropdownMenuItem onSelect={() => setRelocating("duplicate")}>
									Duplicate…
								</DropdownMenuItem>
							)}
						</>
					)}
					{canDelete && (
						<>
							{(canDeploy || canMove || canDuplicate) && (
								<DropdownMenuSeparator />
							)}
							<DropdownMenuItem
								className="text-destructive focus:text-destructive focus:**:text-destructive!"
								onSelect={() => setDeleting(true)}
							>
								Delete service
							</DropdownMenuItem>
						</>
					)}
				</DropdownMenuContent>
			</DropdownMenu>
			<DeleteServiceDialog
				service={service}
				open={deleting}
				onOpenChange={setDeleting}
			/>
			{relocating && (
				<RelocateServiceDialog
					mode={relocating}
					service={service}
					open
					onOpenChange={(open) => !open && setRelocating(undefined)}
				/>
			)}
			{!canDeploy ? null : isDatabaseType(service.type) ? (
				<DatabaseDeploy
					id={service.id}
					type={service.type}
					name={service.name}
				/>
			) : (
				<DialogAction
					title={`${isFrozen ? "Force deploy" : "Deploy"} ${service.name}?`}
					description={
						isFrozen
							? frozenDeployWarning
							: "This starts a new deployment of the service."
					}
					onClick={() =>
						run(isFrozen ? "Force deploy" : "Deploy", () =>
							runServiceAction("deploy", service, { force: isFrozen }),
						)
					}
				>
					<Button size="sm" className="h-8 px-4 font-semibold">
						{isFrozen ? "Force deploy" : "Deploy"}
					</Button>
				</DialogAction>
			)}
			<AlertDialog
				open={!!confirm}
				onOpenChange={(open) => !open && setConfirm(null)}
			>
				<AlertDialogContent>
					<AlertDialogHeader>
						<AlertDialogTitle>
							{confirm?.label} {service.name}?
						</AlertDialogTitle>
						<AlertDialogDescription>
							{confirm?.description}
						</AlertDialogDescription>
					</AlertDialogHeader>
					<AlertDialogFooter>
						<AlertDialogCancel>Cancel</AlertDialogCancel>
						<AlertDialogAction
							variant={confirm?.destructive ? "destructive" : "default"}
							onClick={() => confirm && run(confirm.label, confirm.action)}
						>
							{confirm?.label}
						</AlertDialogAction>
					</AlertDialogFooter>
				</AlertDialogContent>
			</AlertDialog>
		</>
	);
};
