import { Link } from "@tanstack/react-router";
import copy from "copy-to-clipboard";
import { Copy, Eye, EyeOff } from "lucide-react";
import { type ReactNode, useEffect, useState } from "react";
import { toast } from "sonner";
import { ShowLibsqlPrimaryUrl } from "~/components/dashboard/libsql/general/show-libsql-primary-url";
import { ListLoader } from "~/components/shared/list-states";
import { UpdateDatabasePassword } from "~/components/shared/update-database-password";
import { Button } from "~/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "~/components/ui/card";
import { Input } from "~/components/ui/input";
import { useDatabaseCredentials } from "~/hooks/use-database-credentials";
import {
	buildLibsqlGrpcUrl,
	buildLibsqlUrl,
	buildMariadbUrl,
	buildMysqlUrl,
	buildPostgresUrl,
	buildRedisUrl,
} from "~/lib/database-connection-url";
import {
	buildExternalMongoUrl,
	buildInternalMongoUrl,
} from "~/lib/mongo-connection-url";
import { api } from "~/utils/api";

const MASK = "••••••••";

type Field = {
	label: string;
	value: string;
	secret?: boolean;
	copy?: boolean;
	action?: ReactNode;
	resolve?: () => Promise<string>;
};

type PortField = { key: string; label: string; value: number | null };

