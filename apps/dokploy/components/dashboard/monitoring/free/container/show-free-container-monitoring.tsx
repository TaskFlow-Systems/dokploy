import { formatMb } from "@dokploy/server/monitoring/units";
import { useEffect, useState } from "react";
import { toast } from "sonner";
import { AlertBlock } from "@/components/shared/alert-block";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Progress } from "@/components/ui/progress";
import { api } from "@/utils/api";
import {
	canReadPanelMonitoring,
	isPanelMonitoring,
} from "@/utils/panel-monitoring";
import { ContainerResourceUsage } from "../../container-resource-usage/container-resource-usage";
import { DiskUsageCard } from "./disk-usage/disk-usage-card";
import { DockerBlockChart } from "./docker-block-chart";
import { DockerCpuChart } from "./docker-cpu-chart";
import { DockerDiskUsageChart } from "./docker-disk-usage-chart";
import { getDockerDiskUsageCardClassName } from "./docker-disk-usage-layout";
import { DockerMemoryChart } from "./docker-memory-chart";
import { DockerNetworkChart } from "./docker-network-chart";

const defaultData = {
	cpu: {
		value: "0%",
		time: "",
	},
	memory: {
		value: {
			used: "0B",
			total: "0B",
		},
		time: "",
	},
	block: {
		value: {
			readMb: 0,
			writeMb: 0,
		},
		time: "",
	},
	network: {
		value: {
			inputMb: 0,
			outputMb: 0,
		},
		time: "",
	},
	disk: {
		value: { diskTotal: 0, diskUsage: 0, diskUsedPercentage: 0, diskFree: 0 },
		time: "",
	},
};

interface Props {
	appName: string;
	appType?: "application" | "stack" | "docker-compose";
	serviceId?: string;
}

type MemorySize = number | string;
type MemoryUsageValue = {
	used: MemorySize;
	total: MemorySize;
	swap?: {
		used: MemorySize;
		total: MemorySize;
	};
};

export interface DockerStats {
	cpu: {
		value: string;
		time: string;
	};
	memory: {
		value: MemoryUsageValue;
		time: string;
	};
	block: {
		value: {
			readMb: number;
			writeMb: number;
		};
		time: string;
	};
	network: {
		value: {
			inputMb: number;
			outputMb: number;
		};
		time: string;
	};
	disk: {
		value: {
			diskTotal: number;
			diskUsage: number;
			diskUsedPercentage: number;
			diskFree: number;
		};

		time: string;
	};
}

export type DockerStatsJSON = {
	cpu: DockerStats["cpu"][];
	memory: DockerStats["memory"][];
	block: DockerStats["block"][];
	network: DockerStats["network"][];
	disk: DockerStats["disk"][];
};

export const convertMemoryToBytes = (
	memoryString: MemorySize | undefined,
): number => {
	if (typeof memoryString === "number") {
		return memoryString;
	}

	if (!memoryString || typeof memoryString !== "string") {
		return 0;
	}

	const value = Number.parseFloat(memoryString) || 0;
	const unit = memoryString.replace(/[0-9.]/g, "").trim();

	switch (unit) {
		case "KiB":
			return value * 1024;
		case "MiB":
			return value * 1024 * 1024;
		case "GiB":
			return value * 1024 * 1024 * 1024;
		case "TiB":
			return value * 1024 * 1024 * 1024 * 1024;
		default:
			return value;
	}
};

const getMemoryUsagePercentage = (
	used: MemorySize | undefined,
	total: MemorySize | undefined,
): number => {
	const totalBytes = convertMemoryToBytes(total);

	if (totalBytes <= 0) {
		return 0;
	}

	return Math.min((convertMemoryToBytes(used) / totalBytes) * 100, 100);
};

