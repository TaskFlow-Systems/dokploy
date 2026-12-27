import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TRPCError } from "@trpc/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const basePathState = vi.hoisted(() => ({
	dir: "",
}));

vi.mock("@dokploy/server/constants", () => ({
	IS_DEMO: false,
	paths: () => ({
		BASE_PATH: basePathState.dir,
	}),
}));

import { HARDCODED_LEGACY_SECRET } from "@dokploy/server/lib/auth-secret";
import {
	assertDecrypted,
	decryptValue,
	ENCRYPTION_KEY_BACKUP_FILE,
	encryptValue,
	exportEncryptionKeys,
	isEncrypted,
	parseEncryptionKeys,
	resetRestoredKeysCache,
} from "@dokploy/server/lib/encryption";

const resetTempBasePath = () => {
	if (basePathState.dir) {
		rmSync(basePathState.dir, { recursive: true, force: true });
	}
	basePathState.dir = mkdtempSync(join(tmpdir(), "dokploy-encryption-test-"));
	resetRestoredKeysCache();
};

const cleanupTempBasePath = () => {
	resetRestoredKeysCache();
	if (basePathState.dir) {
		rmSync(basePathState.dir, { recursive: true, force: true });
		basePathState.dir = "";
	}
};

describe("encryptValue / decryptValue", () => {
	it("round-trips a value", () => {
		const value =
			"DATABASE_URL=postgres://user:secret@host:5432/db\nAPI_KEY=123";
		const encrypted = encryptValue(value);

		expect(encrypted).not.toBe(value);
		expect(isEncrypted(encrypted)).toBe(true);
		expect(encrypted).not.toContain("secret");
		expect(decryptValue(encrypted)).toBe(value);
	});

	it("uses a random IV so equal inputs produce different ciphertexts", () => {
		const value = "KEY=value";
		expect(encryptValue(value)).not.toBe(encryptValue(value));
	});

	it("passes legacy plaintext through on decrypt", () => {
		const plaintext = "KEY=legacy-plaintext-value";
		expect(decryptValue(plaintext)).toBe(plaintext);
	});

	it("passes empty values through unchanged", () => {
		expect(encryptValue("")).toBe("");
		expect(decryptValue("")).toBe("");
	});

	it("does not double-encrypt an already encrypted value", () => {
		const encrypted = encryptValue("KEY=value");
		expect(encryptValue(encrypted)).toBe(encrypted);
	});

	it("throws a descriptive error on tampered ciphertext", () => {
		const encrypted = encryptValue("KEY=value");
		const tampered = `${encrypted.slice(0, -4)}AAAA`;
		expect(() => decryptValue(tampered)).toThrow(/BETTER_AUTH_SECRET/);
	});

	it("exports the derived keys as 32-byte hex lines for backups", () => {
		expect(exportEncryptionKeys()).toMatch(/^[0-9a-f]{64}(\n[0-9a-f]{64})*$/);
	});
});

describe("dedicated ENCRYPTION_KEY", () => {
	afterEach(() => {
		vi.unstubAllEnvs();
		vi.resetModules();
	});

	const loadWithEncryptionKey = async (key: string) => {
		vi.stubEnv("ENCRYPTION_KEY", key);
		vi.resetModules();
		return await import("@dokploy/server/lib/encryption");
	};

	it("encrypts with the dedicated key when set", async () => {
		const withKey = await loadWithEncryptionKey("my-dedicated-key");
		const encrypted = withKey.encryptValue("KEY=value");

		expect(withKey.decryptValue(encrypted)).toBe("KEY=value");
		// The default (auth-secret derived) module cannot read it
		expect(() => decryptValue(encrypted)).toThrow(/ENCRYPTION_KEY/);
	});

	it("still decrypts legacy values via the auth-secret fallback", async () => {
		// Encrypted before the install adopted a dedicated key
		const legacyEncrypted = encryptValue("KEY=legacy-value");

		const withKey = await loadWithEncryptionKey("my-dedicated-key");
		expect(withKey.decryptValue(legacyEncrypted)).toBe("KEY=legacy-value");
	});

	it("re-encrypts with the dedicated key on write", async () => {
		const withKey = await loadWithEncryptionKey("my-dedicated-key");
		const reEncrypted = withKey.encryptValue(
			withKey.decryptValue(encryptValue("KEY=migrated")),
		);

		const other = await loadWithEncryptionKey("another-key");
		// Readable only by the dedicated key (or its own fallback), proving
		// the write used the primary key, not the legacy one
		expect(withKey.decryptValue(reEncrypted)).toBe("KEY=migrated");
		expect(() => other.decryptValue(reEncrypted)).toThrow();
	});
});

