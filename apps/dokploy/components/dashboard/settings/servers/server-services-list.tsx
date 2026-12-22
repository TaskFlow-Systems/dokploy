import { ExternalLink, Loader2, Trash2 } from "lucide-react";
import Link from "next/link";
import { useState } from "react";
import { toast } from "sonner";
import {
	PanelOnlyDeleteSection,
	usePanelOnlyDelete,
} from "@/components/shared/panel-only-delete";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
	Dialog,
	DialogContent,
	DialogDescription,
	DialogFooter,
	DialogHeader,
	DialogTitle,
} from "@/components/ui/dialog";
import { api, type RouterOutputs } from "@/utils/api";
import { getDeleteErrorMessage } from "@/utils/panel-only-delete";

type ServerService = RouterOutputs["server"]["getServices"][number];

const serviceTypeLabel: Record<string, string> = {
	application: "Application",
	compose: "Compose",
	postgres: "Postgres",
	mysql: "MySQL",
	mariadb: "MariaDB",
	mongo: "MongoDB",
	redis: "Redis",
	libsql: "LibSQL",
};

export const useServerServices = (serverId: string, enabled: boolean) => {
	const [deletingId, setDeletingId] = useState<string | null>(null);
	const utils = api.useUtils();

	const {
		data: services,
		isLoading,
		refetch,
	} = api.server.getServices.useQuery({ serverId }, { enabled });

	const { mutateAsync: deleteApplication } =
		api.application.delete.useMutation();
	const { mutateAsync: deleteCompose } = api.compose.delete.useMutation();
	const { mutateAsync: deletePostgres } = api.postgres.remove.useMutation();
	const { mutateAsync: deleteMysql } = api.mysql.remove.useMutation();
	const { mutateAsync: deleteMariadb } = api.mariadb.remove.useMutation();
	const { mutateAsync: deleteMongo } = api.mongo.remove.useMutation();
	const { mutateAsync: deleteRedis } = api.redis.remove.useMutation();
	const { mutateAsync: deleteLibsql } = api.libsql.remove.useMutation();

	const deleteService = async (
		service: ServerService,
		options?: { panelOnly?: boolean },
	) => {
		const panelOnly = options?.panelOnly;
		setDeletingId(service.id);
		try {
			switch (service.type) {
				case "application":
					await deleteApplication({ applicationId: service.id, panelOnly });
					break;
				case "compose":
					await deleteCompose({
						composeId: service.id,
						deleteVolumes: false,
						panelOnly,
					});
					break;
				case "postgres":
					await deletePostgres({ postgresId: service.id, panelOnly });
					break;
				case "mysql":
					await deleteMysql({ mysqlId: service.id, panelOnly });
					break;
				case "mariadb":
					await deleteMariadb({ mariadbId: service.id, panelOnly });
					break;
				case "mongo":
					await deleteMongo({ mongoId: service.id, panelOnly });
					break;
				case "redis":
					await deleteRedis({ redisId: service.id, panelOnly });
					break;
				case "libsql":
					await deleteLibsql({ libsqlId: service.id, panelOnly });
					break;
			}
			toast.success(`${service.name} deleted successfully`);
			await refetch();
			utils.server.all.invalidate();
		} catch (error) {
			toast.error(
				getDeleteErrorMessage(error, `Error deleting ${service.name}`),
			);
			throw error;
		} finally {
			setDeletingId(null);
		}
	};

	return { services, isLoading, deletingId, deleteService };
};

export const ServerServicesList = ({
	services,
	deletingId,
	onDelete,
}: {
	services: ServerService[];
	deletingId: string | null;
	onDelete: (
		service: ServerService,
		options?: { panelOnly?: boolean },
	) => Promise<void> | void;
}) => {
	const [serviceToDelete, setServiceToDelete] = useState<ServerService | null>(
		null,
	);
	const panelOnly = usePanelOnlyDelete(false);
	const isPending =
		serviceToDelete !== null && deletingId === serviceToDelete.id;

	const closeDialog = () => {
		if (isPending) return;
		setServiceToDelete(null);
		panelOnly.reset();
	};

	const handleConfirm = async () => {
		if (!serviceToDelete) return;
		try {
			await onDelete(serviceToDelete, {
				panelOnly: panelOnly.enabled || undefined,
			});
			setServiceToDelete(null);
			panelOnly.reset();
		} catch (error) {
			panelOnly.recordError(error, `Error deleting ${serviceToDelete.name}`);
		}
	};

	return (
		<>
			<div className="flex max-h-72 flex-col gap-2 overflow-y-auto pr-1">
				{services.map((service) => (
					<div
						key={`${service.type}-${service.id}`}
						className="flex items-center justify-between gap-2 rounded-lg border p-2"
					>
						<div className="flex min-w-0 flex-col gap-1">
							<span className="truncate text-sm font-medium">
								{service.name}
							</span>
							<Badge variant="outline" className="w-fit text-xs">
								{serviceTypeLabel[service.type]}
							</Badge>
						</div>
						<div className="flex shrink-0 items-center gap-1">
							<Link href={service.url} target="_blank">
								<Button variant="ghost" size="icon" className="h-8 w-8">
									<ExternalLink className="h-4 w-4" />
								</Button>
							</Link>
							<Button
								variant="ghost"
								size="icon"
								disabled={deletingId === service.id}
								onClick={() => {
									panelOnly.reset();
									setServiceToDelete(service);
								}}
								className="h-8 w-8 text-destructive hover:bg-destructive/10 hover:text-destructive"
							>
								{deletingId === service.id ? (
									<Loader2 className="h-4 w-4 animate-spin" />
								) : (
									<Trash2 className="h-4 w-4" />
								)}
							</Button>
						</div>
					</div>
				))}
			</div>
			<Dialog
				open={!!serviceToDelete}
				onOpenChange={(open) => {
					if (!open) closeDialog();
				}}
			>
				<DialogContent>
					<DialogHeader>
						<DialogTitle>Delete Service</DialogTitle>
						<DialogDescription>
							This will permanently delete "{serviceToDelete?.name}" and all its
							associated data.
						</DialogDescription>
					</DialogHeader>
					<PanelOnlyDeleteSection
						id="server-service-panel-only"
						offered={panelOnly.offered}
						checked={panelOnly.enabled}
						onCheckedChange={panelOnly.setEnabled}
						errorMessage={panelOnly.errorMessage}
						disabled={isPending}
					/>
					<DialogFooter>
						<Button
							variant="outline"
							disabled={isPending}
							onClick={closeDialog}
						>
							Cancel
						</Button>
						<Button
							variant="destructive"
							isLoading={isPending}
							disabled={isPending}
							onClick={handleConfirm}
						>
							Confirm
						</Button>
					</DialogFooter>
				</DialogContent>
			</Dialog>
		</>
	);
};
