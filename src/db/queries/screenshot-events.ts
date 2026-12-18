import { sql } from "drizzle-orm";
import type { db } from "@/db";
import { recordingScreenshots } from "@/db/schema";
import { isOrgScopeVisible } from "@/lib/org/config";
import { PERSONAL_CHANNEL, publishEvent } from "./events";
import { notifyItemReceiversInTx } from "./item-shares";

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

/** Commit owner, Organization and receiver invalidations with an image mutation. */
export async function publishScreenshotChangeInTx(
    tx: Tx,
    userId: string,
    recordingId: string,
    recordingDeleted = false,
) {
    await publishEvent(
        PERSONAL_CHANNEL,
        { type: "screenshots", userId, recordingId },
        tx,
    );
    if (!isOrgScopeVisible()) return;
    await publishEvent(
        "riffado_org",
        recordingDeleted
            ? { type: "tree", structural: true }
            : { type: "recording", recordingId, screenshots: true },
        tx,
    );
    await notifyItemReceiversInTx(
        tx,
        userId,
        sql`select ${recordingId}::text as id`,
    );
}

/** Refresh surviving readers before account deletion cascades through their grants. */
export async function publishAccountScreenshotRemovalInTx(
    tx: Tx,
    userId: string,
) {
    if (!isOrgScopeVisible()) return;
    const items = sql`select ${recordingScreenshots.recordingId} as id
        from ${recordingScreenshots}
        where ${recordingScreenshots.userId} = ${userId}
          and ${recordingScreenshots.state} = 'attached'`;
    await notifyItemReceiversInTx(tx, userId, items);
    await tx.execute(sql`select pg_notify(${"riffado_org"}, ${JSON.stringify({ type: "tree", structural: true })})
        where exists (${items})`);
}