function ConnectionView({
	reveal,
	serverId,
	serverIp,
	internal,
	ports,
	externalUrls,
	onSavePorts,
	extra,
}: {
	reveal: () => Promise<unknown>;
	serverId?: string | null;
	serverIp?: string | null;
	internal: Field[];
	ports: PortField[];
	externalUrls: (ip: string) => Field[];
	onSavePorts: (ports: Record<string, number | null>) => Promise<unknown>;
	extra?: ReactNode;
}) {
	const { data: panelIp } = api.settings.getIp.useQuery();
	const { data: permissions } = api.user.getPermissions.useQuery();
	const canEdit = !!permissions?.service.create;
	const ip = serverIp || panelIp;
	const [revealed, setRevealed] = useState(false);
	const [isRevealing, setIsRevealing] = useState(false);
	const [draft, setDraft] = useState<Record<string, string>>({});
	const [isSaving, setIsSaving] = useState(false);

	const portsKey = ports.map((p) => `${p.key}=${p.value ?? ""}`).join(",");
	useEffect(() => {
		setDraft(
			Object.fromEntries(ports.map((p) => [p.key, p.value?.toString() ?? ""])),
		);
	}, [portsKey]);

	const show = (field: Field) =>
		field.secret && !revealed ? MASK : field.value;

	const isExposed = ports.some((p) => p.value);
	const isDirty = ports.some(
		(p) => (p.value?.toString() ?? "") !== draft[p.key],
	);

	const save = async () => {
		const parsed: Record<string, number | null> = {};
		for (const p of ports) {
			const raw = draft[p.key]?.trim() ?? "";
			const port = raw === "" ? null : Number(raw);
			if (
				port !== null &&
				(!Number.isInteger(port) || port < 1 || port > 65535)
			) {
				toast.error(`${p.label}: use a port between 1 and 65535`);
				return;
			}
			parsed[p.key] = port;
		}
		setIsSaving(true);
		await onSavePorts(parsed)
			.then(() => toast.success("Public access updated"))
			.catch((error: Error) => toast.error(error.message))
			.finally(() => setIsSaving(false));
	};

	const toggleReveal = async () => {
		if (revealed) {
			setRevealed(false);
			return;
		}
		setIsRevealing(true);
		try {
			await reveal();
			setRevealed(true);
		} catch (error) {
			toast.error(
				error instanceof Error ? error.message : "Failed to reveal credentials",
			);
		} finally {
			setIsRevealing(false);
		}
	};

	const revealButton = (
		<Button
			variant="ghost"
			size="icon-sm"
			className="text-muted-foreground"
			aria-label={revealed ? "Hide secrets" : "Show secrets"}
			disabled={isRevealing}
			onClick={toggleReveal}
		>
			{revealed ? (
				<EyeOff className="size-3.5" />
			) : (
				<Eye className="size-3.5" />
			)}
		</Button>
	);

	return (
		<>
			{extra}
			<Card>
				<CardHeader className="flex flex-row items-center justify-between gap-4">
					<CardTitle>Internal connection</CardTitle>
					{revealButton}
				</CardHeader>
				<CardContent>
					<FieldList
						fields={
							canEdit
								? internal
								: internal.map((field) => ({ ...field, action: undefined }))
						}
						show={show}
					/>
				</CardContent>
			</Card>
			<Card>
				<CardHeader className="flex flex-row items-center justify-between gap-4">
					<CardTitle>Public access</CardTitle>
					<span className="text-xs text-muted-foreground">
						{isExposed ? "Exposed to the internet" : "Not exposed"}
					</span>
				</CardHeader>
				<CardContent className="flex flex-col gap-3">
					<div className="flex flex-wrap items-center gap-2">
						{ports.map((p) => (
							<div
								key={p.key}
								className="flex h-8 items-center overflow-hidden rounded-md border border-border bg-card text-sm focus-within:border-muted-foreground/30"
							>
								<span className="border-r border-border px-2.5 text-xs text-muted-foreground">
									{p.label}
								</span>
								<Input
									inputMode="numeric"
									aria-label={`${p.label} external port`}
									placeholder="Off"
									disabled={!canEdit}
									value={draft[p.key] ?? ""}
									onChange={(e) =>
										setDraft((d) => ({ ...d, [p.key]: e.target.value }))
									}
									className="h-8 w-20 rounded-none border-0 bg-transparent px-2.5 font-mono shadow-none focus-visible:ring-0"
								/>
							</div>
						))}
						{canEdit && (
							<Button
								size="sm"
								variant={isDirty ? "default" : "outline"}
								disabled={!isDirty}
								isLoading={isSaving}
								onClick={save}
							>
								Save
							</Button>
						)}
					</div>
					{isExposed &&
						(ip ? (
							<FieldList fields={externalUrls(ip)} show={show} />
						) : (
							<p className="text-xs text-yellow-600 dark:text-yellow-500">
								Set the{" "}
								{serverId ? (
									<Link
										to="/infrastructure/$serverId"
										params={{ serverId }}
										className="underline"
									>
										server IP
									</Link>
								) : (
									<Link
										to="/settings/$section"
										params={{ section: "server" }}
										className="underline"
									>
										server IP
									</Link>
								)}{" "}
								to get the public URL.
							</p>
						))}
				</CardContent>
			</Card>
		</>
	);
}

function FieldList({
	fields,
	show,
}: {
	fields: Field[];
	show: (field: Field) => string;
}) {
	return (
		<div className="overflow-hidden rounded-lg border border-border">
			{fields.map((field) => (
				<div
					key={field.label}
					className="grid grid-cols-[80px_minmax(0,1fr)_auto] items-center gap-3 border-b border-border px-3 py-2.5 last:border-b-0 sm:grid-cols-[120px_minmax(0,1fr)_auto] sm:px-4"
				>
					<span className="text-xs text-muted-foreground">{field.label}</span>
					<span className="truncate font-mono text-[14px]">{show(field)}</span>
					<div className="flex items-center gap-0.5">
						{field.action}
						{field.copy !== false && (
							<Button
								variant="ghost"
								size="icon-xs"
								className="text-muted-foreground"
								aria-label={`Copy ${field.label.toLowerCase()}`}
								onClick={async () => {
									try {
										const value = field.resolve
											? await field.resolve()
											: field.value;
										copy(value);
										toast.success(`${field.label} copied`);
									} catch (error) {
										toast.error(
											error instanceof Error
												? error.message
												: `Failed to copy ${field.label.toLowerCase()}`,
										);
									}
								}}
							>
								<Copy className="size-3.5" />
							</Button>
						)}
					</div>
				</div>
			))}
		</div>
	);
}

