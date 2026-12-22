import {
	createCipheriv,
	createDecipheriv,
	createHmac,
	randomBytes,
} from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { paths } from "@dokploy/server/constants";
import { TRPCError } from "@trpc/server";
import { betterAuthSecret, HARDCODED_LEGACY_SECRET } from "./auth-secret";
import { encryptionSecret } from "./encryption-secret";

export const ENCRYPTION_KEY_BACKUP_FILE = "encryption.key";

const ENCRYPTION_PREFIX = "enc:v1:";
const ENCRYPTED_VALUE_REGEX = /^enc:v1:[A-Za-z0-9+/]+={0,2}$/;
const KEY_LINE_REGEX = /^[0-9a-f]{64}$/;
const IV_LENGTH = 12;
const AUTH_TAG_LENGTH = 16;

const deriveKey = (secret: string) =>
	createHmac("sha256", secret).update("dokploy:db-encryption:v1").digest();

const primaryKey = deriveKey(encryptionSecret ?? betterAuthSecret);

// Installs that adopt a dedicated ENCRYPTION_KEY still hold values encrypted
// with the auth-secret-derived key; keep it as a decrypt fallback so they
// lazily re-encrypt on the next write instead of becoming unreadable.
const decryptionKeys = encryptionSecret
	? [primaryKey, deriveKey(betterAuthSecret)]
	: [primaryKey];

// Values written before leaving the hardcoded secret; decrypt-only, and that secret is public anyway.
const legacyKey = deriveKey(HARDCODED_LEGACY_SECRET);
const legacyFallbackKeys = decryptionKeys.some((key) => key.equals(legacyKey))
	? []
	: [legacyKey];

// One derived key in hex per line; any other line is ignored.
export const parseEncryptionKeys = (content: string): string[] => [
	...new Set(
		content
			.split("\n")
			.map((line) => line.trim().toLowerCase())
			.filter((line) => KEY_LINE_REGEX.test(line)),
	),
];

// On globalThis because the server bundle and Next's chunks load separate
// copies of this module, and a restore in one must reach the other.
const globalForEncryption = globalThis as unknown as {
	__dokployRestoredKeys?: Buffer[];
};

// A backup created with "include encryption key" places the original
// server's keys at BASE_PATH when restored; use them as a last-resort
// decryption fallback so restored values keep working on the new server.
const loadRestoredKeys = (): Buffer[] => {
	if (!globalForEncryption.__dokployRestoredKeys) {
		let content = "";
		try {
			content = readFileSync(
				join(paths().BASE_PATH, ENCRYPTION_KEY_BACKUP_FILE),
				"utf8",
			);
		} catch {
			// No restored key file present.
		}
		globalForEncryption.__dokployRestoredKeys = parseEncryptionKeys(content)
			.map((hex) => Buffer.from(hex, "hex"))
			.filter((key) => !decryptionKeys.some((own) => own.equals(key)));
	}
	return globalForEncryption.__dokployRestoredKeys;
};

export const resetRestoredKeysCache = () => {
	globalForEncryption.__dokployRestoredKeys = undefined;
};

// Derived keys only — never the raw secrets. A leaked key can decrypt
// stored values, but the raw BETTER_AUTH_SECRET could also forge sessions.
// Restored keys go along, or values from the panel before this one would be
// lost on the next move.
export const exportEncryptionKeys = () =>
	[...decryptionKeys, ...loadRestoredKeys()]
		.map((key) => key.toString("hex"))
		.join("\n");

// The whole value has to be one token: text added to a value that could not be
// decrypted would otherwise count as encrypted and be stored as it is.
export const isEncrypted = (value: string) => ENCRYPTED_VALUE_REGEX.test(value);

// Reads return the ciphertext when no key fits (see `encryptedText`), so check
// a secret right before it is used or shown. Lists, deletes and exports must
// keep working and do not call this.
export const assertDecrypted = <T extends string | null | undefined>(
	value: T,
	what: string,
): T => {
	if (value?.split("\n").some((line) => isEncrypted(line.trim()))) {
		throw new TRPCError({
			code: "PRECONDITION_FAILED",
			message: `${what} could not be decrypted. BETTER_AUTH_SECRET or ENCRYPTION_KEY changed after it was saved; restore the previous secret or enter it again.`,
		});
	}
	return value;
};

export const encryptValue = (value: string): string => {
	if (!value || isEncrypted(value)) {
		return value;
	}
	const iv = randomBytes(IV_LENGTH);
	const cipher = createCipheriv("aes-256-gcm", primaryKey, iv);
	const encrypted = Buffer.concat([
		cipher.update(value, "utf8"),
		cipher.final(),
	]);
	return `${ENCRYPTION_PREFIX}${Buffer.concat([iv, cipher.getAuthTag(), encrypted]).toString("base64")}`;
};

const decryptWithKeys = (value: string, keys: Buffer[]) => {
	const payload = Buffer.from(value.slice(ENCRYPTION_PREFIX.length), "base64");
	const iv = payload.subarray(0, IV_LENGTH);
	const authTag = payload.subarray(IV_LENGTH, IV_LENGTH + AUTH_TAG_LENGTH);
	const encrypted = payload.subarray(IV_LENGTH + AUTH_TAG_LENGTH);
	for (const key of keys) {
		try {
			const decipher = createDecipheriv("aes-256-gcm", key, iv);
			decipher.setAuthTag(authTag);
			return Buffer.concat([
				decipher.update(encrypted),
				decipher.final(),
			]).toString("utf8");
		} catch {
			// GCM auth failed for this key; try the next one.
		}
	}
	return null;
};

export type EncryptedValueState = "current" | "fallback" | "unreadable";

export const inspectEncryptedValue = (value: string): EncryptedValueState => {
	if (decryptWithKeys(value, [primaryKey]) !== null) {
		return "current";
	}
	const fallbackKeys = [
		...decryptionKeys,
		...legacyFallbackKeys,
		...loadRestoredKeys(),
	];
	return decryptWithKeys(value, fallbackKeys) === null
		? "unreadable"
		: "fallback";
};

export const decryptValue = (value: string): string => {
	if (!value || !isEncrypted(value)) {
		return value;
	}
	const plain =
		decryptWithKeys(value, [...decryptionKeys, ...legacyFallbackKeys]) ??
		decryptWithKeys(value, loadRestoredKeys());
	if (plain === null) {
		throw new Error(
			"Failed to decrypt a stored secret. This usually means ENCRYPTION_KEY or BETTER_AUTH_SECRET changed after the value was encrypted.",
		);
	}
	return plain;
};
