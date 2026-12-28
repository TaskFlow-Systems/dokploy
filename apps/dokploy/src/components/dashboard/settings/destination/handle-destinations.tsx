import {
	ADDITIONAL_FLAG_ERROR,
	ADDITIONAL_FLAG_REGEX,
	AGE_MAX_RECIPIENTS,
	DISALLOWED_ADDITIONAL_FLAG_ERROR,
	getAgeRecipientsValidationError,
	hasAgeRecipientsText,
	isDisallowedAdditionalFlag,
} from "@dokploy/server/db/validations/destination";
import { standardSchemaResolver as zodResolver } from "@hookform/resolvers/standard-schema";
import { ChevronRight, FlaskConical, Pencil, Plus, Trash2 } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { useFieldArray, useForm } from "react-hook-form";
import { toast } from "sonner";
import { z } from "zod";
import { AlertBlock } from "~/components/shared/alert-block";
import { Button } from "~/components/ui/button";
import { Checkbox } from "~/components/ui/checkbox";
import {
	Collapsible,
	CollapsibleContent,
	CollapsibleTrigger,
} from "~/components/ui/collapsible";
import {
	Dialog,
	DialogContent,
	DialogFooter,
	DialogHeader,
	DialogTitle,
	DialogTrigger,
} from "~/components/ui/dialog";
import {
	Form,
	FormControl,
	FormDescription,
	FormField,
	FormItem,
	FormLabel,
	FormMessage,
} from "~/components/ui/form";
import { Input } from "~/components/ui/input";
import { Label } from "~/components/ui/label";
import {
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
} from "~/components/ui/select";
import { Textarea } from "~/components/ui/textarea";
import { api } from "~/utils/api";
import { S3_PROVIDERS } from "./constants";

const createAddDestinationSchema = (keysRequired: boolean) =>
	z
		.object({
			name: z.string().min(1, "Name is required"),
			provider: z.string().min(1, "Provider is required"),
			accessKeyId: z.string(),
			secretAccessKey: z.string(),
			bucket: z.string().min(1, "Bucket is required"),
			region: z.string(),
			endpoint: z.string(),
			serverId: z.string().optional(),
			additionalFlags: z
				.array(
					z.object({
						value: z
							.string()
							.min(1, "Flag cannot be empty")
							.regex(ADDITIONAL_FLAG_REGEX, ADDITIONAL_FLAG_ERROR)
							.refine(
								(flag) => !isDisallowedAdditionalFlag(flag),
								DISALLOWED_ADDITIONAL_FLAG_ERROR,
							),
					}),
				)
				.optional(),
			ageRecipients: z
				.string()
				.optional()
				.superRefine((value, ctx) => {
					const validationError = getAgeRecipientsValidationError(value);
					if (validationError) {
						ctx.addIssue({
							code: z.ZodIssueCode.custom,
							message: validationError,
						});
					}
				}),
		})
		.superRefine((data, ctx) => {
			const hasAccessKey = data.accessKeyId.trim().length > 0;
			const hasSecretAccessKey = data.secretAccessKey.trim().length > 0;

			if (keysRequired) {
				if (!hasAccessKey) {
					ctx.addIssue({
						code: "custom",
						message: "Access Key Id is required",
						path: ["accessKeyId"],
					});
				}
				if (!hasSecretAccessKey) {
					ctx.addIssue({
						code: "custom",
						message: "Secret Access Key is required",
						path: ["secretAccessKey"],
					});
				}
			} else {
				if (hasAccessKey && !hasSecretAccessKey) {
					ctx.addIssue({
						code: "custom",
						message:
							"Secret Access Key is required when Access Key Id is provided",
						path: ["secretAccessKey"],
					});
				}

				if (!hasAccessKey && hasSecretAccessKey) {
					ctx.addIssue({
						code: "custom",
						message:
							"Access Key Id is required when Secret Access Key is provided",
						path: ["accessKeyId"],
					});
				}
			}

			if (data.accessKeyId.trim().startsWith("enc:v1:")) {
				ctx.addIssue({
					code: "custom",
					message:
						"Stored access key could not be decrypted. Enter a new Access Key ID.",
					path: ["accessKeyId"],
				});
			}

			if (data.provider !== "AWS" && !data.endpoint.trim()) {
				ctx.addIssue({
					code: "custom",
					message: "Endpoint is required",
					path: ["endpoint"],
				});
			}
		});

