import {
	Body,
	Container,
	Head,
	Heading,
	Html,
	Img,
	Preview,
	Section,
	Tailwind,
	Text,
} from "@react-email/components";
import { emailTailwindConfig } from "../tailwind-config";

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
	const previewText = failureSummary ?? "Your dokploy server was restarted";
	return (
		<Html>
			<Preview>{previewText}</Preview>
			<Tailwind config={emailTailwindConfig}>
				<Head />

				<Body className="bg-white my-auto mx-auto font-sans px-2">
					<Container className="border border-solid border-[#eaeaea] rounded-lg my-[40px] mx-auto p-[20px] max-w-[465px]">
						<Section className="mt-[32px]">
							<Img
								src={
									"https://raw.githubusercontent.com/Dokploy/dokploy/refs/heads/canary/apps/dokploy/logo.png"
								}
								width="100"
								height="50"
								alt="Dokploy"
								className="my-0 mx-auto"
							/>
						</Section>
						<Heading className="text-black text-[24px] font-normal text-center p-0 my-[30px] mx-0">
							Dokploy Server Restart
						</Heading>
						<Text className="text-black text-[14px] leading-[24px]">
							Hello,
						</Text>
						<Text className="text-black text-[14px] leading-[24px]">
							{failureSummary ?? "Your dokploy server was restarted ✅"}
						</Text>

						<Section className="flex text-black text-[14px]  leading-[24px] bg-[#F4F4F5] rounded-lg p-2">
							<Text className="!leading-3 font-bold">Details: </Text>
							<Text className="!leading-3">
								Date: <strong>{date}</strong>
							</Text>
							{hasFailures && (
								<Text className="!leading-4">
									Failed steps: <strong>{failedSteps.join(", ")}</strong>
								</Text>
							)}
						</Section>
					</Container>
				</Body>
			</Tailwind>
		</Html>
	);
};

export default DokployRestartEmail;
