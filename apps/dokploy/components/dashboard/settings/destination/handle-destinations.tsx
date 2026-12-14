import {
	ADDITIONAL_FLAG_ERROR,
	ADDITIONAL_FLAG_REGEX,
	AGE_MAX_RECIPIENTS,
	getAgeRecipientsValidationError,
	hasAgeRecipientsText,
} from "@dokploy/server/db/validations/destination";
import {
	DESTINATION_ACCESS_CHECK_LABELS,
	DESTINATION_ACCESS_CHECKS,
	type DestinationConnectionTestReport,
	isDestinationConnectionTestPassed,
	parseDestinationConnectionTestReport,
} from "@dokploy/server/utils/destination/connection-test-report";
import { standardSchemaResolver as zodResolver } from "@hookform/resolvers/standard-schema";
import {
	CheckCircle2,
	MinusCircle,
	PenBoxIcon,
	PlusIcon,
	Trash2,
	XCircle,
} from "lucide-react";
import { useEffect, useState } from "react";
import { useFieldArray, useForm } from "react-hook-form";
import { toast } from "sonner";
import { z } from "zod";
import { AlertBlock } from "@/components/shared/alert-block";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import {
	Dialog,
	DialogContent,
	DialogDescription,
	DialogFooter,
	DialogHeader,
	DialogTitle,
	DialogTrigger,
} from "@/components/ui/dialog";
import {
	Form,
	FormControl,
	FormDescription,
	FormField,
	FormItem,
	FormLabel,
	FormMessage,
} from "@/components/ui/form";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
	Select,
	SelectContent,
	SelectGroup,
	SelectItem,
	SelectLabel,
	SelectTrigger,
	SelectValue,
} from "@/components/ui/select";
import { Textarea } from "@/components/ui/textarea";
import { cn } from "@/lib/utils";
import { api } from "@/utils/api";
import { S3_PROVIDERS } from "./constants";

