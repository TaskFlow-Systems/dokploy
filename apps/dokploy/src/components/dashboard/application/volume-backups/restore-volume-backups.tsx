import { extractAgeSecretKey } from "@dokploy/server/db/validations/destination";
import { standardSchemaResolver as zodResolver } from "@hookform/resolvers/standard-schema";
import debounce from "lodash/debounce";
import {
	ArchiveRestore,
	CheckIcon,
	ChevronsUpDown,
	Lock,
	RotateCcw,
} from "lucide-react";
import { useState } from "react";
import { useForm } from "react-hook-form";
import { toast } from "sonner";
import { z } from "zod";
import { DrawerLogs } from "~/components/shared/drawer-logs";
import { Button } from "~/components/ui/button";
import {
	Command,
	CommandEmpty,
	CommandGroup,
	CommandInput,
	CommandItem,
	CommandList,
} from "~/components/ui/command";
import {
	Dialog,
	DialogContent,
	DialogDescription,
	DialogFooter,
	DialogHeader,
	DialogTitle,
	DialogTrigger,
} from "~/components/ui/dialog";
import {
	Form,
	FormControl,
	FormField,
	FormItem,
	FormLabel,
	FormMessage,
} from "~/components/ui/form";
import { Input } from "~/components/ui/input";
import {
	Popover,
	PopoverContent,
	PopoverTrigger,
} from "~/components/ui/popover";
import { cn } from "~/lib/utils";
import { api } from "~/utils/api";
import { formatBytes } from "../../database/backups/restore-backup";
import { type LogLine, parseLogs } from "../../docker/logs/utils";

interface Props {
	id: string;
	type: "application" | "compose";
	serverId?: string;
	trigger?: React.ReactNode;
}

const RestoreBackupSchema = z.object({
	destinationId: z.string().min(1, {
		message: "Destination is required",
	}),
	backupFile: z.string().min(1, {
		message: "Backup file is required",
	}),
	volumeName: z.string().min(1, {
		message: "Volume name is required",
	}),
});

