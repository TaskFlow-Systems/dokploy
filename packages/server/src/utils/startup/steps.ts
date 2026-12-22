import type { EncryptionCheckSummary } from "../../lib/encryption-check";
import { redactSensitiveText } from "../security/redaction";

export type StartupStepStatus = "ok" | "failed";

export interface StartupStepResult {
	name: string;
	status: StartupStepStatus;
	durationMs: number;
	error?: string;
}

export interface StartupStatus {
	steps: StartupStepResult[];
	encryption?: EncryptionCheckSummary | null;
}

// Keep the registry on globalThis so bundled and dev module copies read the same results.
const globalForStartup = globalThis as unknown as {
	__dokployStartupSteps?: StartupStepResult[];
};

const getRegistry = (): StartupStepResult[] => {
	if (!globalForStartup.__dokployStartupSteps) {
		globalForStartup.__dokployStartupSteps = [];
	}
	return globalForStartup.__dokployStartupSteps;
};

export const getStartupSteps = (): StartupStepResult[] => [...getRegistry()];

export const getFailedStartupSteps = (): StartupStepResult[] =>
	getRegistry().filter((step) => step.status === "failed");

export const getStartupStatus = (): StartupStatus => ({
	steps: getStartupSteps(),
});

export const resetStartupSteps = (): void => {
	globalForStartup.__dokployStartupSteps = [];
};

export const STARTUP_ERROR_MAX_LENGTH = 300;

const extractRawStartupErrorMessage = (error: unknown): string => {
	if (error instanceof Error) {
		// Drizzle wraps DB errors as `Failed query: <SQL>\nparams: ...` with the
		// underlying driver error on `cause`. Drop SQL and bound params so user
		// data never leaks and the actual reason stays readable.
		if (
			error.message.startsWith("Failed query:") &&
			error.cause !== undefined &&
			error.cause !== null
		) {
			const causeMessage =
				error.cause instanceof Error
					? error.cause.message
					: typeof error.cause === "object" &&
							"message" in error.cause &&
							typeof (error.cause as { message: unknown }).message === "string"
						? (error.cause as { message: string }).message
						: String(error.cause);
			if (causeMessage.trim().length > 0) {
				return causeMessage;
			}
		}
		return error.message;
	}
	return String(error);
};

// Always redact before truncating: slicing first could cut a secret in half so
// redaction patterns fail to match and leak a prefix of it.
export const formatStartupStepError = (error: unknown): string => {
	const redacted = redactSensitiveText(extractRawStartupErrorMessage(error));
	if (redacted.length <= STARTUP_ERROR_MAX_LENGTH) {
		return redacted;
	}
	return `${redacted.slice(0, STARTUP_ERROR_MAX_LENGTH - 1)}…`;
};

// Runs a startup step without an artificial Promise.race timeout; individual
// Docker/SSH calls keep their own timeouts, and failures never exit the process.
export const runStartupStep = async (
	name: string,
	fn: () => unknown | Promise<unknown>,
): Promise<StartupStepResult> => {
	const startedAt = Date.now();
	try {
		await fn();
		const durationMs = Math.max(0, Date.now() - startedAt);
		const result: StartupStepResult = {
			name,
			status: "ok",
			durationMs,
		};
		getRegistry().push(result);
		console.log(`[startup] ${name} ok (${durationMs}ms)`);
		return result;
	} catch (error) {
		const durationMs = Math.max(0, Date.now() - startedAt);
		const formatted = formatStartupStepError(error);
		const result: StartupStepResult = {
			name,
			status: "failed",
			durationMs,
			error: formatted,
		};
		getRegistry().push(result);
		console.error(`[startup] ${name} FAILED: ${formatted}`);
		return result;
	}
};
