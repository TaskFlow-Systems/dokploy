import { createRequire } from "node:module";
import path from "node:path";
import { RecurrenceRule, scheduleJob } from "node-schedule";

const requireFromHere = createRequire(import.meta.url);
const nodeSchedulePkg = requireFromHere.resolve("node-schedule/package.json");
const cronParser = createRequire(nodeSchedulePkg)("cron-parser") as {
	parseExpression: (
		expression: unknown,
		options?: Record<string, unknown>,
	) => {
		next: () => { toISOString: () => string; getTime: () => number };
		_endDate?: unknown;
	};
};

const tokyoTime = (date: { getTime: () => number }) =>
	new Intl.DateTimeFormat("en-GB", {
		timeZone: "Asia/Tokyo",
		hour: "2-digit",
		minute: "2-digit",
		second: "2-digit",
		hour12: false,
	}).format(new Date(date.getTime()));

const cronJob = scheduleJob("0 12 * * *", () => {});
const cronNext = cronJob?.nextInvocation() ?? null;
cronJob?.cancel();

const tzJob = scheduleJob({ rule: "30 14 * * *", tz: "Asia/Tokyo" }, () => {});
const tzNext = tzJob?.nextInvocation() ?? null;
tzJob?.cancel();

const rule = new RecurrenceRule();
rule.minute = 45;
rule.second = 0;
rule.tz = "UTC";
const ruleJob = scheduleJob(rule, () => {});
const ruleNext = ruleJob?.nextInvocation() ?? null;
ruleJob?.cancel();

const targetDate = new Date(Date.now() + 60_000);
const dateJob = scheduleJob(targetDate, () => {});
const dateNext = dateJob?.nextInvocation() ?? null;
dateJob?.cancel();

const invalidJob = scheduleJob("not a valid cron", () => {});
const undefinedJob = scheduleJob(undefined as never, () => {});

let recurringFires = 0;
const recurringJob = scheduleJob("* * * * * *", () => {
	recurringFires += 1;
});
const recurringDeadline = Date.now() + 5_000;
while (recurringFires < 2 && Date.now() < recurringDeadline) {
	await new Promise((resolve) => setTimeout(resolve, 100));
}
recurringJob?.cancel();

let boundedFires = 0;
const endAt = new Date(Date.now() + 2_500);
const boundedJob = scheduleJob({ rule: "* * * * * *", end: endAt }, () => {
	boundedFires += 1;
});
await new Promise((resolve) =>
	setTimeout(resolve, Math.max(0, endAt.getTime() - Date.now()) + 400),
);
const boundedNextAfterEnd = boundedJob?.nextInvocation() ?? null;
const boundedFiresAtEnd = boundedFires;
await new Promise((resolve) => setTimeout(resolve, 1_400));
const boundedFiresAfterWait = boundedFires;
boundedJob?.cancel();

const fixedDate = new Date("2026-01-15T10:00:00Z");
const utcNextIso = cronParser
	.parseExpression("0 12 * * *", { currentDate: fixedDate, utc: true })
	.next()
	.toISOString();
const localNextIso = cronParser
	.parseExpression("0 12 * * *", { currentDate: fixedDate })
	.next()
	.toISOString();

const schedulesDir = path.resolve(
	path.dirname(new URL(import.meta.url).pathname),
	"../../../schedules",
);
const bullmqEsm = await import(
	path.join(schedulesDir, "node_modules/bullmq/dist/esm/classes/repeat.js")
);
const bullmqNextUtc = bullmqEsm.getNextMillis(fixedDate.getTime(), {
	pattern: "0 12 * * *",
	utc: true,
});

const maliciousLong = `${"0,".repeat(600)}0 * * * *`;
const maliciousStart = performance.now();
let maliciousRejected = false;
try {
	cronParser.parseExpression(maliciousLong);
} catch {
	maliciousRejected = true;
}
const maliciousJob = scheduleJob(maliciousLong, () => {});
maliciousJob?.cancel();
const maliciousElapsedMs = performance.now() - maliciousStart;

console.log(
	JSON.stringify({
		runtime: process.versions.bun ? "bun" : "node",
		tz: Intl.DateTimeFormat().resolvedOptions().timeZone,
		cronValid:
			cronNext !== null &&
			cronNext.getMinutes() === 0 &&
			cronNext.getSeconds() === 0,
		tzTokyoTime: tzNext ? tokyoTime(tzNext) : null,
		ruleValid:
			ruleNext !== null &&
			ruleNext.getUTCMinutes() === 45 &&
			ruleNext.getUTCSeconds() === 0,
		dateMatches: dateNext?.getTime() === targetDate.getTime(),
		invalidIsNull: invalidJob === null,
		undefinedIsNull: undefinedJob === null,
		recurringFires,
		boundedFiresAtEnd,
		boundedFiresAfterWait,
		boundedStopped: boundedNextAfterEnd === null,
		utcNextIso,
		localNextIso,
		bullmqNextUtcIso:
			typeof bullmqNextUtc === "number"
				? new Date(bullmqNextUtc).toISOString()
				: null,
		maliciousRejected,
		maliciousJobIsNull: maliciousJob === null,
		maliciousElapsedMs,
	}),
);
process.exit(0);
