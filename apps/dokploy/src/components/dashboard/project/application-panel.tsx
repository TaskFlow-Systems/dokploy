import { getRouteApi } from "@tanstack/react-router";
import { toast } from "sonner";
import { ShowClusterSettings } from "~/components/dashboard/application/advanced/cluster/show-cluster-settings";
import { ShowHighAvailability } from "~/components/dashboard/application/advanced/cluster/show-high-availability";
import { AddCommand } from "~/components/dashboard/application/advanced/general/add-command";
import { ShowPorts } from "~/components/dashboard/application/advanced/ports/show-port";
import { ShowRedirects } from "~/components/dashboard/application/advanced/redirects/show-redirects";
import { ShowSecurity } from "~/components/dashboard/application/advanced/security/show-security";
import { ShowBuildServer } from "~/components/dashboard/application/advanced/show-build-server";
import { ShowResources } from "~/components/dashboard/application/advanced/show-resources";
import { ShowTraefikConfig } from "~/components/dashboard/application/advanced/traefik/show-traefik-config";
import { ShowVolumes } from "~/components/dashboard/application/advanced/volumes/show-volumes";
import { ShowBuildChooseForm } from "~/components/dashboard/application/build/show";
import { ShowDeployments } from "~/components/dashboard/application/deployments/show-deployments";
import { ShowDomains } from "~/components/dashboard/application/domains/show-domains";
import { ShowEnvironment } from "~/components/dashboard/application/environment/show";
import { ShowGeneralApplication } from "~/components/dashboard/application/general/show";
import { ShowDockerLogs } from "~/components/dashboard/application/logs/show";
import { ShowPatches } from "~/components/dashboard/application/patches/show-patches";
import { ShowPreviewDeployments } from "~/components/dashboard/application/preview-deployments/show-preview-deployments";
import { ShowSchedules } from "~/components/dashboard/application/schedules/show-schedules";
import { UpdateApplication } from "~/components/dashboard/application/update-application";
import { ShowVolumeBackups } from "~/components/dashboard/application/volume-backups/show-volume-backups";
import { AssignNetworks } from "~/components/dashboard/networks/assign-networks";
import { DeployFreezeBanner } from "~/components/dashboard/shared/deploy-freeze-banner";
import { DeployFreezeControl } from "~/components/dashboard/shared/deploy-freeze-control";
import { TransferService } from "~/components/dashboard/shared/transfer-service";
import { api } from "~/utils/api";
import { ServiceMonitoring } from "./service-monitoring";
import { ServicePanel } from "./service-panel";
import type { CanvasService } from "./services";

const route = getRouteApi("/_app/project/$projectId");

