import fs from "node:fs";
import path from "node:path";
import { paths } from "@dokploy/server/constants";
import { db } from "@dokploy/server/db";
import {
	type apiCreateCertificate,
	certificates,
} from "@dokploy/server/db/schema";
import { assertDecrypted } from "@dokploy/server/lib/encryption";
import { removeDirectoryIfExistsContent } from "@dokploy/server/utils/filesystem/directory";
import { quoteShellArg } from "@dokploy/server/utils/filesystem/safe-path";
import {
	buildSecretFileWriteCommand,
	writeSecretFileSync,
} from "@dokploy/server/utils/filesystem/secret-file";
import { secretUpdateValue } from "@dokploy/server/utils/security/redaction";
import { TRPCError } from "@trpc/server";
import { eq } from "drizzle-orm";
import { stringify } from "yaml";
import type { z } from "zod";
import { encodeBase64 } from "../utils/docker/utils";
import { execAsyncRemote } from "../utils/process/execAsync";
import {
	getRemoteTraefikReloadCommand,
	reloadTraefikDynamicConfig,
} from "../utils/traefik/reload";

export type Certificate = typeof certificates.$inferSelect;

const certificatePathRegex = /^(?!\.{1,2}$)[a-zA-Z0-9._-]+$/;

const normalizeCertificatePath = (certificatePath: string) => {
	const normalizedCertificatePath = certificatePath.trim();

	if (!certificatePathRegex.test(normalizedCertificatePath)) {
		throw new TRPCError({
			code: "BAD_REQUEST",
			message: "Invalid certificate path",
		});
	}

	return normalizedCertificatePath;
};

export const findCertificateById = async (certificateId: string) => {
	const certificate = await db.query.certificates.findFirst({
		where: eq(certificates.certificateId, certificateId),
	});

	if (!certificate) {
		throw new TRPCError({
			code: "NOT_FOUND",
			message: "Certificate not found",
		});
	}

	return certificate;
};

export const createCertificate = async (
	certificateData: z.infer<typeof apiCreateCertificate>,
	organizationId: string,
) => {
	const certificate = await db
		.insert(certificates)
		.values({
			...certificateData,
			organizationId,
		})
		.returning();

	if (!certificate || certificate[0] === undefined) {
		throw new TRPCError({
			code: "BAD_REQUEST",
			message: "Failed to create the certificate",
		});
	}

	const cer = certificate[0];

	await createCertificateFiles(cer);

	return cer;
};

// certificatePath feeds rm -rf and mkdir -p; a tampered row must not escape the certificates dir
const resolveCertificateDir = (certificate: Certificate) => {
	const { CERTIFICATES_PATH } = paths(!!certificate.serverId);
	const base = path.resolve(CERTIFICATES_PATH);
	const certDir = path.resolve(
		base,
		normalizeCertificatePath(certificate.certificatePath),
	);
	if (!certDir.startsWith(`${base}${path.sep}`)) {
		throw new TRPCError({
			code: "BAD_REQUEST",
			message: "Invalid certificate path",
		});
	}
	return certDir;
};

export const removeCertificateById = async (certificateId: string) => {
	const certificate = await findCertificateById(certificateId);
	const certDir = resolveCertificateDir(certificate);

	if (certificate.serverId) {
		const { DYNAMIC_TRAEFIK_PATH } = paths(true);
		await execAsyncRemote(
			certificate.serverId,
			`rm -rf -- ${quoteShellArg(certDir)} && ${getRemoteTraefikReloadCommand(DYNAMIC_TRAEFIK_PATH)}`,
		);
	} else {
		await removeDirectoryIfExistsContent(certDir);
		reloadTraefikDynamicConfig();
	}

	const result = await db
		.delete(certificates)
		.where(eq(certificates.certificateId, certificateId))
		.returning();

	if (!result) {
		throw new TRPCError({
			code: "BAD_REQUEST",
			message: "Failed to delete the certificate",
		});
	}

	return result;
};

const createCertificateFiles = async (certificate: Certificate) => {
	const privateKey = assertDecrypted(
		certificate.privateKey,
		"Certificate private key",
	);
	const certDir = resolveCertificateDir(certificate);
	const crtPath = path.join(certDir, "chain.crt");
	const keyPath = path.join(certDir, "privkey.key");

	const chainPath = path.join(certDir, "chain.crt");
	const keyPathDocker = path.join(certDir, "privkey.key");
	const traefikConfig = {
		tls: {
			certificates: [
				{
					certFile: chainPath,
					keyFile: keyPathDocker,
				},
			],
		},
	};
	const yamlConfig = stringify(traefikConfig);
	const configFile = path.join(certDir, "certificate.yml");

	if (certificate.serverId) {
		const certificateData = encodeBase64(certificate.certificateData);
		const { DYNAMIC_TRAEFIK_PATH } = paths(true);
		const command = [
			`mkdir -p ${quoteShellArg(certDir)}`,
			`printf %s ${quoteShellArg(certificateData)} | base64 -d > ${quoteShellArg(crtPath)}`,
			buildSecretFileWriteCommand(keyPath, privateKey),
			`printf %s ${quoteShellArg(yamlConfig)} > ${quoteShellArg(configFile)}`,
			getRemoteTraefikReloadCommand(DYNAMIC_TRAEFIK_PATH),
		].join(" && ");

		await execAsyncRemote(certificate.serverId, command);
	} else {
		if (!fs.existsSync(certDir)) {
			fs.mkdirSync(certDir, { recursive: true });
		}

		fs.writeFileSync(crtPath, certificate.certificateData);
		writeSecretFileSync(keyPath, privateKey);

		fs.writeFileSync(configFile, yamlConfig);

		reloadTraefikDynamicConfig();
	}
};

export const updateCertificate = async (
	certificateId: string,
	updates: {
		name?: string;
		certificateData?: string;
		privateKey?: string;
	},
) => {
	const current = await findCertificateById(certificateId);
	const nextUpdates = Object.fromEntries(
		Object.entries({
			...updates,
			privateKey: secretUpdateValue(updates.privateKey),
		}).filter(([, value]) => value !== undefined),
	) as {
		name?: string;
		certificateData?: string;
		privateKey?: string;
	};
	if (Object.keys(nextUpdates).length === 0) {
		return current;
	}
	if (nextUpdates.certificateData || nextUpdates.privateKey) {
		assertDecrypted(
			nextUpdates.privateKey !== undefined
				? nextUpdates.privateKey
				: current.privateKey,
			"Certificate private key",
		);
	}
	const updated = await db
		.update(certificates)
		.set(nextUpdates)
		.where(eq(certificates.certificateId, certificateId))
		.returning();

	if (!updated || updated[0] === undefined) {
		throw new TRPCError({
			code: "BAD_REQUEST",
			message: "Failed to update the certificate",
		});
	}

	const cert = updated[0];

	// If cert data or private key changed, rewrite files
	if (nextUpdates.certificateData || nextUpdates.privateKey) {
		await createCertificateFiles(cert);
	}

	return cert;
};
