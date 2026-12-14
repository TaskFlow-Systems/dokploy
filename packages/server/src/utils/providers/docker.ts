import type { ApplicationNested } from "../builders";
import { buildDockerPullCommand } from "../docker/commands";
import { buildProviderEchoCommand } from "./commands";

export const buildRemoteDocker = async (application: ApplicationNested) => {
	const { dockerImage } = application;

	if (!dockerImage) {
		throw new Error("Docker image not found");
	}

	return `
${buildProviderEchoCommand(`Pulling ${dockerImage}`)}
${buildDockerPullCommand(dockerImage)} 2>&1 || {
  echo "❌ Pulling image failed";
  exit 1;
}

echo "✅ Pulling image completed.";
`;
};