export const ContainerFreeMonitoring = ({
	appName,
	appType = "application",
	serviceId,
}: Props) => {
	const isPanel = isPanelMonitoring(appName, serviceId);
	const { data: currentUser } = api.user.get.useQuery(undefined, {
		enabled: isPanel,
	});
	// A compose page renders this before a container is picked, with an empty name.
	const canLoadStats =
		!!appName && (!isPanel || canReadPanelMonitoring(currentUser?.role));
	const isRefused =
		isPanel && !!currentUser && !canReadPanelMonitoring(currentUser.role);
	const canReadDiskHistory =
		currentUser?.role === "owner" || currentUser?.role === "admin";

	const { data } = api.application.readAppMonitoring.useQuery(
		{ appName, serviceId },
		{
			enabled: canLoadStats,
			refetchOnWindowFocus: false,
		},
	);
	const [accumulativeData, setAccumulativeData] = useState<DockerStatsJSON>({
		cpu: [],
		memory: [],
		block: [],
		network: [],
		disk: [],
	});
	const [currentData, setCurrentData] = useState<DockerStats>(defaultData);
	const [isDockerDiskUsageExpanded, setIsDockerDiskUsageExpanded] =
		useState(true);

	useEffect(() => {
		setCurrentData(defaultData);

		setAccumulativeData({
			cpu: [],
			memory: [],
			block: [],
			network: [],
			disk: [],
		});
	}, [appName]);

	useEffect(() => {
		if (!data) return;

		setCurrentData({
			cpu: data.cpu[data.cpu.length - 1] ?? currentData.cpu,
			memory: data.memory[data.memory.length - 1] ?? currentData.memory,
			block: data.block[data.block.length - 1] ?? currentData.block,
			network: data.network[data.network.length - 1] ?? currentData.network,
			disk: data.disk[data.disk.length - 1] ?? currentData.disk,
		});
		setAccumulativeData({
			block: data?.block || [],
			cpu: data?.cpu || [],
			disk: data?.disk || [],
			memory: data?.memory || [],
			network: data?.network || [],
		});
	}, [data]);

	useEffect(() => {
		if (!canLoadStats) return;

		const protocol = window.location.protocol === "https:" ? "wss:" : "ws:";
		const params = new URLSearchParams({ appName, appType });
		if (serviceId) {
			params.append("serviceId", serviceId);
		}
		const wsUrl = `${protocol}//${window.location.host}/listen-docker-stats-monitoring?${params.toString()}`;
		const ws = new WebSocket(wsUrl);

		ws.onmessage = (e) => {
			const value = JSON.parse(e.data);
			if (!value) return;

			const data = {
				cpu: value.data.cpu ?? currentData.cpu,
				memory: value.data.memory ?? currentData.memory,
				block: value.data.block ?? currentData.block,
				disk: value.data.disk ?? currentData.disk,
				network: value.data.network ?? currentData.network,
			};

			setCurrentData(data);

			const MAX_DATA_POINTS = 300;
			setAccumulativeData((prevData) => ({
				cpu: [...prevData.cpu, data.cpu].slice(-MAX_DATA_POINTS),
				memory: [...prevData.memory, data.memory].slice(-MAX_DATA_POINTS),
				block: [...prevData.block, data.block].slice(-MAX_DATA_POINTS),
				network: [...prevData.network, data.network].slice(-MAX_DATA_POINTS),
				disk: [...prevData.disk, data.disk].slice(-MAX_DATA_POINTS),
			}));
		};

		ws.onclose = (e) => {
			if (e.reason) {
				toast.error(e.reason);
			}
		};

		return () => ws.close();
	}, [appName, serviceId, canLoadStats]);

	const memoryValue = currentData.memory.value;
	const swapValue = memoryValue.swap;
	const showSwapUsage = convertMemoryToBytes(swapValue?.total) > 0;

	return (
		<div className="rounded-xl bg-background flex flex-col gap-4">
			<header className="flex items-center justify-between">
				<div className="space-y-1">
					<h1 className="text-2xl font-semibold tracking-tight">Monitoring</h1>
					<p className="text-sm text-muted-foreground">
						Watch the usage of your server in the current app
					</p>
				</div>
			</header>

			{isRefused && (
				<AlertBlock type="info">
					Only the owner can see the CPU, memory, block and network stats of the
					panel's own server. The stats of a service are on its Monitoring tab.
				</AlertBlock>
			)}

			{isPanel && <ContainerResourceUsage />}

			<div className="grid grid-cols-1 gap-6 lg:grid-cols-2">
				{!isRefused && (
					<>
						<Card className="bg-background">
							<CardHeader className="flex flex-row items-center justify-between space-y-0 pb-2">
								<CardTitle className="text-sm font-medium">CPU Usage</CardTitle>
							</CardHeader>
							<CardContent>
								<div className="flex flex-col gap-2 w-full">
									<span className="text-sm text-muted-foreground">
										Used: {String(currentData.cpu.value ?? "0%")}
									</span>
									<Progress
										value={Number.parseInt(
											String(currentData.cpu.value ?? "0%").replace("%", ""),
											10,
										)}
										className="w-full"
									/>
									<DockerCpuChart accumulativeData={accumulativeData.cpu} />
								</div>
							</CardContent>
						</Card>
						<Card className="bg-background">
							<CardHeader className="flex flex-row items-center justify-between space-y-0 pb-2">
								<CardTitle className="text-sm font-medium">
									Memory Usage
								</CardTitle>
							</CardHeader>
							<CardContent>
								<div className="flex flex-col gap-2 w-full">
									<span className="text-sm text-muted-foreground">
										{`Used:  ${memoryValue.used} / Limit: ${memoryValue.total} `}
									</span>
									<Progress
										value={getMemoryUsagePercentage(
											memoryValue.used,
											memoryValue.total,
										)}
										className="w-full"
									/>
									{showSwapUsage && swapValue && (
										<div className="mt-1 flex flex-col gap-2">
											<span className="text-sm text-muted-foreground">
												{`Swap:  ${swapValue.used} / Limit: ${swapValue.total} `}
											</span>
											<Progress
												value={getMemoryUsagePercentage(
													swapValue.used,
													swapValue.total,
												)}
												className="w-full"
											/>
										</div>
									)}
									<DockerMemoryChart
										accumulativeData={accumulativeData.memory}
										memoryLimitGB={
											convertMemoryToBytes(memoryValue.total) / 1024 ** 3
										}
									/>
								</div>
							</CardContent>
						</Card>
					</>
				)}
				{isPanel && canReadDiskHistory && (
					<Card className="bg-background lg:col-span-2">
						<CardHeader className="flex flex-row items-center justify-between space-y-0 pb-2">
							<CardTitle className="text-sm font-medium">Disk Space</CardTitle>
						</CardHeader>
						<CardContent>
							<DiskUsageCard />
						</CardContent>
					</Card>
				)}
				{isPanel && (
					<Card
						className={getDockerDiskUsageCardClassName(
							isDockerDiskUsageExpanded,
						)}
					>
						<CardHeader className="flex flex-row items-center justify-between space-y-0 pb-2">
							<CardTitle className="text-sm font-medium">
								Docker Disk Usage
							</CardTitle>
						</CardHeader>
						<CardContent>
							<DockerDiskUsageChart
								onDetailsVisibilityChange={setIsDockerDiskUsageExpanded}
							/>
						</CardContent>
					</Card>
				)}

				{!isRefused && (
					<>
						<Card className="bg-background">
							<CardHeader className="flex flex-row items-center justify-between space-y-0 pb-2">
								<CardTitle className="text-sm font-medium">Block I/O</CardTitle>
							</CardHeader>
							<CardContent>
								<div className="flex flex-col gap-2 w-full">
									<span className="text-sm text-muted-foreground">
										{`Read: ${formatMb(currentData.block.value.readMb)} / Write: ${formatMb(currentData.block.value.writeMb)}`}
									</span>
									<DockerBlockChart accumulativeData={accumulativeData.block} />
								</div>
							</CardContent>
						</Card>
						<Card className="bg-background">
							<CardHeader className="flex flex-row items-center justify-between space-y-0 pb-2">
								<CardTitle className="text-sm font-medium">
									Network I/O
								</CardTitle>
							</CardHeader>
							<CardContent>
								<div className="flex flex-col gap-2 w-full">
									<span className="text-sm text-muted-foreground">
										{`In: ${formatMb(currentData.network.value.inputMb)} / Out: ${formatMb(currentData.network.value.outputMb)}`}
									</span>
									<DockerNetworkChart
										accumulativeData={accumulativeData.network}
									/>
								</div>
							</CardContent>
						</Card>
					</>
				)}
			</div>
		</div>
	);
};
