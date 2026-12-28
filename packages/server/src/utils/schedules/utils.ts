import { createWriteStream } from "node:fs";
import { IS_CLOUD, paths } from "@dokploy/server/constants";
import type { Schedule } from "@dokploy/server/db/schema/schedule";
import {
	createDeploymentSchedule,
	updateDeployment,
	updateDeploymentStatus,
} from "@dokploy/server/services/deployment";
import {
	assertScheduleTarget,
	findScheduleById,
	findSchedulesByOwner,
	getScheduleDatabase,
	getScheduleDirectory,
	getScheduleScriptPath,
	isServiceSchedule,
	scheduleExists,
} from "@dokploy/server/services/schedule";
import { scheduledJobs, scheduleJob as scheduleJobNode } from "node-schedule";
import { quote } from "shell-quote";
import { getComposeContainer, getServiceContainer } from "../docker/utils";
import { quoteShellArg } from "../filesystem/safe-path";
import { execAsyncRemote } from "../process/execAsync";
import { spawnAsync } from "../process/spawnAsync";
import { redactSensitiveText } from "../security/redaction";
import { runBestEffort } from "../servers/best-effort";
import { quoteShellArgs } from "../shell";
import { buildServerScheduleCommand } from "./run-process";

export const scheduleJob = (schedule: Schedule) => {
	const { cronExpression, scheduleId, timezone } = schedule;

	// Use timezone from schedule, default to UTC if not specified
	const tz = timezone || "UTC";

	scheduleJobNode(
		scheduleId,
		{
			tz,
			rule: cronExpression,
		},
		async () => {
			try {
				// The row can vanish with its owner, and nothing else stops the job.
				if (!(await scheduleExists(scheduleId))) {
					removeScheduleJob(scheduleId);
					return;
				}
				await runCommand(scheduleId);
			} catch (error) {
				console.error(`Schedule ${scheduleId} failed to run:`, error);
			}
		},
	);
};

export const removeScheduleJob = (scheduleId: string) => {
	const currentJob = scheduledJobs[scheduleId];
	currentJob?.cancel();
};

export const removeScheduleJobsByOwner = async (owner: {
	applicationId?: string;
	composeId?: string;
	serverId?: string;
	postgresId?: string;
	mysqlId?: string;
	mariadbId?: string;
	mongoId?: string;
	redisId?: string;
	libsqlId?: string;
}) => {
	const ownedSchedules = await findSchedulesByOwner(owner);
	for (const ownedSchedule of ownedSchedules) {
		await runBestEffort(
			`cancel schedule job ${ownedSchedule.scheduleId}`,
			async () => removeScheduleJob(ownedSchedule.scheduleId),
		);
	}
	return ownedSchedules;
};

