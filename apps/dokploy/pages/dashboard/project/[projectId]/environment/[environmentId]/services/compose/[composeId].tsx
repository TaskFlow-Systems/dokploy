import { validateRequest } from "@dokploy/server/lib/auth";
import { createServerSideHelpers } from "@trpc/react-query/server";
import copy from "copy-to-clipboard";
import { HelpCircle, ServerOff } from "lucide-react";
import type {
	GetServerSidePropsContext,
	InferGetServerSidePropsType,
} from "next";
import Head from "next/head";
import Link from "next/link";
import { useRouter } from "next/router";
import { type ReactElement, useEffect, useState } from "react";
import { toast } from "sonner";
import superjson from "superjson";
import { ShowIconSettings } from "@/components/dashboard/application/icon/show-icon-settings";
import { DeleteService } from "@/components/dashboard/compose/delete-service";
import { UpdateCompose } from "@/components/dashboard/compose/update-compose";
import {
	lazyTab,
	ShowBackups,
	ShowDeployments,
	ShowDomains,
	ShowEnvironment,
	ShowPatches,
	ShowSchedules,
	ShowVolumeBackups,
} from "@/components/dashboard/shared/lazy-service-tabs";
import { TransferService } from "@/components/dashboard/shared/transfer-service";
import { DashboardLayout } from "@/components/layouts/dashboard-layout";
import { AdvanceBreadcrumb } from "@/components/shared/advance-breadcrumb";
import { StatusTooltip } from "@/components/shared/status-tooltip";
import { Badge } from "@/components/ui/badge";
import {
	Card,
	CardContent,
	CardDescription,
	CardHeader,
	CardTitle,
} from "@/components/ui/card";
import { Label } from "@/components/ui/label";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import {
	Tooltip,
	TooltipContent,
	TooltipProvider,
	TooltipTrigger,
} from "@/components/ui/tooltip";
import { UseKeyboardNav } from "@/hooks/use-keyboard-nav";
import { appRouter } from "@/server/api/root";
import { api } from "@/utils/api";
import { useWhitelabeling } from "@/utils/hooks/use-whitelabeling";

const ComposeFreeMonitoring = lazyTab(() =>
	import(
		"@/components/dashboard/monitoring/free/container/show-free-compose-monitoring"
	).then((m) => m.ComposeFreeMonitoring),
);

const ComposePaidMonitoring = lazyTab(() =>
	import(
		"@/components/dashboard/monitoring/paid/container/show-paid-compose-monitoring"
	).then((m) => m.ComposePaidMonitoring),
);

const ShowComposeAdvancedTab = lazyTab(() =>
	import(
		"@/components/dashboard/compose/advanced/show-compose-advanced-tab"
	).then((m) => m.ShowComposeAdvancedTab),
);

const ShowComposeContainers = lazyTab(() =>
	import(
		"@/components/dashboard/compose/containers/show-compose-containers"
	).then((m) => m.ShowComposeContainers),
);

const ShowDockerLogsCompose = lazyTab(() =>
	import("@/components/dashboard/compose/logs/show").then(
		(m) => m.ShowDockerLogsCompose,
	),
);

const ShowDockerLogsStack = lazyTab(() =>
	import("@/components/dashboard/compose/logs/show-stack").then(
		(m) => m.ShowDockerLogsStack,
	),
);

const ShowGeneralCompose = lazyTab(() =>
	import("@/components/dashboard/compose/general/show").then(
		(m) => m.ShowGeneralCompose,
	),
);

type TabState =
	| "projects"
	| "settings"
	| "advanced"
	| "deployments"
	| "domains"
	| "containers"
	| "monitoring"
	| "volumeBackups";

