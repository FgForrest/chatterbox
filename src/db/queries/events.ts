import { type AnyColumn, type SQL, sql } from "drizzle-orm";
import { db } from "@/db";

export const PERSONAL_CHANNEL = "riffado_personal";

/** Publish an invalidation through PostgreSQL to every app process. */
export async function publishEvent(
    channel: string,
    event: object,
    executor: Pick<typeof db, "execute"> = db,
): Promise<void> {
    await executor.execute(
        sql`select pg_notify(${channel}, ${JSON.stringify(event)})`,
    );
}

/** Tell the owner's pages, once the transaction commits, that the processing of an item moved. */
export async function publishProcessingInTx(
    tx: Pick<typeof db, "execute">,
    ownerUserId: string,
    itemId: string,
): Promise<void> {
    await publishEvent(
        PERSONAL_CHANNEL,
        { type: "processing", userId: ownerUserId, recordingId: itemId },
        tx,
    );
}

/** SQL that sends a personal event to the user each selected row names. */
export function personalNotification(event: object, userId: AnyColumn | SQL) {
    return sql`pg_notify(${PERSONAL_CHANNEL}, (${JSON.stringify(event)}::jsonb || jsonb_build_object('userId', ${userId}))::text)`;
}
