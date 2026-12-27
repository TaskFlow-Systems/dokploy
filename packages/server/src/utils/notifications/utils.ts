import type {
	custom,
	discord,
	email,
	gotify,
	lark,
	mattermost,
	ntfy,
	pushover,
	resend,
	slack,
	teams,
	telegram,
} from "@dokploy/server/db/schema";
import { assertDecrypted } from "@dokploy/server/lib/encryption";
import { providerEgressFetch } from "@dokploy/server/services/logs-and-metrics/provider-fetch";
import { Agent, fetch as undiciFetch } from "@dokploy/server/utils/undici";
import {
	assertNotificationBaseUrlAllowed,
	assertNotificationHttpUrlAllowed,
	resolveNotificationSmtpTarget,
} from "./security";

export const sendEmailNotification = async (
	connection: typeof email.$inferInsert,
	subject: string,
	htmlContent: string,
	attachments?: { filename: string; content: Buffer }[],
) => {
	assertDecrypted(connection.password, "Email password");
	try {
		const {
			smtpServer,
			smtpPort,
			username,
			password,
			fromAddress,
			toAddresses,
		} = connection;
		const smtpTarget = await resolveNotificationSmtpTarget(smtpServer);
		const { default: nodemailer } = await import("nodemailer");
		const transporter = nodemailer.createTransport({
			host: smtpTarget.host,
			port: smtpPort,
			auth: { user: username, pass: password },
			tls: {
				servername: smtpTarget.servername,
			},
		});

		await transporter.sendMail({
			from: fromAddress,
			to: toAddresses.join(", "),
			subject,
			html: htmlContent,
			textEncoding: "base64",
			attachments,
		});
	} catch (err) {
		console.log(err);
		throw new Error(
			`Failed to send email notification ${err instanceof Error ? err.message : "Unknown error"}`,
		);
	}
};

export const sendResendNotification = async (
	connection: typeof resend.$inferInsert,
	subject: string,
	htmlContent: string,
) => {
	assertDecrypted(connection.apiKey, "Resend API key");
	try {
		const { Resend } = await import("resend");
		const client = new Resend(connection.apiKey);

		const result = await client.emails.send({
			from: connection.fromAddress,
			to: connection.toAddresses,
			subject,
			html: htmlContent,
		});

		if (result.error) {
			throw new Error(result.error.message);
		}
	} catch (err) {
		console.log(err);
		throw new Error(
			`Failed to send Resend notification ${err instanceof Error ? err.message : "Unknown error"}`,
		);
	}
};

export const sendDiscordNotification = async (
	connection: typeof discord.$inferInsert,
	embed: any,
) => {
	assertDecrypted(connection.webhookUrl, "Discord webhook URL");
	try {
		const webhookUrl = await assertNotificationHttpUrlAllowed(
			connection.webhookUrl,
			{
				fieldName: "Discord webhook URL",
			},
		);
		const response = await providerEgressFetch(
			webhookUrl,
			{
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ embeds: [embed] }),
			},
			{ fieldName: "Discord webhook URL" },
		);
		if (!response.ok) {
			throw new Error(
				`Failed to send discord notification ${response.statusText}`,
			);
		}
	} catch (err) {
		console.log("error", err);
		throw new Error(
			`Failed to send discord notification ${err instanceof Error ? err.message : "Unknown error"}`,
		);
	}
};

export const escapeHtml = (s: string) =>
	s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

export const formatTelegramErrorMessage = (errorMessage: string) => {
	const escaped = escapeHtml(errorMessage);
	const limit = 3000;
	if (escaped.length <= limit) return escaped;
	let end = limit;
	const ampIdx = escaped.lastIndexOf("&", end);
	if (ampIdx !== -1 && escaped.indexOf(";", ampIdx) >= end) {
		end = ampIdx;
	}
	if (
		end > 0 &&
		end < escaped.length &&
		isHighSurrogate(escaped.charCodeAt(end - 1))
	) {
		end--;
	}
	return `${escaped.substring(0, end)}…`;
};

const isHighSurrogate = (code: number) => code >= 0xd800 && code <= 0xdbff;

