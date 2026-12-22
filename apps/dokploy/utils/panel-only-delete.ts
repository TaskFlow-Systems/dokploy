export const PANEL_ONLY_DELETE_WARNING =
	"The panel will forget this service and its settings, while it may keep running on the server along with its data.";

export const getPanelOnlyDeleteWarning = (count = 1) =>
	count > 1
		? "The panel will forget these services and their settings, while they may keep running on the server along with their data."
		: PANEL_ONLY_DELETE_WARNING;

export const isServerPreconditionError = (error: unknown): boolean => {
	if (!error || typeof error !== "object") {
		return false;
	}
	const data = (error as { data?: unknown }).data;
	return (
		typeof data === "object" &&
		data !== null &&
		(data as { code?: unknown }).code === "PRECONDITION_FAILED"
	);
};

export const getDeleteErrorMessage = (
	error: unknown,
	fallback = "Error deleting the service",
): string => {
	if (error instanceof Error && error.message.trim().length > 0) {
		return error.message;
	}
	if (
		error &&
		typeof error === "object" &&
		typeof (error as { message?: unknown }).message === "string" &&
		(error as { message: string }).message.trim().length > 0
	) {
		return (error as { message: string }).message;
	}
	return fallback;
};

export interface PanelOnlyDeleteState {
	offered: boolean;
	enabled: boolean;
	errorMessage: string | null;
}

export const createPanelOnlyDeleteState = (
	offerImmediately = false,
): PanelOnlyDeleteState => ({
	offered: offerImmediately,
	enabled: false,
	errorMessage: null,
});

export const reducePanelOnlyDeleteError = (
	prev: PanelOnlyDeleteState,
	error: unknown,
	fallback = "Error deleting the service",
): {
	state: PanelOnlyDeleteState;
	isPreconditionFailed: boolean;
	message: string;
} => {
	const message = getDeleteErrorMessage(error, fallback);
	const isPreconditionFailed = isServerPreconditionError(error);
	if (!isPreconditionFailed) {
		return {
			state: {
				...prev,
				errorMessage: message,
			},
			isPreconditionFailed: false,
			message,
		};
	}
	return {
		state: {
			offered: true,
			// Transitioning from hidden to offered must always start unchecked.
			enabled: prev.offered ? prev.enabled : false,
			errorMessage: message,
		},
		isPreconditionFailed: true,
		message,
	};
};

export type PanelOnlyDeleteAction =
	| { type: "setEnabled"; enabled: boolean; offerImmediately: boolean }
	| { type: "syncOffer"; offerImmediately: boolean; wasOffered: boolean }
	| { type: "recordError"; error: unknown; fallback?: string }
	| { type: "offerWithError"; errorMessage: string }
	| { type: "reset" };

export const isPanelOnlyDeleteOffered = (
	state: PanelOnlyDeleteState,
	offerImmediately = false,
): boolean => state.offered || offerImmediately;

export const reducePanelOnlyDeleteAction = (
	prev: PanelOnlyDeleteState,
	action: PanelOnlyDeleteAction,
): PanelOnlyDeleteState => {
	switch (action.type) {
		case "setEnabled": {
			const offered = isPanelOnlyDeleteOffered(prev, action.offerImmediately);
			const nextEnabled = offered && action.enabled;
			if (prev.enabled === nextEnabled) return prev;
			return { ...prev, enabled: nextEnabled };
		}
		case "syncOffer": {
			const offered = isPanelOnlyDeleteOffered(prev, action.offerImmediately);
			// Clear enabled in state when the offer disappears or transitions from
			// hidden to offered so a newly surfaced checkbox always starts unchecked.
			if ((!offered || !action.wasOffered) && prev.enabled) {
				return { ...prev, enabled: false };
			}
			return prev;
		}
		case "recordError":
			return reducePanelOnlyDeleteError(prev, action.error, action.fallback)
				.state;
		case "offerWithError":
			return {
				offered: true,
				enabled: false,
				errorMessage: action.errorMessage,
			};
		case "reset":
			return createPanelOnlyDeleteState(false);
	}
};

export const canConfirmDelete = ({
	isRunning,
	panelOnlyEnabled,
}: {
	isRunning: boolean;
	panelOnlyEnabled: boolean;
}) => !isRunning || panelOnlyEnabled;

export interface BulkDeleteFailure<T> {
	item: T;
	message: string;
}

export interface BulkDeleteOutcome<T> {
	deletedCount: number;
	preconditionFailed: BulkDeleteFailure<T>[];
	otherFailed: BulkDeleteFailure<T>[];
}

export const runBulkServiceDelete = async <T extends { name: string }>(
	items: T[],
	deleteOne: (item: T) => Promise<unknown>,
): Promise<BulkDeleteOutcome<T>> => {
	let deletedCount = 0;
	const preconditionFailed: BulkDeleteFailure<T>[] = [];
	const otherFailed: BulkDeleteFailure<T>[] = [];

	for (const item of items) {
		try {
			await deleteOne(item);
			deletedCount++;
		} catch (error) {
			const message = getDeleteErrorMessage(error, "Unknown error");
			if (isServerPreconditionError(error)) {
				preconditionFailed.push({ item, message });
			} else {
				otherFailed.push({ item, message });
			}
		}
	}

	return { deletedCount, preconditionFailed, otherFailed };
};
