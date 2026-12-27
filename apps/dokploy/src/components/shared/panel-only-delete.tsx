import { useCallback, useReducer, useState } from "react";
import { AlertBlock } from "@/components/shared/alert-block";
import { Checkbox } from "@/components/ui/checkbox";
import {
	createPanelOnlyDeleteState,
	getDeleteErrorMessage,
	getPanelOnlyDeleteWarning,
	isPanelOnlyDeleteOffered,
	isServerPreconditionError,
	reducePanelOnlyDeleteAction,
} from "@/utils/panel-only-delete";

export const usePanelOnlyDelete = (offerImmediately = false) => {
	// Never seed state.offered from offerImmediately: a stuck "running" offer
	// lasts only while the service stays running.
	const [state, dispatch] = useReducer(
		reducePanelOnlyDeleteAction,
		undefined,
		() => createPanelOnlyDeleteState(false),
	);
	const offered = isPanelOnlyDeleteOffered(state, offerImmediately);
	const [prevOffered, setPrevOffered] = useState(offered);

	if (prevOffered !== offered) {
		setPrevOffered(offered);
		dispatch({
			type: "syncOffer",
			offerImmediately,
			wasOffered: prevOffered,
		});
	}

	const setEnabled = useCallback(
		(enabled: boolean) => {
			dispatch({ type: "setEnabled", enabled, offerImmediately });
		},
		[offerImmediately],
	);

	const recordError = useCallback((error: unknown, fallback?: string) => {
		const isPreconditionFailed = isServerPreconditionError(error);
		const message = getDeleteErrorMessage(error, fallback);
		dispatch({ type: "recordError", error, fallback });
		return { isPreconditionFailed, message };
	}, []);

	const offerWithError = useCallback((errorMessage: string) => {
		dispatch({ type: "offerWithError", errorMessage });
	}, []);

	const reset = useCallback(() => {
		dispatch({ type: "reset" });
	}, []);

	return {
		offered,
		enabled: offered && state.enabled,
		errorMessage: state.errorMessage,
		setEnabled,
		recordError,
		offerWithError,
		reset,
	};
};

interface PanelOnlyDeleteSectionProps {
	id: string;
	offered: boolean;
	checked: boolean;
	onCheckedChange: (checked: boolean) => void;
	errorMessage: string | null;
	count?: number;
	disabled?: boolean;
}

export const PanelOnlyDeleteSection = ({
	id,
	offered,
	checked,
	onCheckedChange,
	errorMessage,
	count = 1,
	disabled = false,
}: PanelOnlyDeleteSectionProps) => {
	if (!errorMessage && !offered) {
		return null;
	}

	return (
		<div className="space-y-3">
			{errorMessage && <AlertBlock type="error">{errorMessage}</AlertBlock>}
			{offered && (
				<div className="space-y-2 rounded-lg border p-3">
					<div className="flex items-center space-x-2">
						<Checkbox
							id={id}
							checked={checked}
							disabled={disabled}
							onCheckedChange={(value) => onCheckedChange(value === true)}
						/>
						<label htmlFor={id} className="text-sm font-medium cursor-pointer">
							Remove from panel only
						</label>
					</div>
					<AlertBlock type="warning">
						{getPanelOnlyDeleteWarning(count)}
					</AlertBlock>
				</div>
			)}
		</div>
	);
};
