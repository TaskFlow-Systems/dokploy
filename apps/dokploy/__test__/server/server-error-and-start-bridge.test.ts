import http from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import { handleRequestError } from "../../server/request-guards";
import { createStartBridge } from "../../server/start-bridge";

describe("handleRequestError (O5)", () => {
	afterEach(() => {
		vi.restoreAllMocks();
	});

	it("sends 500 text/plain when headers have not been sent", () => {
		vi.spyOn(console, "error").mockImplementation(() => {});
		const writeHead = vi.fn();
		const end = vi.fn();
		const destroy = vi.fn();
		const res = {
			headersSent: false,
			writeHead,
			end,
			destroy,
		} as unknown as http.ServerResponse;

		handleRequestError(res, "Request error", new Error("secret db password"));

		expect(writeHead).toHaveBeenCalledWith(500, {
			"content-type": "text/plain",
		});
		expect(end).toHaveBeenCalledWith("Internal Server Error");
		expect(destroy).not.toHaveBeenCalled();
	});

	it("destroys the response without writing headers when headersSent is true", () => {
		vi.spyOn(console, "error").mockImplementation(() => {});
		const writeHead = vi.fn(() => {
			throw new Error("ERR_HTTP_HEADERS_SENT");
		});
		const end = vi.fn();
		const destroy = vi.fn();
		const res = {
			headersSent: true,
			writeHead,
			end,
			destroy,
		} as unknown as http.ServerResponse;

		expect(() =>
			handleRequestError(res, "Request error", new Error("stream boom")),
		).not.toThrow();
		expect(writeHead).not.toHaveBeenCalled();
		expect(end).not.toHaveBeenCalled();
		expect(destroy).toHaveBeenCalledTimes(1);
	});
});

describe("createStartBridge stream safety", () => {
	let server: http.Server | undefined;

	afterEach(async () => {
		vi.restoreAllMocks();
		if (server) {
			await new Promise<void>((resolve) => server?.close(() => resolve()));
			server = undefined;
		}
	});

	it("forwards streaming responses and multiple Set-Cookie headers", async () => {
		const bridge = createStartBridge({
			fetch: async () => {
				const headers = new Headers();
				headers.set("content-type", "text/plain");
				headers.append("set-cookie", "a=1; Path=/");
				headers.append("set-cookie", "b=2; HttpOnly");
				return new Response(
					new ReadableStream({
						start(controller) {
							controller.enqueue(new TextEncoder().encode("hello "));
							controller.enqueue(new TextEncoder().encode("world"));
							controller.close();
						},
					}),
					{ status: 201, headers },
				);
			},
		});

		server = http.createServer((req, res) => {
			void bridge(req, res);
		});
		await new Promise<void>((resolve) =>
			server?.listen(0, "127.0.0.1", () => resolve()),
		);
		const { port } = server.address() as AddressInfo;

		const result = await new Promise<{
			status: number;
			setCookie: string[] | undefined;
			body: string;
		}>((resolve, reject) => {
			http
				.get(`http://127.0.0.1:${port}/test`, (res) => {
					const chunks: Buffer[] = [];
					res.on("data", (chunk: Buffer) => chunks.push(chunk));
					res.on("end", () =>
						resolve({
							status: res.statusCode ?? 0,
							setCookie: res.headers["set-cookie"],
							body: Buffer.concat(chunks).toString("utf8"),
						}),
					);
				})
				.on("error", reject);
		});

		expect(result.status).toBe(201);
		expect(result.setCookie).toEqual(["a=1; Path=/", "b=2; HttpOnly"]);
		expect(result.body).toBe("hello world");
	});

	it("cancels the upstream stream without crashing when the client disconnects mid-stream", async () => {
		vi.spyOn(console, "error").mockImplementation(() => {});
		let cancelled = false;
		let startedResolve: (() => void) | undefined;
		const started = new Promise<void>((resolve) => {
			startedResolve = resolve;
		});

		const bridge = createStartBridge({
			fetch: async () =>
				new Response(
					new ReadableStream({
						start(controller) {
							controller.enqueue(new TextEncoder().encode("first-chunk"));
							startedResolve?.();
						},
						cancel() {
							cancelled = true;
						},
					}),
					{ status: 200, headers: { "content-type": "text/plain" } },
				),
		});

		server = http.createServer((req, res) => {
			void bridge(req, res);
		});
		await new Promise<void>((resolve) =>
			server?.listen(0, "127.0.0.1", () => resolve()),
		);
		const { port } = server.address() as AddressInfo;

		const req = http.get(`http://127.0.0.1:${port}/stream`, (res) => {
			res.once("data", () => {
				req.destroy();
			});
		});
		req.on("error", () => {});

		await started;
		await vi.waitFor(() => expect(cancelled).toBe(true));
	});

	it("destroys the response without throwing when the upstream stream errors mid-body", async () => {
		vi.spyOn(console, "error").mockImplementation(() => {});
		const processErrors: unknown[] = [];
		const onUnhandled = (error: unknown) => processErrors.push(error);
		process.on("unhandledRejection", onUnhandled);

		try {
			const bridge = createStartBridge({
				fetch: async () =>
					new Response(
						new ReadableStream({
							start(controller) {
								controller.enqueue(new TextEncoder().encode("partial"));
								setTimeout(() => {
									controller.error(new Error("ssr crash"));
								}, 10);
							},
						}),
						{ status: 200, headers: { "content-type": "text/html" } },
					),
			});

			server = http.createServer((req, res) => {
				void bridge(req, res);
			});
			await new Promise<void>((resolve) =>
				server?.listen(0, "127.0.0.1", () => resolve()),
			);
			const { port } = server.address() as AddressInfo;

			await expect(
				new Promise<void>((resolve, reject) => {
					http
						.get(`http://127.0.0.1:${port}/boom`, (res) => {
							res.on("data", () => {});
							res.on("error", reject);
							res.on("end", () => resolve());
						})
						.on("error", reject);
				}),
			).rejects.toThrow();

			await new Promise((resolve) => setImmediate(resolve));
			expect(processErrors).toEqual([]);
		} finally {
			process.off("unhandledRejection", onUnhandled);
		}
	});
});
