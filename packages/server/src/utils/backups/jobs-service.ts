import type { SignedScheduledQueueJob } from "@dokploy/server/utils/schedules/signed-job";

export const postSignedJob = async (
	path: string,
	signedJob: SignedScheduledQueueJob,
) => {
	const result = await fetch(`${process.env.JOBS_URL}${path}`, {
		method: "POST",
		headers: {
			"Content-Type": "application/json",
			"X-API-Key": process.env.API_KEY || "NO-DEFINED",
		},
		body: JSON.stringify(signedJob),
	});
	const data = await result.json();
	if (!result.ok) {
		throw new Error(
			`Jobs service ${path} failed (${result.status}): ${JSON.stringify(data)}`,
		);
	}
	return data;
};
