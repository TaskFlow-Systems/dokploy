import { standardSchemaResolver as zodResolver } from "@hookform/resolvers/standard-schema";
import { useEffect, useState } from "react";
import { useForm } from "react-hook-form";
import { toast } from "sonner";
import { z } from "zod";
import {
	type ComposeEnvImport,
	ComposeVariablesDialog,
} from "~/components/dashboard/compose/environment/compose-variables-dialog";
import { useEnvCompletionSource } from "~/components/shared/env-autocomplete";
import {
	Form,
	FormControl,
	FormField,
	FormItem,
	FormLabel,
} from "~/components/ui/form";
import { Secrets } from "~/components/ui/secrets";
import { Switch } from "~/components/ui/switch";
import { mergeComposeEnv } from "~/lib/compose-env";
import { api } from "~/utils/api";
import type { ServiceType } from "../advanced/show-resources";
import { EnvSaveBar } from "./show";

const addEnvironmentSchema = z.object({
	environment: z.string(),
	createEnvFile: z.boolean(),
});

type EnvironmentSchema = z.infer<typeof addEnvironmentSchema>;

interface Props {
	id: string;
	type: Exclude<ServiceType | "compose", "application">;
}

export const ShowEnvironment = ({ id, type }: Props) => {
	const { data: permissions } = api.user.getPermissions.useQuery();
	const canWrite = permissions?.envVars.write ?? false;
	const canImportComposeVariables =
		type === "compose" &&
		canWrite &&
		(permissions?.envVars.read ?? false) &&
		(permissions?.service.create ?? false);
	const queryMap = {
		compose: () =>
			api.compose.one.useQuery({ composeId: id }, { enabled: !!id }),
		libsql: () => api.libsql.one.useQuery({ libsqlId: id }, { enabled: !!id }),
		mariadb: () =>
			api.mariadb.one.useQuery({ mariadbId: id }, { enabled: !!id }),
		mongo: () => api.mongo.one.useQuery({ mongoId: id }, { enabled: !!id }),
		mysql: () => api.mysql.one.useQuery({ mysqlId: id }, { enabled: !!id }),
		postgres: () =>
			api.postgres.one.useQuery({ postgresId: id }, { enabled: !!id }),
		redis: () => api.redis.one.useQuery({ redisId: id }, { enabled: !!id }),
	};
	const { data, refetch } = queryMap[type]
		? queryMap[type]()
		: api.mongo.one.useQuery({ mongoId: id }, { enabled: !!id });
	const completionSource = useEnvCompletionSource({
		projectEnv: data?.environment?.project?.env,
		environmentEnv: data?.environment?.env,
		projectId: data?.environment?.projectId,
		environmentId: data?.environment?.environmentId,
	});

	const mutationMap = {
		compose: () => api.compose.saveEnvironment.useMutation(),
		libsql: () => api.libsql.saveEnvironment.useMutation(),
		mariadb: () => api.mariadb.saveEnvironment.useMutation(),
		mongo: () => api.mongo.saveEnvironment.useMutation(),
		mysql: () => api.mysql.saveEnvironment.useMutation(),
		postgres: () => api.postgres.saveEnvironment.useMutation(),
		redis: () => api.redis.saveEnvironment.useMutation(),
	};
	const { mutateAsync, isPending } = mutationMap[type]
		? mutationMap[type]()
		: api.mongo.saveEnvironment.useMutation();
	const revealMutationMap = {
		compose: () => api.compose.revealEnvironment.useMutation(),
		libsql: () => api.libsql.revealEnvironment.useMutation(),
		mariadb: () => api.mariadb.revealEnvironment.useMutation(),
		mongo: () => api.mongo.revealEnvironment.useMutation(),
		mysql: () => api.mysql.revealEnvironment.useMutation(),
		postgres: () => api.postgres.revealEnvironment.useMutation(),
		redis: () => api.redis.revealEnvironment.useMutation(),
	};
	const { mutateAsync: revealEnvironment, isPending: isRevealingEnvironment } =
		revealMutationMap[type]
			? revealMutationMap[type]()
			: api.mongo.revealEnvironment.useMutation();
	const [revealedEnvironment, setRevealedEnvironment] = useState<string | null>(
		null,
	);

	const form = useForm<EnvironmentSchema>({
		defaultValues: {
			environment: "",
			createEnvFile: true,
		},
		resolver: zodResolver(addEnvironmentSchema),
	});

	// Watch form value
	const currentEnvironment = form.watch("environment");
	const currentCreateEnvFile = form.watch("createEnvFile");
	const composeData =
		type === "compose"
			? (data as { createEnvFile?: boolean; sourceType?: string } | undefined)
			: undefined;

	const showCreateEnvFileToggle =
		type === "compose" &&
		(composeData?.sourceType !== "raw" || composeData?.createEnvFile === false);
	const baselineEnvironment = revealedEnvironment ?? data?.env ?? "";
	const hasChanges =
		currentEnvironment !== baselineEnvironment ||
		(showCreateEnvFileToggle &&
			currentCreateEnvFile !== (composeData?.createEnvFile ?? true));

	useEffect(() => {
		if (data) {
			setRevealedEnvironment(null);
			form.reset({
				environment: data.env || "",
				createEnvFile: composeData?.createEnvFile ?? true,
			});
		}
	}, [data, form]);

	const onSubmit = async (formData: EnvironmentSchema) => {
		mutateAsync({
			composeId: id || "",
			libsqlId: id || "",
			mariadbId: id || "",
			mongoId: id || "",
			mysqlId: id || "",
			postgresId: id || "",
			redisId: id || "",
			env: formData.environment,
			...(type === "compose" && {
				createEnvFile: formData.createEnvFile,
			}),
		})
			.then(async () => {
				toast.success("Environments Added");
				setRevealedEnvironment(null);
				await refetch();
			})
			.catch(() => {
				toast.error("Error adding environment");
			});
	};

	const handleCancel = () => {
		form.reset({
			environment: baselineEnvironment,
			createEnvFile: composeData?.createEnvFile ?? true,
		});
	};

	const handleReveal = async () => {
		if (revealedEnvironment !== null) {
			return;
		}
		if (hasChanges) {
			toast.error("Save or cancel changes before revealing environment");
			throw new Error("Unsaved environment changes");
		}
		try {
			const values = await revealEnvironment({
				composeId: id || "",
				libsqlId: id || "",
				mariadbId: id || "",
				mongoId: id || "",
				mysqlId: id || "",
				postgresId: id || "",
				redisId: id || "",
			});
			setRevealedEnvironment(values.env);
			form.reset({
				environment: values.env,
				createEnvFile: composeData?.createEnvFile ?? true,
			});
		} catch (error) {
			toast.error("Error revealing environment");
			throw error;
		}
	};

	const revealForEditing = async (): Promise<boolean> => {
		if (type !== "compose" || revealedEnvironment !== null) return true;
		if (hasChanges) {
			toast.error("Save or cancel changes before importing variables");
			return false;
		}
		try {
			const values = await revealEnvironment({
				composeId: id || "",
				libsqlId: id || "",
				mariadbId: id || "",
				mongoId: id || "",
				mysqlId: id || "",
				postgresId: id || "",
				redisId: id || "",
			});
			setRevealedEnvironment(values.env);
			form.setValue("environment", values.env, { shouldDirty: false });
			return true;
		} catch (error) {
			toast.error(
				error instanceof Error ? error.message : "Could not load environment",
			);
			return false;
		}
	};

	const handleComposeImport = ({
		entries,
		active,
		header,
	}: ComposeEnvImport) => {
		const current = form.getValues("environment") ?? "";
		const next = mergeComposeEnv(current, entries, { active, header });
		form.setValue("environment", next, { shouldDirty: true });
	};

	// Add keyboard shortcut for Ctrl+S/Cmd+S
	useEffect(() => {
		const handleKeyDown = (e: KeyboardEvent) => {
			if ((e.ctrlKey || e.metaKey) && e.code === "KeyS" && !isPending) {
				e.preventDefault();
				form.handleSubmit(onSubmit)();
			}
		};

		document.addEventListener("keydown", handleKeyDown);
		return () => {
			document.removeEventListener("keydown", handleKeyDown);
		};
	}, [form, onSubmit, isPending]);

	return (
		<Form {...form}>
			<form
				id="hook-form-environment"
				onSubmit={form.handleSubmit(onSubmit)}
				className="flex w-full flex-col gap-6"
			>
				{canImportComposeVariables && (
					<div className="flex justify-end">
						<ComposeVariablesDialog
							composeId={id}
							currentEnv={currentEnvironment ?? ""}
							createEnvFile={currentCreateEnvFile}
							beforeOpen={revealForEditing}
							onImport={handleComposeImport}
						/>
					</div>
				)}
				<Secrets
					name="environment"
					title="Variables"
					description={
						type === "compose"
							? "Use them in your compose file as ${VAR}."
							: "Available to the container at runtime."
					}
					placeholder={["NODE_ENV=production", "PORT=3000"].join("\n")}
					completionSource={completionSource}
					projectId={data?.environment?.projectId}
					environmentId={data?.environment?.environmentId}
					editorClassName="h-[45vh] min-h-64"
					readOnly={!canWrite}
					isRevealing={isRevealingEnvironment}
					onReveal={handleReveal}
				/>

				{showCreateEnvFileToggle && (
					<div className="rounded-lg border border-border">
						<FormField
							control={form.control}
							name="createEnvFile"
							render={({ field }) => (
								<FormItem className="flex flex-row items-center justify-between gap-4 space-y-0 px-4 py-3">
									<div className="min-w-0">
										<FormLabel>Create .env file</FormLabel>
										<p className="text-xs text-muted-foreground">
											Writes these variables next to the compose file on every
											deploy. Turn off to keep the repository's own .env.
										</p>
									</div>
									<FormControl>
										<Switch
											checked={field.value}
											onCheckedChange={field.onChange}
											disabled={!canWrite}
										/>
									</FormControl>
								</FormItem>
							)}
						/>
					</div>
				)}

				{canWrite && (
					<EnvSaveBar
						hasChanges={hasChanges}
						isPending={isPending}
						onCancel={handleCancel}
					/>
				)}
			</form>
		</Form>
	);
};
