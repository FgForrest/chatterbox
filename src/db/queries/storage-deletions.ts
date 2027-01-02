import { and, eq, inArray, type SQL, sql } from "drizzle-orm";
import { nanoid } from "nanoid";
import { db } from "@/db";
import { recordingScreenshots, storageDeletions } from "@/db/schema";
import { publishAccountScreenshotRemovalInTx } from "./screenshot-events";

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
    /** The object may still be needed until then; now when left out. */
    notBefore?: Date;
};

function queuedDeletionState(settled: boolean | SQL, uncertain = false) {
    return sql`case
        when ${settled} then 'delete'::storage_deletion_state
        when ${storageDeletions.state} in ('writing', 'uncertain') or ${uncertain}
            then 'uncertain'::storage_deletion_state
        else 'delete'::storage_deletion_state
    end`;
}

/** Transfer ownership of a removed object or upload attempt to the deletion sweep. */
export async function queueStorageDeletionInTx(tx: Tx, input: Removal) {
    const { ownerId, storageKey, reason, outcome, dispatchDeadline } = input;
    const uncertain = dispatchDeadline !== undefined && outcome !== "settled";
    // The app's clock, as in the sweep: PostgreSQL's now() can be ahead of it.
    const nextAttemptAt = input.notBefore ?? new Date();
    const [row] = await tx
        .insert(storageDeletions)
        .values({
            ownerId,
            storageKey,
            reason,
            state: uncertain ? "uncertain" : "delete",
            nextAttemptAt,
            dispatchDeadline,
        })
        .onConflictDoUpdate({
            target: storageDeletions.storageKey,
            setWhere: eq(storageDeletions.ownerId, ownerId),
            set: {
                state: queuedDeletionState(outcome === "settled", uncertain),
                ...(dispatchDeadline && {
                    dispatchDeadline: sql`greatest(${storageDeletions.dispatchDeadline}, ${dispatchDeadline.toISOString()}::timestamptz)`,
                }),
                reason,
                attempts: 0,
                nextAttemptAt,
                claimToken: null,
                leaseExpiresAt: null,
            },
        })
        .returning({ id: storageDeletions.id });
    if (!row) throw new Error("Storage deletion owner does not match");
}

/** Drop the queued deletion of objects that are gone and whose keys are never used again. */
export async function forgetStorageDeletions(
    executor: Pick<typeof db, "delete">,
    ownerId: string,
    storageKeys: string[],
): Promise<void> {
    if (storageKeys.length === 0) return;
    await executor
        .delete(storageDeletions)
        .where(
            and(
                eq(storageDeletions.ownerId, ownerId),
                inArray(storageDeletions.storageKey, storageKeys),
            ),
        );
}

/** Queue an account's screenshot objects before its locked user row is deleted. */
export async function queueAccountScreenshotDeletionsInTx(
    tx: Tx,
    userId: string,
): Promise<void> {
    const settled = sql`not exists (
        select 1 from ${recordingScreenshots}
        where ${recordingScreenshots.userId} = ${userId}
          and ${recordingScreenshots.storageKey} = ${storageDeletions.storageKey}
          and ${recordingScreenshots.state} = 'uploading'
    )`;
    const [result] = await tx.execute<{ all_queued: boolean }>(sql`
        with owned_shots as materialized (
            select ${recordingScreenshots.storageKey}
            from ${recordingScreenshots}
            where ${recordingScreenshots.userId} = ${userId}
        ), queued as (
            insert into ${storageDeletions} (id, owner_id, storage_key, state, reason, next_attempt_at)
            select gen_random_uuid()::text, ${userId}, storage_key, 'delete', ${"account-deleted"},
                ${new Date().toISOString()}::timestamptz
            from owned_shots
            order by storage_key
            on conflict (storage_key) do update set
                state = ${queuedDeletionState(settled)},
                reason = excluded.reason,
                attempts = 0,
                next_attempt_at = excluded.next_attempt_at,
                claim_token = null,
                lease_expires_at = null
            where ${storageDeletions.ownerId} = ${userId}
            returning id
        )
        select (select count(*) from owned_shots) = (select count(*) from queued) as all_queued
    `);
    if (!result.all_queued)
        throw new Error("Storage deletion owner does not match");
    await publishAccountScreenshotRemovalInTx(tx, userId);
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
