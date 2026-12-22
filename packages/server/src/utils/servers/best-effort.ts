export const runBestEffort = async (
	label: string,
	operation: () => Promise<unknown>,
): Promise<void> => {
	try {
		await operation();
	} catch (error) {
		console.error(`Failed to ${label}:`, error);
	}
};
