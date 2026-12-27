import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { brotliCompressSync, gzipSync } from "node:zlib";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createStaticHandler } from "../../server/static";

const request = (
	port: number,
	rawPath: string,
	headers: http.OutgoingHttpHeaders = {},
	method = "GET",
) =>
	new Promise<{
		status: number;
		headers: http.IncomingHttpHeaders;
		body: Buffer;
	}>((resolve, reject) => {
		const req = http.request(
			{ hostname: "127.0.0.1", port, path: rawPath, method, headers },
			(res) => {
				const chunks: Buffer[] = [];
				res.on("data", (chunk: Buffer) => chunks.push(chunk));
				res.on("end", () =>
					resolve({
						status: res.statusCode ?? 0,
						headers: res.headers,
						body: Buffer.concat(chunks),
					}),
				);
			},
		);
		req.on("error", reject);
		req.end();
	});

describe("server/static precompressed asset serving", () => {
	let distDir: string;
	let siblingDir: string;
	let server: http.Server;
	let port: number;
	let jsRaw: Buffer;
	let jsBr: Buffer;
	let jsGz: Buffer;

	beforeEach(async () => {
		distDir = fs.mkdtempSync(path.join(os.tmpdir(), "dokploy-static-"));
		siblingDir = `${distDir}-secret`;
		fs.mkdirSync(path.join(distDir, "assets"), { recursive: true });
		fs.mkdirSync(siblingDir, { recursive: true });

		jsRaw = Buffer.from(`console.log("${"a".repeat(2048)}");\n`);
		jsBr = brotliCompressSync(jsRaw);
		jsGz = gzipSync(jsRaw);

		fs.writeFileSync(path.join(distDir, "assets", "app.js"), jsRaw);
		fs.writeFileSync(path.join(distDir, "assets", "app.js.br"), jsBr);
		fs.writeFileSync(path.join(distDir, "assets", "app.js.gz"), jsGz);
		fs.writeFileSync(path.join(distDir, "assets", "gzonly.js"), jsRaw);
		fs.writeFileSync(path.join(distDir, "assets", "gzonly.js.gz"), jsGz);
		fs.writeFileSync(path.join(siblingDir, "leak.txt"), "top-secret");

		const handler = createStaticHandler(distDir);
		server = http.createServer((req, res) => {
			let url: URL;
			try {
				url = new URL(req.url ?? "/", "http://127.0.0.1");
			} catch {
				res.writeHead(400).end();
				return;
			}
			handler(req, res, url);
		});
		await new Promise<void>((resolve) =>
			server.listen(0, "127.0.0.1", () => resolve()),
		);
		port = (server.address() as AddressInfo).port;
	});

	afterEach(async () => {
		vi.restoreAllMocks();
		await new Promise<void>((resolve) => server.close(() => resolve()));
		fs.rmSync(distDir, { recursive: true, force: true });
		fs.rmSync(siblingDir, { recursive: true, force: true });
	});

	it("prefers .br over .gz over identity with matching Content-Length, Vary and Content-Type", async () => {
		const brRes = await request(port, "/assets/app.js", {
			"accept-encoding": "gzip, deflate, br",
		});
		expect(brRes.status).toBe(200);
		expect(brRes.headers["content-encoding"]).toBe("br");
		expect(brRes.headers["content-length"]).toBe(String(jsBr.length));
		expect(brRes.headers["content-type"]).toBe(
			"text/javascript; charset=utf-8",
		);
		expect(brRes.headers.vary).toBe("Accept-Encoding");
		expect(brRes.headers.etag).toMatch(/-br"$/);
		expect(brRes.body.equals(jsBr)).toBe(true);

		const gzRes = await request(port, "/assets/gzonly.js", {
			"accept-encoding": "br, gzip",
		});
		expect(gzRes.status).toBe(200);
		expect(gzRes.headers["content-encoding"]).toBe("gzip");
		expect(gzRes.headers["content-length"]).toBe(String(jsGz.length));
		expect(gzRes.headers.vary).toBe("Accept-Encoding");
		expect(gzRes.headers.etag).toMatch(/-gzip"$/);
		expect(gzRes.body.equals(jsGz)).toBe(true);

		const rawRes = await request(port, "/assets/app.js", {
			"accept-encoding": "br;q=0, gzip;q=0",
		});
		expect(rawRes.status).toBe(200);
		expect(rawRes.headers["content-encoding"]).toBeUndefined();
		expect(rawRes.headers["content-length"]).toBe(String(jsRaw.length));
		expect(rawRes.headers.vary).toBe("Accept-Encoding");
		expect(rawRes.body.equals(jsRaw)).toBe(true);
	});

	it("returns 304 for matching encoding-specific ETag", async () => {
		const brRes = await request(port, "/assets/app.js", {
			"accept-encoding": "br",
		});
		const etag = brRes.headers.etag;
		expect(etag).toBeDefined();

		const notModified = await request(port, "/assets/app.js", {
			"accept-encoding": "br",
			"if-none-match": etag,
		});
		expect(notModified.status).toBe(304);
		expect(notModified.headers.vary).toBe("Accept-Encoding");
		expect(notModified.headers.etag).toBe(etag);
		expect(notModified.body.length).toBe(0);

		const differentEncoding = await request(port, "/assets/app.js", {
			"accept-encoding": "gzip",
			"if-none-match": etag,
		});
		expect(differentEncoding.status).toBe(200);
		expect(differentEncoding.headers["content-encoding"]).toBe("gzip");
	});

	it("falls back to uncompressed file when Range header is present", async () => {
		const res = await request(port, "/assets/app.js", {
			"accept-encoding": "br, gzip",
			range: "bytes=0-15",
		});
		expect(res.status).toBe(200);
		expect(res.headers["content-encoding"]).toBeUndefined();
		expect(res.headers["content-length"]).toBe(String(jsRaw.length));
		expect(res.body.equals(jsRaw)).toBe(true);
	});

	it("blocks direct requests for .br and .gz sidecars with 404", async () => {
		const brDirect = await request(port, "/assets/app.js.br");
		const gzDirect = await request(port, "/assets/app.js.gz");
		expect(brDirect.status).toBe(404);
		expect(gzDirect.status).toBe(404);
	});

	it("enforces path.sep boundary with 403 against sibling-prefix traversal", () => {
		const handler = createStaticHandler(distDir);
		const siblingName = path.basename(siblingDir);
		let statusCode = 0;
		const res = {
			writeHead(code: number) {
				statusCode = code;
				return res;
			},
			end() {
				return res;
			},
		} as unknown as http.ServerResponse;
		const req = { method: "GET", headers: {} } as http.IncomingMessage;

		handler(req, res, new URL(`http://127.0.0.1/../${siblingName}/leak.txt`));
		// new URL normalizes `..`; test with encoded traversal as received in pathname
		handler(req, res, {
			pathname: `/../${siblingName}/leak.txt`,
		} as unknown as URL);

		expect(statusCode).toBe(403);
	});

	it("returns 400 on malformed percent-encoding (URIError)", () => {
		const handler = createStaticHandler(distDir);
		let statusCode = 0;
		let body = "";
		const res = {
			writeHead(code: number) {
				statusCode = code;
				return res;
			},
			end(chunk?: string) {
				if (chunk) body += chunk;
				return res;
			},
		} as unknown as http.ServerResponse;

		handler({ method: "GET", headers: {} } as http.IncomingMessage, res, {
			pathname: "/assets/%E0%A4%A",
		} as unknown as URL);

		expect(statusCode).toBe(400);
		expect(body).toBe("Bad Request");
	});

	it("handles read stream errors without crashing the server", async () => {
		vi.spyOn(console, "error").mockImplementation(() => {});
		const fakeStream = new PassThrough();
		vi.spyOn(fs, "createReadStream").mockReturnValueOnce(
			fakeStream as unknown as fs.ReadStream,
		);

		const responsePromise = request(port, "/assets/app.js");
		await vi.waitFor(() => expect(fakeStream.listenerCount("error")).toBe(1));
		fakeStream.emit("error", new Error("disk read failure"));

		await expect(responsePromise).rejects.toThrow();
		const healthy = await request(port, "/assets/app.js");
		expect(healthy.status).toBe(200);
	});
});
