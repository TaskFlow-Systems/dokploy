import { createHmac } from "node:crypto";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { Readable } from "node:stream";
import type { NextApiRequest, NextApiResponse } from "next";
import { describe, expect, it, vi } from "vitest";
import * as refreshTokenRoute from "@/pages/api/deploy/[refreshToken]";
import composeRefreshTokenHandler from "@/pages/api/deploy/compose/[refreshToken]";
import * as deployWebhook from "@/server/utils/deploy-webhook";

const createStubResponse = () => {
	const headers = new Map<string, string | number | readonly string[]>();
	let body = "";
	const events: string[] = [];
	const res: deployWebhook.DeployWebhookResponse & {
		headers: Map<string, string | number | readonly string[]>;
		events: string[];
		getBody: () => string;
	} = {
		statusCode: 200,
		headers,
		events,
		setHeader(name, value) {
			headers.set(name.toLowerCase(), value);
			events.push(`setHeader:${name.toLowerCase()}=${String(value)}`);
		},
		end(chunk) {
			if (chunk) {
				body += chunk;
			}
			res.headersSent = true;
			res.writableEnded = true;
			events.push(`end:${res.statusCode}`);
		},
		getBody: () => body,
	};
	return res;
};

const withHttpServer = async (
	handler: (req: http.IncomingMessage, res: http.ServerResponse) => void,
	run: (port: number) => Promise<void>,
) => {
	const server = http.createServer(handler);
	await new Promise<void>((resolve) => {
		server.listen(0, "127.0.0.1", () => resolve());
	});
	const { port } = server.address() as AddressInfo;
	try {
		await run(port);
	} finally {
		await new Promise<void>((resolve) => {
			server.close(() => resolve());
		});
	}
};

const sendHttpRequest = (
	port: number,
	options: {
		method?: string;
		headers?: http.OutgoingHttpHeaders;
		writeBody?: (req: http.ClientRequest) => void;
	},
) =>
	new Promise<{
		statusCode: number;
		headers: http.IncomingHttpHeaders;
		body: string;
	}>((resolve, reject) => {
		let settled = false;
		const clientReq = http.request(
			{
				hostname: "127.0.0.1",
				port,
				path: "/api/deploy/test-token",
				method: options.method ?? "POST",
				headers: options.headers,
			},
			(res) => {
				const chunks: Buffer[] = [];
				res.on("data", (chunk: Buffer) => chunks.push(chunk));
				res.on("end", () => {
					if (settled) return;
					settled = true;
					resolve({
						statusCode: res.statusCode ?? 0,
						headers: res.headers,
						body: Buffer.concat(chunks).toString("utf8"),
					});
				});
				res.on("error", (err) => {
					if (settled) return;
					settled = true;
					reject(err);
				});
			},
		);

		// When the server replies 413 early and closes the socket while the client
		// is still streaming >25 MiB, EPIPE/ECONNRESET on the write half is expected
		// once the response arrives; surface errors only if no response is received.
		clientReq.on("error", (err) => {
			if (!settled) {
				// Defer rejection briefly so an already-buffered 413 response can finish.
				setTimeout(() => {
					if (!settled) {
						settled = true;
						reject(err);
					}
				}, 50);
			}
		});

		if (options.writeBody) {
			options.writeBody(clientReq);
		} else {
			clientReq.end();
		}
	});

