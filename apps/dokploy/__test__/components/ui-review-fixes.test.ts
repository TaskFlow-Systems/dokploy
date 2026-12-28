import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { canAccessInfrastructure } from "../../src/components/dashboard/infrastructure/sections";

const src = (rel: string) =>
	readFileSync(path.resolve(__dirname, "../../src", rel), "utf8");

describe("UI review fixes (U1-U7 and nits)", () => {
	it("U1: database-connection links remote servers to /infrastructure/$serverId and local host to /settings/server", () => {
		const source = src("components/dashboard/project/database-connection.tsx");
		expect(source).toContain('to="/infrastructure/$serverId"');
		expect(source).toContain('params={{ section: "server" }}');
		expect(source).not.toContain('"web-server"');
		expect(source).not.toContain('section: serverId ? "servers"');
	});

	it("U2: service-panel action row wraps on narrow screens", () => {
		const source = src("components/dashboard/project/service-panel.tsx");
		expect(source).toContain(
			'<div className="flex flex-wrap items-center gap-1">',
		);
		expect(source).not.toContain(
			'<div className="flex shrink-0 items-center gap-1">',
		);
	});

	it("U3: project-card constrains grid item width so long names truncate", () => {
		const source = src("components/dashboard/projects/project-card.tsx");
		expect(source).toMatch(/<article className="[^"]*\bmin-w-0\b/);
		expect(source).toContain("flex min-w-0 items-center gap-2");
	});

	it("U4: project-settings gates environment Edit, hides empty Actions menus, and makes fields read-only without project.update", () => {
		const source = src("components/dashboard/project/project-settings.tsx");
		expect(source).toContain("permissions?.project.update");
		expect(source).toContain("readOnly={!canUpdateProject}");
		expect(source).toContain("if (!canUpdateProject) return;");
		expect(source).toContain(
			"permissions?.environment.update && !environment.isDefault",
		);
		expect(source).toContain("hasEnvActions ?");
	});

	it("U5 & Nit 3: project-page exposes environment freeze on phones and keys Canvas by environmentId", () => {
		const source = src("components/dashboard/project/project-page.tsx");
		expect(source).toContain('className="ml-auto shrink-0 py-1 md:hidden"');
		expect(source).toMatch(/<Canvas\s+key=\{environmentId\}/);
	});

	it("U6: infrastructure access helper and routes reject members without infrastructure permissions", () => {
		const emptyPermissions = {
			docker: { read: false },
			traefikFiles: { read: false },
			server: { read: false },
			sandbox: { read: false },
		};
		expect(canAccessInfrastructure(undefined)).toBe(false);
		expect(canAccessInfrastructure(emptyPermissions as never)).toBe(false);
		expect(
			canAccessInfrastructure({
				...emptyPermissions,
				docker: { read: true },
			} as never),
		).toBe(true);
		expect(
			canAccessInfrastructure({
				...emptyPermissions,
				traefikFiles: { read: true },
			} as never),
		).toBe(true);
		expect(
			canAccessInfrastructure({
				...emptyPermissions,
				server: { read: true },
			} as never),
		).toBe(true);
		expect(
			canAccessInfrastructure({
				...emptyPermissions,
				sandbox: { read: true },
			} as never),
		).toBe(true);

		const indexRoute = src("routes/_app/infrastructure/index.tsx");
		const serverRoute = src("routes/_app/infrastructure/$serverId/route.tsx");
		const layout = src(
			"components/dashboard/infrastructure/infrastructure.tsx",
		);
		expect(indexRoute).toContain("NoInfrastructureAccess");
		expect(serverRoute).toContain("if (!hasAccess || !found)");
		expect(layout).toContain("if (!hasAccess)");
	});

	it("U7: tag.all waits for tag.read and HandleTag waits for tag.create", () => {
		const toolbar = src("components/dashboard/projects/projects-toolbar.tsx");
		const filter = src("components/shared/tag-filter.tsx");
		expect(toolbar).toContain("enabled: canReadTags");
		expect(filter).toContain("permissions?.tag.create");
		expect(filter).toContain("{canCreate && <HandleTag />}");
	});

	it("Nits: domains title and search entry, read-only build controls, and /dashboard/settings/server redirect", () => {
		const domainsRoute = src("routes/_app/domains.tsx");
		const search = src("components/dashboard/search-command.tsx");
		const timeout = src(
			"components/dashboard/settings/servers/actions/build-timeout.tsx",
		);
		const concurrency = src(
			"components/dashboard/settings/servers/actions/builds-concurrency.tsx",
		);
		const legacyRoute = src("routes/dashboard/$.tsx");

		expect(domainsRoute).toContain("<HeaderTitle>Domains</HeaderTitle>");
		expect(search).toContain('navigate({ to: "/domains" })');
		expect(timeout).toContain("readOnly={!canSave}");
		expect(timeout).toContain("{canSave && (");
		expect(concurrency).toContain("readOnly={!canSave}");
		expect(concurrency).toContain("{canSave && (");
		expect(legacyRoute).not.toContain('parts[1] === "server"');
	});
});