// From some networks a new connection to api.telegram.org fails at random, 6 to 9
// of 20 in one measurement, while one that gets through answers in about 40 ms. A
// short connect timeout and several attempts deliver what one try with the default
// 10 s timeout lost. A failed connect says nothing about the next one, so the
// wait between such attempts is short; the wait after a 5xx grows. Everything,
// waits included, has to fit the budget, so a Telegram that is down for good
// ends a send in about 22 s instead of holding a Test button or a task for
// minutes.
export const TELEGRAM_SEND_ATTEMPTS = 6;
export const TELEGRAM_SEND_BUDGET_MS = 30_000;
const TELEGRAM_CONNECT_TIMEOUT_MS = 3_000;
const TELEGRAM_RESPONSE_TIMEOUT_MS = 15_000;
const TELEGRAM_CONNECT_RETRY_DELAYS_MS = [250, 500, 1_000, 1_000, 1_000];
const TELEGRAM_SERVER_RETRY_DELAYS_MS = [500, 1_000, 2_000, 4_000, 8_000];
// A random share of the wait, so many sends that failed together do not return together.
const TELEGRAM_RETRY_JITTER = 0.25;
// Only failures before the request left: a retry then cannot post the message twice.
const TELEGRAM_CONNECT_ERROR_CODES = new Set([
	"UND_ERR_CONNECT_TIMEOUT",
	"ECONNREFUSED",
	"EHOSTUNREACH",
	"ENETUNREACH",
	"EAI_AGAIN",
	"ENOTFOUND",
]);
// Any other 4xx (400, 401, 403, 404) is permanent: the token, chat or text is wrong.
const TELEGRAM_RETRY_STATUSES = new Set([429, 500, 502, 503, 504]);

const connectErrorCode = (error: unknown) => {
	const cause = (error as { cause?: { code?: unknown } })?.cause;
	const code = typeof cause?.code === "string" ? cause.code : undefined;
	return code && TELEGRAM_CONNECT_ERROR_CODES.has(code) ? code : undefined;
};

const telegramRetryAfterMs = (body: string) => {
	try {
		const seconds = JSON.parse(body)?.parameters?.retry_after;
		return typeof seconds === "number" && seconds >= 0
			? seconds * 1000
			: undefined;
	} catch {
		return undefined;
	}
};

const withJitter = (ms: number) =>
	Math.round(ms * (1 + (Math.random() * 2 - 1) * TELEGRAM_RETRY_JITTER));

// Not for callers: lets a test point the sender at a local server.
export interface TelegramTransport {
	baseUrl?: string;
	connect?: Record<string, unknown>;
	budgetMs?: number;
}

export const sendTelegramNotification = async (
	connection: typeof telegram.$inferInsert,
	messageText: string,
	inlineButton?: {
		text: string;
		url: string;
	}[][],
	transport: TelegramTransport = {},
) => {
	const botToken = assertDecrypted(connection.botToken, "Telegram bot token");
	const url = `${transport.baseUrl ?? "https://api.telegram.org"}/bot${botToken}/sendMessage`;
	const body = JSON.stringify({
		chat_id: connection.chatId,
		message_thread_id: connection.messageThreadId,
		text: messageText,
		parse_mode: "HTML",
		disable_web_page_preview: true,
		reply_markup: {
			inline_keyboard: inlineButton,
		},
	});
	const dispatcher = new Agent({
		connect: { timeout: TELEGRAM_CONNECT_TIMEOUT_MS, ...transport.connect },
		headersTimeout: TELEGRAM_RESPONSE_TIMEOUT_MS,
		bodyTimeout: TELEGRAM_RESPONSE_TIMEOUT_MS,
	});
	const budgetMs = transport.budgetMs ?? TELEGRAM_SEND_BUDGET_MS;
	const startedAt = Date.now();
	const remainingMs = () => budgetMs - (Date.now() - startedAt);
	let lastError = "Unknown error";
	let attempts = 0;
	try {
		for (let attempt = 1; attempt <= TELEGRAM_SEND_ATTEMPTS; attempt++) {
			attempts = attempt;
			let waitMs = withJitter(
				TELEGRAM_CONNECT_RETRY_DELAYS_MS[attempt - 1] ?? 0,
			);
			try {
				const response = await undiciFetch(url, {
					method: "POST",
					headers: { "Content-Type": "application/json" },
					body,
					dispatcher,
					signal: AbortSignal.timeout(Math.max(remainingMs(), 1)),
				});
				if (response.ok) {
					return;
				}
				const responseBody = await response.text();
				lastError = `${response.status} ${responseBody}`;
				if (!TELEGRAM_RETRY_STATUSES.has(response.status)) {
					break;
				}
				const retryAfterMs = telegramRetryAfterMs(responseBody);
				if (retryAfterMs !== undefined) {
					if (retryAfterMs > remainingMs()) {
						lastError += ` (Telegram asks to wait ${Math.ceil(retryAfterMs / 1000)} s, more than the ${Math.round(budgetMs / 1000)} s allowed)`;
						break;
					}
					waitMs = retryAfterMs;
				} else {
					waitMs = withJitter(
						TELEGRAM_SERVER_RETRY_DELAYS_MS[attempt - 1] ?? 0,
					);
				}
			} catch (error) {
				const code = connectErrorCode(error);
				lastError = `${error instanceof Error ? error.message : "Unknown error"}${code ? ` (${code})` : ""}`;
				if (!code) {
					break;
				}
			}
			if (attempt < TELEGRAM_SEND_ATTEMPTS) {
				if (waitMs >= remainingMs()) {
					break;
				}
				await new Promise((resolve) => setTimeout(resolve, waitMs));
			}
		}
	} finally {
		await dispatcher.close().catch(() => undefined);
	}
	const seconds = Math.round((Date.now() - startedAt) / 1000);
	const message = `Failed to send telegram notification: ${lastError} (${attempts} ${attempts === 1 ? "attempt" : "attempts"}, ${seconds} s)`;
	console.log(message);
	throw new Error(message);
};

