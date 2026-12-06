import { spawnSync } from "node:child_process";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { PINNED_VERSIONS } from "@dokploy/server/setup/component-versions";
import {
	RCLONE_DOWNLOAD_BASES,
	rcloneInstallCommand,
} from "@dokploy/server/setup/server-setup";
import { describe, expect, it } from "vitest";

const VERSION = PINNED_VERSIONS.rclone;
const RCLONE_ORG = `https://downloads.rclone.org/v${VERSION}`;
const GITHUB = `https://github.com/rclone/rclone/releases/download/v${VERSION}`;

const installer = readFileSync(
	path.join(
		path.dirname(fileURLToPath(import.meta.url)),
		"../../../../install-agenthits.sh",
	),
	"utf8",
);
const installerFunction = (name: string) => {
	const start = installer.indexOf(`\n${name}() {`) + 1;
	return installer.slice(start, installer.indexOf("\n}\n", start) + 3);
};

const resolveBin = (name: string) =>
	spawnSync("sh", ["-c", `command -v ${name}`], {
		encoding: "utf8",
	}).stdout.trim();

// The fake curl writes "<kind> <archive name> <url>" for an archive URL, and the fake
// unzip unpacks it into <dir>/<archive name>/: "zip" holds the binary, "partial" breaks
// after writing part of it, "empty" holds no binary. The installed file names its source.
const FAKES: Record<string, string> = {
	curl: `#!/bin/sh
printf '%s\\n' "$*" >> "$CURL_ARGS_LOG"
url=""
out=""
while [ "$#" -gt 0 ]; do
	case "$1" in
		-o) out="$2"; shift ;;
		https://*) url="$1" ;;
	esac
	shift
done
printf 'curl %s\\n' "$url" >> "$CALL_LOG"
kind=zip
for mode in FAILS PAGE PARTIAL EMPTY; do
	eval "match=\\\${FAKE_CURL_\${mode}_FOR:-}"
	if [ -n "$match" ]; then
		case "$url" in *"$match"*) kind="$mode" ;; esac
	fi
done
name="\${url##*/}"
case "$kind" in
	FAILS) exit 28 ;;
	PAGE) printf '<html>blocked</html>\\n' > "$out" ;;
	PARTIAL) printf 'partial %s %s\\n' "\${name%.zip}" "$url" > "$out" ;;
	EMPTY) printf 'empty %s %s\\n' "\${name%.zip}" "$url" > "$out" ;;
	*) printf 'zip %s %s\\n' "\${name%.zip}" "$url" > "$out" ;;
esac
`,
	unzip: `#!/bin/sh
zip=""
dir=""
overwrite=0
while [ "$#" -gt 0 ]; do
	case "$1" in
		-d) dir="$2"; shift ;;
		-*o*) overwrite=1 ;;
		-*) ;;
		*) zip="$1" ;;
	esac
	shift
done
read -r kind name url < "$zip" || exit 9
case "$kind" in
	zip | partial | empty) ;;
	*) echo "unzip: $zip is not a zipfile" >&2; exit 9 ;;
esac
target="$dir/$name/rclone"
if [ -e "$target" ] && [ "$overwrite" != 1 ]; then
	# The real unzip asks on stdin here, and the SSH channel of the setup never answers.
	echo "replace $target? [y]es, [n]o, [A]ll, [N]one, [r]ename:" >&2
	exit 80
fi
mkdir -p "$dir/$name"
case "$kind" in
	zip) printf 'rclone from %s\\n' "$url" > "$target" ;;
	partial) printf 'part\\n' > "$target"; echo "unzip: bad CRC" >&2; exit 2 ;;
esac
`,
	install: `#!/bin/sh
if [ -n "$FAKE_INSTALL_FAILS" ]; then
	echo "install: cannot create regular file '$4': Read-only file system" >&2
	exit 1
fi
[ -f "$3" ] || exit 1
read -r line < "$3"
printf 'install %s %s %s\\n' "$2" "$4" "$line" >> "$CALL_LOG"
`,
	uname: `#!/bin/sh
echo "\${FAKE_ARCH:-x86_64}"
`,
};

type Arch = "amd64" | "arm64";
type Options = { arch?: Arch; withoutUnzip?: boolean };

const readLines = (file: string) =>
	existsSync(file) ? readFileSync(file, "utf8").trim().split("\n") : [];

