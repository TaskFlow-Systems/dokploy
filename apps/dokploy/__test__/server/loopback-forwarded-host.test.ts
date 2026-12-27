import type http from "node:http";
import { describe, expect, it } from "vitest";
import { applyDevLoopbackForwardedHost } from "../../server/request-guards";

const makeReq = (remoteAddress: string, forwardedHost?: string) =>
	({
		socket: { remoteAddress },
		headers: {
			host: "127.0.0.1:3000",
			...(forwardedHost ? { "x-forwarded-host": forwardedHost } : {}),
		},
	}) as unknown as http.IncomingMessage;

describe("applyDevLoopbackForwardedHost", () => {
	it.each(["127.0.0.1", "::1", "::ffff:127.0.0.1"])(
		"ignores x-forwarded-host on loopback %s in production",
		(address) => {
			const req = makeReq(address, "evil.example");
			applyDevLoopbackForwardedHost(req, true);
			expect(req.headers.host).toBe("127.0.0.1:3000");
		},
	);

	it.each(["127.0.0.1", "::1", "::ffff:127.0.0.1"])(
		"applies x-forwarded-host on loopback %s in development",
		(address) => {
			const req = makeReq(address, "panel.local:5173");
			applyDevLoopbackForwardedHost(req, false);
			expect(req.headers.host).toBe("panel.local:5173");
		},
	);

	it("ignores x-forwarded-host from non-loopback addresses even in development", () => {
		const req = makeReq("203.0.113.10", "evil.example");
		applyDevLoopbackForwardedHost(req, false);
		expect(req.headers.host).toBe("127.0.0.1:3000");
	});
});
