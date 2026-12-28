import { assertDecrypted } from "@dokploy/server/lib/encryption";
import { guardedFetch } from "@dokploy/server/services/logs-and-metrics/provider-fetch";
import {
	assertCloudHostResolvesPublic,
	fetchWithPublicEgress,
	type HostnameLookup,
	isBlockedCloudHost,
	normalizeHostname,
} from "@dokploy/server/utils/url/network";
import type { LanguageModel } from "ai";

type NormalizeAIProviderUrlOptions = {
	allowPrivateNetwork?: boolean;
};

type AssertAIProviderUrlOptions = NormalizeAIProviderUrlOptions & {
	lookup?: HostnameLookup;
};

const hostnameMatches = (hostname: string, expectedHostname: string) =>
	hostname === expectedHostname || hostname.endsWith(`.${expectedHostname}`);

const parseProviderUrl = (apiUrl: string) => {
	try {
		return new URL(apiUrl);
	} catch {
		return null;
	}
};

export function normalizeAIProviderApiUrl(
	apiUrl: string,
	options: NormalizeAIProviderUrlOptions = {},
) {
	const allowPrivateNetwork =
		options.allowPrivateNetwork ?? process.env.IS_CLOUD !== "true";
	const url = parseProviderUrl(apiUrl);
	if (!url) {
		throw new Error("AI provider URL must be a valid URL");
	}

	if (url.protocol !== "https:" && url.protocol !== "http:") {
		throw new Error("AI provider URL must use http or https");
	}

	if (!allowPrivateNetwork && url.protocol !== "https:") {
		throw new Error("AI provider URL must use https in cloud deployments");
	}

	if (url.username || url.password) {
		throw new Error("AI provider URL must not include credentials");
	}

	if (url.search || url.hash) {
		throw new Error("AI provider URL must not include query or fragment data");
	}

	if (!allowPrivateNetwork && isBlockedCloudHost(url.hostname)) {
		throw new Error("AI provider URL host is not allowed in cloud deployments");
	}

	const pathname = url.pathname === "/" ? "" : url.pathname.replace(/\/+$/, "");
	return `${url.protocol}//${url.host}${pathname}`;
}

export async function assertAIProviderApiUrlAllowed(
	apiUrl: string,
	options: AssertAIProviderUrlOptions = {},
) {
	const allowPrivateNetwork =
		options.allowPrivateNetwork ?? process.env.IS_CLOUD !== "true";
	const normalizedApiUrl = normalizeAIProviderApiUrl(apiUrl, {
		allowPrivateNetwork,
	});

	if (!allowPrivateNetwork) {
		await assertCloudHostResolvesPublic(new URL(normalizedApiUrl).hostname, {
			fieldName: "AI provider URL host",
			lookup: options.lookup,
		});
	}

	return normalizedApiUrl;
}

export function getProviderName(apiUrl: string) {
	const url = parseProviderUrl(apiUrl);
	const hostname = normalizeHostname(url?.hostname ?? apiUrl);
	if (hostnameMatches(hostname, "api.openai.com")) return "openai";
	if (hostnameMatches(hostname, "azure.com")) return "azure";
	if (hostnameMatches(hostname, "api.anthropic.com")) return "anthropic";
	if (hostnameMatches(hostname, "api.cohere.ai")) return "cohere";
	if (hostnameMatches(hostname, "api.perplexity.ai")) return "perplexity";
	if (hostnameMatches(hostname, "api.mistral.ai")) return "mistral";
	if (
		url?.port === "11434" ||
		hostname === "ollama" ||
		hostname.endsWith(".ollama")
	) {
		return "ollama";
	}
	if (hostnameMatches(hostname, "api.deepinfra.com")) return "deepinfra";
	if (hostnameMatches(hostname, "generativelanguage.googleapis.com")) {
		return "gemini";
	}
	if (hostnameMatches(hostname, "openrouter.ai")) return "openrouter";
	if (hostnameMatches(hostname, "api.z.ai")) return "zai";
	if (hostnameMatches(hostname, "api.minimax.io")) return "minimax";
	return "custom";
}

// A cloud panel calls only the public addresses fetchWithPublicEgress checked,
// pinned for the request. A self-hosted one may use a provider on its own
// network, and guardedFetch still keeps it off cloud metadata endpoints and
// redirects. Neither sets a timeout: a long generation keeps the SDK's signal.
const aiProviderFetch = async (
	input: RequestInfo | URL,
	init?: RequestInit,
): Promise<Response> => {
	if (process.env.IS_CLOUD === "true") {
		return fetchWithPublicEgress(input, init, {
			fieldName: "AI provider URL",
		});
	}
	if (input instanceof Request) {
		// The undici package's fetch takes no Request of the runtime's fetch.
		return aiProviderFetch(input.url, {
			method: input.method,
			headers: Array.from(input.headers),
			body:
				input.method === "GET" || input.method === "HEAD"
					? undefined
					: await input.arrayBuffer(),
			signal: input.signal,
			...init,
		});
	}
	const response = await guardedFetch(input.toString(), {
		...init,
	} as Parameters<typeof guardedFetch>[1]);
	// The SDKs read status, headers and body, which undici's Response has too.
	return response as unknown as Response;
};