const runScript = (
	script: string,
	env: Record<string, string>,
	{ withoutUnzip = false }: Options,
) => {
	const dir = mkdtempSync(path.join(tmpdir(), "dokploy-rclone-"));
	try {
		const binDir = path.join(dir, "bin");
		const tmp = path.join(dir, "tmp");
		mkdirSync(binDir);
		mkdirSync(tmp);
		for (const tool of ["bash", "mktemp", "rm", "mkdir"]) {
			symlinkSync(resolveBin(tool), path.join(binDir, tool));
		}
		for (const [name, body] of Object.entries(FAKES)) {
			if (name === "unzip" && withoutUnzip) continue;
			writeFileSync(path.join(dir, name), body);
			chmodSync(path.join(dir, name), 0o755);
		}
		const callLog = path.join(dir, "calls.log");
		const curlArgsLog = path.join(dir, "curl-args.log");
		const result = spawnSync(resolveBin("bash"), [], {
			input: script,
			encoding: "utf8",
			env: {
				...process.env,
				PATH: `${dir}:${binDir}`,
				TMPDIR: tmp,
				CALL_LOG: callLog,
				CURL_ARGS_LOG: curlArgsLog,
				...env,
			},
		});
		return {
			status: result.status,
			stderr: result.stderr,
			stdout: result.stdout,
			calls: readLines(callLog),
			curlArgs: readLines(curlArgsLog),
			leftovers: readdirSync(tmp),
		};
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
};

const targets = [
	{
		label: "server setup and component update",
		run: (env: Record<string, string>, options: Options = {}) =>
			runScript(
				["set -e", 'SUDO_CMD=""', rcloneInstallCommand()].join("\n"),
				{ ...env, FAKE_ARCH: options.arch === "arm64" ? "aarch64" : "x86_64" },
				options,
			),
		failure: "RClone was not installed.",
		noUnzip: "unzip is not installed",
	},
	{
		label: "install-agenthits.sh",
		run: (env: Record<string, string>, options: Options = {}) =>
			runScript(
				[
					"set -euo pipefail",
					`RCLONE_VERSION=${VERSION}`,
					installerFunction("command_exists"),
					installerFunction("install_rclone"),
					`install_rclone ${options.arch ?? "amd64"}`,
				].join("\n"),
				env,
				options,
			),
		failure: "rclone was not installed.",
		noUnzip: "no apt-get, dnf, zypper, pacman or apk was found",
	},
];

describe("rclone download sources", () => {
	it("tries downloads.rclone.org first and the GitHub release second", () => {
		expect(RCLONE_DOWNLOAD_BASES).toEqual([
			"https://downloads.rclone.org",
			"https://github.com/rclone/rclone/releases/download",
		]);
		expect(installerFunction("install_rclone")).toContain(
			`for base in ${RCLONE_DOWNLOAD_BASES.join(" ")}; do`,
		);
		expect(installer).toMatch(
			/if ! tool_version_matches "\$RCLONE_VERSION" rclone --version; then\s+install_rclone "\$arch"/,
		);
	});
});

describe.each(targets)(
	"rclone download in $label",
	({ run, failure, noUnzip }) => {
		const archive = (arch: Arch = "amd64") =>
			`rclone-v${VERSION}-linux-${arch}.zip`;
		const installedFrom = (url: string) =>
			`install 0755 /usr/bin/rclone rclone from ${url}`;

		it("installs from downloads.rclone.org when it answers", () => {
			const result = run({});

			expect(result.status).toBe(0);
			expect(result.calls).toEqual([
				`curl ${RCLONE_ORG}/${archive()}`,
				installedFrom(`${RCLONE_ORG}/${archive()}`),
			]);
			expect(result.leftovers).toEqual([]);
		});

		it("gives up on a source that does not connect in 20 s or stalls for 60 s", () => {
			const result = run({ FAKE_CURL_FAILS_FOR: "downloads.rclone.org" });

			expect(result.curlArgs).toHaveLength(2);
			for (const args of result.curlArgs) {
				expect(args).toMatch(/^-fsSL /);
				expect(args).toContain("--connect-timeout 20");
				expect(args).toContain("--speed-limit 1024 --speed-time 60");
			}
		});

		it.each([
			["cannot be reached", { FAKE_CURL_FAILS_FOR: "downloads.rclone.org" }],
			[
				"serves a page instead of the archive",
				{ FAKE_CURL_PAGE_FOR: "downloads.rclone.org" },
			],
			[
				"serves an archive that breaks while unpacking",
				{ FAKE_CURL_PARTIAL_FOR: "downloads.rclone.org" },
			],
			[
				"serves an archive without the binary",
				{ FAKE_CURL_EMPTY_FOR: "downloads.rclone.org" },
			],
		])(
			"installs from the GitHub release when downloads.rclone.org %s",
			(_label, env) => {
				const result = run(env);

				expect(result.status).toBe(0);
				expect(result.stderr).toContain(
					"could not be downloaded or unpacked from https://downloads.rclone.org.",
				);
				expect(result.calls).toEqual([
					`curl ${RCLONE_ORG}/${archive()}`,
					`curl ${GITHUB}/${archive()}`,
					installedFrom(`${GITHUB}/${archive()}`),
				]);
				expect(result.leftovers).toEqual([]);
			},
		);

		it("takes the arm64 archive on an arm64 host", () => {
			const result = run(
				{ FAKE_CURL_FAILS_FOR: "downloads.rclone.org" },
				{ arch: "arm64" },
			);

			expect(result.status).toBe(0);
			expect(result.calls.at(-1)).toBe(
				installedFrom(`${GITHUB}/${archive("arm64")}`),
			);
		});

		it("stops when neither source gives the archive", () => {
			const result = run({ FAKE_CURL_FAILS_FOR: "rclone" });

			expect(result.status).not.toBe(0);
			expect(result.stderr).toContain(
				`could not be downloaded or unpacked from downloads.rclone.org or GitHub; ${failure}`,
			);
			expect(result.calls.some((call) => call.startsWith("install "))).toBe(
				false,
			);
			expect(result.stdout).not.toContain("installed");
			expect(result.leftovers).toEqual([]);
		});

		it("stops and cleans up when the binary cannot be copied into place", () => {
			const result = run({ FAKE_INSTALL_FAILS: "1" });

			expect(result.status).not.toBe(0);
			expect(result.stderr).toContain(
				`could not be copied to /usr/bin/rclone; ${failure}`,
			);
			expect(result.stdout).not.toContain("installed");
			expect(result.leftovers).toEqual([]);
		});

		it("says that unzip is missing instead of blaming the download", () => {
			const result = run({}, { withoutUnzip: true });

			expect(result.status).not.toBe(0);
			expect(result.stderr).toContain(noUnzip);
			expect(result.stderr).not.toContain("could not be downloaded");
			expect(result.calls).toEqual([]);
		});
	},
);