export const sendSlackNotification = async (
	connection: typeof slack.$inferInsert,
	message: any,
) => {
	assertDecrypted(connection.webhookUrl, "Slack webhook URL");
	try {
		const webhookUrl = await assertNotificationHttpUrlAllowed(
			connection.webhookUrl,
			{
				fieldName: "Slack webhook URL",
			},
		);
		const response = await providerEgressFetch(
			webhookUrl,
			{
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify(message),
			},
			{ fieldName: "Slack webhook URL" },
		);
		if (!response.ok) {
			throw new Error(
				`Failed to send slack notification ${response.statusText}`,
			);
		}
	} catch (err) {
		console.log("error", err);
		throw new Error(
			`Failed to send slack notification ${err instanceof Error ? err.message : "Unknown error"}`,
		);
	}
};

export const sendGotifyNotification = async (
	connection: typeof gotify.$inferInsert,
	title: string,
	message: string,
) => {
	assertDecrypted(connection.appToken, "Gotify app token");
	const serverUrl = await assertNotificationBaseUrlAllowed(
		connection.serverUrl,
		{
			fieldName: "Gotify server URL",
		},
	);
	const response = await providerEgressFetch(
		new URL("message", `${serverUrl}/`),
		{
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				"X-Gotify-Key": connection.appToken,
			},
			body: JSON.stringify({
				title: title,
				message: message,
				priority: connection.priority,
				extras: {
					"client::display": {
						contentType: "text/plain",
					},
				},
			}),
		},
		{ fieldName: "Gotify server URL" },
	);

	if (!response.ok) {
		throw new Error(
			`Failed to send Gotify notification: ${response.statusText}`,
		);
	}
};

export const sendNtfyNotification = async (
	connection: typeof ntfy.$inferInsert,
	title: string,
	tags: string,
	actions: string,
	message: string,
) => {
	assertDecrypted(connection.accessToken, "ntfy access token");
	const serverUrl = await assertNotificationBaseUrlAllowed(
		connection.serverUrl,
		{
			fieldName: "ntfy server URL",
		},
	);
	const headers: Record<string, string> = {
		"X-Priority": connection.priority?.toString() || "3",
		"X-Title": title,
		"X-Tags": tags,
		"X-Actions": actions,
	};
	if (connection.accessToken) {
		headers.Authorization = `Bearer ${connection.accessToken}`;
	}
	const response = await providerEgressFetch(
		`${serverUrl}/${encodeURIComponent(connection.topic)}`,
		{
			method: "POST",
			headers,
			body: message,
		},
		{ fieldName: "ntfy server URL" },
	);

	if (!response.ok) {
		throw new Error(`Failed to send ntfy notification: ${response.statusText}`);
	}
};

export const sendMattermostNotification = async (
	connection: typeof mattermost.$inferInsert,
	message: any,
) => {
	assertDecrypted(connection.webhookUrl, "Mattermost webhook URL");
	const payload = {
		...message,
		// Only include username if it's provided and not empty
		...(message.username?.trim() && { username: message.username }),
		// Only include channel if it's provided and not empty
		...(message.channel?.trim() && {
			channel: `#${message.channel.replace("#", "")}`,
		}),
	};

	const webhookUrl = await assertNotificationHttpUrlAllowed(
		connection.webhookUrl,
		{
			fieldName: "Mattermost webhook URL",
		},
	);
	const response = await providerEgressFetch(
		webhookUrl,
		{
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify(payload),
		},
		{ fieldName: "Mattermost webhook URL" },
	);

	if (!response.ok) {
		throw new Error(
			`Failed to send Mattermost notification: ${response.statusText}`,
		);
	}
};

