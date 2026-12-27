import fs from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import path from "node:path";

const MIME_TYPES: Record<string, string> = {
	".html": "text/html; charset=utf-8",
	".js": "text/javascript; charset=utf-8",
	".mjs": "text/javascript; charset=utf-8",
	".css": "text/css; charset=utf-8",
	".json": "application/json; charset=utf-8",
	".svg": "image/svg+xml",
	".png": "image/png",
	".jpg": "image/jpeg",
	".jpeg": "image/jpeg",
	".gif": "image/gif",
	".webp": "image/webp",
	".avif": "image/avif",
	".ico": "image/x-icon",
	".txt": "text/plain; charset=utf-8",
	".woff": "font/woff",
	".woff2": "font/woff2",
	".ttf": "font/ttf",
	".map": "application/json; charset=utf-8",
	".wasm": "application/wasm",
	".webmanifest": "application/manifest+json",
};

const acceptsEncoding = (
	header: string | string[] | undefined,
	encoding: "br" | "gzip",
) => {
	const raw = Array.isArray(header) ? header.join(",") : (header ?? "");
	for (const part of raw.split(",")) {
		const [token, ...params] = part.trim().toLowerCase().split(";");
		if (token?.trim() !== encoding) continue;
		const qParam = params.find((p) => p.trim().startsWith("q="));
		if (!qParam) return true;
		const q = Number.parseFloat(qParam.trim().slice(2));
		return Number.isFinite(q) && q > 0;
	}
	return false;
};

const tryStatFile = (filePath: string): fs.Stats | null => {
	try {
		const stat = fs.statSync(filePath);
		return stat.isFile() ? stat : null;
	} catch {
		return null;
	}
};

export interface StaticHandler {
	(req: IncomingMessage, res: ServerResponse, url: URL): void;
	tryServe: (req: IncomingMessage, res: ServerResponse, url: URL) => boolean;
}

export const createStaticHandler = (distDir: string): StaticHandler => {
	const resolvedDistDir = path.resolve(distDir);
	const distPrefix = resolvedDistDir.endsWith(path.sep)
		? resolvedDistDir
		: `${resolvedDistDir}${path.sep}`;

	const serveInternal = (
		req: IncomingMessage,
		res: ServerResponse,
		url: URL,
		notFoundIsFallback: boolean,
	): boolean => {
		if (req.method !== "GET" && req.method !== "HEAD") {
			if (notFoundIsFallback) return false;
			res.writeHead(404).end();
			return true;
		}

		let pathname: string;
		try {
			pathname = decodeURIComponent(url.pathname);
		} catch {
			res.writeHead(400, { "content-type": "text/plain" }).end("Bad Request");
			return true;
		}

		const relativePath = pathname.replace(/^\/+/, "");
		const filePath = path.resolve(resolvedDistDir, relativePath);
		if (!filePath.startsWith(distPrefix)) {
			res.writeHead(403).end();
			return true;
		}

		if (filePath.endsWith(".br") || filePath.endsWith(".gz")) {
			res.writeHead(404).end();
			return true;
		}

		const baseStat = tryStatFile(filePath);
		if (!baseStat) {
			if (notFoundIsFallback) return false;
			res.writeHead(404).end();
			return true;
		}

		let servedPath = filePath;
		let servedStat = baseStat;
		let contentEncoding: "br" | "gzip" | undefined;

		// Range requests expect uncompressed byte offsets from the original file.
		if (!req.headers.range) {
			if (acceptsEncoding(req.headers["accept-encoding"], "br")) {
				const brPath = `${filePath}.br`;
				const brStat = tryStatFile(brPath);
				if (brStat) {
					servedPath = brPath;
					servedStat = brStat;
					contentEncoding = "br";
				}
			}
			if (
				!contentEncoding &&
				acceptsEncoding(req.headers["accept-encoding"], "gzip")
			) {
				const gzPath = `${filePath}.gz`;
				const gzStat = tryStatFile(gzPath);
				if (gzStat) {
					servedPath = gzPath;
					servedStat = gzStat;
					contentEncoding = "gzip";
				}
			}
		}

		const cacheControl = pathname.startsWith("/assets/")
			? "public, max-age=31536000, immutable"
			: "public, max-age=0, must-revalidate";
		const etagSuffix = contentEncoding ? `-${contentEncoding}` : "";
		const etag = `W/"${servedStat.size.toString(16)}-${Math.trunc(servedStat.mtimeMs).toString(16)}${etagSuffix}"`;

		const headers: Record<string, string | number> = {
			"content-type":
				MIME_TYPES[path.extname(filePath).toLowerCase()] ??
				"application/octet-stream",
			"content-length": servedStat.size,
			"cache-control": cacheControl,
			vary: "Accept-Encoding",
			etag,
			...(contentEncoding ? { "content-encoding": contentEncoding } : {}),
		};

		if (req.headers["if-none-match"] === etag) {
			res.writeHead(304, {
				"cache-control": cacheControl,
				vary: "Accept-Encoding",
				etag,
			});
			res.end();
			return true;
		}

		res.writeHead(200, headers);
		if (req.method === "HEAD") {
			res.end();
			return true;
		}

		const stream = fs.createReadStream(servedPath);
		stream.on("error", (error) => {
			console.error("Static file stream error", error);
			if (!res.headersSent) {
				res.writeHead(500, { "content-type": "text/plain" });
				res.end("Internal Server Error");
			} else {
				res.destroy();
			}
		});
		res.on("close", () => {
			if (!stream.destroyed) {
				stream.destroy();
			}
		});
		stream.pipe(res);
		return true;
	};

	const handler = ((req: IncomingMessage, res: ServerResponse, url: URL) => {
		serveInternal(req, res, url, false);
	}) as StaticHandler;

	handler.tryServe = (req: IncomingMessage, res: ServerResponse, url: URL) =>
		serveInternal(req, res, url, true);

	return handler;
};