const passwordField = (
	label: string,
	value: string,
	resolve: () => Promise<string>,
	onChange: (password: string) => Promise<unknown>,
	onDone: () => void,
): Field => ({
	label,
	value,
	secret: true,
	resolve,
	action: (
		<UpdateDatabasePassword
			label={label}
			onUpdatePassword={async (password) => {
				await onChange(password);
				toast.success(`${label} updated`);
				onDone();
			}}
		/>
	),
});

export function PostgresConnection({ id }: { id: string }) {
	const utils = api.useUtils();
	const { data } = api.postgres.one.useQuery({ postgresId: id });
	const { credentials, reveal, forget } = useDatabaseCredentials(
		"postgres",
		id,
		data,
	);
	const changePassword = api.postgres.changePassword.useMutation();
	const savePort = api.postgres.saveExternalPort.useMutation();
	if (!credentials) return <ListLoader rows={4} />;
	const refresh = () => {
		forget();
		return utils.postgres.one.invalidate({ postgresId: id });
	};
	const url = (c: typeof credentials, host: string, port: number) =>
		buildPostgresUrl(
			{
				databaseUser: c.databaseUser,
				databasePassword: c.databasePassword ?? "",
				databaseName: c.databaseName,
			},
			{ host, port },
		);
	return (
		<ConnectionView
			reveal={reveal}
			serverId={credentials.serverId}
			serverIp={credentials.server?.ipAddress}
			internal={[
				{ label: "Host", value: credentials.appName },
				{ label: "Port", value: "5432" },
				{ label: "User", value: credentials.databaseUser },
				{ label: "Database", value: credentials.databaseName },
				passwordField(
					"Password",
					credentials.databasePassword ?? "",
					async () => (await reveal()).databasePassword ?? "",
					(password) =>
						changePassword.mutateAsync({ postgresId: id, password }),
					refresh,
				),
				{
					label: "URL",
					value: url(credentials, credentials.appName, 5432),
					secret: true,
					resolve: async () => url(await reveal(), credentials.appName, 5432),
				},
			]}
			ports={[
				{
					key: "externalPort",
					label: "Port",
					value: credentials.externalPort,
				},
			]}
			externalUrls={(ip) =>
				credentials.externalPort
					? [
							{
								label: "URL",
								value: url(credentials, ip, credentials.externalPort),
								secret: true,
								resolve: async () =>
									url(await reveal(), ip, credentials.externalPort ?? 0),
							},
						]
					: []
			}
			onSavePorts={(ports) =>
				savePort
					.mutateAsync({
						postgresId: id,
						externalPort: ports.externalPort ?? null,
					})
					.then(() => utils.postgres.one.invalidate({ postgresId: id }))
			}
		/>
	);
}

