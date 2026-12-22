import { readFileSync } from "node:fs";
import path from "node:path";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { PanelOnlyDeleteSection } from "@/components/shared/panel-only-delete";
import {
	canConfirmDelete,
	createPanelOnlyDeleteState,
	getPanelOnlyDeleteWarning,
	isServerPreconditionError,
	PANEL_ONLY_DELETE_WARNING,
	reducePanelOnlyDeleteError,
	runBulkServiceDelete,
} from "@/utils/panel-only-delete";

const readAppFile = (relPath: string) =>
	readFileSync(path.resolve(__dirname, "../..", relPath), "utf8");

const trpcError = (code: string | undefined, message: string) =>
	Object.assign(new Error(message), {
		data: code ? { code } : undefined,
	});

describe("panel-only delete helper", () => {
	it("recognizes only PRECONDITION_FAILED as a server reachability failure", () => {
		expect(
			isServerPreconditionError(
				trpcError("PRECONDITION_FAILED", "Server unreachable"),
			),
		).toBe(true);
		expect(
			isServerPreconditionError(trpcError("FORBIDDEN", "Not allowed")),
		).toBe(false);
		expect(
			isServerPreconditionError(
				trpcError(undefined, "Sensitive action verification cancelled"),
			),
		).toBe(false);
		expect(isServerPreconditionError(new Error("Network error"))).toBe(false);
		expect(isServerPreconditionError(null)).toBe(false);
	});

	it("offers panel-only removal on PRECONDITION_FAILED and never on FORBIDDEN or cancelled 2FA", () => {
		const initial = createPanelOnlyDeleteState(false);

		const forbidden = reducePanelOnlyDeleteError(
			initial,
			trpcError("FORBIDDEN", "Missing delete permission"),
		);
		expect(forbidden.isPreconditionFailed).toBe(false);
		expect(forbidden.state.offered).toBe(false);
		expect(forbidden.state.errorMessage).toBe("Missing delete permission");

		const cancelled2fa = reducePanelOnlyDeleteError(
			initial,
			trpcError(undefined, "Verification cancelled"),
		);
		expect(cancelled2fa.isPreconditionFailed).toBe(false);
		expect(cancelled2fa.state.offered).toBe(false);

		const unreachable = reducePanelOnlyDeleteError(
			initial,
			trpcError("PRECONDITION_FAILED", "SSH timed out"),
		);
		expect(unreachable.isPreconditionFailed).toBe(true);
		expect(unreachable.state.offered).toBe(true);
		expect(unreachable.state.enabled).toBe(false);
		expect(unreachable.state.errorMessage).toBe("SSH timed out");
	});

	it("unlocks confirmation for a service stuck in running once panel-only is checked", () => {
		expect(canConfirmDelete({ isRunning: true, panelOnlyEnabled: false })).toBe(
			false,
		);
		expect(canConfirmDelete({ isRunning: true, panelOnlyEnabled: true })).toBe(
			true,
		);
		expect(
			canConfirmDelete({ isRunning: false, panelOnlyEnabled: false }),
		).toBe(true);
	});

	it("partitions bulk delete outcomes so only PRECONDITION_FAILED services are offered for panel-only retry", async () => {
		const services = [
			{ id: "s1", name: "Healthy App" },
			{ id: "s2", name: "Dead Server App" },
			{ id: "s3", name: "Forbidden App" },
			{ id: "s4", name: "Dead Server DB" },
		];

		const outcome = await runBulkServiceDelete(services, async (service) => {
			if (service.id === "s2") {
				throw trpcError("PRECONDITION_FAILED", "SSH connection refused");
			}
			if (service.id === "s3") {
				throw trpcError("FORBIDDEN", "Permission denied");
			}
			if (service.id === "s4") {
				throw trpcError("PRECONDITION_FAILED", "Docker daemon not running");
			}
		});

		expect(outcome.deletedCount).toBe(1);
		expect(outcome.preconditionFailed).toEqual([
			{ item: services[1], message: "SSH connection refused" },
			{ item: services[3], message: "Docker daemon not running" },
		]);
		expect(outcome.otherFailed).toEqual([
			{ item: services[2], message: "Permission denied" },
		]);
	});

	it("warns that the panel forgets the service while it may keep running with its data", () => {
		expect(PANEL_ONLY_DELETE_WARNING).toContain("forget");
		expect(PANEL_ONLY_DELETE_WARNING).toContain("settings");
		expect(PANEL_ONLY_DELETE_WARNING).toContain("running on the server");
		expect(PANEL_ONLY_DELETE_WARNING).toContain("data");
		expect(getPanelOnlyDeleteWarning(2)).toContain("these services");
	});
});

