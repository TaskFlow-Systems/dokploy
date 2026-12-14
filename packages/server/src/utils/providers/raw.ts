import { join } from "node:path";
import { paths } from "@dokploy/server/constants";
import type { Compose } from "@dokploy/server/services/compose";
import { quoteShellArg } from "../filesystem/safe-path";
import { buildSecretFileWriteCommand } from "../filesystem/secret-file";

export const getCreateComposeFileCommand = (compose: Compose) => {
	const { COMPOSE_PATH } = paths(!!compose.serverId);
	const { appName, composeFile } = compose;
	const outputPath = join(COMPOSE_PATH, appName, "code");
	const filePath = join(outputPath, "docker-compose.yml");
	const bashCommand = `
		rm -rf -- ${quoteShellArg(outputPath)};
		mkdir -p ${quoteShellArg(outputPath)};
		${buildSecretFileWriteCommand(filePath, composeFile)};
		echo "File 'docker-compose.yml' created: ✅";
	`;
	return bashCommand;
};