const Service = (
	props: InferGetServerSidePropsType<typeof getServerSideProps>,
) => {
	const [_toggleMonitoring, _setToggleMonitoring] = useState(false);
	const { composeId, activeTab } = props;
	const router = useRouter();
	const { projectId, environmentId } = router.query;
	const [tab, setTab] = useState<TabState>(activeTab);

	useEffect(() => {
		if (router.query.tab) {
			setTab(router.query.tab as TabState);
		}
	}, [router.query.tab]);

	const { data } = api.compose.one.useQuery({ composeId });

	const { data: auth } = api.user.get.useQuery();
	const { data: permissions } = api.user.getPermissions.useQuery();
	const { data: isCloud } = api.settings.isCloud.useQuery();
	const { data: serverIp } = api.settings.getIp.useQuery();
	const { data: environments } = api.environment.byProjectId.useQuery({
		projectId: data?.environment?.projectId || "",
	});
	const { config: whitelabeling } = useWhitelabeling();
	const appName = whitelabeling?.appName || "Dokploy";
	const environmentDropdownItems =
		environments?.map((env) => ({
			name: env.name,
			href: `/dashboard/project/${projectId}/environment/${env.environmentId}`,
		})) || [];

	return (
		<div className="pb-10">
			<UseKeyboardNav forPage="compose" />
			<AdvanceBreadcrumb />
			<Head>
				<title>
					Compose: {data?.name} - {data?.environment?.project?.name} | {appName}
				</title>
			</Head>
			<div className="w-full">
				<Card className="h-full bg-sidebar p-1.5 sm:p-2.5 rounded-xl w-full">
					<div className="rounded-xl bg-background shadow-md ">
						<div className="flex flex-col gap-4">
							<CardHeader className="flex w-full min-w-0 flex-col p-4 sm:p-6 items-stretch gap-3 md:gap-1.5 md:flex-row md:justify-between md:items-center">
								<div className="flex min-w-0 flex-1 flex-col">
									<CardTitle className="text-xl flex min-w-0 flex-row gap-2 items-center">
										<div className="relative flex flex-row gap-4 items-center">
											<ShowIconSettings
												serviceId={composeId}
												serviceType="compose"
												icon={data?.icon}
											/>
											<div className="absolute -right-1 -top-2 z-10">
												<StatusTooltip status={data?.composeStatus} />
											</div>
										</div>
										<span className="min-w-0 truncate" title={data?.name}>
											{data?.name}
										</span>
									</CardTitle>
									{data?.description && (
										<CardDescription>{data?.description}</CardDescription>
									)}

									<span className="text-sm text-muted-foreground min-w-0 truncate">
										{data?.appName}
									</span>
								</div>
								<div className="flex w-full min-w-0 flex-col h-fit gap-2 md:max-w-none md:w-fit">
									<div className="flex max-w-full min-w-0 flex-row h-fit gap-2">
										<Badge
											className="min-w-0 max-w-full cursor-pointer overflow-hidden"
											onClick={() => {
												const ip = data?.server?.ipAddress || serverIp;
												if (ip) {
													copy(ip);
													toast.success("IP Address Copied!");
												}
											}}
											variant={
												!data?.serverId
													? "default"
													: data?.server?.serverStatus === "active"
														? "default"
														: "destructive"
											}
										>
											<span className="truncate">
												{data?.server?.name || "Dokploy Server"}
											</span>
										</Badge>
										{data?.server?.serverStatus === "inactive" && (
											<TooltipProvider>
												<Tooltip>
													<TooltipTrigger asChild>
														<Label className="break-all w-fit flex flex-row gap-1 items-center">
															<HelpCircle className="size-4 text-muted-foreground" />
														</Label>
													</TooltipTrigger>
													<TooltipContent
														className="z-999 w-[300px]"
														align="start"
														side="top"
													>
														<span>
															You cannot, deploy this application because the
															server is inactive, please upgrade your plan to
															add more servers.
														</span>
													</TooltipContent>
												</Tooltip>
											</TooltipProvider>
										)}
									</div>
									<div className="flex flex-row gap-2 justify-start md:justify-end">
										{permissions?.service.create && (
											<UpdateCompose composeId={composeId} />
										)}

										{permissions?.service.create && (
											<TransferService
												id={composeId}
												type="compose"
												serverId={data?.serverId}
											/>
										)}
										{permissions?.service.delete && (
											<DeleteService id={composeId} type="compose" />
										)}
									</div>
								</div>
							</CardHeader>
						</div>
						<CardContent className="space-y-2 px-3 py-4 sm:px-6 md:py-8 border-t">
							{data?.server?.serverStatus === "inactive" ? (
								<div className="flex h-[55vh] border-2 rounded-xl border-dashed p-4">
									<div className="max-w-3xl mx-auto flex flex-col items-center justify-center self-center gap-3">
										<ServerOff className="size-10 text-muted-foreground self-center" />
										<span className="text-center text-base text-muted-foreground">
											This service is hosted on the server {data.server.name},
											but this server has been disabled because your current
											plan doesn't include enough servers. Please purchase more
											servers to regain access to this application.
										</span>
										<span className="text-center text-base text-muted-foreground">
											Go to{" "}
											<Link
												href="/dashboard/settings/billing"
												className="text-primary"
											>
												Billing
											</Link>
										</span>
									</div>
								</div>
							) : (
								<Tabs
									value={tab}
									defaultValue="general"
									className="w-full"
									onValueChange={(e) => {
										setTab(e as TabState);
										const newPath = `/dashboard/project/${projectId}/environment/${environmentId}/services/compose/${composeId}?tab=${e}`;
										router.push(newPath);
									}}
								>
									<div className="flex flex-row items-center w-full overflow-auto">
										<TabsList className="flex gap-8 max-md:gap-4 justify-start">
											<TabsTrigger
												value="general"
												onPointerEnter={ShowGeneralCompose.preload}
											>
												General
											</TabsTrigger>
											{permissions?.envVars.read && (
												<TabsTrigger
													value="environment"
													onPointerEnter={ShowEnvironment.preload}
												>
													Environment
												</TabsTrigger>
											)}
											{permissions?.domain.read && (
												<TabsTrigger
													value="domains"
													onPointerEnter={ShowDomains.preload}
												>
													Domains
												</TabsTrigger>
											)}
											{permissions?.deployment.read && (
												<TabsTrigger
													value="deployments"
													onPointerEnter={ShowDeployments.preload}
												>
													Deployments
												</TabsTrigger>
											)}
											{permissions?.service.read && (
												<TabsTrigger
													value="containers"
													onPointerEnter={ShowComposeContainers.preload}
												>
													Containers
												</TabsTrigger>
											)}
											{permissions?.service.create && (
												<TabsTrigger
													value="backups"
													onPointerEnter={ShowBackups.preload}
												>
													Backups
												</TabsTrigger>
											)}
											{permissions?.schedule.read && (
												<TabsTrigger
													value="schedules"
													onPointerEnter={ShowSchedules.preload}
												>
													Schedules
												</TabsTrigger>
											)}
											{permissions?.volumeBackup.read && (
												<TabsTrigger
													value="volumeBackups"
													onPointerEnter={ShowVolumeBackups.preload}
												>
													Volume Backups
												</TabsTrigger>
											)}
											{permissions?.logs.read && (
												<TabsTrigger
													value="logs"
													onPointerEnter={
														data?.composeType === "docker-compose"
															? ShowDockerLogsCompose.preload
															: ShowDockerLogsStack.preload
													}
												>
													Logs
												</TabsTrigger>
											)}
											{data?.sourceType !== "raw" && (
												<TabsTrigger
													value="patches"
													onPointerEnter={ShowPatches.preload}
												>
													Patches
												</TabsTrigger>
											)}
											{permissions?.monitoring.read &&
												((data?.serverId && isCloud) || !data?.server) && (
													<TabsTrigger
														value="monitoring"
														onPointerEnter={
															data?.serverId && isCloud
																? ComposePaidMonitoring.preload
																: ComposeFreeMonitoring.preload
														}
													>
														Monitoring
													</TabsTrigger>
												)}
											{permissions?.service.create && (
												<TabsTrigger
													value="advanced"
													onPointerEnter={ShowComposeAdvancedTab.preload}
												>
													Advanced
												</TabsTrigger>
											)}
										</TabsList>
									</div>

									<TabsContent value="general">
										<div className="flex flex-col gap-4 pt-2.5">
											<ShowGeneralCompose composeId={composeId} />
										</div>
									</TabsContent>
									{permissions?.envVars.read && (
										<TabsContent value="environment">
											<div className="flex flex-col gap-4 pt-2.5">
												<ShowEnvironment id={composeId} type="compose" />
											</div>
										</TabsContent>
									)}
									{permissions?.service.create && (
										<TabsContent value="backups">
											<div className="flex flex-col gap-4 pt-2.5">
												<ShowBackups id={composeId} backupType="compose" />
											</div>
										</TabsContent>
									)}

									{permissions?.schedule.read && (
										<TabsContent value="schedules">
											<div className="flex flex-col gap-4 pt-2.5">
												<ShowSchedules id={composeId} scheduleType="compose" />
											</div>
										</TabsContent>
									)}
									{permissions?.volumeBackup.read && (
										<TabsContent value="volumeBackups">
											<div className="flex flex-col gap-4 pt-2.5">
												<ShowVolumeBackups
													id={composeId}
													type="compose"
													serverId={data?.serverId || ""}
												/>
											</div>
										</TabsContent>
									)}
									{permissions?.service.read && (
										<TabsContent value="containers">
											<div className="flex flex-col gap-4 pt-2.5">
												<ShowComposeContainers
													serverId={data?.serverId || undefined}
													appName={data?.appName || ""}
													appType={data?.composeType || "docker-compose"}
													serviceId={data?.composeId}
												/>
											</div>
										</TabsContent>
									)}

									{permissions?.monitoring.read && (
										<TabsContent value="monitoring">
											<div className="pt-2.5">
												<div className="flex flex-col border rounded-lg ">
													{data?.serverId && isCloud ? (
														<ComposePaidMonitoring
															serverId={data?.serverId || undefined}
															appName={data?.appName || ""}
															appType={data?.composeType || "docker-compose"}
														/>
													) : (
														<>
															{/* {monitoring?.enabledFeatures &&
															isCloud &&
															data?.serverId && (
																<div className="flex flex-row border w-fit p-4 rounded-lg items-center gap-2 m-4">
																	<Label className="text-muted-foreground">
																		Change Monitoring
																	</Label>
																	<Switch
																		checked={toggleMonitoring}
																		onCheckedChange={setToggleMonitoring}
																	/>
																</div>
															)}

															{toggleMonitoring ? (
																<ComposePaidMonitoring
																	appName={data?.appName || ""}
																	appType={data?.composeType || "docker-compose"}
																/>
															) : ( */}
															{/* <div> */}
															<ComposeFreeMonitoring
																serverId={data?.serverId || ""}
																appName={data?.appName || ""}
																appType={data?.composeType || "docker-compose"}
																serviceId={data?.composeId}
															/>
															{/* </div> */}
															{/* )} */}
														</>
													)}
												</div>
											</div>
										</TabsContent>
									)}

									{permissions?.logs.read && (
										<TabsContent value="logs">
											<div className="flex flex-col gap-4 pt-2.5">
												{data?.composeType === "docker-compose" ? (
													<ShowDockerLogsCompose
														serverId={data?.serverId || ""}
														appName={data?.appName || ""}
														appType={data?.composeType || "docker-compose"}
														serviceId={data?.composeId}
													/>
												) : (
													<ShowDockerLogsStack
														serverId={data?.serverId || ""}
														appName={data?.appName || ""}
														serviceId={data?.composeId}
													/>
												)}
											</div>
										</TabsContent>
									)}

									{permissions?.deployment.read && (
										<TabsContent value="deployments" className="w-full pt-2.5">
											<div className="flex flex-col gap-4 border rounded-lg">
												<ShowDeployments
													id={composeId}
													type="compose"
													serverId={data?.serverId || ""}
													refreshToken={data?.refreshToken || ""}
												/>
											</div>
										</TabsContent>
									)}

									{permissions?.domain.read && (
										<TabsContent value="domains">
											<div className="flex flex-col gap-4 pt-2.5">
												<ShowDomains id={composeId} type="compose" />
											</div>
										</TabsContent>
									)}

									<TabsContent value="patches" className="w-full">
										<div className="flex flex-col gap-4 pt-2.5">
											<ShowPatches id={composeId} type="compose" />
										</div>
									</TabsContent>

									{permissions?.service.create && (
										<TabsContent value="advanced">
											<div className="flex flex-col gap-4 pt-2.5">
												<ShowComposeAdvancedTab composeId={composeId} />
											</div>
										</TabsContent>
									)}
								</Tabs>
							)}
						</CardContent>
					</div>
				</Card>
			</div>
		</div>
	);
};