describe("server/utils/deploy-webhook module", () => {
	it("re-exports all 16 helper symbols from pages/api/deploy/[refreshToken]", () => {
		expect(refreshTokenRoute.DEPLOY_WEBHOOK_BODY_LIMIT).toBe(
			deployWebhook.DEPLOY_WEBHOOK_BODY_LIMIT,
		);
		expect(refreshTokenRoute.readDeployWebhookBody).toBe(
			deployWebhook.readDeployWebhookBody,
		);
		expect(refreshTokenRoute.getProviderByHeader).toBe(
			deployWebhook.getProviderByHeader,
		);
		expect(refreshTokenRoute.isProviderDeployWebhookAuthenticated).toBe(
			deployWebhook.isProviderDeployWebhookAuthenticated,
		);
		expect(refreshTokenRoute.rejectUnauthenticatedProviderDeployWebhook).toBe(
			deployWebhook.rejectUnauthenticatedProviderDeployWebhook,
		);
		expect(refreshTokenRoute.rejectNonPostDeployWebhook).toBe(
			deployWebhook.rejectNonPostDeployWebhook,
		);
		expect(refreshTokenRoute.branchNotMatchMessage).toBe(
			deployWebhook.branchNotMatchMessage,
		);
		expect(refreshTokenRoute.logWebhookError).toBe(
			deployWebhook.logWebhookError,
		);
		expect(refreshTokenRoute.extractBranchName).toBe(
			deployWebhook.extractBranchName,
		);
		expect(refreshTokenRoute.extractCommitMessage).toBe(
			deployWebhook.extractCommitMessage,
		);
		expect(refreshTokenRoute.extractHash).toBe(deployWebhook.extractHash);
		expect(refreshTokenRoute.extractCommittedPaths).toBe(
			deployWebhook.extractCommittedPaths,
		);
		expect(refreshTokenRoute.extractImageName).toBe(
			deployWebhook.extractImageName,
		);
		expect(refreshTokenRoute.extractImageTag).toBe(
			deployWebhook.extractImageTag,
		);
		expect(refreshTokenRoute.extractImageNameFromRequest).toBe(
			deployWebhook.extractImageNameFromRequest,
		);
		expect(refreshTokenRoute.extractImageTagFromRequest).toBe(
			deployWebhook.extractImageTagFromRequest,
		);
	});

	it("prioritizes Gitea over GitHub when both headers are present", () => {
		expect(
			deployWebhook.getProviderByHeader({
				"x-gitea-event": "push",
				"x-github-event": "push",
			}),
		).toBe("gitea");
		expect(
			deployWebhook.getProviderByHeader({ "x-github-event": "push" }),
		).toBe("github");
	});

	it("sends 413 with Connection: close BEFORE destroying the request stream", async () => {
		const res = createStubResponse();
		const destroy = vi.fn(() => {
			res.events.push("req.destroy");
		});
		const chunk = Buffer.alloc(1024 * 1024, 0x61); // 1 MiB
		let emitted = 0;
		const req: deployWebhook.DeployWebhookRequest = {
			method: "POST",
			headers: { "content-type": "application/json" },
			destroy,
			async *[Symbol.asyncIterator]() {
				while (emitted < 30) {
					emitted++;
					yield chunk;
				}
			},
		};

		const failed = await deployWebhook.readDeployWebhookBody(req, res);

		expect(failed).toBe(true);
		expect(res.statusCode).toBe(413);
		expect(res.headers.get("connection")).toBe("close");
		expect(JSON.parse(res.getBody())).toEqual({
			message: "Request body too large",
		});
		expect(emitted).toBe(26);
		expect(res.events.indexOf("end:413")).toBeGreaterThan(-1);
		expect(res.events.indexOf("req.destroy")).toBeGreaterThan(
			res.events.indexOf("end:413"),
		);
	});

	it("handles Content-Length validation edge cases (decimal, huge, non-decimal, negative, NaN, spoofed small)", async () => {
		// Decimal > limit and huge integer > MAX_SAFE_INTEGER reject fast without iterating
		for (const headerValue of [
			String(deployWebhook.DEPLOY_WEBHOOK_BODY_LIMIT + 1),
			"99999999999999999999999999",
		]) {
			const iter = vi.fn();
			const res = createStubResponse();
			const req: deployWebhook.DeployWebhookRequest = {
				method: "POST",
				headers: {
					"content-type": "application/json",
					"content-length": headerValue,
				},
				[Symbol.asyncIterator]: iter,
			};
			expect(await deployWebhook.readDeployWebhookBody(req, res)).toBe(true);
			expect(res.statusCode).toBe(413);
			expect(res.headers.get("connection")).toBe("close");
			expect(iter).not.toHaveBeenCalled();
		}

		// Non-decimal (0x..., 1e9), negative, NaN, empty fall through to streaming count
		for (const headerValue of ["0x2000000", "1e9", "-1", "abc", ""]) {
			const req = Readable.from([
				Buffer.from('{"ok":true}'),
			]) as unknown as deployWebhook.DeployWebhookRequest;
			req.method = "POST";
			req.headers = {
				"content-type": "application/json",
				"content-length": headerValue,
			};
			const res = createStubResponse();
			expect(await deployWebhook.readDeployWebhookBody(req, res)).toBe(false);
			expect(req.body).toEqual({ ok: true });
		}

		// Spoofed small Content-Length still blocked by streaming byte count
		const oneMiB = Buffer.alloc(1024 * 1024, 0x62);
		const spoofedReq: deployWebhook.DeployWebhookRequest = {
			method: "POST",
			headers: {
				"content-type": "application/json",
				"content-length": "10",
			},
			async *[Symbol.asyncIterator]() {
				for (let i = 0; i < 26; i++) {
					yield oneMiB;
				}
			},
		};
		const spoofedRes = createStubResponse();
		expect(
			await deployWebhook.readDeployWebhookBody(spoofedReq, spoofedRes),
		).toBe(true);
		expect(spoofedRes.statusCode).toBe(413);
	});

	it("handles stream errors, non-iterable requests, string/Uint8Array chunks, form/empty/invalid JSON, and array headers", async () => {
		// Stream error -> 400
		const brokenReq: deployWebhook.DeployWebhookRequest = {
			method: "POST",
			headers: { "content-type": "application/json" },
			async *[Symbol.asyncIterator]() {
				yield Buffer.from("{");
				throw new Error("socket aborted");
			},
		};
		const brokenRes = createStubResponse();
		expect(
			await deployWebhook.readDeployWebhookBody(brokenReq, brokenRes),
		).toBe(true);
		expect(brokenRes.statusCode).toBe(400);

		// Non-iterable request -> 400
		const nonIterRes = createStubResponse();
		expect(
			await deployWebhook.readDeployWebhookBody(
				{ method: "POST", headers: { "content-type": "application/json" } },
				nonIterRes,
			),
		).toBe(true);
		expect(nonIterRes.statusCode).toBe(400);

		// Invalid JSON + string[] header array -> 400
		const badJsonReq = Readable.from([
			Buffer.from("{bad"),
		]) as unknown as deployWebhook.DeployWebhookRequest;
		badJsonReq.method = "POST";
		badJsonReq.headers = {
			"content-type": ["application/json"] as unknown as string,
		};
		const badJsonRes = createStubResponse();
		expect(
			await deployWebhook.readDeployWebhookBody(badJsonReq, badJsonRes),
		).toBe(true);
		expect(badJsonRes.statusCode).toBe(400);

		// Empty JSON -> {}
		const emptyJsonReq = Readable.from(
			[],
		) as unknown as deployWebhook.DeployWebhookRequest;
		emptyJsonReq.method = "POST";
		emptyJsonReq.headers = { "content-type": "application/json" };
		expect(
			await deployWebhook.readDeployWebhookBody(
				emptyJsonReq,
				createStubResponse(),
			),
		).toBe(false);
		expect(emptyJsonReq.body).toEqual({});

		// x-www-form-urlencoded + string + sliced Uint8Array (non-zero byteOffset)
		const fullBytes = Buffer.from("XXa=1&b=twoYY");
		const slicedUint8 = new Uint8Array(
			fullBytes.buffer,
			fullBytes.byteOffset + 2,
			5,
		); // "a=1&b"
		const mixedReq: deployWebhook.DeployWebhookRequest = {
			method: "POST",
			headers: { "content-type": "application/x-www-form-urlencoded" },
			async *[Symbol.asyncIterator]() {
				yield slicedUint8;
				yield "=two";
			},
		};
		expect(
			await deployWebhook.readDeployWebhookBody(mixedReq, createStubResponse()),
		).toBe(false);
		expect(mixedReq.body).toEqual({ a: "1", b: "two" });
	});

	it("does not write headers or body when res.headersSent or res.writableEnded is true", async () => {
		const setHeader = vi.fn();
		const status = vi.fn();
		const end = vi.fn();
		const sentRes: deployWebhook.DeployWebhookResponse = {
			headersSent: true,
			writableEnded: true,
			setHeader,
			status,
			end,
		};

		expect(
			deployWebhook.rejectNonPostDeployWebhook(
				{ method: "GET", headers: {} },
				sentRes,
			),
		).toBe(true);
		expect(
			await deployWebhook.rejectUnauthenticatedProviderDeployWebhook(
				{
					method: "POST",
					headers: { "x-gitea-event": "push", "x-gitea-signature": "bad" },
					body: {},
				},
				sentRes,
				{ gitea: { webhookSecret: "secret" } },
			),
		).toBe(true);
		expect(setHeader).not.toHaveBeenCalled();
		expect(status).not.toHaveBeenCalled();
		expect(end).not.toHaveBeenCalled();
	});

	it("leaves pre-parsed req.body untouched for backwards compatibility with handler tests", async () => {
		const req: deployWebhook.DeployWebhookRequest = {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: { preParsed: true },
		};
		const res = createStubResponse();

		expect(await deployWebhook.readDeployWebhookBody(req, res)).toBe(false);
		expect(req.body).toEqual({ preParsed: true });
	});

	it.each([
		["application", refreshTokenRoute.default],
		["compose", composeRefreshTokenHandler],
	])(
		"delegates method and oversized body checks in %s deploy handler",
		async (_, handler) => {
			const createNextRes = () => {
				const res = {
					status: vi.fn(),
					json: vi.fn(),
					setHeader: vi.fn(),
				};
				res.status.mockReturnValue(res);
				return res as unknown as NextApiResponse & {
					status: ReturnType<typeof vi.fn>;
					json: ReturnType<typeof vi.fn>;
					setHeader: ReturnType<typeof vi.fn>;
				};
			};

			const getRes = createNextRes();
			await handler(
				{
					method: "GET",
					query: { refreshToken: "tok" },
					headers: {},
				} as unknown as NextApiRequest,
				getRes,
			);
			expect(getRes.setHeader).toHaveBeenCalledWith("Allow", "POST");
			expect(getRes.status).toHaveBeenCalledWith(405);

			const destroy = vi.fn();
			const bigRes = createNextRes();
			await handler(
				{
					method: "POST",
					query: { refreshToken: "tok" },
					headers: {
						"content-type": "application/json",
						"content-length": String(
							deployWebhook.DEPLOY_WEBHOOK_BODY_LIMIT + 1,
						),
					},
					body: undefined,
					destroy,
				} as unknown as NextApiRequest,
				bigRes,
			);
			expect(bigRes.status).toHaveBeenCalledWith(413);
			expect(bigRes.setHeader).toHaveBeenCalledWith("Connection", "close");
			expect(destroy).toHaveBeenCalledTimes(1);
		},
	);
});

