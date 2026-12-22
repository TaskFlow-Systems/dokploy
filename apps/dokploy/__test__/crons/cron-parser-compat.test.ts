import { execFile } from "node:child_process";
import { createRequire } from "node:module";
import path from "node:path";
import { promisify } from "node:util";
import { type Job, RecurrenceRule, scheduleJob } from "node-schedule";
import { afterEach, describe, expect, it } from "vitest";

const execFileAsync = promisify(execFile);

const requireFromHere = createRequire(import.meta.url);
const nodeSchedulePkg = requireFromHere.resolve("node-schedule/package.json");
const requireFromNodeSchedule = createRequire(nodeSchedulePkg);
const cronParser = requireFromNodeSchedule("cron-parser") as {
	parseExpression: (
		expression: unknown,
		options?: Record<string, unknown>,
	) => {
		next: () => { toISOString: () => string; getTime: () => number };
		_endDate?: unknown;
	};
};

const schedulesDir = path.resolve(__dirname, "../../../schedules");

const formatInZone = (date: { getTime: () => number }, timeZone: string) =>
	new Intl.DateTimeFormat("en-GB", {
		timeZone,
		hour: "2-digit",
		minute: "2-digit",
		second: "2-digit",
		hour12: false,
	}).format(new Date(date.getTime()));

