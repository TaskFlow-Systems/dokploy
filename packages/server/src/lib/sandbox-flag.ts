// Sandboxes run arbitrary commands in containers on the panel's servers, so
// they stay off unless the panel's service turns them on.
export const SANDBOXES_ENABLED =
	process.env.DOKPLOY_SANDBOXES_ENABLED === "true";
