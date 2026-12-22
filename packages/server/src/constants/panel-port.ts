export const DOKPLOY_PANEL_PORT = 3000;

export const resolvePanelPort = (env: {
	NODE_ENV?: string;
	PORT?: string;
}): number => {
	if (env.NODE_ENV === "production") {
		return DOKPLOY_PANEL_PORT;
	}
	const parsed = Number.parseInt(env.PORT || "", 10);
	return Number.isNaN(parsed) ? DOKPLOY_PANEL_PORT : parsed;
};

export const getIgnoredPanelPortWarning = (env: {
	NODE_ENV?: string;
	PORT?: string;
}): string | null => {
	// .env.production.example ships PORT=3000, so only warn when PORT asks for another port.
	if (
		env.NODE_ENV === "production" &&
		env.PORT &&
		env.PORT !== String(DOKPLOY_PANEL_PORT)
	) {
		return `Ignoring PORT=${env.PORT}: Dokploy listens on port ${DOKPLOY_PANEL_PORT} in production.`;
	}
	return null;
};
