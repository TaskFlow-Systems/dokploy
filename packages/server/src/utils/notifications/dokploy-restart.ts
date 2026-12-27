import { db } from "@dokploy/server/db";
import { notifications } from "@dokploy/server/db/schema";
import { format } from "date-fns";
import { eq } from "drizzle-orm";
import type { StartupStepResult } from "../startup/steps";
import {
	escapeHtml,
	sendCustomNotification,
	sendDiscordNotification,
	sendEmailNotification,
	sendGotifyNotification,
	sendLarkNotification,
	sendMattermostNotification,
	sendNtfyNotification,
	sendPushoverNotification,
	sendResendNotification,
	sendSlackNotification,
	sendTeamsNotification,
	sendTelegramNotification,
} from "./utils";

const truncateWithEllipsis = (text: string, maxLength: number): string =>
	text.length <= maxLength ? text : `${text.slice(0, maxLength - 1)}…`;

export const sendDokployRestartNotifications = async (
	failedSteps: StartupStepResult[] = [],
) => {
	try {
		const failed = failedSteps.filter((step) => step.status === "failed");
		const hasFailures = failed.length > 0;
		const failedStepNames = failed.map((step) => step.name);
		const failedNamesText = failedStepNames.join(", ");
		const shortFailureTitle = hasFailures
			? `⚠️ Dokploy restarted, ${failed.length} start steps failed`
			: null;
		const failureSummary = hasFailures
			? `${shortFailureTitle}: ${failedNamesText}`
			: null;
		const plainFailureSummary = hasFailures
			? `Dokploy restarted, ${failed.length} start steps failed: ${failedNamesText}`
			: null;

		const date = new Date();
		const unixDate = ~~(Number(date) / 1000);
		const notificationList = await db.query.notifications.findMany({
			where: eq(notifications.dokployRestart, true),
			with: {
				email: true,
				discord: true,
				telegram: true,
				slack: true,
				resend: true,
				gotify: true,
				ntfy: true,
				mattermost: true,
				custom: true,
				lark: true,
				pushover: true,
				teams: true,
			},
		});

		await Promise.all(
			notificationList.map(async (notification) => {
				const {
					email,
					resend,
					discord,
					telegram,
					slack,
					gotify,
					ntfy,
					mattermost,
					custom,
					lark,
					pushover,
					teams,
				} = notification;

				try {
					if (email || resend) {
						const { render } = await import("@react-email/components");
						const { default: DokployRestartEmail } = await import(
							"@dokploy/server/emails/emails/dokploy-restart"
						);
						const template = await render(
							DokployRestartEmail({
								date: date.toLocaleString(),
								...(hasFailures && { failedSteps: failedStepNames }),
							}),
						).catch();
						const subject = failureSummary ?? "Dokploy Server Restarted";

						if (email) {
							await sendEmailNotification(email, subject, template);
						}

						if (resend) {
							await sendResendNotification(resend, subject, template);
						}
					}

					if (discord) {
						const decorate = (decoration: string, text: string) =>
							`${discord.decoration ? decoration : ""} ${text}`.trim();

						await sendDiscordNotification(discord, {
							// Discord rejects embed.title > 256 chars, so keep step names in the field below.
							title: shortFailureTitle
								? decorate(">", shortFailureTitle)
								: decorate(">", "`✅` Dokploy Server Restarted"),
							color: hasFailures ? 0xfee75c : 0x57f287,
							fields: [
								{
									name: decorate("`📅`", "Date"),
									value: `<t:${unixDate}:D>`,
									inline: true,
								},
								{
									name: decorate("`⌚`", "Time"),
									value: `<t:${unixDate}:t>`,
									inline: true,
								},
								{
									name: decorate("`❓`", "Type"),
									value: hasFailures ? "Warning" : "Successful",
									inline: true,
								},
								...(hasFailures
									? [
											{
												name: decorate("`⚠️`", "Failed Steps"),
												value: truncateWithEllipsis(failedNamesText, 1024),
												inline: false,
											},
										]
									: []),
							],
							timestamp: date.toISOString(),
							footer: {
								text: "Dokploy Restart Notification",
							},
						});
					}

					if (gotify) {
						const decorate = (decoration: string, text: string) =>
							`${gotify.decoration ? decoration : ""} ${text}\n`;
						await sendGotifyNotification(
							gotify,
							failureSummary
								? gotify.decoration
									? `${failureSummary}\n`
									: `${plainFailureSummary}\n`
								: decorate("✅", "Dokploy Server Restarted"),
							`${decorate("🕒", `Date: ${date.toLocaleString()}`)}${failureSummary ? `${failureSummary}\n` : ""}`,
						);
					}

					if (ntfy) {
						// ntfy sends X-Title as an HTTP header (ISO-8859-1 only), so keep emoji in the UTF-8 body.
						await sendNtfyNotification(
							ntfy,
							plainFailureSummary ?? "Dokploy Server Restarted",
							hasFailures ? "warning" : "white_check_mark",
							"",
							failureSummary
								? `${failureSummary}\n🕒Date: ${date.toLocaleString()}`
								: `🕒Date: ${date.toLocaleString()}`,
						);
					}

					if (telegram) {
						const headline = failureSummary
							? escapeHtml(failureSummary)
							: "✅ Dokploy Server Restarted";
						await sendTelegramNotification(
							telegram,
							`<b>${headline}</b>\n\n<b>Date:</b> ${format(
								date,
								"PP",
							)}\n<b>Time:</b> ${format(date, "pp")}`,
						);
					}

					if (slack) {
						const { channel } = slack;
						await sendSlackNotification(slack, {
							channel: channel,
							attachments: [
								{
									color: hasFailures ? "#FFA500" : "#00FF00",
									pretext: failureSummary
										? `*${failureSummary}*`
										: ":white_check_mark: *Dokploy Server Restarted*",
									fields: [
										{
											title: "Time",
											value: date.toLocaleString(),
											short: true,
										},
										...(hasFailures
											? [
													{
														title: "Failed Steps",
														value: failedNamesText,
														short: false,
													},
												]
											: []),
									],
								},
							],
						});
					}

					if (mattermost) {
						const headline = failureSummary ?? "✅ Dokploy Server Restarted";
						await sendMattermostNotification(mattermost, {
							text: `**${headline}**\n\n**Date:** ${format(date, "PP")}\n**Time:** ${format(date, "pp")}`,
							channel: mattermost.channel,
							username: mattermost.username || "Dokploy",
						});
					}

					if (custom) {
						try {
							await sendCustomNotification(custom, {
								title: failureSummary ?? "Dokploy Server Restarted",
								message:
									failureSummary ??
									"Dokploy server has been restarted successfully",
								timestamp: date.toISOString(),
								date: date.toLocaleString(),
								status: hasFailures ? "warning" : "success",
								type: "dokploy-restart",
								...(hasFailures && { failedSteps: failedStepNames }),
							});
						} catch (error) {
							console.log(error);
						}
					}

					if (lark) {
						await sendLarkNotification(lark, {
							msg_type: "interactive",
							card: {
								schema: "2.0",
								config: {
									update_multi: true,
									style: {
										text_size: {
											normal_v2: {
												default: "normal",
												pc: "normal",
												mobile: "heading",
											},
										},
									},
								},
								header: {
									title: {
										tag: "plain_text",
										content: failureSummary ?? "✅ Dokploy Server Restarted",
									},
									subtitle: {
										tag: "plain_text",
										content: "",
									},
									template: hasFailures ? "orange" : "green",
									padding: "12px 12px 12px 12px",
								},
								body: {
									direction: "vertical",
									padding: "12px 12px 12px 12px",
									elements: [
										{
											tag: "column_set",
											columns: [
												{
													tag: "column",
													width: "weighted",
													elements: [
														{
															tag: "markdown",
															content: hasFailures
																? `**Status:**\nWarning\n**Failed Steps:**\n${failedNamesText}`
																: "**Status:**\nSuccessful",
															text_align: "left",
															text_size: "normal_v2",
														},
													],
													vertical_align: "top",
													weight: 1,
												},
												{
													tag: "column",
													width: "weighted",
													elements: [
														{
															tag: "markdown",
															content: `**Restart Time:**\n${format(
																date,
																"PP pp",
															)}`,
															text_align: "left",
															text_size: "normal_v2",
														},
													],
													vertical_align: "top",
													weight: 1,
												},
											],
										},
									],
								},
							},
						});
					}

					if (pushover) {
						// Pushover rejects title > 250 chars and message > 1024 chars.
						await sendPushoverNotification(
							pushover,
							shortFailureTitle ?? "Dokploy Server Restarted",
							failureSummary
								? truncateWithEllipsis(
										`${failureSummary}\nDate: ${date.toLocaleString()}`,
										1024,
									)
								: `Date: ${date.toLocaleString()}`,
						);
					}

					if (teams) {
						await sendTeamsNotification(teams, {
							title: failureSummary ?? "✅ Dokploy Server Restarted",
							facts: [
								{
									name: "Status",
									value: hasFailures ? "Warning" : "Successful",
								},
								...(hasFailures
									? [{ name: "Failed Steps", value: failedNamesText }]
									: []),
								{ name: "Restart Time", value: format(date, "PP pp") },
							],
						});
					}
				} catch (error) {
					console.log(error);
				}
			}),
		);
	} catch (error) {
		console.error("[Dokploy] Restart notifications failed:", error);
	}
};
