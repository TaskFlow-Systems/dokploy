import { readSecret } from "../db/constants";

const { ENCRYPTION_KEY, ENCRYPTION_KEY_FILE } = process.env;

function resolveEncryptionSecret(): string | undefined {
	if (ENCRYPTION_KEY) {
		return ENCRYPTION_KEY;
	}
	if (ENCRYPTION_KEY_FILE) {
		const secret = readSecret(ENCRYPTION_KEY_FILE);
		if (!secret) {
			throw new Error(`Secret file at ${ENCRYPTION_KEY_FILE} is empty`);
		}
		return secret;
	}
	return undefined;
}

export const encryptionSecret = resolveEncryptionSecret();