type AddDestination = z.infer<ReturnType<typeof createAddDestinationSchema>>;

interface Props {
	destinationId?: string;
}

export const HandleDestinations = ({ destinationId }: Props) => {
	const [open, setOpen] = useState(false);
	const [confirmDisableEncryption, setConfirmDisableEncryption] =
		useState(false);
	const utils = api.useUtils();
	const { data: servers } = api.server.withSSHKey.useQuery();
	const { data: isCloud } = api.settings.isCloud.useQuery();
	const { data: user } = api.user.get.useQuery();
	const { data: webServerSettings } =
		api.settings.getWebServerSettings.useQuery();
	const canUseKeyless = !isCloud && user?.role === "owner";
	const hostEnvAuthEnabled =
		canUseKeyless &&
		!!webServerSettings?.s3EnvAuthOrganizationId &&
		webServerSettings.s3EnvAuthOrganizationId === user?.organizationId;

	const { mutateAsync, error, isPending } = destinationId
		? api.destination.update.useMutation()
		: api.destination.create.useMutation();

	const { data: destination } = api.destination.one.useQuery(
		{
			destinationId: destinationId || "",
		},
		{
			enabled: !!destinationId,
			refetchOnWindowFocus: false,
		},
	);
	const {
		mutateAsync: testConnection,
		isPending: isPendingConnection,
		error: connectionError,
	} = api.destination.testConnection.useMutation();

	const destinationSchema = useMemo(
		() => createAddDestinationSchema(!canUseKeyless),
		[canUseKeyless],
	);

	const form = useForm<AddDestination>({
		defaultValues: {
			provider: "",
			accessKeyId: "",
			bucket: "",
			name: "",
			region: "",
			secretAccessKey: "",
			endpoint: "",
			additionalFlags: [],
			ageRecipients: "",
		},
		resolver: zodResolver(destinationSchema),
	});

	const hadAgeRecipients = hasAgeRecipientsText(destination?.ageRecipients);
	const currentAgeRecipients = form.watch("ageRecipients");
	const isDisablingEncryption =
		Boolean(destinationId) &&
		hadAgeRecipients &&
		!hasAgeRecipientsText(currentAgeRecipients);
	const selectedProvider = form.watch("provider");
	const accessKeyId = form.watch("accessKeyId");
	const secretAccessKey = form.watch("secretAccessKey");
	const isKeyless =
		canUseKeyless && !accessKeyId.trim() && !secretAccessKey.trim();
	const showServerSelector = Boolean(isCloud || isKeyless);

	const { fields, append, remove } = useFieldArray({
		control: form.control,
		name: "additionalFlags",
	});

	useEffect(() => {
		if (destination) {
			form.reset({
				name: destination.name,
				provider: destination.provider || "",
				accessKeyId: destination.accessKey,
				secretAccessKey: destination.secretAccessKey,
				bucket: destination.bucket,
				region: destination.region,
				endpoint: destination.endpoint,
				additionalFlags:
					destination.additionalFlags?.map((f) => ({ value: f })) ?? [],
				ageRecipients: destination.ageRecipients ?? "",
			});
			setConfirmDisableEncryption(false);
		} else {
			form.reset();
			setConfirmDisableEncryption(false);
		}
	}, [form, form.reset, form.formState.isSubmitSuccessful, destination]);

	const onSubmit = async (data: AddDestination) => {
		if (isDisablingEncryption && !confirmDisableEncryption) {
			toast.error("Confirm disabling backup encryption before saving");
			return;
		}
		const hasKeys =
			data.accessKeyId.trim().length > 0 &&
			data.secretAccessKey.trim().length > 0;
		await mutateAsync({
			provider: data.provider || "",
			accessKey: hasKeys ? data.accessKeyId : "",
			bucket: data.bucket,
			endpoint: data.endpoint.trim(),
			name: data.name,
			region: data.region,
			secretAccessKey: hasKeys ? data.secretAccessKey : "",
			destinationId: destinationId || "",
			additionalFlags: data.additionalFlags?.map((f) => f.value) ?? [],
			ageRecipients: data.ageRecipients?.trim() || null,
		})
			.then(async () => {
				toast.success(`Destination ${destinationId ? "Updated" : "Created"}`);
				await utils.destination.all.invalidate();
				if (destinationId) {
					await utils.destination.one.invalidate({ destinationId });
				}
				setOpen(false);
			})
			.catch((e) => {
				toast.error(
					`Error ${destinationId ? "Updating" : "Creating"} the Destination`,
					{
						description: e.message,
					},
				);
			});
	};

	const handleTestConnection = async (serverId?: string) => {
		const result = await form.trigger([
			"provider",
			"accessKeyId",
			"secretAccessKey",
			"bucket",
			"endpoint",
			"additionalFlags",
		]);

		if (!result) {
			const errors = form.formState.errors;
			const errorFields = Object.entries(errors)
				.map(([field, error]) => `${field}: ${error?.message}`)
				.filter(Boolean)
				.join("\n");

			toast.error("Please fill all required fields", {
				description: errorFields,
			});
			return;
		}

		const normalizedServerId =
			serverId && serverId !== "none" ? serverId : undefined;

		if (isCloud && !normalizedServerId) {
			toast.error("Please select a server");
			return;
		}

		const provider = form.getValues("provider");
		const accessKey = form.getValues("accessKeyId").trim()
			? form.getValues("accessKeyId")
			: "";
		const secretKey = form.getValues("secretAccessKey").trim()
			? form.getValues("secretAccessKey")
			: "";

		if (
			!isCloud &&
			!accessKey &&
			!secretKey &&
			!normalizedServerId &&
			!hostEnvAuthEnabled
		) {
			toast.error(
				"Please select a remote server to test IAM role authentication",
			);
			return;
		}
		const bucket = form.getValues("bucket");
		const endpoint = form.getValues("endpoint").trim();
		const region = form.getValues("region");

		const connectionParams = [
			`provider=${provider}`,
			...(accessKey && secretKey
				? ["access_key_id=<access_key>", "secret_access_key=<secret_key>"]
				: ["env_auth=true"]),
			...(endpoint ? [`endpoint=${endpoint}`] : []),
			...(region ? [`region=${region}`] : []),
		];
		const connectionString = `:s3,${connectionParams.join(",")}:${bucket}`;

		await testConnection({
			...(destinationId ? { destinationId } : {}),
			provider,
			accessKey,
			bucket,
			endpoint,
			name: "Test",
			region,
			secretAccessKey: secretKey,
			serverId: normalizedServerId,
			additionalFlags:
				form.getValues("additionalFlags")?.map((f) => f.value) ?? [],
		})
			.then(() => {
				toast.success("Connection Success");
			})
			.catch((e) => {
				toast.error("Error connecting to provider", {
					description: `${e.message}\n\nTry manually: rclone ls ${connectionString}`,
				});
			});
	};

	const textField = (
		name:
			| "name"
			| "accessKeyId"
			| "secretAccessKey"
			| "bucket"
			| "region"
			| "endpoint",
		label: string,
		placeholder: string,
		className?: string,
		description?: string,
	) => (
		<FormField
			control={form.control}
			name={name}
			render={({ field }) => (
				<FormItem className={className}>
					<FormLabel>{label}</FormLabel>
					<FormControl>
						<Input
							placeholder={placeholder}
							type={name === "secretAccessKey" ? "password" : "text"}
							autoComplete="off"
							{...field}
						/>
					</FormControl>
					{description && <FormDescription>{description}</FormDescription>}
					<FormMessage />
				</FormItem>
			)}
		/>
	);

	const errorMessage = connectionError?.message || error?.message;

	return (
		<Dialog open={open} onOpenChange={setOpen}>
			<DialogTrigger asChild>
				{destinationId ? (
					<Button
						variant="ghost"
						size="icon-sm"
						className="text-muted-foreground"
						aria-label="Edit"
					>
						<Pencil className="size-3.5" />
					</Button>
				) : (
					<Button size="xs">
						<Plus className="size-3.5" />
						Add destination
					</Button>
				)}
			</DialogTrigger>
			<DialogContent className="sm:max-w-xl">
				<DialogHeader>
					<DialogTitle>
						{destinationId ? "Edit destination" : "Add destination"}
					</DialogTitle>
				</DialogHeader>

				<Form {...form}>
					<form
						id="hook-form-destination-add"
						onSubmit={form.handleSubmit(onSubmit)}
						className="grid w-full gap-4"
					>
						<div className="grid gap-4 sm:grid-cols-2">
							{textField("name", "Name", "Backups")}
							<FormField
								control={form.control}
								name="provider"
								render={({ field }) => (
									<FormItem>
										<FormLabel>Provider</FormLabel>
										<Select onValueChange={field.onChange} value={field.value}>
											<FormControl>
												<SelectTrigger className="w-full">
													<SelectValue placeholder="Select a provider" />
												</SelectTrigger>
											</FormControl>
											<SelectContent>
												{S3_PROVIDERS.map((s3Provider) => (
													<SelectItem
														key={s3Provider.key}
														value={s3Provider.key}
													>
														{s3Provider.name}
													</SelectItem>
												))}
											</SelectContent>
										</Select>
										<FormMessage />
									</FormItem>
								)}
							/>
							{textField(
								"accessKeyId",
								`Access key ID${canUseKeyless ? " (optional)" : ""}`,
								"AKIA…",
								undefined,
								accessKeyId.trim().startsWith("enc:v1:")
									? "Stored access key could not be decrypted. Enter a new Access Key ID to test or save."
									: undefined,
							)}
							{textField(
								"secretAccessKey",
								`Secret access key${canUseKeyless ? " (optional)" : ""}`,
								"************",
							)}
							{canUseKeyless && (
								<p className="text-xs text-muted-foreground sm:col-span-2">
									Leave both keys empty to authenticate with an IAM role (such
									as an AWS EC2 instance profile) or environment credentials.
									Only the organization owner can do this. The credentials must
									be available on each server running backups with this
									destination; the Dokploy server needs "Use this server's IAM
									role" enabled in S3 Destinations.
								</p>
							)}
							{textField("bucket", "Bucket", "dokploy-backups")}
							{textField("region", "Region", "us-east-1")}
							{textField(
								"endpoint",
								`Endpoint${selectedProvider === "AWS" ? " (optional)" : ""}`,
								"https://s3.us-east-1.amazonaws.com",
								"sm:col-span-2",
								selectedProvider === "AWS"
									? "Leave empty to use the default regional AWS endpoint."
									: undefined,
							)}
						</div>

						<div className="space-y-3 rounded-lg border border-border p-4">
							<FormField
								control={form.control}
								name="ageRecipients"
								render={({ field }) => (
									<FormItem>
										<FormLabel>Backup encryption (age recipients)</FormLabel>
										<FormDescription>
											Optional post-quantum public keys (<code>age1pq1…</code>
											), one per line (up to {AGE_MAX_RECIPIENTS}). When set,
											backups are encrypted with <code>age</code> before upload
											and fail rather than uploading plaintext if{" "}
											<code>/usr/local/bin/age</code> is unavailable.
										</FormDescription>
										<FormControl>
											<Textarea
												placeholder="age1pq1..."
												className="min-h-24 font-mono text-xs"
												{...field}
												value={field.value ?? ""}
											/>
										</FormControl>
										<FormMessage />
									</FormItem>
								)}
							/>
							{isDisablingEncryption && (
								<div className="space-y-2">
									<AlertBlock type="warning">
										Removing all age recipients will upload future backups
										unencrypted. Existing <code>.age</code> archives remain
										encrypted.
									</AlertBlock>
									<div className="flex items-center gap-2">
										<Checkbox
											id="confirm-disable-age-encryption"
											checked={confirmDisableEncryption}
											onCheckedChange={(checked) =>
												setConfirmDisableEncryption(checked === true)
											}
										/>
										<Label
											htmlFor="confirm-disable-age-encryption"
											className="text-sm font-normal cursor-pointer"
										>
											I understand future backups to this destination will not
											be encrypted
										</Label>
									</div>
								</div>
							)}
						</div>

						<Collapsible
							className="rounded-lg border border-border"
							defaultOpen={fields.length > 0}
						>
							<CollapsibleTrigger className="group flex w-full items-center gap-2 px-4 py-3 text-sm font-medium">
								<ChevronRight className="size-4 text-muted-foreground transition-transform group-data-[state=open]:rotate-90" />
								Advanced
								<span className="ml-auto text-xs font-normal text-muted-foreground">
									rclone flags
								</span>
							</CollapsibleTrigger>
							<CollapsibleContent className="grid gap-2 border-t border-border px-4 py-4">
								<div className="flex items-center justify-between">
									<FormLabel>Additional flags</FormLabel>
									<Button
										type="button"
										variant="ghost"
										size="xs"
										onClick={() => append({ value: "" })}
									>
										<Plus className="size-3.5" />
										Add flag
									</Button>
								</div>
								{fields.length === 0 && (
									<p className="text-xs text-muted-foreground">
										Extra rclone flags, like --s3-sign-accept-encoding=false.
									</p>
								)}
								{fields.map((field, index) => (
									<FormField
										key={field.id}
										control={form.control}
										name={`additionalFlags.${index}.value`}
										render={({ field }) => (
											<FormItem>
												<div className="flex items-center gap-2">
													<FormControl>
														<Input
															placeholder="--s3-sign-accept-encoding=false"
															{...field}
														/>
													</FormControl>
													<Button
														type="button"
														variant="ghost"
														size="icon-sm"
														className="text-muted-foreground hover:text-destructive"
														aria-label="Remove flag"
														onClick={() => remove(index)}
													>
														<Trash2 className="size-3.5" />
													</Button>
												</div>
												<FormMessage />
											</FormItem>
										)}
									/>
								))}
							</CollapsibleContent>
						</Collapsible>
					</form>

					{errorMessage && <p className="app-error">{errorMessage}</p>}

					<DialogFooter className="sm:justify-between">
						<div className="flex items-center gap-2">
							{showServerSelector && (
								<FormField
									control={form.control}
									name="serverId"
									render={({ field }) => (
										<Select
											onValueChange={field.onChange}
											defaultValue={field.value}
											value={field.value}
										>
											<SelectTrigger
												className="w-44"
												aria-label="Test from server"
											>
												<SelectValue
													placeholder={
														isKeyless && hostEnvAuthEnabled
															? "Dokploy server"
															: "Test from…"
													}
												/>
											</SelectTrigger>
											<SelectContent>
												{servers?.map((server) => (
													<SelectItem
														key={server.serverId}
														value={server.serverId}
													>
														{server.name}
													</SelectItem>
												))}
												{isCloud && <SelectItem value="none">None</SelectItem>}
												{!isCloud && hostEnvAuthEnabled && (
													<SelectItem value="none">Dokploy server</SelectItem>
												)}
											</SelectContent>
										</Select>
									)}
								/>
							)}
							<Button
								isLoading={isPendingConnection}
								type="button"
								variant="secondary"
								onClick={() =>
									handleTestConnection(
										isCloud ? form.getValues("serverId") : undefined,
									)
								}
							>
								<FlaskConical />
								Test
							</Button>
						</div>
						<div className="flex flex-col-reverse gap-2 sm:flex-row">
							<Button
								variant="secondary"
								type="button"
								onClick={() => setOpen(false)}
							>
								Cancel
							</Button>
							<Button
								isLoading={isPending}
								form="hook-form-destination-add"
								type="submit"
							>
								{!destinationId && <Plus />}
								{destinationId ? "Save" : "Add destination"}
							</Button>
						</div>
					</DialogFooter>
				</Form>
			</DialogContent>
		</Dialog>
	);
};
