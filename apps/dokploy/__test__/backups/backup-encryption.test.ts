import { createDecipheriv } from "node:crypto";
import type { Destination } from "@dokploy/server/services/destination";
import { redactRcloneCredentials } from "@dokploy/server/utils/backups/redact";
import {
	getDownloadRemote,
	getRcloneFlags,
	getS3Credentials,
	getUploadRemote,
} from "@dokploy/server/utils/backups/utils";
import { describe, expect, it } from "vitest";

const RCLONE_OBSCURE_KEY = Buffer.from(
	"9c935b48730a554d6bfd7c63c886a92bd390198eb8128afbf4de162b8b95f638",
	"hex",
);

const reveal = (obscured: string) => {
	const data = Buffer.from(obscured, "base64url");
	const decipher = createDecipheriv(
		"aes-256-ctr",
		RCLONE_OBSCURE_KEY,
		data.subarray(0, 16),
	);
	return Buffer.concat([
		decipher.update(data.subarray(16)),
		decipher.final(),
	]).toString();
};

const destination = (overrides: Partial<Destination> = {}) =>
	({
		destinationId: "dest-1",
		organizationId: "org-1",
		name: "dest",
		bucket: "bucket",
		accessKey: "ak",
		secretAccessKey: "sk",
		region: "us-east-1",
		endpoint: "http://s3.local",
		provider: "Minio",
		additionalFlags: [],
		encryptionEnabled: false,
		encryptionKey: null,
		createdAt: new Date(),
		...overrides,
	}) as Destination;

const KEY = "0123456789abcdef-key";

describe("getUploadRemote", () => {
	it("writes plain when encryption is off, even with a stored key", () => {
		expect(
			getUploadRemote(destination({ encryptionKey: KEY }), "app/x.sql.gz"),
		).toBe(":s3:bucket/app/x.sql.gz");
	});

	it("writes through crypt when encryption is on", () => {
		expect(
			getUploadRemote(
				destination({ encryptionEnabled: true, encryptionKey: KEY }),
				"app/x.sql.gz",
			),
		).toBe(":crypt:app/x.sql.gz");
	});
});

describe("getDownloadRemote", () => {
	it("reads plain files raw whatever the destination state", () => {
		expect(
			getDownloadRemote(
				destination({ encryptionEnabled: true, encryptionKey: KEY }),
				"app/x.sql.gz",
			),
		).toBe(":s3:bucket/app/x.sql.gz");
	});

	it("reads .bin files through crypt without the suffix", () => {
		expect(
			getDownloadRemote(
				destination({ encryptionKey: KEY }),
				"app/x.sql.gz.bin",
			),
		).toBe(":crypt:app/x.sql.gz");
	});

	it("fails clearly on a .bin file without a key", () => {
		expect(() => getDownloadRemote(destination(), "app/x.sql.gz.bin")).toThrow(
			"This backup is encrypted and the destination has no encryption key",
		);
	});
});

describe("getRcloneFlags", () => {
	it("refuses to encrypt without a key", () => {
		expect(() => getRcloneFlags(destination(), ":crypt:app/x.sql.gz")).toThrow(
			"The destination has no encryption key",
		);
	});

	it("adds the crypt flags with an obscured password", () => {
		const dest = destination({ encryptionKey: KEY });
		const flags = getRcloneFlags(dest, ":crypt:app/x.sql.gz");
		const [remote, password, filenames] = flags.slice(
			getS3Credentials(dest).length,
		);
		expect(remote?.replace(/\\/g, "")).toBe("--crypt-remote=:s3:bucket");
		expect(reveal(password?.replace("--crypt-password=", "") ?? "")).toBe(KEY);
		expect(filenames).toBe("--crypt-filename-encryption=off");
		expect(flags).not.toContain("--log-level ERROR");
	});

	it("refuses a key that could not be decrypted", () => {
		expect(() =>
			getRcloneFlags(
				destination({ encryptionKey: "enc:v1:AAAA" }),
				":crypt:app/x.sql.gz",
			),
		).toThrow("The destination encryption key could not be decrypted");
	});

	it("keeps plain paths on the exact S3 flags, even with a broken key", () => {
		const dest = destination({ encryptionKey: "enc:v1:AAAA" });
		expect(getRcloneFlags(dest, ":s3:bucket/app/x.sql.gz")).toEqual(
			getS3Credentials(dest),
		);
	});
});

describe("redactRcloneCredentials", () => {
	it("redacts the obscured crypt password", () => {
		const flags = getRcloneFlags(
			destination({ encryptionKey: KEY }),
			":crypt:app/x.sql.gz",
		);
		const password = flags
			.find((flag) => flag.startsWith("--crypt-password="))
			?.replace("--crypt-password=", "");
		const redacted = redactRcloneCredentials(
			`rclone rcat ${flags.join(" ")} :crypt:app/x.sql.gz`,
		);
		expect(redacted).not.toContain(password);
		expect(redacted).toContain('--crypt-password="[REDACTED]"');
	});
});