export function MysqlConnection({ id }: { id: string }) {
	const utils = api.useUtils();
	const { data } = api.mysql.one.useQuery({ mysqlId: id });
	const { credentials, reveal, forget } = useDatabaseCredentials(
		"mysql",
		id,
		data,
	);
	const changePassword = api.mysql.changePassword.useMutation();
	const savePort = api.mysql.saveExternalPort.useMutation();
	if (!credentials) return <ListLoader rows={4} />;
	const refresh = () => {
		forget();
		return utils.mysql.one.invalidate({ mysqlId: id });
	};
	const url = (c: typeof credentials, host: string, port: number) =>
		buildMysqlUrl(
			{
				databaseUser: c.databaseUser,
				databasePassword: c.databasePassword ?? "",
				databaseName: c.databaseName,
			},
			{ host, port },
		);
	return (
		<ConnectionView
			reveal={reveal}
			serverId={credentials.serverId}
			serverIp={credentials.server?.ipAddress}
			internal={[
				{ label: "Host", value: credentials.appName },
				{ label: "Port", value: "3306" },
				{ label: "User", value: credentials.databaseUser },
				{ label: "Database", value: credentials.databaseName },
				passwordField(
					"Password",
					credentials.databasePassword ?? "",
					async () => (await reveal()).databasePassword ?? "",
					(password) =>
						changePassword.mutateAsync({ mysqlId: id, password, type: "user" }),
					refresh,
				),
				passwordField(
					"Root password",
					credentials.databaseRootPassword ?? "",
					async () => (await reveal()).databaseRootPassword ?? "",
					(password) =>
						changePassword.mutateAsync({ mysqlId: id, password, type: "root" }),
					refresh,
				),
				{
					label: "URL",
					value: url(credentials, credentials.appName, 3306),
					secret: true,
					resolve: async () => url(await reveal(), credentials.appName, 3306),
				},
			]}
			ports={[
				{
					key: "externalPort",
					label: "Port",
					value: credentials.externalPort,
				},
			]}
			externalUrls={(ip) =>
				credentials.externalPort
					? [
							{
								label: "URL",
								value: url(credentials, ip, credentials.externalPort),
								secret: true,
								resolve: async () =>
									url(await reveal(), ip, credentials.externalPort ?? 0),
							},
						]
					: []
			}
			onSavePorts={(ports) =>
				savePort
					.mutateAsync({
						mysqlId: id,
						externalPort: ports.externalPort ?? null,
					})
					.then(() => utils.mysql.one.invalidate({ mysqlId: id }))
			}
		/>
	);
}

export function MariadbConnection({ id }: { id: string }) {
	const utils = api.useUtils();
	const { data } = api.mariadb.one.useQuery({ mariadbId: id });
	const { credentials, reveal, forget } = useDatabaseCredentials(
		"mariadb",
		id,
		data,
	);
	const changePassword = api.mariadb.changePassword.useMutation();
	const savePort = api.mariadb.saveExternalPort.useMutation();
	if (!credentials) return <ListLoader rows={4} />;
	const refresh = () => {
		forget();
		return utils.mariadb.one.invalidate({ mariadbId: id });
	};
	const url = (c: typeof credentials, host: string, port: number) =>
		buildMariadbUrl(
			{
				databaseUser: c.databaseUser,
				databasePassword: c.databasePassword ?? "",
				databaseName: c.databaseName,
			},
			{ host, port },
		);
	return (
		<ConnectionView
			reveal={reveal}
			serverId={credentials.serverId}
			serverIp={credentials.server?.ipAddress}
			internal={[
				{ label: "Host", value: credentials.appName },
				{ label: "Port", value: "3306" },
				{ label: "User", value: credentials.databaseUser },
				{ label: "Database", value: credentials.databaseName },
				passwordField(
					"Password",
					credentials.databasePassword ?? "",
					async () => (await reveal()).databasePassword ?? "",
					(password) =>
						changePassword.mutateAsync({
							mariadbId: id,
							password,
							type: "user",
						}),
					refresh,
				),
				passwordField(
					"Root password",
					credentials.databaseRootPassword ?? "",
					async () => (await reveal()).databaseRootPassword ?? "",
					(password) =>
						changePassword.mutateAsync({
							mariadbId: id,
							password,
							type: "root",
						}),
					refresh,
				),
				{
					label: "URL",
					value: url(credentials, credentials.appName, 3306),
					secret: true,
					resolve: async () => url(await reveal(), credentials.appName, 3306),
				},
			]}
			ports={[
				{
					key: "externalPort",
					label: "Port",
					value: credentials.externalPort,
				},
			]}
			externalUrls={(ip) =>
				credentials.externalPort
					? [
							{
								label: "URL",
								value: url(credentials, ip, credentials.externalPort),
								secret: true,
								resolve: async () =>
									url(await reveal(), ip, credentials.externalPort ?? 0),
							},
						]
					: []
			}
			onSavePorts={(ports) =>
				savePort
					.mutateAsync({
						mariadbId: id,
						externalPort: ports.externalPort ?? null,
					})
					.then(() => utils.mariadb.one.invalidate({ mariadbId: id }))
			}
		/>
	);
}

