import { readFile } from "node:fs/promises";
import path from "node:path";
import { TRPCError } from "@trpc/server";
import {
	getAgeRecipientsValidationError,
	parseAgeRecipientLines,
} from "../../db/validations/destination";
import {
	AGE_RELEASE_ARCHIVES,
	PINNED_VERSIONS,
} from "../../setup/component-versions";
import {
	ExecError,
	execAsyncRemote,
	execFileAsync,
} from "../process/execAsync";
import { quoteShellArgs, quoteShellArgument } from "../shell";

export const AGE_BINARY_PATH = "/usr/local/bin/age";
export const AGE_LIB_DIR = "/usr/local/lib/dokploy/age";
export const AGE_MISSING_EXIT_CODE = 78;
export const AGE_MISSING_MARKER = "__DOKPLOY_AGE_MISSING__";
export const AGE_FILE_EXTENSION = ".age";

const AGE_SECRET_KEY_LINE_PATTERN = /^AGE-SECRET-KEY-(PQ-)?1[0-9A-Z]+$/;
const SHA256_HEX_PATTERN = /^[0-9a-f]{64}$/;

export type AgeArch = keyof typeof AGE_RELEASE_ARCHIVES;

export const isAgeBackupFile = (filePath: string) =>
	filePath.trim().endsWith(AGE_FILE_EXTENSION);

export const parseAgeRecipients = (raw?: string | null): string[] =>
	parseAgeRecipientLines(raw);

export const normalizeAgeRecipientsText = (
	raw?: string | null,
): string | null => {
	const recipients = parseAgeRecipients(raw);
	return recipients.length > 0 ? recipients.join("\n") : null;
};

export const hasAgeRecipients = (
	destination?: { ageRecipients?: string | null } | null,
): boolean => parseAgeRecipients(destination?.ageRecipients).length > 0;

export const validateAgeRecipientsSync = (
	raw?: string | null,
): { normalized: string | null; recipients: string[] } => {
	const recipients = parseAgeRecipients(raw);
	if (recipients.length === 0) {
		return { normalized: null, recipients: [] };
	}
	const error = getAgeRecipientsValidationError(raw);
	if (error) {
		throw new TRPCError({
			code: "BAD_REQUEST",
			message: error,
		});
	}
	return { normalized: recipients.join("\n"), recipients };
};

export const validateAndNormalizeAgeRecipients = async (
	raw?: string | null,
): Promise<string | null> => {
	const { normalized, recipients } = validateAgeRecipientsSync(raw);
	if (!normalized) {
		return null;
	}
	try {
		await execFileAsync(
			AGE_BINARY_PATH,
			[
				...recipients.flatMap((recipient) => ["-r", recipient]),
				"-o",
				"/dev/null",
			],
			{
				input: "",
				timeoutMs: 10_000,
				env: { ...process.env, AGE_PQC_REQUIRED: "YES" },
			},
		);
	} catch (error) {
		const detail = error instanceof Error ? error.message : String(error);
		throw new TRPCError({
			code: "BAD_REQUEST",
			message: `Invalid age recipients: ${detail}`,
			cause: error,
		});
	}
	return normalized;
};

export const normalizeAgeSecretKey = (raw: string): string => {
	const keys: string[] = [];
	for (const rawLine of raw.split(/\r?\n/)) {
		const line = rawLine.trim();
		if (!line || line.startsWith("#")) {
			continue;
		}
		if (!AGE_SECRET_KEY_LINE_PATTERN.test(line)) {
			throw new TRPCError({
				code: "BAD_REQUEST",
				message:
					"Invalid age secret key format. Expected AGE-SECRET-KEY-PQ-1... or AGE-SECRET-KEY-1...",
			});
		}
		keys.push(line);
	}
	if (keys.length === 0) {
		throw new TRPCError({
			code: "BAD_REQUEST",
			message: "Age secret key is required",
		});
	}
	return keys.join("\n");
};

export const buildAgeVersionPreflight = () => `
if [ ! -x ${AGE_BINARY_PATH} ] || [ "$(${AGE_BINARY_PATH} --version </dev/null 2>/dev/null | head -n 1 | sed 's/^v//')" != "${PINNED_VERSIONS.age}" ]; then
	echo "${AGE_MISSING_MARKER}" >&2
	exit ${AGE_MISSING_EXIT_CODE}
fi
`;