describe("migrating off the hardcoded legacy auth secret", () => {
	afterEach(() => {
		vi.unstubAllEnvs();
		vi.resetModules();
	});

	const loadWithAuthSecret = async (secret: string) => {
		vi.stubEnv("BETTER_AUTH_SECRET", secret);
		vi.resetModules();
		return await import("@dokploy/server/lib/encryption");
	};

	// The fork's tests run on a test-only secret, so the legacy one is set explicitly.
	const loadWithLegacySecret = () =>
		loadWithAuthSecret(HARDCODED_LEGACY_SECRET);

	it("still decrypts values written under the legacy secret", async () => {
		const legacy = await loadWithLegacySecret();
		const legacyEncrypted = legacy.encryptValue("KEY=written-before-migration");

		const migrated = await loadWithAuthSecret("a-real-random-secret");
		expect(migrated.decryptValue(legacyEncrypted)).toBe(
			"KEY=written-before-migration",
		);
	});

	it("encrypts new writes with the new secret, not the legacy one", async () => {
		const migrated = await loadWithAuthSecret("a-real-random-secret");
		const encrypted = migrated.encryptValue("KEY=written-after-migration");

		expect(() => decryptValue(encrypted)).toThrow(/BETTER_AUTH_SECRET/);
		expect(migrated.decryptValue(encrypted)).toBe(
			"KEY=written-after-migration",
		);
	});

	it("does not export the legacy key in backups", async () => {
		const legacyKeyHex = (await loadWithLegacySecret()).exportEncryptionKeys();
		const migrated = await loadWithAuthSecret("a-real-random-secret");

		expect(migrated.exportEncryptionKeys()).not.toContain(legacyKeyHex);
	});

	it("cannot decrypt values from an unrelated previous secret", async () => {
		const other = await loadWithAuthSecret("some-other-secret");
		const encrypted = other.encryptValue("KEY=value");

		const migrated = await loadWithAuthSecret("a-real-random-secret");
		expect(() => migrated.decryptValue(encrypted)).toThrow();
	});
});

