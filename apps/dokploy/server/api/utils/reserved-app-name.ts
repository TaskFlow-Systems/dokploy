import {
	isReservedTraefikAppName,
	RESERVED_TRAEFIK_APP_NAME_MESSAGE,
} from "@dokploy/server/db/schema/utils";
import { TRPCError } from "@trpc/server";

// Existing services that already carry a reserved appName must stay editable,
// so only reject a reserved value when it differs from the stored appName.
export const assertAppNameUpdateAllowed = (
	nextAppName: string | undefined,
	currentAppName: string,
) => {
	if (
		nextAppName !== undefined &&
		nextAppName !== currentAppName &&
		isReservedTraefikAppName(nextAppName)
	) {
		throw new TRPCError({
			code: "BAD_REQUEST",
			message: RESERVED_TRAEFIK_APP_NAME_MESSAGE,
		});
	}
};