export const isAgeMissingError = (error: unknown): boolean =>
	error instanceof ExecError &&
	error.exitCode === AGE_MISSING_EXIT_CODE &&
	Boolean(
		error.stderr?.includes(AGE_MISSING_MARKER) ||
			error.stdout?.includes(AGE_MISSING_MARKER),
	);

export const buildAgeGithubInstallCommand = () => `
(
set -eu
if [ "$(id -u)" -eq 0 ]; then SUDO_CMD=""; else SUDO_CMD="sudo"; fi
if [ -x ${AGE_BINARY_PATH} ] && [ "$(${AGE_BINARY_PATH} --version </dev/null 2>/dev/null | head -n 1 | sed 's/^v//')" = "${PINNED_VERSIONS.age}" ]; then
	echo "age v${PINNED_VERSIONS.age} already installed ✅"
else
	case "$(uname -m)" in
		x86_64 | amd64)
			AGE_URL=${quoteShellArgument(AGE_RELEASE_ARCHIVES.amd64.url)}
			AGE_SUM=${quoteShellArgument(AGE_RELEASE_ARCHIVES.amd64.sha256)}
			;;
		aarch64 | arm64)
			AGE_URL=${quoteShellArgument(AGE_RELEASE_ARCHIVES.arm64.url)}
			AGE_SUM=${quoteShellArgument(AGE_RELEASE_ARCHIVES.arm64.sha256)}
			;;
		*)
			echo "Error: unsupported architecture $(uname -m) for age v${PINNED_VERSIONS.age}" >&2
			exit 1
			;;
	esac
	AGE_TMP="$(mktemp -d)"
	trap 'rm -rf "$AGE_TMP"' EXIT
	if ! curl -fsSL --connect-timeout 20 --max-time 180 --retry 2 -o "$AGE_TMP/age.tgz" "$AGE_URL"; then
		echo "Error: failed to download age v${PINNED_VERSIONS.age} from GitHub" >&2
		exit 1
	fi
	echo "$AGE_SUM  $AGE_TMP/age.tgz" | sha256sum -c -
	tar -xzf "$AGE_TMP/age.tgz" -C "$AGE_TMP" age/age
	$SUDO_CMD install -d -m 0755 /usr/local/bin
	$SUDO_CMD install -m 0755 "$AGE_TMP/age/age" ${AGE_BINARY_PATH}
	if [ "$(${AGE_BINARY_PATH} --version </dev/null 2>/dev/null | head -n 1 | sed 's/^v//')" != "${PINNED_VERSIONS.age}" ]; then
		echo "Error: installed age binary did not report v${PINNED_VERSIONS.age}" >&2
		exit 1
	fi
	echo "age v${PINNED_VERSIONS.age} installed ✅"
fi
)
`;

const resolveAgeArch = (unameOutput: string): AgeArch => {
	const raw = unameOutput.trim();
	if (raw === "x86_64" || raw === "amd64") {
		return "amd64";
	}
	if (raw === "aarch64" || raw === "arm64") {
		return "arm64";
	}
	throw new Error(
		`Unsupported architecture "${raw}" for age v${PINNED_VERSIONS.age}`,
	);
};

const buildAgeSshUploadCommand = (expectedSha256: string) => `
set -eu
if [ "$(id -u)" -eq 0 ]; then SUDO_CMD=""; else SUDO_CMD="sudo"; fi
AGE_TMP="$(mktemp -d)"
trap 'rm -rf "$AGE_TMP"' EXIT
cat > "$AGE_TMP/age"
echo "${expectedSha256}  $AGE_TMP/age" | sha256sum -c -
$SUDO_CMD install -d -m 0755 /usr/local/bin
$SUDO_CMD install -m 0755 "$AGE_TMP/age" ${AGE_BINARY_PATH}
[ "$(${AGE_BINARY_PATH} --version 2>/dev/null | head -n 1 | sed 's/^v//')" = "${PINNED_VERSIONS.age}" ]
echo "age v${PINNED_VERSIONS.age} installed from panel bundle ✅"
`;