const addDestination = z.object({
	name: z.string().min(1, "Name is required"),
	provider: z.string().min(1, "Provider is required"),
	accessKeyId: z.string().min(1, "Access Key Id is required"),
	secretAccessKey: z.string().min(1, "Secret Access Key is required"),
	bucket: z.string().min(1, "Bucket is required"),
	region: z.string(),
	endpoint: z.string().min(1, "Endpoint is required"),
	serverId: z.string().optional(),
	additionalFlags: z
		.array(
			z.object({
				value: z
					.string()
					.min(1, "Flag cannot be empty")
					.regex(ADDITIONAL_FLAG_REGEX, ADDITIONAL_FLAG_ERROR),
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
});

type AddDestination = z.infer<typeof addDestination>;

interface Props {
	destinationId?: string;
}

const CHECK_STATUS_DISPLAY = {
	ok: { icon: CheckCircle2, label: "OK", className: "text-green-500" },
	failed: { icon: XCircle, label: "Failed", className: "text-red-500" },
	skipped: {
		icon: MinusCircle,
		label: "Skipped",
		className: "text-muted-foreground",
	},
};

const ConnectionTestResults = ({
	report,
}: {
	report: DestinationConnectionTestReport;
}) => {
	const passed = isDestinationConnectionTestPassed(report);
	return (
		<Alert className={cn(!passed && "border-destructive/50")}>
			<AlertTitle className={cn(!passed && "text-destructive")}>
				{passed
					? "Read, write and delete access confirmed"
					: "Some S3 permissions are missing"}
			</AlertTitle>
			<AlertDescription>
				<ul className="flex flex-col gap-1.5">
					{DESTINATION_ACCESS_CHECKS.map((name) => {
						const check = report[name];
						const display =
							CHECK_STATUS_DISPLAY[
								check.ok ? "ok" : check.skipped ? "skipped" : "failed"
							];
						return (
							<li key={name} className="flex items-start gap-2">
								<display.icon
									aria-hidden
									className={cn("mt-0.5 size-4 shrink-0", display.className)}
								/>
								<span className="min-w-0 wrap-anywhere">
									<span className="font-medium text-foreground">
										{DESTINATION_ACCESS_CHECK_LABELS[name]}: {display.label}
									</span>
									{check.reason ? ` - ${check.reason}` : null}
								</span>
							</li>
						);
					})}
				</ul>
			</AlertDescription>
		</Alert>
	);
};

export const HandleDestinations = ({ destinationId }: Props) => {
	const [open, setOpen] = useState(false);
	const [confirmDisableEncryption, setConfirmDisableEncryption] =
		useState(false);
	const utils = api.useUtils();
	const { data: servers } = api.server.withSSHKey.useQuery();
	const { data: isCloud } = api.settings.isCloud.useQuery();

	const { mutateAsync, isError, error, isPending } = destinationId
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
		data: connectionResult,
	} = api.destination.testConnection.useMutation();
	const connectionReport =
		connectionResult ??
		(connectionError
			? parseDestinationConnectionTestReport(connectionError.message)
			: null);
	const connectionErrorMessage = connectionReport
		? undefined
		: connectionError?.message;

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
		resolver: zodResolver(addDestination),
	});

	const watchedAgeRecipients = form.watch("ageRecipients");
	const hadSavedRecipients = hasAgeRecipientsText(destination?.ageRecipients);
	const isClearingEncryption =
		Boolean(destinationId) &&
		hadSavedRecipients &&
		!hasAgeRecipientsText(watchedAgeRecipients);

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
		if (isClearingEncryption && !confirmDisableEncryption) {
			toast.error("Confirm disabling backup encryption before saving");
			return;
		}
		await mutateAsync({
			provider: data.provider || "",
			accessKey: data.accessKeyId,
			bucket: data.bucket,
			endpoint: data.endpoint,
			name: data.name,
			region: data.region,
			secretAccessKey: data.secretAccessKey,
			destinationId: destinationId || "",
			additionalFlags: data.additionalFlags?.map((f) => f.value) ?? [],
			ageRecipients: data.ageRecipients?.trim()
				? data.ageRecipients.trim()
				: null,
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

		if (isCloud && !serverId) {
			toast.error("Please select a server");
			return;
		}

		const provider = form.getValues("provider");
		const accessKey = form.getValues("accessKeyId");
		const secretKey = form.getValues("secretAccessKey");
		const bucket = form.getValues("bucket");
		const endpoint = form.getValues("endpoint");
		const region = form.getValues("region");

		const connectionString = `:s3,provider=${provider},access_key_id=${accessKey},secret_access_key=${secretKey},endpoint=${endpoint}${region ? `,region=${region}` : ""}:${bucket}`;

		await testConnection({
			destinationId,
			provider,
			accessKey,
			bucket,
			endpoint,
			name: "Test",
			region,
			secretAccessKey: secretKey,
			serverId,
			additionalFlags:
				form.getValues("additionalFlags")?.map((f) => f.value) ?? [],
		})
			.then(() => {
				toast.success("Connection Success", {
					description: "Read, write and delete access confirmed",
				});
			})
			.catch((e) => {
				if (parseDestinationConnectionTestReport(e.message)) {
					toast.error("Destination test failed", {
						description: "See the check results in the dialog.",
					});
					return;
				}
				toast.error("Error connecting to provider", {
					description: `${e.message}\n\nTry manually: rclone ls ${connectionString}`,
				});
			});
	};

	return (
		<Dialog open={open} onOpenChange={setOpen}>
			<DialogTrigger className="" asChild>
				{destinationId ? (
					<Button
						variant="ghost"
						size="icon"
						className="group hover:bg-blue-500/10 "
					>
						<PenBoxIcon className="size-3.5  text-primary group-hover:text-blue-500" />
					</Button>
				) : (
					<Button className="cursor-pointer space-x-3">
						<PlusIcon className="h-4 w-4" />
						Add Destination
					</Button>
				)}
			</DialogTrigger>
			<DialogContent className="sm:max-w-2xl">
				<DialogHeader>
					<DialogTitle>
						{destinationId ? "Update" : "Add"} Destination
					</DialogTitle>
					<DialogDescription>
						In this section, you can configure and add new destinations for your
						backups. Please ensure that you provide the correct information to
						guarantee secure and efficient storage.
					</DialogDescription>
				</DialogHeader>
				{(isError || connectionErrorMessage) && (
					<AlertBlock type="error" className="w-full">
						{connectionErrorMessage || error?.message}
					</AlertBlock>
				)}

				<Form {...form}>
					<form
						id="hook-form-destination-add"
						onSubmit={form.handleSubmit(onSubmit)}
						className="grid w-full gap-4 "
					>
						<FormField
							control={form.control}
							name="name"
							render={({ field }) => {
								return (
									<FormItem>
										<FormLabel>Name</FormLabel>
										<FormControl>
											<Input placeholder={"S3 Bucket"} {...field} />
										</FormControl>
										<FormMessage />
									</FormItem>
								);
							}}
						/>
						<FormField
							control={form.control}
							name="provider"
							render={({ field }) => {
								return (
									<FormItem>
										<FormLabel>Provider</FormLabel>
										<FormControl>
											<Select
												onValueChange={field.onChange}
												defaultValue={field.value}
												value={field.value}
											>
												<FormControl>
													<SelectTrigger>
														<SelectValue placeholder="Select a S3 Provider" />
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
										</FormControl>
										<FormMessage />
									</FormItem>
								);
							}}
						/>

						<FormField
							control={form.control}
							name="accessKeyId"
							render={({ field }) => {
								return (
									<FormItem>
										<FormLabel>Access Key Id</FormLabel>
										<FormControl>
											<Input placeholder={"xcas41dasde"} {...field} />
										</FormControl>
										<FormMessage />
									</FormItem>
								);
							}}
						/>
						<FormField
							control={form.control}
							name="secretAccessKey"
							render={({ field }) => (
								<FormItem>
									<div className="space-y-0.5">
										<FormLabel>Secret Access Key</FormLabel>
									</div>
									<FormControl>
										<Input placeholder={"asd123asdasw"} {...field} />
									</FormControl>
									<FormMessage />
								</FormItem>
							)}
						/>
						<FormField
							control={form.control}
							name="bucket"
							render={({ field }) => (
								<FormItem>
									<div className="space-y-0.5">
										<FormLabel>Bucket</FormLabel>
									</div>
									<FormControl>
										<Input placeholder={"dokploy-bucket"} {...field} />
									</FormControl>
									<FormMessage />
								</FormItem>
							)}
						/>
						<FormField
							control={form.control}
							name="region"
							render={({ field }) => (
								<FormItem>
									<div className="space-y-0.5">
										<FormLabel>Region</FormLabel>
									</div>
									<FormControl>
										<Input placeholder={"us-east-1"} {...field} />
									</FormControl>
									<FormMessage />
								</FormItem>
							)}
						/>
						<FormField
							control={form.control}
							name="endpoint"
							render={({ field }) => (
								<FormItem>
									<FormLabel>Endpoint</FormLabel>
									<FormControl>
										<Input
											placeholder={"https://us.bucket.aws/s3"}
											{...field}
										/>
									</FormControl>
									<FormMessage />
								</FormItem>
							)}
						/>
						<FormField
							control={form.control}
							name="ageRecipients"
							render={({ field }) => (
								<FormItem>
									<FormLabel>
										age Encryption Recipients (Optional, recommended)
									</FormLabel>
									<FormControl>
										<Textarea
											placeholder={
												"age1pq1...\n# Optional second offline backup key\nage1pq1..."
											}
											className="font-mono text-xs min-h-[96px]"
											spellCheck={false}
											{...field}
										/>
									</FormControl>
									<FormDescription>
										One post-quantum public key (age1pq1...) per line, up to{" "}
										{AGE_MAX_RECIPIENTS} recipients (# comments allowed).
										Configure at least two recipients (primary + offline backup
										key); losing all private keys makes encrypted backups
										unrecoverable.
									</FormDescription>
									<FormMessage />
								</FormItem>
							)}
						/>
						{isClearingEncryption && (
							<AlertBlock type="warning" className="w-full space-y-2">
								<p>
									Clearing all age recipients disables encryption for future
									backups sent to this destination. Existing .age backups remain
									encrypted.
								</p>
								<div className="flex items-center gap-2 pt-1">
									<Checkbox
										id="confirm-disable-age-encryption"
										checked={confirmDisableEncryption}
										onCheckedChange={(checked) =>
											setConfirmDisableEncryption(checked === true)
										}
									/>
									<Label
										htmlFor="confirm-disable-age-encryption"
										className="text-xs font-normal cursor-pointer"
									>
										I understand future backups to this destination will not be
										encrypted
									</Label>
								</div>
							</AlertBlock>
						)}
						<div className="flex flex-col gap-2">
							<div className="flex items-center justify-between">
								<FormLabel>Additional Flags (Optional)</FormLabel>
								<Button
									type="button"
									variant="ghost"
									size="sm"
									onClick={() => append({ value: "" })}
								>
									<PlusIcon className="size-4" />
									Add Flag
								</Button>
							</div>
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
													size="icon"
													onClick={() => remove(index)}
												>
													<Trash2 className="size-4 text-muted-foreground" />
												</Button>
											</div>
											<FormMessage />
										</FormItem>
									)}
								/>
							))}
						</div>
					</form>

					{connectionReport && (
						<ConnectionTestResults report={connectionReport} />
					)}

					<DialogFooter
						className={cn(
							isCloud ? "flex-col!" : "flex-row",
							"flex w-full  justify-between! gap-4",
						)}
					>
						{isCloud ? (
							<div className="flex flex-col gap-4 border p-2 rounded-lg">
								<span className="text-sm text-muted-foreground">
									Select a server to test the destination. If you don't have a
									server choose the default one.
								</span>
								<FormField
									control={form.control}
									name="serverId"
									render={({ field }) => (
										<FormItem>
											<FormLabel>Server (Optional)</FormLabel>
											<FormControl>
												<Select
													onValueChange={field.onChange}
													defaultValue={field.value}
												>
													<SelectTrigger className="w-full">
														<SelectValue placeholder="Select a server" />
													</SelectTrigger>
													<SelectContent>
														<SelectGroup>
															<SelectLabel>Servers</SelectLabel>
															{servers?.map((server) => (
																<SelectItem
																	key={server.serverId}
																	value={server.serverId}
																>
																	{server.name}
																</SelectItem>
															))}
															<SelectItem value={"none"}>None</SelectItem>
														</SelectGroup>
													</SelectContent>
												</Select>
											</FormControl>

											<FormMessage />
										</FormItem>
									)}
								/>
								<Button
									type="button"
									variant={"secondary"}
									isLoading={isPendingConnection}
									onClick={async () => {
										await handleTestConnection(form.getValues("serverId"));
									}}
								>
									Test Connection
								</Button>
							</div>
						) : (
							<Button
								isLoading={isPendingConnection}
								type="button"
								variant="secondary"
								onClick={async () => {
									await handleTestConnection();
								}}
							>
								Test connection
							</Button>
						)}

						<Button
							isLoading={isPending}
							form="hook-form-destination-add"
							type="submit"
							disabled={isClearingEncryption && !confirmDisableEncryption}
						>
							{destinationId ? "Update" : "Create"}
						</Button>
					</DialogFooter>
				</Form>
			</DialogContent>
		</Dialog>
	);
};