export const sendCustomNotification = async (
	connection: typeof custom.$inferInsert,
	payload: Record<string, any>,
) => {
	assertDecrypted(connection.endpoint, "Custom notification endpoint");
	try {
		// Merge default headers with custom headers (now already an object from jsonb)
		const headers: Record<string, string> = {
			"Content-Type": "application/json",
			...(connection.headers || {}),
		};

		// Default body with payload
		const body = JSON.stringify(payload);

		const endpoint = await assertNotificationHttpUrlAllowed(
			connection.endpoint,
			{
				allowPrivateNetwork: false,
				fieldName: "Custom notification endpoint",
			},
		);
		const response = await providerEgressFetch(
			endpoint,
			{
				method: "POST",
				headers,
				body,
			},
			{
				allowPrivateNetwork: false,
				fieldName: "Custom notification endpoint",
			},
		);

		if (!response.ok) {
			throw new Error(
				`Failed to send custom notification: ${response.statusText}`,
			);
		}

		return response;
	} catch (error) {
		console.error("Error sending custom notification:", error);
		throw error;
	}
};

export const sendLarkNotification = async (
	connection: typeof lark.$inferInsert,
	message: any,
) => {
	assertDecrypted(connection.webhookUrl, "Lark webhook URL");
	try {
		const webhookUrl = await assertNotificationHttpUrlAllowed(
			connection.webhookUrl,
			{
				fieldName: "Lark webhook URL",
			},
		);
		await providerEgressFetch(
			webhookUrl,
			{
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify(message),
			},
			{ fieldName: "Lark webhook URL" },
		);
	} catch (err) {
		console.log(err);
	}
};

export interface TeamsAdaptiveCardMessage {
	title: string;
	themeColor?: string;
	facts?: { name: string; value: string }[];
	potentialAction?: { type: "Action.OpenUrl"; title: string; url: string };
}

export const sendTeamsNotification = async (
	connection: typeof teams.$inferInsert,
	message: TeamsAdaptiveCardMessage,
) => {
	assertDecrypted(connection.webhookUrl, "Teams webhook URL");
	try {
		const bodyElements: Record<string, unknown>[] = [
			{
				type: "TextBlock",
				text: message.title,
				size: "Medium",
				weight: "Bolder",
				wrap: true,
			},
		];

		if (message.facts && message.facts.length > 0) {
			bodyElements.push({
				type: "FactSet",
				facts: message.facts.map((f) => ({
					title: f.name,
					value: f.value,
				})),
			});
		}

		const cardContent: Record<string, unknown> = {
			type: "AdaptiveCard",
			$schema: "http://adaptivecards.io/schemas/adaptive-card.json",
			version: "1.4",
			body: bodyElements,
		};

		if (message.potentialAction) {
			cardContent.actions = [
				{
					type: "Action.OpenUrl",
					title: message.potentialAction.title,
					url: message.potentialAction.url,
				},
			];
		}

		const payload = {
			type: "message",
			attachments: [
				{
					contentType: "application/vnd.microsoft.card.adaptive",
					content: cardContent,
				},
			],
		};

		const webhookUrl = await assertNotificationHttpUrlAllowed(
			connection.webhookUrl,
			{
				fieldName: "Teams webhook URL",
			},
		);
		const response = await providerEgressFetch(
			webhookUrl,
			{
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify(payload),
			},
			{ fieldName: "Teams webhook URL" },
		);

		if (!response.ok) {
			throw new Error(
				`Failed to send Teams notification: ${response.statusText}`,
			);
		}
	} catch (err) {
		console.log(err);
		throw new Error(
			`Failed to send Teams notification ${err instanceof Error ? err.message : "Unknown error"}`,
		);
	}
};

export const sendPushoverNotification = async (
	connection: typeof pushover.$inferInsert,
	title: string,
	message: string,
) => {
	const apiToken = assertDecrypted(connection.apiToken, "Pushover API token");
	const userKey = assertDecrypted(connection.userKey, "Pushover user key");
	const formData = new URLSearchParams();
	formData.append("token", apiToken);
	formData.append("user", userKey);
	formData.append("title", title);
	formData.append("message", message);
	formData.append("priority", connection.priority?.toString() || "0");

	// For emergency priority (2), retry and expire are required
	if (connection.priority === 2) {
		formData.append("retry", connection.retry?.toString() || "30");
		formData.append("expire", connection.expire?.toString() || "3600");
	}

	const response = await fetch("https://api.pushover.net/1/messages.json", {
		method: "POST",
		body: formData,
	});

	if (!response.ok) {
		throw new Error(
			`Failed to send Pushover notification: ${response.statusText}`,
		);
	}
};