const IN_FLIGHT_ENSURE_AGE_SYMBOL = Symbol.for("dokploy.inFlightEnsureAge");

// Singleflight map on globalThis prevents concurrent backups across module reloads from racing to install age.
const getInFlightEnsureAge = (): Map<string, Promise<void>> => {
	const holder = globalThis as Record<
		symbol,
		Map<string, Promise<void>> | undefined
	>;
	let map = holder[IN_FLIGHT_ENSURE_AGE_SYMBOL];
	if (!map) {
		map = new Map<string, Promise<void>>();
		holder[IN_FLIGHT_ENSURE_AGE_SYMBOL] = map;
	}
	return map;
};

const installAgeOnRemoteServer = async (
	serverId: string,
	onData?: (data: string) => void,
) => {
	let githubError: unknown;
	try {
		await execAsyncRemote(
			serverId,
			`set -eu\n${buildAgeGithubInstallCommand()}`,
			onData,
		);
		return;
	} catch (error) {
		githubError = error;
		onData?.(
			"Could not install age from GitHub; uploading bundled binary from panel...\n",
		);
	}

	try {
		const { stdout: archOutput } = await execAsyncRemote(serverId, "uname -m");
		const arch = resolveAgeArch(archOutput);
		const binPath = path.join(AGE_LIB_DIR, arch, "age");
		const sumPath = path.join(AGE_LIB_DIR, arch, "age.sha256");
		const [binary, rawSum] = await Promise.all([
			readFile(binPath),
			readFile(sumPath, "utf8"),
		]);
		const expectedSha256 = rawSum.trim().split(/\s+/)[0] ?? "";
		if (!SHA256_HEX_PATTERN.test(expectedSha256)) {
			throw new Error(`Invalid bundled age sha256 at ${sumPath}`);
		}
		await execAsyncRemote(
			serverId,
			buildAgeSshUploadCommand(expectedSha256),
			onData,
			{ input: binary },
		);
	} catch (fallbackError) {
		const ghMsg =
			githubError instanceof Error ? githubError.message : String(githubError);
		const fbMsg =
			fallbackError instanceof Error
				? fallbackError.message
				: String(fallbackError);
		throw new ExecError(
			`Failed to install age v${PINNED_VERSIONS.age} on server ${serverId} (GitHub: ${ghMsg}; panel fallback: ${fbMsg})`,
			{
				command: "ensureAge",
				stderr: `GitHub install failed: ${ghMsg}\nPanel bundle fallback failed: ${fbMsg}`,
				serverId,
			},
		);
	}
};

export const ensureAge = async (
	serverId: string | null | undefined,
	onData?: (data: string) => void,
): Promise<void> => {
	if (!serverId) {
		return;
	}
	const inFlightEnsureAge = getInFlightEnsureAge();
	const existing = inFlightEnsureAge.get(serverId);
	if (existing) {
		return existing;
	}
	const promise = installAgeOnRemoteServer(serverId, onData).finally(() => {
		inFlightEnsureAge.delete(serverId);
	});
	inFlightEnsureAge.set(serverId, promise);
	return promise;
};

export const buildAgeEncryptPipeCommand = (
	recipients: readonly string[],
	outputPath?: string,
) => {
	if (recipients.length === 0) {
		throw new Error("At least one age recipient is required");
	}
	const args = recipients.flatMap((recipient) => ["-r", recipient]);
	if (outputPath) {
		args.push("-o", outputPath);
	}
	return `AGE_PQC_REQUIRED=YES ${quoteShellArgs([AGE_BINARY_PATH, ...args])}`;
};

export const buildAgeStreamUpload = ({
	recipients,
	bucketDestination,
	buildRcat,
	buildDelete,
}: {
	recipients: readonly string[];
	bucketDestination: string;
	buildRcat: (objectPath: string) => string;
	buildDelete: (objectPath: string) => string;
}) => {
	if (recipients.length === 0) {
		return {
			encrypted: false,
			objectPath: bucketDestination,
			uploadCommand: buildRcat(bucketDestination),
			deleteCommand: buildDelete(bucketDestination),
		};
	}
	const objectPath = `${bucketDestination}${AGE_FILE_EXTENSION}`;
	return {
		encrypted: true,
		objectPath,
		uploadCommand: `${buildAgeEncryptPipeCommand(recipients)} | ${buildRcat(objectPath)}`,
		deleteCommand: buildDelete(objectPath),
	};
};