export function MongoConnection({ id }: { id: string }) {
	const utils = api.useUtils();
	const { data } = api.mongo.one.useQuery({ mongoId: id });
	const { credentials, reveal, forget } = useDatabaseCredentials(
		"mongo",
		id,
		data,
	);
	const changePassword = api.mongo.changePassword.useMutation();
	const savePort = api.mongo.saveExternalPort.useMutation();
	if (!credentials) return <ListLoader rows={4} />;
	const refresh = () => {
		forget();
		return utils.mongo.one.invalidate({ mongoId: id });
	};
	const internalUrl = (c: typeof credentials) =>
		buildInternalMongoUrl({
			databaseUser: c.databaseUser,
			databasePassword: c.databasePassword ?? "",
			appName: c.appName,
			replicaSets: c.replicaSets,
		});
	const externalUrl = (c: typeof credentials, host: string, port: number) =>
		buildExternalMongoUrl({
			databaseUser: c.databaseUser,
			databasePassword: c.databasePassword ?? "",
			host,
			port,
		});
	return (
		<ConnectionView
			reveal={reveal}
			serverId={credentials.serverId}
			serverIp={credentials.server?.ipAddress}
			internal={[
				{ label: "Host", value: credentials.appName },
				{ label: "Port", value: "27017" },
				{ label: "User", value: credentials.databaseUser },
				passwordField(
					"Password",
					credentials.databasePassword ?? "",
					async () => (await reveal()).databasePassword ?? "",
					(password) => changePassword.mutateAsync({ mongoId: id, password }),
					refresh,
				),
				{
					label: "URL",
					value: internalUrl(credentials),
					secret: true,
					resolve: async () => internalUrl(await reveal()),
				},
			]}
			ports={[
				{
					key: "externalPort",
					label: "Port",
					value: credentials.externalPort,
				},
			]}
			externalUrls={(ip) =>
				credentials.externalPort
					? [
							{
								label: "URL",
								value: externalUrl(credentials, ip, credentials.externalPort),
								secret: true,
								resolve: async () =>
									externalUrl(
										await reveal(),
										ip,
										credentials.externalPort ?? 0,
									),
							},
						]
					: []
			}
			onSavePorts={(ports) =>
				savePort
					.mutateAsync({
						mongoId: id,
						externalPort: ports.externalPort ?? null,
					})
					.then(() => utils.mongo.one.invalidate({ mongoId: id }))
			}
		/>
	);
}

export function RedisConnection({ id }: { id: string }) {
	const utils = api.useUtils();
	const { data } = api.redis.one.useQuery({ redisId: id });
	const { credentials, reveal, forget } = useDatabaseCredentials(
		"redis",
		id,
		data,
	);
	const changePassword = api.redis.changePassword.useMutation();
	const savePort = api.redis.saveExternalPort.useMutation();
	if (!credentials) return <ListLoader rows={4} />;
	const refresh = () => {
		forget();
		return utils.redis.one.invalidate({ redisId: id });
	};
	const url = (c: typeof credentials, host: string, port: number) =>
		buildRedisUrl(
			{ databasePassword: c.databasePassword ?? "" },
			{ host, port },
		);
	return (
		<ConnectionView
			reveal={reveal}
			serverId={credentials.serverId}
			serverIp={credentials.server?.ipAddress}
			internal={[
				{ label: "Host", value: credentials.appName },
				{ label: "Port", value: "6379" },
				{ label: "User", value: "default" },
				passwordField(
					"Password",
					credentials.databasePassword ?? "",
					async () => (await reveal()).databasePassword ?? "",
					(password) => changePassword.mutateAsync({ redisId: id, password }),
					refresh,
				),
				{
					label: "URL",
					value: url(credentials, credentials.appName, 6379),
					secret: true,
					resolve: async () => url(await reveal(), credentials.appName, 6379),
				},
			]}
			ports={[
				{
					key: "externalPort",
					label: "Port",
					value: credentials.externalPort,
				},
			]}
			externalUrls={(ip) =>
				credentials.externalPort
					? [
							{
								label: "URL",
								value: url(credentials, ip, credentials.externalPort),
								secret: true,
								resolve: async () =>
									url(await reveal(), ip, credentials.externalPort ?? 0),
							},
						]
					: []
			}
			onSavePorts={(ports) =>
				savePort
					.mutateAsync({
						redisId: id,
						externalPort: ports.externalPort ?? null,
					})
					.then(() => utils.redis.one.invalidate({ redisId: id }))
			}
		/>
	);
}

