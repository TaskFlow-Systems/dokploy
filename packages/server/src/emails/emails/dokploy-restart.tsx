import {
	EmailDetails,
	EmailHeading,
	EmailLayout,
	EmailStatus,
	EmailText,
} from "../components";

export type TemplateProps = {
	date: string;
	failedSteps?: string[];
};

export const DokployRestartEmail = ({
	date = "2023-05-01T00:00:00.000Z",
	failedSteps = [],
}: TemplateProps) => {
	const hasFailures = failedSteps.length > 0;
	const failureSummary = hasFailures
		? `⚠️ Dokploy restarted, ${failedSteps.length} start steps failed: ${failedSteps.join(", ")}`
		: null;
	const rows = [
		{ label: "Date", value: date },
		...(hasFailures
			? [{ label: "Failed steps", value: failedSteps.join(", ") }]
			: []),
	];
	return (
		<EmailLayout
			preview={failureSummary ?? "Your Dokploy server was restarted"}
		>
			<EmailStatus tone={hasFailures ? "warning" : "success"}>
				{hasFailures ? "Restarted with warnings" : "Server restarted"}
			</EmailStatus>
			<EmailHeading>Dokploy is back online</EmailHeading>
			<EmailText>
				{failureSummary ??
					"Your Dokploy server was restarted and is running again."}
			</EmailText>
			<EmailDetails rows={rows} />
		</EmailLayout>
	);
};

export default DokployRestartEmail;