export const RestoreVolumeBackups = ({
	id,
	type,
	serverId,
	trigger,
}: Props) => {
	const [isOpen, setIsOpen] = useState(false);
	const [destinationOpen, setDestinationOpen] = useState(false);
	const [fileOpen, setFileOpen] = useState(false);
	const [search, setSearch] = useState("");
	const [debouncedSearchTerm, setDebouncedSearchTerm] = useState("");

	const { data: destinations = [] } =
		api.destination.volumeBackupOptions.useQuery();

	const form = useForm({
		defaultValues: {
			destinationId: "",
			backupFile: "",
			volumeName: "",
		},
		resolver: zodResolver(RestoreBackupSchema),
	});

	const destinationId = form.watch("destinationId");
	const volumeName = form.watch("volumeName");
	const backupFile = form.watch("backupFile");
	const isEncryptedBackup = backupFile.trim().endsWith(".age");

	const debouncedSetSearch = debounce((value: string) => {
		setDebouncedSearchTerm(value);
	}, 350);

	const handleSearchChange = (value: string) => {
		setSearch(value);
		debouncedSetSearch(value);
	};

	const {
		data: files = [],
		isPending,
		error: filesError,
	} = api.backup.listBackupFiles.useQuery(
		{
			destinationId: destinationId,
			search: debouncedSearchTerm,
			serverId: serverId ?? "",
		},
		{
			enabled: isOpen && !!destinationId,
		},
	);

	const [isDrawerOpen, setIsDrawerOpen] = useState(false);
	const [filteredLogs, setFilteredLogs] = useState<LogLine[]>([]);
	const [isDeploying, setIsDeploying] = useState(false);
	const [ageSecretKey, setAgeSecretKey] = useState("");
	const [restoreKeyId, setRestoreKeyId] = useState<string | undefined>(
		undefined,
	);
	const ensureVerified = api.sensitiveAction.ensureVerified.useMutation();
	const stageRestoreKey = api.backup.stageRestoreKey.useMutation();

	api.volumeBackups.restoreVolumeBackupWithLogs.useSubscription(
		{
			id,
			serviceType: type,
			serverId,
			destinationId,
			volumeName,
			backupFileName: backupFile,
			restoreKeyId,
		},
		{
			enabled: isDeploying,
			onData(log) {
				if (!isDrawerOpen) {
					setIsDrawerOpen(true);
				}

				if (log === "Restore completed successfully!") {
					setIsDeploying(false);
					setRestoreKeyId(undefined);
				}
				const parsedLogs = parseLogs(log);
				setFilteredLogs((prev) => [...prev, ...parsedLogs]);
			},
			onError(error) {
				toast.error(error.message);
				setIsDeploying(false);
				setRestoreKeyId(undefined);
			},
		},
	);

	const onSubmit = async () => {
		const extractedSecretKey = isEncryptedBackup
			? extractAgeSecretKey(ageSecretKey)
			: null;
		if (isEncryptedBackup && !extractedSecretKey) {
			toast.error("Enter a valid AGE-SECRET-KEY-... value");
			return;
		}
		try {
			await ensureVerified.mutateAsync();
		} catch (error) {
			toast.error(error instanceof Error ? error.message : "Restore cancelled");
			return;
		}
		if (isEncryptedBackup && extractedSecretKey) {
			try {
				const staged = await stageRestoreKey.mutateAsync({
					ageSecretKey: extractedSecretKey,
				});
				setRestoreKeyId(staged.restoreKeyId);
				setAgeSecretKey("");
			} catch (error) {
				toast.error(
					error instanceof Error
						? error.message
						: "Failed to stage age secret key",
				);
				return;
			}
		} else {
			setRestoreKeyId(undefined);
		}
		setIsDeploying(true);
	};

	return (
		<Dialog open={isOpen} onOpenChange={setIsOpen}>
			<DialogTrigger asChild>
				{trigger ?? (
					<Button variant="outline" size="xs">
						<RotateCcw className="size-3.5" />
						Restore
					</Button>
				)}
			</DialogTrigger>
			<DialogContent className="sm:max-w-lg">
				<DialogHeader>
					<DialogTitle>Restore volume backup</DialogTitle>
					<DialogDescription>
						The volume can't be in use by a running container.
					</DialogDescription>
				</DialogHeader>

				<Form {...form}>
					<form
						id="hook-form-restore-backup"
						onSubmit={form.handleSubmit(onSubmit)}
						className="grid w-full min-w-0 grid-cols-1 gap-4"
					>
						<FormField
							control={form.control}
							name="destinationId"
							render={({ field }) => (
								<FormItem className="">
									<FormLabel>Destination</FormLabel>
									<Popover
										open={destinationOpen}
										onOpenChange={setDestinationOpen}
									>
										<PopoverTrigger asChild>
											<FormControl>
												<Button
													variant="outline"
													className={cn(
														"w-full justify-between",
														!field.value && "text-muted-foreground",
													)}
												>
													{field.value
														? destinations.find(
																(d) => d.destinationId === field.value,
															)?.name
														: "Select a destination"}
													<ChevronsUpDown className="ml-2 h-4 w-4 shrink-0 opacity-50" />
												</Button>
											</FormControl>
										</PopoverTrigger>
										<PopoverContent className="p-0" align="start">
											<Command>
												<CommandInput
													placeholder="Search destinations..."
													className="h-9"
												/>
												<CommandEmpty>No destinations found.</CommandEmpty>
												<CommandList className="max-h-64">
													<CommandGroup>
														{destinations.map((destination) => (
															<CommandItem
																value={destination.name}
																key={destination.destinationId}
																onSelect={() => {
																	form.setValue(
																		"destinationId",
																		destination.destinationId,
																	);
																	setDestinationOpen(false);
																}}
															>
																{destination.name}
																<CheckIcon
																	className={cn(
																		"mt-0.5 h-4 w-4 shrink-0",
																		destination.destinationId === field.value
																			? "opacity-100"
																			: "opacity-0",
																	)}
																/>
															</CommandItem>
														))}
													</CommandGroup>
												</CommandList>
											</Command>
										</PopoverContent>
									</Popover>
									<FormMessage />
								</FormItem>
							)}
						/>

						<FormField
							control={form.control}
							name="backupFile"
							render={({ field }) => (
								<FormItem className="">
									<FormLabel>Backup file</FormLabel>
									<Popover modal open={fileOpen} onOpenChange={setFileOpen}>
										<PopoverTrigger asChild>
											<FormControl>
												<Button
													variant="outline"
													className={cn(
														"w-full justify-between",
														!field.value && "text-muted-foreground",
													)}
												>
													<span className="min-w-0 flex-1 truncate text-left">
														{field.value || "Search a backup file"}
													</span>
													<ChevronsUpDown className="ml-2 h-4 w-4 shrink-0 opacity-50" />
												</Button>
											</FormControl>
										</PopoverTrigger>
										<PopoverContent
											className="w-[var(--radix-popover-trigger-width)] p-0"
											align="start"
										>
											<Command>
												<CommandInput
													placeholder="Search backup files..."
													value={search}
													onValueChange={handleSearchChange}
													className="h-9"
												/>
												{isPending ? (
													<div className="py-6 text-center text-sm text-muted-foreground">
														Loading…
													</div>
												) : files.length === 0 && search ? (
													<div className="py-6 text-center text-sm text-muted-foreground">
														No files match "{search}"
													</div>
												) : files.length === 0 ? (
													<div className="py-6 text-center text-sm text-muted-foreground">
														No backups in this destination
													</div>
												) : (
													<CommandList className="max-h-64">
														<CommandGroup>
															{files?.map((file) => (
																<CommandItem
																	value={file.Path}
																	key={file.Path}
																	onSelect={() => {
																		form.setValue("backupFile", file.Path);
																		if (file.IsDir) {
																			setSearch(`${file.Path}/`);
																			setDebouncedSearchTerm(`${file.Path}/`);
																		} else {
																			setSearch(file.Path);
																			setDebouncedSearchTerm(file.Path);
																			setFileOpen(false);
																		}
																	}}
																>
																	<div className="flex w-full flex-col gap-0.5">
																		<div className="flex w-full items-start justify-between gap-2">
																			<span className="min-w-0 flex-1 break-all">
																				{file.Path.endsWith(".bin") && (
																					<Lock className="mr-1.5 inline size-3.5 text-muted-foreground" />
																				)}
																				{file.Path}
																			</span>

																			<CheckIcon
																				className={cn(
																					"ml-auto h-4 w-4",
																					file.Path === field.value
																						? "opacity-100"
																						: "opacity-0",
																				)}
																			/>
																		</div>
																		<span className="text-xs text-muted-foreground">
																			{file.IsDir
																				? "Folder"
																				: formatBytes(file.Size)}
																		</span>
																	</div>
																</CommandItem>
															))}
														</CommandGroup>
													</CommandList>
												)}
											</Command>
										</PopoverContent>
									</Popover>
									<FormMessage />
								</FormItem>
							)}
						/>
						<FormField
							control={form.control}
							name="volumeName"
							render={({ field }) => (
								<FormItem>
									<FormLabel>Volume name</FormLabel>
									<FormControl>
										<Input placeholder="my-app-data" {...field} />
									</FormControl>
									<p className="text-xs text-muted-foreground">
										A volume mounted by this service.
									</p>
									<FormMessage />
								</FormItem>
							)}
						/>

						{filesError && <p className="app-error">{filesError.message}</p>}

						{isEncryptedBackup && (
							<div className="space-y-2 rounded-lg border border-border p-3">
								<div className="flex items-center gap-2 text-sm font-medium">
									<Lock className="size-4 text-muted-foreground" />
									age secret key
								</div>
								<Input
									type="password"
									autoComplete="off"
									placeholder="AGE-SECRET-KEY-..."
									value={ageSecretKey}
									onChange={(e) => setAgeSecretKey(e.target.value)}
								/>
								<p className="text-xs text-muted-foreground">
									Sent once over HTTPS, held in memory for up to 10 minutes, and
									passed to <code>age</code> via stdin. Never saved to the
									database or logs.
								</p>
							</div>
						)}

						<DialogFooter>
							<Button
								variant="secondary"
								type="button"
								onClick={() => setIsOpen(false)}
							>
								Cancel
							</Button>
							<Button
								isLoading={isDeploying || stageRestoreKey.isPending}
								form="hook-form-restore-backup"
								type="submit"
								disabled={
									!backupFile || (isEncryptedBackup && !ageSecretKey.trim())
								}
							>
								<ArchiveRestore />
								Restore
							</Button>
						</DialogFooter>
					</form>
				</Form>

				<DrawerLogs
					title="Restore logs"
					isOpen={isDrawerOpen}
					onClose={() => {
						setIsDrawerOpen(false);
						setFilteredLogs([]);
						setIsDeploying(false);
					}}
					filteredLogs={filteredLogs}
				/>
			</DialogContent>
		</Dialog>
	);
};
