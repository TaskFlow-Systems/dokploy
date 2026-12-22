import { TRPCError } from "@trpc/server";

/** Limit for one SSH or Docker call a user waits for. */
export const SERVER_ACTION_TIMEOUT_MS = 20_000;

/**
 * A step that must succeed on the server before the database changes has
 * failed. PRECONDITION_FAILED tells the UI that nothing was changed, so the
 * action can be repeated or, for a lost server, limited to the panel.
 */
export const toServerActionError = (error: unknown, action: string) => {
	if (error instanceof TRPCError && error.code === "PRECONDITION_FAILED") {
		return error;
	}
	const reason = error instanceof Error ? error.message : String(error);
	return new TRPCError({
		code: "PRECONDITION_FAILED",
		message: `${action} failed on the server, nothing was changed in the panel: ${reason}`,
		cause: error,
	});
};
