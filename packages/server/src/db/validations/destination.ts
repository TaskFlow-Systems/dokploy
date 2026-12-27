export const ADDITIONAL_FLAG_REGEX = /^--[a-zA-Z0-9-]+(=[a-zA-Z0-9._:/@-]+)?$/;
export const ADDITIONAL_FLAG_ERROR =
	"Invalid flag format. Must start with -- (e.g. --s3-sign-accept-encoding=false)";

export const DISALLOWED_ADDITIONAL_FLAG_REGEX = /^--s3-env-auth(=|$)/i;
export const DISALLOWED_ADDITIONAL_FLAG_ERROR =
	"The --s3-env-auth flag is not allowed in additional flags";

export const isDisallowedAdditionalFlag = (flag: string) =>
	DISALLOWED_ADDITIONAL_FLAG_REGEX.test(flag.trim());

const ALLOWED_RCLONE_S3_ADDITIONAL_FLAGS = new Set([
	"--s3-sign-accept-encoding",
]);

export const RCLONE_ADDITIONAL_FLAG_ERROR =
	"Additional flags can only use explicitly allowed rclone S3 options";

export const getAdditionalFlagName = (flag: string) =>
	flag.split("=", 1)[0]?.toLowerCase() || "";

export const isRcloneAdditionalFlagAllowed = (flag: string) =>
	ADDITIONAL_FLAG_REGEX.test(flag) &&
	ALLOWED_RCLONE_S3_ADDITIONAL_FLAGS.has(getAdditionalFlagName(flag));

export const assertRcloneAdditionalFlagsAllowed = (
	flags?: readonly string[] | null,
) => {
	for (const flag of flags || []) {
		if (isDisallowedAdditionalFlag(flag)) {
			throw new Error(DISALLOWED_ADDITIONAL_FLAG_ERROR);
		}
		if (!isRcloneAdditionalFlagAllowed(flag)) {
			throw new Error(RCLONE_ADDITIONAL_FLAG_ERROR);
		}
	}
};

export const AGE_MAX_RECIPIENTS = 16;
export const AGE_PQ_RECIPIENT_PREFIX = "age1pq1";
export const AGE_PQ_RECIPIENT_REGEX = /^age1pq1[0-9a-z]+$/;

export const parseAgeRecipientLines = (raw?: string | null): string[] => {
	if (!raw) {
		return [];
	}
	const seen = new Set<string>();
	const recipients: string[] = [];
	for (const rawLine of raw.split(/\r?\n/)) {
		const line = rawLine.replace(/#.*$/, "").trim();
		if (!line || seen.has(line)) {
			continue;
		}
		seen.add(line);
		recipients.push(line);
	}
	return recipients;
};

export const hasAgeRecipientsText = (raw?: string | null): boolean =>
	parseAgeRecipientLines(raw).length > 0;

export const getAgeRecipientsValidationError = (
	raw?: string | null,
): string | null => {
	const recipients = parseAgeRecipientLines(raw);
	if (recipients.length === 0) {
		return null;
	}
	if (recipients.length > AGE_MAX_RECIPIENTS) {
		return `At most ${AGE_MAX_RECIPIENTS} age recipients are allowed`;
	}
	for (const recipient of recipients) {
		if (
			recipient.startsWith("age1") &&
			!recipient.startsWith(AGE_PQ_RECIPIENT_PREFIX)
		) {
			return "Only post-quantum age recipients (age1pq1...) are allowed; classic age1... keys are not supported";
		}
		if (!AGE_PQ_RECIPIENT_REGEX.test(recipient)) {
			return "Invalid age recipient: each line must be a post-quantum public key starting with age1pq1";
		}
	}
	return null;
};

// Extracts the AGE-SECRET-KEY line when pasting multi-line age-keygen output into a password input.
export const extractAgeSecretKey = (raw: string): string => {
	for (const rawLine of raw.split(/\r?\n/)) {
		const line = rawLine.trim();
		if (line.startsWith("AGE-SECRET-KEY-")) {
			return line;
		}
	}
	const inlineMatch = raw.match(/AGE-SECRET-KEY-(?:PQ-)?1[0-9A-Za-z]+/);
	return inlineMatch ? inlineMatch[0] : raw.trim();
};
