import type { IncomingMessage, ServerResponse } from "node:http";
import { nodeHTTPRequestHandler } from "@trpc/server/adapters/node-http";
import { appRouter } from "@/server/api/root";
import { createTRPCContext } from "@/server/api/trpc";
import { logProcedureFailure } from "@/server/api/utils/procedure-error-log";

export default function handler(
	req: IncomingMessage,
	res: ServerResponse,
	path: string,
) {
	return nodeHTTPRequestHandler({
		router: appRouter,
		createContext: (opts) => createTRPCContext(opts as never),
		onError: ({ path, type, error }) => {
			if (process.env.NODE_ENV === "development") {
				console.error(
					`❌ tRPC failed on ${path ?? "<no-path>"}: ${error.message}`,
				);
				return;
			}
			void logProcedureFailure({ source: "trpc", path, type, error });
		},
		req,
		res,
		path,
	});
}