export function LibsqlConnection({ id }: { id: string }) {
	const utils = api.useUtils();
	const { data } = api.libsql.one.useQuery({ libsqlId: id });
	const { credentials, reveal } = useDatabaseCredentials("libsql", id, data);
	const savePorts = api.libsql.saveExternalPorts.useMutation();
	if (!credentials) return <ListLoader rows={4} />;
	const refresh = () => utils.libsql.one.invalidate({ libsqlId: id });
	const url = (c: typeof credentials, host: string, port: number) =>
		buildLibsqlUrl(
			{
				databaseUser: c.databaseUser,
				databasePassword: c.databasePassword ?? "",
			},
			{ host, port },
		);
	const isPrimary = credentials.sqldNode !== "replica";
	return (
		<ConnectionView
			reveal={reveal}
			serverId={credentials.serverId}
			serverIp={credentials.server?.ipAddress}
			extra={
				credentials.sqldNode === "replica" ? (
					<ShowLibsqlPrimaryUrl libsqlId={id} />
				) : undefined
			}
			internal={[
				{ label: "Host", value: credentials.appName },
				{
					label: "Ports",
					value: isPrimary
						? "8080 · gRPC 5001 · admin 5000"
						: "8080 · admin 5000",
					copy: false,
				},
				{ label: "User", value: credentials.databaseUser },
				{
					label: "Password",
					value: credentials.databasePassword ?? "",
					secret: true,
					resolve: async () => (await reveal()).databasePassword ?? "",
				},
				{
					label: "Node",
					value: `${credentials.sqldNode}${credentials.enableNamespaces ? " · namespaces" : ""}`,
					copy: false,
				},
				{
					label: "URL",
					value: url(credentials, credentials.appName, 8080),
					secret: true,
					resolve: async () => url(await reveal(), credentials.appName, 8080),
				},
				...(isPrimary
					? [
							{
								label: "Replication",
								value: buildLibsqlGrpcUrl({
									host: credentials.appName,
									port: 5001,
								}),
							},
						]
					: []),
			]}
			ports={[
				{
					key: "externalPort",
					label: "HTTP",
					value: credentials.externalPort,
				},
				...(isPrimary
					? [
							{
								key: "externalGRPCPort",
								label: "gRPC",
								value: credentials.externalGRPCPort,
							},
						]
					: []),
				{
					key: "externalAdminPort",
					label: "Admin",
					value: credentials.externalAdminPort,
				},
			]}
			externalUrls={(ip) => {
				const fields: Field[] = [];
				if (credentials.externalPort) {
					fields.push({
						label: "URL",
						value: url(credentials, ip, credentials.externalPort),
						secret: true,
						resolve: async () =>
							url(await reveal(), ip, credentials.externalPort ?? 0),
					});
				}
				if (isPrimary && credentials.externalGRPCPort) {
					fields.push({
						label: "Replication",
						value: buildLibsqlGrpcUrl({
							host: ip,
							port: credentials.externalGRPCPort,
						}),
					});
				}
				return fields;
			}}
			onSavePorts={(ports) =>
				savePorts
					.mutateAsync({
						libsqlId: id,
						externalPort: ports.externalPort ?? null,
						externalGRPCPort: ports.externalGRPCPort ?? null,
						externalAdminPort: ports.externalAdminPort ?? null,
					})
					.then(refresh)
			}
		/>
	);
}
