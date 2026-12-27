import { db } from "@dokploy/server/db";
import { twoFactor, user } from "@dokploy/server/db/schema";
import { findOwner } from "@dokploy/server/services/admin";
import { auditAccountEvent } from "@dokploy/server/services/proprietary/audit-log";
import { eq, sql } from "drizzle-orm";

(async () => {
	try {
		const email = process.argv[2]?.trim().toLowerCase();

		let userId: string;

		if (email) {
			const foundUser = await db.query.user.findFirst({
				where: eq(sql`lower(${user.email})`, email),
				columns: { id: true },
			});

			if (!foundUser) {
				console.log(`User not found for email: ${email}`);
				process.exit(1);
				return;
			}

			userId = foundUser.id;
		} else {
			const owner = await findOwner();
			userId = owner.userId;
		}

		await db.transaction(async (tx) => {
			const updated = await tx
				.update(user)
				.set({
					twoFactorEnabled: false,
				})
				.where(eq(user.id, userId))
				.returning({ id: user.id });

			if (updated.length === 0) {
				throw new Error("2FA reset failed: user not found");
			}

			await tx.delete(twoFactor).where(eq(twoFactor.userId, userId));
		});

		await auditAccountEvent(
			{ userId },
			{
				action: "disable",
				resourceType: "twoFactor",
				resourceId: userId,
				metadata: { method: "Server command line" },
			},
		);

		console.log("2FA reset successful");
		process.exit(0);
	} catch (error) {
		console.log("Error resetting 2FA", error);
		process.exit(1);
	}
})();
