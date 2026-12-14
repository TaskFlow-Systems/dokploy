import { dirname, join } from "node:path";
import { prepareEnvironmentVariables } from "../docker/utils";
import { buildSecretFileWriteCommand } from "../filesystem/secret-file";

export const createEnvFileCommand = (
	directory: string,
	env: string | null,
	projectEnv?: string | null,
	environmentEnv?: string | null,
) => {
	const envFileContent = prepareEnvironmentVariables(
		env,
		projectEnv,
		environmentEnv,
	).join("\n");

	const envFilePath = join(dirname(directory), ".env");

	return `${buildSecretFileWriteCommand(envFilePath, envFileContent || "")};`;
};
