// The built-in MCP/OAuth surface stays off unless the panel service explicitly
// enables it via DOKPLOY_MCP_ENABLED=true.
export const isMcpPolicyEnabled = () =>
	process.env.DOKPLOY_MCP_ENABLED === "true";