describe("server/utils/deploy-webhook over real node:http server", () => {
	it("handles 405, signed Gitea raw body (200), invalid signature (401), and unreadable secret (412)", async () => {
		const secret = "real-http-gitea-secret";
		let mode: "gitea" | "unreadable" = "gitea";

		await withHttpServer(
			async (req, res) => {
				if (deployWebhook.rejectNonPostDeployWebhook(req, res)) return;
				if (await deployWebhook.readDeployWebhookBody(req, res)) return;

				const providers =
					mode === "unreadable"
						? {
								service: {
									sourceType: "git",
									webhookSecret: "enc:v1:dW5yZWFkYWJsZS1jaXBoZXJ0ZXh0",
								},
							}
						: { gitea: { webhookSecret: secret } };

				if (
					await deployWebhook.rejectUnauthenticatedProviderDeployWebhook(
						req,
						res,
						providers,
					)
				) {
					return;
				}

				res.statusCode = 200;
				res.setHeader("Content-Type", "application/json");
				res.end(
					JSON.stringify({
						ok: true,
						ref: (req as deployWebhook.DeployWebhookRequest).body?.ref,
					}),
				);
			},
			async (port) => {
				const getRes = await sendHttpRequest(port, { method: "GET" });
				expect(getRes.statusCode).toBe(405);
				expect(getRes.headers.allow).toBe("POST");

				const raw =
					'{\n  "ref": "refs/heads/main",\n  "note": "\\u003cb\\u003e"\n}\n';
				const sig = createHmac("sha256", secret).update(raw).digest("hex");
				const okRes = await sendHttpRequest(port, {
					headers: {
						"content-type": "application/json",
						"content-length": String(Buffer.byteLength(raw)),
						"x-gitea-event": "push",
						"x-github-event": "push",
						"x-gitea-signature": sig,
					},
					writeBody: (clientReq) => {
						clientReq.end(raw);
					},
				});
				expect(okRes.statusCode).toBe(200);
				expect(JSON.parse(okRes.body)).toEqual({
					ok: true,
					ref: "refs/heads/main",
				});

				const badRes = await sendHttpRequest(port, {
					headers: {
						"content-type": "application/json",
						"content-length": String(Buffer.byteLength(raw)),
						"x-gitea-event": "push",
						"x-gitea-signature": "00",
					},
					writeBody: (clientReq) => {
						clientReq.end(raw);
					},
				});
				expect(badRes.statusCode).toBe(401);

				mode = "unreadable";
				const undecryptableRes = await sendHttpRequest(port, {
					headers: {
						"content-type": "application/json",
						"content-length": String(Buffer.byteLength(raw)),
						"x-gitea-event": "push",
						"x-gitea-signature": sig,
					},
					writeBody: (clientReq) => {
						clientReq.end(raw);
					},
				});
				expect(undecryptableRes.statusCode).toBe(412);
			},
		);
	});

	it("delivers HTTP 413 (not ECONNRESET) for oversized Content-Length and oversized chunked body", async () => {
		await withHttpServer(
			async (req, res) => {
				if (deployWebhook.rejectNonPostDeployWebhook(req, res)) return;
				if (await deployWebhook.readDeployWebhookBody(req, res)) return;
				res.statusCode = 200;
				res.end('{"ok":true}');
			},
			async (port) => {
				// 1) Oversized Content-Length (fast-fail before reading body)
				const declaredTooLarge = await sendHttpRequest(port, {
					headers: {
						"content-type": "application/json",
						"content-length": String(
							deployWebhook.DEPLOY_WEBHOOK_BODY_LIMIT + 1024,
						),
					},
					writeBody: (clientReq) => {
						clientReq.write("x".repeat(4096));
					},
				});
				expect(declaredTooLarge.statusCode).toBe(413);
				expect(declaredTooLarge.headers.connection).toBe("close");
				expect(JSON.parse(declaredTooLarge.body)).toEqual({
					message: "Request body too large",
				});

				// 2) Oversized chunked transfer (no Content-Length) > 25 MiB
				const oneMiB = Buffer.alloc(1024 * 1024, 0x7a);
				const chunkedTooLarge = await sendHttpRequest(port, {
					headers: {
						"content-type": "application/json",
						"transfer-encoding": "chunked",
					},
					writeBody: (clientReq) => {
						let sent = 0;
						const pushNext = () => {
							while (sent < 27 && !clientReq.destroyed) {
								sent++;
								if (!clientReq.write(oneMiB)) {
									clientReq.once("drain", pushNext);
									return;
								}
							}
							if (!clientReq.destroyed) {
								clientReq.end();
							}
						};
						pushNext();
					},
				});
				expect(chunkedTooLarge.statusCode).toBe(413);
				expect(chunkedTooLarge.headers.connection).toBe("close");
				expect(JSON.parse(chunkedTooLarge.body)).toEqual({
					message: "Request body too large",
				});
			},
		);
	});
});