// Decrypts an S3 stream directly into a temp file (1x disk) so wrong keys fail
// on the header before any destructive restore step runs, and age's error is
// reported instead of rclone's SIGPIPE noise.
export const buildAgeStreamDecryptSnippet = ({
	rcloneCatCommand,
	workDirVar,
	outputPathExpr,
}: {
	rcloneCatCommand: string;
	workDirVar: string;
	outputPathExpr: string;
}) => `
${buildAgeVersionPreflight()}
AGE_KEY=$(cat)
if [ -z "$AGE_KEY" ]; then
	echo "Missing age decryption key" >&2
	exit 1
fi
AGE_ERR="$${workDirVar}/age.err"
RCLONE_ERR="$${workDirVar}/rclone.err"
set +e
( ${rcloneCatCommand} </dev/null 2>"$RCLONE_ERR" ) | AGE_PQC_REQUIRED=ALLOW_ONLY_DECRYPT ${AGE_BINARY_PATH} -d -i <(printf '%s\\n' "$AGE_KEY") -o ${outputPathExpr} 2>"$AGE_ERR"
AGE_PIPE_STATUS=("\${PIPESTATUS[@]}")
set -e
unset AGE_KEY
exec </dev/null
RCLONE_EXIT="\${AGE_PIPE_STATUS[0]:-1}"
AGE_EXIT="\${AGE_PIPE_STATUS[1]:-1}"
if [ "$AGE_EXIT" -ne 0 ]; then
	cat "$AGE_ERR" >&2
	if [ "$RCLONE_EXIT" -ne 0 ] && [ "$RCLONE_EXIT" -ne 141 ] && [ -s "$RCLONE_ERR" ]; then
		cat "$RCLONE_ERR" >&2
	fi
	exit "$AGE_EXIT"
fi
if [ "$RCLONE_EXIT" -ne 0 ]; then
	cat "$RCLONE_ERR" >&2
	exit "$RCLONE_EXIT"
fi
`;

// GNU tar exits 1 when a file changes on a live volume; handling that inside
// the container preserves real docker run failures (exit 125-127).
export const buildAgeVolumeEncryptCommand = ({
	recipients,
	quotedVolumeMount,
	quotedOutputPath,
	outputPath,
}: {
	recipients: readonly string[];
	quotedVolumeMount: string;
	quotedOutputPath: string;
	outputPath: string;
}) => {
	const tarInner = quoteShellArgument(
		'cd /volume_data && tar cf - . || { rc=$?; [ "$rc" -eq 1 ] && exit 0; exit "$rc"; }',
	);
	const agePipe = buildAgeEncryptPipeCommand(recipients, outputPath);
	return `set -o pipefail
	mkdir -p "$(dirname ${quotedOutputPath})"
	docker run --rm -v ${quotedVolumeMount} ubuntu bash -c ${tarInner} | ${agePipe}`;
};

export const encryptFileWithAge = async (
	inputPath: string,
	outputPath: string,
	recipients: readonly string[],
): Promise<void> => {
	if (recipients.length === 0) {
		throw new Error("At least one age recipient is required");
	}
	await execFileAsync(
		AGE_BINARY_PATH,
		[
			...recipients.flatMap((recipient) => ["-r", recipient]),
			"-o",
			outputPath,
			inputPath,
		],
		{
			env: { ...process.env, AGE_PQC_REQUIRED: "YES" },
		},
	);
};

export const decryptFileWithAge = async (
	inputPath: string,
	outputPath: string,
	secretKey: string,
): Promise<void> => {
	const input = secretKey.endsWith("\n") ? secretKey : `${secretKey}\n`;
	await execFileAsync(
		AGE_BINARY_PATH,
		["-d", "-i", "-", "-o", outputPath, inputPath],
		{
			input,
			env: { ...process.env, AGE_PQC_REQUIRED: "ALLOW_ONLY_DECRYPT" },
		},
	);
};
