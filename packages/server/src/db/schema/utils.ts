import {
	decryptValue,
	encryptValue,
	isEncrypted,
} from "@dokploy/server/lib/encryption";
import { generatePassword } from "@dokploy/server/templates";
import { faker } from "@faker-js/faker/locale/en";
import { customType } from "drizzle-orm/pg-core";
import { customAlphabet } from "nanoid";
import { z } from "zod";

/**
 * Text column encrypted at rest (AES-256-GCM, key derived from
 * BETTER_AUTH_SECRET). Legacy plaintext values are passed through on read
 * and get encrypted the next time they are written.
 */
export const encryptedText = customType<{ data: string; driverData: string }>({
	dataType() {
		return "text";
	},
	toDriver(value) {
		return encryptValue(value);
	},
	fromDriver(value) {
		try {
			return decryptValue(value);
		} catch {
			// Fail open so a key mismatch (e.g. restoring a backup under a
			// different BETTER_AUTH_SECRET) degrades to showing ciphertext
			// instead of breaking every query that touches the row.
			console.error(
				"Failed to decrypt an encrypted column; returning the raw value. This usually means BETTER_AUTH_SECRET changed after the value was encrypted.",
			);
			return value;
		}
	},
});

export const isNotEncryptedPrefix = (value: string) =>
	!value.trim().startsWith("enc:v1:");

/**
 * JSONB column encrypted at rest as one JSON string holding an `enc:v1:`
 * token (AES-256-GCM, key derived from BETTER_AUTH_SECRET / ENCRYPTION_KEY).
 * Legacy plain JSON objects pass through on read and are encrypted on write.
 */
export const encryptedJsonb = customType<{
	data: unknown;
	driverData: unknown;
}>({
	dataType() {
		return "jsonb";
	},
	toDriver(value) {
		if (value === null || value === undefined) {
			return value;
		}
		if (typeof value === "string" && isEncrypted(value)) {
			return JSON.stringify(value);
		}
		// Double JSON.stringify: inner matches Drizzle PgJsonb, outer produces
		// a valid JSON string literal for postgres.js without double encoding.
		return JSON.stringify(encryptValue(JSON.stringify(value)));
	},
	fromDriver(value) {
		if (typeof value !== "string" || !isEncrypted(value)) {
			return value;
		}
		try {
			return JSON.parse(decryptValue(value));
		} catch {
			// Same fail-open rule as encryptedText so a key mismatch never
			// breaks rollback listing, deployment pages, or deletion.
			console.error(
				"Failed to decrypt an encrypted jsonb column; returning the raw value. This usually means BETTER_AUTH_SECRET changed after the value was encrypted.",
			);
			return value;
		}
	},
});

const alphabet = "abcdefghijklmnopqrstuvwxyz123456789";

const customNanoid = customAlphabet(alphabet, 6);

/** App name: letters, numbers, dots, underscores, hyphens only (no spaces). Safe for shell/Docker. */
export const APP_NAME_REGEX = /^[a-zA-Z0-9._-]+$/;

export const APP_NAME_MESSAGE =
	"App name can only contain letters, numbers, dots, underscores and hyphens";

// Basenames of panel-owned config files in Traefik's dynamic directory; using
// one as a service appName shares the file and its non-reentrant lock key.
export const RESERVED_TRAEFIK_APP_NAMES = new Set([
	"middlewares",
	"dokploy",
	"probe-shield",
	"forward-auth-domain",
]);

export const isReservedTraefikAppName = (appName: string) =>
	RESERVED_TRAEFIK_APP_NAMES.has(appName.trim().toLowerCase());

export const RESERVED_TRAEFIK_APP_NAME_MESSAGE =
	"App name is reserved for Traefik configuration";

export const DATABASE_IDENTIFIER_REGEX = /^[a-zA-Z_][a-zA-Z0-9_]{0,62}$/;

export const DATABASE_IDENTIFIER_MESSAGE =
	"Database identifiers can only contain letters, numbers and underscores, and must start with a letter or underscore";

/** Database password: blocks shell-dangerous characters like $ ! ' " \ / ; ` and spaces. */
/** Docker volume name: must start alphanumeric, then letters/numbers/._- only. Safe for shell. */
export const VOLUME_NAME_REGEX = /^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/;

export const VOLUME_NAME_MESSAGE =
	"Volume name must start with a letter or number and contain only letters, numbers, dots, underscores and hyphens";

/** Database password: blocks shell-dangerous characters like $ ! ' " \ / and spaces. */
export const DATABASE_PASSWORD_REGEX =
	/^[a-zA-Z0-9@#%^&*()_+\-=[\]{}|:,.<>?~]*$/;

export const DATABASE_PASSWORD_MESSAGE =
	"Password contains invalid characters. Please avoid: $ ! ' \" \\ / ; ` and space characters for database compatibility";

export const optionalShmSizeSchema = z
	.string()
	.regex(/^[1-9]\d*$/, "SHM size must be a positive integer in bytes")
	.refine(
		(value) => Number.isSafeInteger(Number(value)),
		"SHM size must be a safe integer in bytes",
	)
	.optional();
export const BUILD_PATH_REGEX = /^([a-zA-Z0-9._@+/][a-zA-Z0-9._@+/-]*)?$/;

export const BUILD_PATH_MESSAGE =
	"Path can only contain letters, numbers and . _ - @ + / (no spaces, no leading '-', no '..')";

export const isSafeBuildPath = (value: string) =>
	BUILD_PATH_REGEX.test(value) && !value.split("/").includes("..");

export const BUILD_TOKEN_REGEX = /^([a-zA-Z0-9][a-zA-Z0-9._-]*)?$/;

export const BUILD_TOKEN_MESSAGE =
	"Can only contain letters, numbers, dots, underscores and hyphens";

export const generateAppName = (type: string) => {
	const verb = faker.hacker.verb().replace(/ /g, "-");
	const adjective = faker.hacker.adjective().replace(/ /g, "-");
	const noun = faker.hacker.noun().replace(/ /g, "-");
	const randomFakerElement = `${verb}-${adjective}-${noun}`;
	const nanoidPart = customNanoid();
	return `${type}-${randomFakerElement}-${nanoidPart}`;
};

export const cleanAppName = (appName?: string) => {
	if (!appName) {
		return appName?.toLowerCase();
	}
	return appName.trim().replace(/ /g, "-").toLowerCase();
};

export const buildAppName = (type: string, baseAppName?: string) => {
	if (baseAppName) {
		return `${cleanAppName(baseAppName)}-${generatePassword(6)}`;
	}
	return generateAppName(type);
};