describe("cron-parser 5 compatibility with node-schedule and bullmq", () => {
	const activeJobs: Job[] = [];
	const track = (job: Job | null) => {
		if (job) activeJobs.push(job);
		return job;
	};

	afterEach(() => {
		for (const job of activeJobs.splice(0)) {
			job.cancel();
		}
	});

	it("schedules cron string, { rule, tz }, RecurrenceRule, and Date with real node-schedule", () => {
		const cronJob = track(scheduleJob("0 12 * * *", () => {}));
		expect(cronJob).not.toBeNull();
		const cronNext = cronJob?.nextInvocation();
		expect(cronNext).not.toBeNull();
		expect(cronNext?.getTime()).toBeGreaterThan(Date.now());
		expect(cronNext?.getMinutes()).toBe(0);
		expect(cronNext?.getSeconds()).toBe(0);

		const tzJob = track(
			scheduleJob({ rule: "30 14 * * *", tz: "Asia/Tokyo" }, () => {}),
		);
		expect(tzJob).not.toBeNull();
		const tzNext = tzJob?.nextInvocation();
		expect(tzNext).not.toBeNull();
		expect(tzNext ? formatInZone(tzNext, "Asia/Tokyo") : null).toBe("14:30:00");

		const rule = new RecurrenceRule();
		rule.minute = 45;
		rule.second = 0;
		rule.tz = "UTC";
		const ruleJob = track(scheduleJob(rule, () => {}));
		expect(ruleJob).not.toBeNull();
		const ruleNext = ruleJob?.nextInvocation();
		expect(ruleNext?.getUTCMinutes()).toBe(45);
		expect(ruleNext?.getUTCSeconds()).toBe(0);

		const targetDate = new Date(Date.now() + 60_000);
		const dateJob = track(scheduleJob(targetDate, () => {}));
		expect(dateJob).not.toBeNull();
		expect(dateJob?.nextInvocation()?.getTime()).toBe(targetDate.getTime());
	});

	it("accepts a list that names a value twice, as 4.x did", () => {
		const sunday = track(scheduleJob("0 0 * * 0,7", () => {}));
		expect(sunday?.nextInvocation()?.getDay()).toBe(0);

		const next = cronParser
			.parseExpression("0,0,15,15 * * * *", {
				currentDate: new Date("2026-01-15T10:01:00Z"),
				utc: true,
			})
			.next();
		expect(next.toISOString()).toBe("2026-01-15T10:15:00.000Z");
	});

	it("rejects invalid expressions and non-string inputs", () => {
		expect(track(scheduleJob("not a valid cron", () => {}))).toBeNull();
		expect(track(scheduleJob("99 99 99 99 99", () => {}))).toBeNull();
		expect(track(scheduleJob(undefined as never, () => {}))).toBeNull();

		for (const bad of [undefined, null, {}, new Date(), 12345]) {
			expect(() => cronParser.parseExpression(bad)).toThrow();
		}
	});

	it("fires a once-per-second job at least twice in a row under Node", async () => {
		let fires = 0;
		const job = track(
			scheduleJob("* * * * * *", () => {
				fires += 1;
			}),
		);
		expect(job).not.toBeNull();

		const deadline = Date.now() + 5_000;
		while (fires < 2 && Date.now() < deadline) {
			await new Promise((resolve) => setTimeout(resolve, 100));
		}

		expect(fires).toBeGreaterThanOrEqual(2);
	}, 10_000);

	it("stops a { rule, end } job after end under Node", async () => {
		let fires = 0;
		const end = new Date(Date.now() + 2_500);
		const job = track(
			scheduleJob({ rule: "* * * * * *", end }, () => {
				fires += 1;
			}),
		);
		expect(job).not.toBeNull();

		await new Promise((resolve) =>
			setTimeout(resolve, Math.max(0, end.getTime() - Date.now()) + 400),
		);
		const firesAtEnd = fires;
		expect(firesAtEnd).toBeGreaterThanOrEqual(1);
		expect(job?.nextInvocation()).toBeNull();

		await new Promise((resolve) => setTimeout(resolve, 1_400));
		expect(fires).toBe(firesAtEnd);
	}, 10_000);

	it("honors options.utc under a non-UTC TZ in Node", async () => {
		const script = `
			const { createRequire } = require("node:module");
			const nsPkg = require.resolve("node-schedule/package.json");
			const cp = createRequire(nsPkg)("cron-parser");
			const d = new Date("2026-01-15T10:00:00Z");
			const utc = cp.parseExpression("0 12 * * *", { currentDate: d, utc: true });
			const local = cp.parseExpression("0 12 * * *", { currentDate: d });
			const withEnd = cp.parseExpression("0 12 * * *", {
				currentDate: d,
				endDate: new Date("2026-01-20T00:00:00Z"),
				utc: true,
			});
			console.log(JSON.stringify({
				tz: Intl.DateTimeFormat().resolvedOptions().timeZone,
				utcNext: utc.next().toISOString(),
				localNext: local.next().toISOString(),
				hasNullEndDate: utc._endDate === null,
				hasCronEndDate: withEnd._endDate !== null && typeof withEnd._endDate.getTime === "function",
			}));
		`;
		const { stdout } = await execFileAsync("node", ["-e", script], {
			cwd: path.resolve(__dirname, "../.."),
			env: { ...process.env, TZ: "America/New_York" },
			timeout: 15_000,
		});
		const result = JSON.parse(stdout.trim());
		expect(result.tz).toBe("America/New_York");
		expect(result.utcNext).toBe("2026-01-15T12:00:00.000Z");
		expect(result.localNext).toBe("2026-01-15T17:00:00.000Z");
		expect(result.hasNullEndDate).toBe(true);
		expect(result.hasCronEndDate).toBe(true);
	}, 20_000);

	it("loads bullmq as CJS and as ESM and computes next repeat timestamps", async () => {
		const cjsScript = `
			const bullmq = require("bullmq");
			const { getNextMillis } = require("bullmq/dist/cjs/classes/repeat.js");
			const { defaultRepeatStrategy } = require("bullmq/dist/cjs/classes/job-scheduler.js");
			const ms = Date.parse("2026-01-15T10:00:00Z");
			console.log(JSON.stringify({
				hasQueue: typeof bullmq.Queue === "function",
				repeatNext: new Date(getNextMillis(ms, { pattern: "0 12 * * *", utc: true })).toISOString(),
				schedulerNext: new Date(defaultRepeatStrategy(ms, { pattern: "0 12 * * *", utc: true })).toISOString(),
			}));
		`;
		const cjs = await execFileAsync("node", ["-e", cjsScript], {
			cwd: schedulesDir,
			env: { ...process.env, TZ: "America/New_York" },
			timeout: 15_000,
		});
		expect(JSON.parse(cjs.stdout.trim())).toEqual({
			hasQueue: true,
			repeatNext: "2026-01-15T12:00:00.000Z",
			schedulerNext: "2026-01-15T12:00:00.000Z",
		});

		// Node ESM checks both loading bullmq as ESM and importing the named
		// parseExpression export that bullmq's ESM build uses via cjs-module-lexer.
		const esmScript = `
			import { createRequire } from "node:module";
			import path from "node:path";
			import { pathToFileURL } from "node:url";
			import { Queue } from "bullmq";
			const reqFromSchedules = createRequire(path.join(process.cwd(), "package.json"));
			const reqFromBullmq = createRequire(reqFromSchedules.resolve("bullmq/package.json"));
			const { parseExpression } = await import(
				pathToFileURL(reqFromBullmq.resolve("cron-parser")).href,
			);
			const next = parseExpression("0 12 * * *", {
				currentDate: new Date("2026-01-15T10:00:00Z"),
				utc: true,
			}).next();
			console.log(JSON.stringify({
				hasQueue: typeof Queue === "function",
				esmNext: next.toISOString(),
			}));
		`;
		const esm = await execFileAsync(
			"node",
			["--input-type=module", "-e", esmScript],
			{
				cwd: schedulesDir,
				env: { ...process.env, TZ: "America/New_York" },
				timeout: 15_000,
			},
		);
		expect(JSON.parse(esm.stdout.trim())).toEqual({
			hasQueue: true,
			esmNext: "2026-01-15T12:00:00.000Z",
		});
	}, 20_000);

	it("rejects long and heavily expanded malicious expressions quickly", () => {
		const maliciousCases = [
			`${"0,".repeat(600)}0 * * * *`,
			`${"0-59,".repeat(50)}0 * * * *`,
		];

		for (const expr of maliciousCases) {
			const start = performance.now();
			expect(() => cronParser.parseExpression(expr)).toThrow();
			expect(track(scheduleJob(expr, () => {}))).toBeNull();
			expect(performance.now() - start).toBeLessThan(2_000);
		}
	});

	it("passes all compatibility and recurring timer checks under Bun", async () => {
		const fixture = path.join(__dirname, "cron-parser-compat-check.ts");
		const { stdout } = await execFileAsync("bun", [fixture], {
			cwd: path.resolve(__dirname, ".."),
			env: { ...process.env, TZ: "America/New_York" },
			timeout: 30_000,
		});
		const result = JSON.parse(stdout.trim().split("\n").at(-1) ?? "{}");

		expect(result.runtime).toBe("bun");
		expect(result.tz).toBe("America/New_York");
		expect(result.cronValid).toBe(true);
		expect(result.tzTokyoTime).toBe("14:30:00");
		expect(result.ruleValid).toBe(true);
		expect(result.dateMatches).toBe(true);
		expect(result.invalidIsNull).toBe(true);
		expect(result.undefinedIsNull).toBe(true);
		expect(result.recurringFires).toBeGreaterThanOrEqual(2);
		expect(result.boundedFiresAtEnd).toBeGreaterThanOrEqual(1);
		expect(result.boundedFiresAfterWait).toBe(result.boundedFiresAtEnd);
		expect(result.boundedStopped).toBe(true);
		expect(result.utcNextIso).toBe("2026-01-15T12:00:00.000Z");
		expect(result.localNextIso).toBe("2026-01-15T17:00:00.000Z");
		expect(result.bullmqNextUtcIso).toBe("2026-01-15T12:00:00.000Z");
		expect(result.maliciousRejected).toBe(true);
		expect(result.maliciousJobIsNull).toBe(true);
		expect(result.maliciousElapsedMs).toBeLessThan(2_000);
	}, 40_000);
});