export const runCommand = async (scheduleId: string) => {
	const schedule = await findScheduleById(scheduleId);
	const {
		application,
		command,
		shellType,
		scheduleType,
		compose,
		serviceName,
		appName,
		serverId,
	} = schedule;
	// Rows stored before create/update validated the target can carry extra ids.
	assertScheduleTarget(schedule);

	const deployment = await createDeploymentSchedule({
		scheduleId,
		title: "Schedule",
		description: "Schedule",
	});

	try {
		if (isServiceSchedule(scheduleType)) {
			let containerId = "";
			let serverId = "";
			if (scheduleType === "application" && application) {
				const container = await getServiceContainer(
					application.appName,
					application.serverId,
				);
				containerId = container?.Id || "";
				serverId = application.serverId || "";
			}
			if (scheduleType === "compose" && compose) {
				const container = await getComposeContainer(compose, serviceName || "");
				containerId = container?.Id || "";
				serverId = compose.serverId || "";
			}
			const database = getScheduleDatabase(schedule);
			if (database) {
				const container = await getServiceContainer(
					database.appName,
					database.serverId,
				);
				containerId = container?.Id || "";
				serverId = database.serverId || "";
			}

			if (!containerId) {
				const target = database
					? `${scheduleType} database '${database.name}'`
					: scheduleType === "compose"
						? `service '${serviceName}' of compose '${compose?.name}'`
						: `application '${application?.appName}'`;
				const message = redactSensitiveText(
					`Container not found for ${target}, make sure the service is running`,
				);
				if (serverId) {
					await execAsyncRemote(
						serverId,
						`echo ${quote([`❌ ${message}`])} >> ${quote([deployment.logPath])}`,
					);
				} else {
					const writeStream = createWriteStream(deployment.logPath, {
						flags: "a",
					});
					writeStream.write(`❌ ${message}\n`);
					writeStream.end();
				}
				throw new Error(message);
			}

			if (serverId) {
				const dockerExecCommand = quoteShellArgs([
					"docker",
					"exec",
					containerId,
					shellType,
					"-c",
					command,
				]);
				const quotedLogPath = quoteShellArg(deployment.logPath);
				const header = redactSensitiveText(
					`Running schedule command for ${scheduleType} container ${containerId}`,
				);
				try {
					const result = await execAsyncRemote(
						serverId,
						`
					set -e
					echo ${quoteShellArg(header)} >> ${quotedLogPath};
					${dockerExecCommand} 2>&1;
					`,
					);
					const rawOutput = [result?.stdout, result?.stderr]
						.filter(Boolean)
						.join("\n");
					const redactedOutput = redactSensitiveText(rawOutput);
					const outputWithNewline = redactedOutput
						? redactedOutput.endsWith("\n")
							? redactedOutput
							: `${redactedOutput}\n`
						: "";
					const statusLines = `${outputWithNewline}✅ Command executed successfully\n`;
					await execAsyncRemote(
						serverId,
						`cat >> ${quotedLogPath}`,
						undefined,
						{ input: statusLines },
					);
				} catch (error) {
					const rawOutput =
						error && typeof error === "object"
							? [
									"stdout" in error && typeof error.stdout === "string"
										? error.stdout
										: "",
									"stderr" in error && typeof error.stderr === "string"
										? error.stderr
										: "",
								]
									.filter(Boolean)
									.join("\n")
							: "";
					const errorMessage = redactSensitiveText(
						rawOutput ||
							(error instanceof Error ? error.message : "Unknown error"),
					);
					const errorWithNewline = errorMessage
						? errorMessage.endsWith("\n")
							? errorMessage
							: `${errorMessage}\n`
						: "";
					const failureLines = `${errorWithNewline}❌ Command failed\n`;
					await execAsyncRemote(
						serverId,
						`cat >> ${quotedLogPath}`,
						undefined,
						{ input: failureLines },
					).catch((logError) => {
						console.error(
							`Failed to write schedule failure log for ${deployment.deploymentId}:`,
							logError,
						);
					});
					await updateDeploymentStatus(deployment.deploymentId, "error");
					throw error;
				}
			} else {
				const writeStream = createWriteStream(deployment.logPath, {
					flags: "a",
				});

				try {
					if (IS_CLOUD) {
						writeStream.write(
							"This feature is not available in the cloud version.",
						);
						writeStream.end();
						await updateDeploymentStatus(deployment.deploymentId, "error");
						return { ...deployment, status: "error" as const };
					}
					writeStream.write(
						`docker exec ${containerId} ${shellType} -c ${redactSensitiveText(command)}\n`,
					);
					await spawnAsync(
						"docker",
						["exec", containerId, shellType, "-c", command],
						(data) => {
							if (writeStream.writable) {
								writeStream.write(redactSensitiveText(data));
							}
						},
					);

					writeStream.write("✅ Command executed successfully\n");
					writeStream.end();
				} catch (error) {
					writeStream.write("❌ Command failed\n");
					writeStream.write(
						redactSensitiveText(
							error instanceof Error ? error.message : "Unknown error",
						),
					);
					writeStream.end();
					throw error;
				}
			}
		} else if (scheduleType === "dokploy-server") {
			const writeStream = createWriteStream(deployment.logPath, { flags: "a" });
			const pendingUpdates: Promise<unknown>[] = [];
			try {
				const { SCHEDULES_PATH } = paths();
				const fullPath = getScheduleDirectory(SCHEDULES_PATH, appName);

				await spawnAsync(
					"bash",
					["-c", "./script.sh"],
					(data) => {
						// Write synchronously so chunk order stays intact and no write
						// runs after finally ends the stream while a PID update awaits.
						if (writeStream.writable) {
							writeStream.write(data);
						}
						// we need to extract the PID and Schedule ID from the data
						const pid = data?.match(/PID: (\d+)/)?.[1];

						if (pid) {
							pendingUpdates.push(
								updateDeployment(deployment.deploymentId, {
									pid,
								}).catch((error) => {
									// Recording the PID is secondary to the schedule run itself.
									console.error(
										`Failed to record PID for schedule deployment ${deployment.deploymentId}:`,
										error,
									);
								}),
							);
						}
					},
					{
						cwd: fullPath,
					},
				);
			} finally {
				await Promise.allSettled(pendingUpdates);
				writeStream.end();
			}
		} else if (scheduleType === "server") {
			const { SCHEDULES_PATH } = paths(true);
			const scriptPath = getScheduleScriptPath(SCHEDULES_PATH, appName);
			const command = buildServerScheduleCommand(
				scriptPath,
				deployment.logPath,
			);
			await execAsyncRemote(serverId, command, async (data) => {
				// we need to extract the PID and Schedule ID from the data
				const pid = data?.match(/PID: (\d+)/)?.[1];
				if (pid) {
					await updateDeployment(deployment.deploymentId, {
						pid,
					});
				}
			});
		}
		await updateDeploymentStatus(deployment.deploymentId, "done");
		return { ...deployment, status: "done" as const };
	} catch {
		await updateDeploymentStatus(deployment.deploymentId, "error");
		return { ...deployment, status: "error" as const };
	}
};