export async function selectAIProvider(config: {
	apiUrl: string;
	apiKey: string;
}): Promise<(modelId: string) => LanguageModel> {
	const apiUrl = normalizeAIProviderApiUrl(config.apiUrl);
	const apiKey = assertDecrypted(config.apiKey, "AI API key");
	const providerName = getProviderName(apiUrl);

	switch (providerName) {
		case "openai":
			return (await import("@ai-sdk/openai")).createOpenAI({
				apiKey,
				baseURL: apiUrl,
				fetch: aiProviderFetch,
			});
		case "azure":
			// Azure OpenAI-compatible endpoints already include /v1 in the path.
			// Using createAzure with such URLs causes a doubled /v1//v1/ suffix.
			if (apiUrl.includes("/v1")) {
				return (
					await import("@ai-sdk/openai-compatible")
				).createOpenAICompatible({
					name: "azure",
					baseURL: apiUrl,
					fetch: aiProviderFetch,
					headers: {
						"api-key": apiKey,
						Authorization: `Bearer ${apiKey}`,
					},
				});
			}
			return (await import("@ai-sdk/azure")).createAzure({
				apiKey,
				baseURL: apiUrl,
				fetch: aiProviderFetch,
			});
		case "anthropic":
			return (await import("@ai-sdk/anthropic")).createAnthropic({
				apiKey,
				baseURL: apiUrl,
				fetch: aiProviderFetch,
			});
		case "cohere":
			return (await import("@ai-sdk/cohere")).createCohere({
				baseURL: apiUrl,
				apiKey,
				fetch: aiProviderFetch,
			});
		case "perplexity":
			return (await import("@ai-sdk/openai-compatible")).createOpenAICompatible(
				{
					name: "perplexity",
					baseURL: apiUrl,
					fetch: aiProviderFetch,
					headers: {
						Authorization: `Bearer ${apiKey}`,
						"X-Pplx-Integration": "dokploy",
					},
				},
			);
		case "mistral":
			return (await import("@ai-sdk/mistral")).createMistral({
				baseURL: apiUrl,
				apiKey,
				fetch: aiProviderFetch,
			});
		case "ollama":
			return (await import("ai-sdk-ollama")).createOllama({
				baseURL: apiUrl,
				fetch: aiProviderFetch,
				headers: apiKey ? { Authorization: `Bearer ${apiKey}` } : undefined,
			});
		case "deepinfra":
			return (await import("@ai-sdk/deepinfra")).createDeepInfra({
				baseURL: apiUrl,
				apiKey,
				fetch: aiProviderFetch,
			});
		case "gemini":
			return (await import("@ai-sdk/openai-compatible")).createOpenAICompatible(
				{
					name: "gemini",
					baseURL: apiUrl,
					fetch: aiProviderFetch,
					headers: {
						Authorization: `Bearer ${apiKey}`,
					},
				},
			);
		case "openrouter":
			return (await import("@ai-sdk/openai-compatible")).createOpenAICompatible(
				{
					name: "openrouter",
					baseURL: apiUrl,
					fetch: aiProviderFetch,
					headers: {
						Authorization: `Bearer ${apiKey}`,
					},
				},
			);
		case "zai":
			return (await import("@ai-sdk/openai-compatible")).createOpenAICompatible(
				{
					name: "zai",
					baseURL: apiUrl,
					fetch: aiProviderFetch,
					headers: {
						Authorization: `Bearer ${apiKey}`,
					},
				},
			);
		case "minimax":
			return (await import("@ai-sdk/openai-compatible")).createOpenAICompatible(
				{
					name: "minimax",
					baseURL: apiUrl,
					fetch: aiProviderFetch,
					headers: {
						Authorization: `Bearer ${apiKey}`,
					},
				},
			);
		case "custom":
			return (await import("@ai-sdk/openai-compatible")).createOpenAICompatible(
				{
					name: "custom",
					baseURL: apiUrl,
					fetch: aiProviderFetch,
					headers: {
						Authorization: `Bearer ${apiKey}`,
					},
				},
			);
		default:
			throw new Error(`Unsupported AI provider: ${providerName}`);
	}
}

export const getProviderHeaders = (
	apiUrl: string,
	apiKey: string,
): Record<string, string> => {
	const resolvedApiKey = assertDecrypted(apiKey, "AI API key");
	switch (getProviderName(apiUrl)) {
		case "anthropic":
			return {
				"x-api-key": resolvedApiKey,
				"anthropic-version": "2023-06-01",
			};
		case "mistral":
			return {
				Authorization: `Bearer ${resolvedApiKey}`,
			};
		default:
			return {
				Authorization: `Bearer ${resolvedApiKey}`,
			};
	}
};
export interface Model {
	id: string;
	object: string;
	created: number;
	owned_by: string;
}
