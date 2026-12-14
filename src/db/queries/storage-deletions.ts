import { and, eq, inArray, sql } from "drizzle-orm";
import { nanoid } from "nanoid";
import { db } from "@/db";
import { recordingScreenshots, storageDeletions } from "@/db/schema";

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];
export type StorageDeletion = typeof storageDeletions.$inferSelect;
export const STORAGE_DELETION_LEASE_MS = 60_000;
export const UNCERTAIN_WRITE_MARGIN_MS = 60 * 60 * 1000;

type Removal = {
    ownerId: string;
    storageKey: string;
    reason: string;
    outcome?: "settled" | "uncertain";
    dispatchDeadline?: Date;
};

/** Transfer ownership of a removed object or upload attempt to the deletion sweep. */
export async function queueStorageDeletionInTx(tx: Tx, input: Removal) {
    const { ownerId, storageKey, reason, outcome, dispatchDeadline } = input;
    const uncertain = dispatchDeadline !== undefined && outcome !== "settled";
    const [row] = await tx
        .insert(storageDeletions)
        .values({
            ownerId,
            storageKey,
            reason,
            state: uncertain ? "uncertain" : "delete",
            dispatchDeadline,
        })
        .onConflictDoUpdate({
            target: storageDeletions.storageKey,
            setWhere: eq(storageDeletions.ownerId, ownerId),
            set: {
                state:
                    outcome === "settled"
                        ? "delete"
                        : sql`case when ${storageDeletions.state} in ('writing', 'uncertain')
                        or ${uncertain} then 'uncertain'::storage_deletion_state
                        else 'delete'::storage_deletion_state end`,
                ...(dispatchDeadline && {
                    dispatchDeadline: sql`greatest(${storageDeletions.dispatchDeadline}, ${dispatchDeadline.toISOString()}::timestamptz)`,
                }),
                reason,
                attempts: 0,
                nextAttemptAt: new Date(),
                claimToken: null,
                leaseExpiresAt: null,
            },
        })
        .returning({ id: storageDeletions.id });
    if (!row) throw new Error("Storage deletion owner does not match");
}

export async function claimStorageDeletions(
    now: Date,
    limit: number,
    excludedOwners: string[],
) {
    const date = now.toISOString();
    return db.transaction(async (tx) => {
        const eligible = sql`${storageDeletions.nextAttemptAt} <= ${date}::timestamptz
            and (${storageDeletions.leaseExpiresAt} is null or ${storageDeletions.leaseExpiresAt} <= ${date}::timestamptz)
            and not (${JSON.stringify(excludedOwners)}::jsonb ? ${storageDeletions.ownerId})
            and (
                ${storageDeletions.state} in ('delete', 'uncertain')
                or not exists (
                    select 1 from ${recordingScreenshots}
                    where ${recordingScreenshots.storageKey} = ${storageDeletions.storageKey}
                    and ${recordingScreenshots.userId} = ${storageDeletions.ownerId}
                    and ${recordingScreenshots.state} = 'uploading'
                )
            )`;
        const picked = await tx.execute<{ id: string }>(sql`
            with candidates as (
                select distinct on (${storageDeletions.ownerId})
                    ${storageDeletions.id}, ${storageDeletions.nextAttemptAt}
                from ${storageDeletions}
                where ${eligible}
                order by ${storageDeletions.ownerId}, ${storageDeletions.nextAttemptAt}, ${storageDeletions.id}
            )
            select ${storageDeletions.id}
            from candidates join ${storageDeletions} on ${storageDeletions.id} = candidates.id
            where ${eligible}
            order by candidates.next_attempt_at, candidates.id
            limit ${limit}
            for update of ${storageDeletions} skip locked
        `);
        if (!picked.length) return [];
        const token = nanoid();
        const rows = await tx
            .update(storageDeletions)
            .set({
                state: sql`case ${storageDeletions.state}
                    when 'writing' then 'uncertain'::storage_deletion_state
                    when 'reserved' then 'delete'::storage_deletion_state
                    else ${storageDeletions.state} end`,
                claimToken: token,
                leaseExpiresAt: new Date(
                    now.getTime() + STORAGE_DELETION_LEASE_MS,
                ),
            })
            .where(
                inArray(
                    storageDeletions.id,
                    picked.map(({ id }) => id),
                ),
            )
            .returning();
        return rows.map((row) => ({ ...row, claimToken: token }));
    });
}

export async function settleStorageDeletion(
    row: StorageDeletion & { claimToken: string },
    confirmed: boolean,
    now: Date,
    deleteStartedAt: Date,
): Promise<boolean> {
    const condition = and(
        eq(storageDeletions.ownerId, row.ownerId),
        eq(storageDeletions.id, row.id),
        eq(storageDeletions.claimToken, row.claimToken),
    );
    const writeBound = row.dispatchDeadline
        ? row.dispatchDeadline.getTime() + UNCERTAIN_WRITE_MARGIN_MS
        : null;
    if (
        confirmed &&
        (row.state === "delete" ||
            (writeBound !== null && deleteStartedAt.getTime() >= writeBound))
    ) {
        const removed = await db
            .delete(storageDeletions)
            .where(condition)
            .returning({ id: storageDeletions.id });
        return removed.length !== 0;
    }
    const hour = 60 * 60 * 1000;
    const delay = Math.min(24, 2 ** Math.min(row.attempts, 5)) * hour;
    const nextAttempt =
        confirmed && writeBound !== null ? writeBound : now.getTime() + delay;
    await db
        .update(storageDeletions)
        .set({
            attempts: Math.min(row.attempts + 1, 2147483647),
            nextAttemptAt: new Date(nextAttempt),
            claimToken: null,
            leaseExpiresAt: null,
        })
        .where(condition);
    return false;
}
