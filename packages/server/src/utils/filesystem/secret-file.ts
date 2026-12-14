import { randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { quoteShellArgument } from "../shell";

const getSecretTempTemplate = (targetPath: string): string => {
	const dir = path.posix.dirname(targetPath);
	const base = path.posix.basename(targetPath);
	const prefix = base.startsWith(".") ? base : `.${base}`;
	const tempName = `${prefix}.tmp.XXXXXX`;
	if (dir === ".") {
		return `./${tempName}`;
	}
	const joined = path.posix.join(dir, tempName);
	return joined.startsWith("/") ||
		joined.startsWith("./") ||
		joined.startsWith("../")
		? joined
		: `./${joined}`;
};

// Subshell isolates umask 077 and writes via a same-dir temp file + mv so
// newly created files start at 0600 and pre-existing 0644 targets tighten too.
export const buildSecretFileWriteCommand = (
	targetPath: string,
	content: string,
	options?: { executable?: boolean },
): string => {
	const encoded = Buffer.from(content, "utf8").toString("base64");
	const quotedTarget = quoteShellArgument(targetPath);
	const quotedTemplate = quoteShellArgument(getSecretTempTemplate(targetPath));
	const quotedEncoded = quoteShellArgument(encoded);
	const modeStep = options?.executable ? ' && chmod 700 "$tmp"' : "";

	return `(umask 077 && tmp=$(mktemp ${quotedTemplate}) && trap 'rm -f -- "$tmp"' EXIT && printf %s ${quotedEncoded} | base64 -d > "$tmp"${modeStep} && [ ! -d ${quotedTarget} ] && mv -f -- "$tmp" ${quotedTarget} && trap - EXIT)`;
};

// Reads payload from stdin so large or sensitive files stay out of shell argv.
export const buildSecretFileWriteFromStdinCommand = (
	targetPath: string,
): string => {
	const quotedTarget = quoteShellArgument(targetPath);
	const quotedTemplate = quoteShellArgument(getSecretTempTemplate(targetPath));

	return `(umask 077 && tmp=$(mktemp ${quotedTemplate}) && trap 'rm -f -- "$tmp"' EXIT && cat > "$tmp" && [ ! -d ${quotedTarget} ] && mv -f -- "$tmp" ${quotedTarget} && trap - EXIT)`;
};

// Exclusive create at 0600 + rename avoids any world-readable window and
// replaces the mode of a pre-existing target file.
export const writeSecretFileSync = (
	filePath: string,
	content: string | Buffer,
): void => {
	const dir = path.dirname(filePath);
	const base = path.basename(filePath);
	const prefix = base.startsWith(".") ? base : `.${base}`;
	const tmpPath = path.join(
		dir,
		`${prefix}.tmp.${randomBytes(6).toString("hex")}`,
	);
	const fd = fs.openSync(
		tmpPath,
		fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL,
		0o600,
	);
	try {
		try {
			fs.writeFileSync(fd, content);
		} finally {
			fs.closeSync(fd);
		}
		fs.renameSync(tmpPath, filePath);
	} catch (error) {
		try {
			fs.unlinkSync(tmpPath);
		} catch {}
		throw error;
	}
};
