// The Monitoring page asks for the panel host's own stats under this name. No
// service stands behind it, so the owner's role is the whole check. The page, the
// API and the websocket share these two: a rule of its own on one side brings back
// 401 answers for a page the menu offers.
export const PANEL_MONITORING_APP_NAME = "dokploy";

// A request that names a service goes through that service's own check instead.
export const isPanelMonitoring = (appName: string, serviceId?: string | null) =>
	appName === PANEL_MONITORING_APP_NAME && !serviceId;

export const canReadPanelMonitoring = (role: string | null | undefined) =>
	role === "owner";
