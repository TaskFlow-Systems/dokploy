import fs from "node:fs";
import path from "node:path";
import { brotliCompressSync, constants, gzipSync } from "node:zlib";

const COMPRESSIBLE_EXTENSIONS = new Set([
	".js",
	".css",
	".svg",
	".json",
	".wasm",
]);
const MIN_SIZE_BYTES = 1024;
const BROTLI_QUALITY = 5;
const GZIP_LEVEL = 9;

const resolveAssetsDir = (): string => {
	const fromApp = path.resolve(process.cwd(), "dist/client/assets");
	if (fs.existsSync(fromApp)) return fromApp;
	return path.resolve(process.cwd(), "apps/dokploy/dist/client/assets");
};

const collectFiles = (dir: string, out: string[] = []): string[] => {
	for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
		const fullPath = path.join(dir, entry.name);
		if (entry.isDirectory()) {
			collectFiles(fullPath, out);
		} else if (entry.isFile()) {
			out.push(fullPath);
		}
	}
	return out;
};

const formatKiB = (bytes: number) => `${(bytes / 1024).toFixed(1)} KiB`;

const assetsDir = resolveAssetsDir();
if (!fs.existsSync(assetsDir)) {
	console.log(
		`precompress-assets: directory not found, skipping (${assetsDir})`,
	);
	process.exit(0);
}

let filesProcessed = 0;
let brWritten = 0;
let gzWritten = 0;
let totalOriginal = 0;
let totalBr = 0;
let totalGz = 0;

for (const filePath of collectFiles(assetsDir)) {
	const ext = path.extname(filePath).toLowerCase();
	if (!COMPRESSIBLE_EXTENSIONS.has(ext)) continue;

	const stat = fs.statSync(filePath);
	if (stat.size <= MIN_SIZE_BYTES) continue;

	const content = fs.readFileSync(filePath);
	filesProcessed += 1;
	totalOriginal += content.length;

	const br = brotliCompressSync(content, {
		params: {
			[constants.BROTLI_PARAM_QUALITY]: BROTLI_QUALITY,
			[constants.BROTLI_PARAM_SIZE_HINT]: content.length,
		},
	});
	if (br.length < content.length) {
		fs.writeFileSync(`${filePath}.br`, br);
		brWritten += 1;
		totalBr += br.length;
	} else {
		totalBr += content.length;
	}

	const gz = gzipSync(content, { level: GZIP_LEVEL });
	if (gz.length < content.length) {
		fs.writeFileSync(`${filePath}.gz`, gz);
		gzWritten += 1;
		totalGz += gz.length;
	} else {
		totalGz += content.length;
	}
}

console.log(
	`precompress-assets: ${filesProcessed} files (${formatKiB(totalOriginal)}) -> br: ${brWritten} written (${formatKiB(totalBr)}), gz: ${gzWritten} written (${formatKiB(totalGz)})`,
);