export const ApplicationPanel = ({ service }: { service: CanvasService }) => {
	const applicationId = service.id;
	const { deployment } = route.useSearch();
	const navigate = route.useNavigate();
	const { data, refetch } = api.application.one.useQuery(
		{ applicationId },
		{ refetchInterval: 5000 },
	);
	const { mutateAsync: deployApplication } =
		api.application.deploy.useMutation();
	const { data: permissions } = api.user.getPermissions.useQuery();
	const serverId = data?.serverId ?? "";
	const canDeploy = !!permissions?.deployment.create;
	const canManageEnvFreeze = !!(
		data as { canManageEnvironmentFreeze?: boolean } | undefined
	)?.canManageEnvironmentFreeze;

	return (
		<ServicePanel
			service={{
				...service,
				status: data?.applicationStatus ?? service.status,
			}}
			appName={data?.appName}
			serverId={data?.serverId}
			description={data?.description}
			isFrozen={Boolean(data?.deployFreeze?.active)}
			isEnvFrozen={Boolean(data?.environmentFreeze?.active)}
			environmentName={data?.environment?.name}
			banner={
				<DeployFreezeBanner
					serviceType="application"
					serviceId={applicationId}
					projectId={data?.environment?.projectId}
					environmentId={data?.environmentId}
					environmentName={data?.environment?.name}
					deployFreeze={data?.deployFreeze}
					serviceFreeze={data?.serviceFreeze}
					environmentFreeze={data?.environmentFreeze}
					canDeploy={canDeploy}
					canManageEnvironmentFreeze={canManageEnvFreeze}
					onChanged={() => refetch()}
					onResumeAndDeploy={async () => {
						await deployApplication({ applicationId });
						toast.success("Application deployed successfully");
						await refetch();
						await navigate({
							search: (prev) => ({
								...prev,
								tab: "deployments",
								deployment: undefined,
							}),
							replace: true,
						});
					}}
				/>
			}
			menu={
				<>
					{canDeploy && (
						<DeployFreezeControl
							serviceType="application"
							serviceId={applicationId}
							deployFreeze={data?.serviceFreeze}
							inheritedFreeze={data?.environmentFreeze}
							environmentName={data?.environment?.name}
							onChanged={() => refetch()}
						/>
					)}
					{permissions?.service.create && (
						<>
							<UpdateApplication applicationId={applicationId} />
							<TransferService
								id={applicationId}
								type="application"
								serverId={data?.serverId}
							/>
						</>
					)}
				</>
			}
			sections={[
				{
					id: "deployments",
					label: "Deployments",
					hidden: !permissions?.deployment.read,
					content: (
						<ShowDeployments
							id={applicationId}
							type="application"
							serverId={serverId}
							refreshToken={data?.refreshToken || ""}
							initialOpenId={deployment}
						/>
					),
				},
				{
					id: "logs",
					fill: true,
					label: "Logs",
					hidden: !permissions?.logs.read,
					content: (
						<ShowDockerLogs
							appName={data?.appName || ""}
							serverId={serverId}
							serviceId={applicationId}
						/>
					),
				},
				{
					id: "monitoring",
					label: "Monitoring",
					hidden: !permissions?.monitoring.read,
					content: (
						<ServiceMonitoring
							appName={data?.appName || ""}
							serviceId={applicationId}
							serverId={data?.serverId}
						/>
					),
				},
				{
					id: "environment",
					label: "Environment",
					hidden: !permissions?.envVars.read,
					content: <ShowEnvironment applicationId={applicationId} />,
				},
				{
					id: "general",
					label: "Source",
					settings: true,
					content: <ShowGeneralApplication applicationId={applicationId} />,
				},
				{
					id: "build",
					label: "Build",
					settings: true,
					hidden: !permissions?.service.create,
					content: (
						<>
							<ShowBuildChooseForm applicationId={applicationId} />
							<ShowBuildServer applicationId={applicationId} />
						</>
					),
				},
				{
					id: "domains",
					label: "Networking",
					settings: true,
					hidden: !permissions?.domain.read && !permissions?.service.create,
					content: (
						<>
							{permissions?.domain.read && (
								<ShowDomains id={applicationId} type="application" />
							)}
							{permissions?.service.create && (
								<>
									<ShowPorts applicationId={applicationId} />
									<ShowRedirects applicationId={applicationId} />
									<ShowSecurity applicationId={applicationId} />
									<AssignNetworks id={applicationId} type="application" />
									<ShowTraefikConfig applicationId={applicationId} />
								</>
							)}
						</>
					),
				},
				{
					id: "advanced",
					label: "Deploy",
					settings: true,
					hidden: !permissions?.service.create,
					content: (
						<>
							<AddCommand applicationId={applicationId} />
							<ShowResources id={applicationId} type="application" />
							<ShowHighAvailability applicationId={applicationId} />
							<ShowClusterSettings id={applicationId} type="application" />
						</>
					),
				},
				{
					id: "volumes",
					label: "Volumes",
					settings: true,
					hidden: !permissions?.service.create,
					content: <ShowVolumes id={applicationId} type="application" />,
				},
				{
					id: "preview-deployments",
					label: "Preview deployments",
					settings: true,
					hidden: !permissions?.deployment.read,
					content: <ShowPreviewDeployments applicationId={applicationId} />,
				},
				{
					id: "schedules",
					label: "Schedules",
					settings: true,
					hidden: !permissions?.schedule.read,
					content: (
						<ShowSchedules id={applicationId} scheduleType="application" />
					),
				},
				{
					id: "volume-backups",
					label: "Volume backups",
					settings: true,
					hidden: !permissions?.volumeBackup.read,
					content: (
						<ShowVolumeBackups
							id={applicationId}
							type="application"
							serverId={serverId}
						/>
					),
				},
				{
					id: "patches",
					label: "Patches",
					settings: true,
					hidden: !data || data.sourceType === "docker",
					content: <ShowPatches id={applicationId} type="application" />,
				},
			]}
		/>
	);
};