describe("part 0 contract: restored keys, globalThis cache, strict isEncrypted, assertDecrypted, inspectEncryptedValue", () => {
	beforeEach(() => {
		resetTempBasePath();
	});

	afterEach(() => {
		cleanupTempBasePath();
		vi.unstubAllEnvs();
		vi.resetModules();
	});

	const loadFresh = async (env?: {
		authSecret?: string;
		encryptionKey?: string;
	}) => {
		vi.unstubAllEnvs();
		if (env?.authSecret !== undefined) {
			vi.stubEnv("BETTER_AUTH_SECRET", env.authSecret);
		}
		if (env?.encryptionKey !== undefined) {
			vi.stubEnv("ENCRYPTION_KEY", env.encryptionKey);
		}
		vi.resetModules();
		return await import("@dokploy/server/lib/encryption");
	};

	it("parses encryption.key lines strictly, lowercasing and deduplicating valid 64-hex keys", () => {
		const keyA = "a".repeat(64);
		const keyB = "B".repeat(64);
		const content = [
			`  ${keyA}  `,
			keyB,
			keyB.toLowerCase(),
			`${keyA}garbage`,
			"abcd",
			"z".repeat(64),
			"",
		].join("\n");

		expect(parseEncryptionKeys(content)).toEqual([keyA, keyB.toLowerCase()]);
	});

	it("exports restored keys alongside own keys without duplicating or including the legacy key", async () => {
		const panelA = await loadFresh({ authSecret: "panel-a-secret" });
		const panelAKey = panelA.exportEncryptionKeys();
		const panelACiphertext = panelA.encryptValue("FROM_PANEL_A=1");

		const legacyPanel = await loadFresh({
			authSecret: HARDCODED_LEGACY_SECRET,
		});
		const legacyKey = legacyPanel.exportEncryptionKeys();

		writeFileSync(
			join(basePathState.dir, ENCRYPTION_KEY_BACKUP_FILE),
			`${panelAKey.toUpperCase()}\n${panelAKey}\nnot-a-key\n`,
		);

		const panelB = await loadFresh({ authSecret: "panel-b-secret" });
		panelB.resetRestoredKeysCache();

		const exportedLines = panelB.exportEncryptionKeys().split("\n");
		expect(exportedLines).toHaveLength(2);
		expect(exportedLines).toContain(panelAKey);
		expect(exportedLines).not.toContain(legacyKey);
		expect(panelB.decryptValue(panelACiphertext)).toBe("FROM_PANEL_A=1");
	});

	it("shares the restored keys cache across two module copies via globalThis", async () => {
		const panelA = await loadFresh({ authSecret: "origin-panel-secret" });
		const panelAKey = panelA.exportEncryptionKeys();
		const panelACiphertext = panelA.encryptValue("MOVED_SECRET=yes");

		const copyA = await loadFresh({ authSecret: "target-panel-secret" });
		const copyB = await loadFresh({ authSecret: "target-panel-secret" });
		expect(copyA).not.toBe(copyB);

		// Copy A caches an empty restored-key list on globalThis before the file exists.
		expect(copyA.inspectEncryptedValue(panelACiphertext)).toBe("unreadable");

		writeFileSync(
			join(basePathState.dir, ENCRYPTION_KEY_BACKUP_FILE),
			`${panelAKey}\n`,
		);

		// Resetting via copy B must invalidate copy A's cached list on globalThis.
		copyB.resetRestoredKeysCache();

		expect(copyA.decryptValue(panelACiphertext)).toBe("MOVED_SECRET=yes");
		expect(copyA.exportEncryptionKeys().split("\n")).toContain(panelAKey);
	});

	it("matches only a single whole token in isEncrypted and encrypts appended plaintext", () => {
		const encrypted = encryptValue("FIRST=1");

		expect(isEncrypted(encrypted)).toBe(true);
		expect(isEncrypted(`${encrypted}\nSECOND=2`)).toBe(false);
		expect(isEncrypted(`${encrypted} trailing`)).toBe(false);
		expect(isEncrypted("enc:v1:")).toBe(false);
		expect(isEncrypted("enc:v1:not!valid")).toBe(false);

		const combined = `${encrypted}\nSECOND=2`;
		const reEncrypted = encryptValue(combined);
		expect(reEncrypted).not.toBe(combined);
		expect(reEncrypted).not.toContain("SECOND=2");
		expect(isEncrypted(reEncrypted)).toBe(true);
		expect(decryptValue(reEncrypted)).toBe(combined);
	});

	it("passes plaintext and empty values through assertDecrypted and throws PRECONDITION_FAILED on ciphertext", () => {
		expect(assertDecrypted("PLAIN=1", "Application env")).toBe("PLAIN=1");
		expect(assertDecrypted("", "Application env")).toBe("");
		expect(assertDecrypted(null, "Application env")).toBeNull();
		expect(assertDecrypted(undefined, "Application env")).toBeUndefined();

		const ciphertext = encryptValue("HIDDEN=1");
		for (const input of [ciphertext, `PLAIN=1\n  ${ciphertext}  `]) {
			let caught: unknown;
			try {
				assertDecrypted(input, "Application env");
			} catch (error) {
				caught = error;
			}
			expect(caught).toBeInstanceOf(TRPCError);
			expect((caught as TRPCError).code).toBe("PRECONDITION_FAILED");
			expect((caught as TRPCError).message).toContain("Application env");
			expect((caught as TRPCError).message).not.toContain(ciphertext);
		}
	});

	it("classifies current, fallback (auth-secret, legacy, restored), and unreadable values with inspectEncryptedValue", async () => {
		const withDedicated = await loadFresh({
			authSecret: "base-auth-secret",
			encryptionKey: "dedicated-enc-key",
		});
		const currentVal = withDedicated.encryptValue("CURRENT=1");

		const withAuthOnly = await loadFresh({ authSecret: "base-auth-secret" });
		const authFallbackVal = withAuthOnly.encryptValue("AUTH_FALLBACK=1");

		const withLegacy = await loadFresh({
			authSecret: HARDCODED_LEGACY_SECRET,
		});
		const legacyFallbackVal = withLegacy.encryptValue("LEGACY_FALLBACK=1");

		const fromOldPanel = await loadFresh({ authSecret: "old-panel-secret" });
		const oldPanelKey = fromOldPanel.exportEncryptionKeys();
		const restoredFallbackVal = fromOldPanel.encryptValue("RESTORED=1");

		const fromUnknownPanel = await loadFresh({
			authSecret: "unknown-panel-secret",
		});
		const unreadableVal = fromUnknownPanel.encryptValue("UNREADABLE=1");

		writeFileSync(
			join(basePathState.dir, ENCRYPTION_KEY_BACKUP_FILE),
			`${oldPanelKey}\n`,
		);

		const inspector = await loadFresh({
			authSecret: "base-auth-secret",
			encryptionKey: "dedicated-enc-key",
		});
		inspector.resetRestoredKeysCache();

		expect(inspector.inspectEncryptedValue(currentVal)).toBe("current");
		expect(inspector.inspectEncryptedValue(authFallbackVal)).toBe("fallback");
		expect(inspector.inspectEncryptedValue(legacyFallbackVal)).toBe("fallback");
		expect(inspector.inspectEncryptedValue(restoredFallbackVal)).toBe(
			"fallback",
		);
		expect(inspector.inspectEncryptedValue(unreadableVal)).toBe("unreadable");
	});
});
