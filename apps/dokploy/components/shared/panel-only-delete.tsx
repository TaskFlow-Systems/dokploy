import { useCallback, useState } from "react";
import { AlertBlock } from "@/components/shared/alert-block";
import { Checkbox } from "@/components/ui/checkbox";
import {
	createPanelOnlyDeleteState,
	getPanelOnlyDeleteWarning,
	reducePanelOnlyDeleteError,
} from "@/utils/panel-only-delete";

export const usePanelOnlyDelete = (offerImmediately = false) => {
	const [state, setState] = useState(() =>
		createPanelOnlyDeleteState(offerImmediately),
	);

	const setEnabled = useCallback((enabled: boolean) => {
		setState((prev) => ({ ...prev, enabled }));
	}, []);

	const recordError = useCallback((error: unknown, fallback?: string) => {
		let result = reducePanelOnlyDeleteError(
			createPanelOnlyDeleteState(false),
			error,
			fallback,
		);
		setState((prev) => {
			result = reducePanelOnlyDeleteError(prev, error, fallback);
			return result.state;
		});
		return {
			isPreconditionFailed: result.isPreconditionFailed,
			message: result.message,
		};
	}, []);

	const offerWithError = useCallback((errorMessage: string) => {
		setState({
			offered: true,
			enabled: false,
			errorMessage,
		});
	}, []);

	const reset = useCallback(() => {
		setState(createPanelOnlyDeleteState(false));
	}, []);

	const offered = state.offered || offerImmediately;

	return {
		offered,
		// A build that ends while the box is ticked hides the box; it must not stay on.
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