describe("PanelOnlyDeleteSection rendering", () => {
	it("renders nothing when neither error nor panel-only offer is active", () => {
		const html = renderToStaticMarkup(
			React.createElement(PanelOnlyDeleteSection, {
				id: "test-empty",
				offered: false,
				checked: false,
				onCheckedChange: () => {},
				errorMessage: null,
			}),
		);
		expect(html).toBe("");
	});

	it("renders only the error without the panel-only option when offered is false", () => {
		const html = renderToStaticMarkup(
			React.createElement(PanelOnlyDeleteSection, {
				id: "test-forbidden",
				offered: false,
				checked: false,
				onCheckedChange: () => {},
				errorMessage: "Permission denied",
			}),
		);
		expect(html).toContain("Permission denied");
		expect(html).not.toContain("Remove from panel only");
		expect(html).not.toContain(PANEL_ONLY_DELETE_WARNING);
	});

	it("renders the panel-only checkbox and warning when offered", () => {
		const html = renderToStaticMarkup(
			React.createElement(PanelOnlyDeleteSection, {
				id: "test-offered",
				offered: true,
				checked: false,
				onCheckedChange: () => {},
				errorMessage: "SSH timed out",
			}),
		);
		expect(html).toContain("SSH timed out");
		expect(html).toContain("Remove from panel only");
		expect(html).toContain(PANEL_ONLY_DELETE_WARNING);
	});
});

describe("delete dialogs and hooks wiring", () => {
	it("DeleteService uses the shared helper, unlocks running with panelOnly, blocks closing while pending, and sends panelOnly", () => {
		const source = readAppFile(
			"components/dashboard/compose/delete-service.tsx",
		);
		expect(source).toContain("usePanelOnlyDelete(isRunning &&");
		expect(source).toContain("canConfirmDelete(");
		expect(source).toContain("if (!open && isPending) return;");
		expect(source).toContain("panelOnly: panelOnly.enabled || undefined");
		expect(source).toContain("PanelOnlyDeleteSection");
		expect(source).not.toContain(".catch(() => {");
	});

	it("useServiceActions forwards panelOnly for all 8 service types on delete", () => {
		const source = readAppFile("utils/hooks/use-service-actions.ts");
		expect(source).toContain("panelOnly?: boolean");
		for (const call of [
			"application.delete.mutateAsync({ applicationId: id, panelOnly })",
			"compose.delete.mutateAsync(",
			"postgres.delete.mutateAsync({ postgresId: id, panelOnly })",
			"mysql.delete.mutateAsync({ mysqlId: id, panelOnly })",
			"mariadb.delete.mutateAsync({ mariadbId: id, panelOnly })",
			"mongo.delete.mutateAsync({ mongoId: id, panelOnly })",
			"redis.delete.mutateAsync({ redisId: id, panelOnly })",
			"libsql.delete.mutateAsync({ libsqlId: id, panelOnly })",
		]) {
			expect(source).toContain(call);
		}
	});

	it("ServerServicesList keeps its contract and offers panelOnly on server failure", () => {
		const source = readAppFile(
			"components/dashboard/settings/servers/server-services-list.tsx",
		);
		expect(source).toContain("usePanelOnlyDelete(false)");
		expect(source).toContain("PanelOnlyDeleteSection");
		expect(source).toContain("panelOnly: panelOnly.enabled || undefined");
		expect(source).not.toContain("DialogAction");
	});

	it("environment page waits for delete response, names services, and retries only PRECONDITION_FAILED services", () => {
		const source = readAppFile(
			"pages/dashboard/project/[projectId]/environment/[environmentId].tsx",
		);
		expect(source).toContain("runBulkServiceDelete(");
		expect(source).toContain("singleDeletePanelOnly");
		expect(source).toContain("bulkDeletePanelOnly");
		expect(source).toContain(
			"setSelectedServices(preconditionFailed.map((f) => f.item.id))",
		);
		expect(source).toContain(
			"Error deleting ${failure.item.name}: ${failure.message}",
		);
		expect(source).not.toContain("Error deleting service ${serviceId}");
	});

	it("useResourceActions formats a clear error without sending panelOnly", () => {
		const source = readAppFile(
			"components/dashboard/settings/users/project-assignments/use-resource-actions.ts",
		);
		expect(source).toContain("isServerPreconditionError");
		expect(source).not.toContain("panelOnly:");
	});
});

describe("Traefik ports, dashboard, and env dialogs error handling", () => {
	it("ManageTraefikPorts loads only when open, disables retries, shows errors, and blocks saving", () => {
		const source = readAppFile(
			"components/dashboard/settings/web-server/manage-traefik-ports.tsx",
		);
		expect(source).toContain("enabled: open");
		expect(source).toContain("retry: false");
		expect(source).toContain("isPortsError");
		expect(source).toContain('<AlertBlock type="error">');
		expect(source).toContain("disabled={isPortsUnavailable}");
	});

	it("ShowTraefikActions loads dashboard status on menu open without retries and blocks toggle on error", () => {
		const source = readAppFile(
			"components/dashboard/settings/servers/actions/show-traefik-actions.tsx",
		);
		expect(source).toContain("enabled: menuOpen");
		expect(source).toContain("retry: false");
		expect(source).toContain("isDashboardError");
		expect(source).toContain('<AlertBlock type="error">');
		expect(source).toContain("isDashboardUnavailable");
	});

	it("EditTraefikEnv loads only when open, disables retries, shows read errors, and blocks editing/saving", () => {
		const source = readAppFile(
			"components/dashboard/settings/web-server/edit-traefik-env.tsx",
		);
		expect(source).toContain("enabled: isOpen");
		expect(source).toContain("retry: false");
		expect(source).toContain("isReadError");
		expect(source).toContain("disabled={isEnvUnavailable}");
	});
});