export default Service;
Service.getLayout = (page: ReactElement) => {
	return <DashboardLayout>{page}</DashboardLayout>;
};

export async function getServerSideProps(
	ctx: GetServerSidePropsContext<{
		composeId: string;
		activeTab: TabState;
		environmentId: string;
	}>,
) {
	const { query, params, req, res } = ctx;

	const activeTab = query.tab;
	const { user, session } = await validateRequest(req);
	if (!user) {
		return {
			redirect: {
				permanent: false,
				destination: "/",
			},
		};
	}
	// Fetch data from external API
	const helpers = createServerSideHelpers({
		router: appRouter,
		ctx: {
			req: req as any,
			res: res as any,
			db: null as any,
			session: session as any,
			user: user as any,
		},
		transformer: superjson,
	});

	// Valid project, if not return to initial homepage....
	if (typeof params?.composeId === "string") {
		try {
			await helpers.compose.one.fetch({
				composeId: params?.composeId,
			});
			await helpers.settings.isCloud.prefetch();
			await helpers.user.getPermissions.prefetch();
			return {
				props: {
					trpcState: helpers.dehydrate(),
					composeId: params?.composeId,
					activeTab: (activeTab || "general") as TabState,
					environmentId: params?.environmentId,
				},
			};
		} catch (error) {
			console.error(
				"[getServerSideProps] failed to load compose",
				params?.composeId,
				error,
			);
			return {
				redirect: {
					permanent: false,
					destination: "/dashboard/home",
				},
			};
		}
	}

	return {
		redirect: {
			permanent: false,
			destination: "/",
		},
	};
}
