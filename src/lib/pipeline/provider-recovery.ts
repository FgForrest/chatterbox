import { and, eq } from "drizzle-orm";
import type { db } from "@/db";
import { listProviderRecoveryRowsInTx } from "@/db/queries/pipeline";
import { users } from "@/db/schema";
import { env } from "@/lib/env";
import { requestAdvanceInTx } from "@/lib/pipeline/trigger";

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

/** Request recovery for at most 200 recent items, at most 20 per owner. */
export async function requestProviderRecoveryInTx(
    tx: Tx,
    userId: string,
): Promise<number> {
    const [organization] =
        env.SELF_HOST_MODE === "shared"
            ? await tx
                  .select({ id: users.id })
                  .from(users)
                  .where(and(eq(users.id, userId), eq(users.role, "org")))
                  .limit(1)
            : [];
    const rows = await listProviderRecoveryRowsInTx(
        tx,
        userId,
        Boolean(organization),
    );
    let requested = 0;
    for (const row of rows) {
        if (
            await requestAdvanceInTx(tx, { ...row, reason: "provider-changed" })
        )
            requested++;
    }
    return requested;
}
