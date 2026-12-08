import { eq, sql } from "drizzle-orm";
import { db } from "@/db";
import { apiRateLimitBuckets } from "@/db/schema";

export interface UpsertRateLimitBucketInput {
    /**
     * Already-derived bucket key. The query layer never sees raw user
     * identifiers or IPs -- callers HMAC them first via
     * `rate-limit.ts::bucketKey` so a hosted DB exfil doesn't reveal which
     * users/IPs were rate-limited.
     */
    key: string;
    /** Reference time for window comparisons. */
    now: Date;
    /** When the *new* window would expire if this row is a fresh start. */
    resetAt: Date;
    /** When set, deny hits on a full window without incrementing its counter. */
    maxCount?: number;
}

export interface UpsertRateLimitBucketRow {
    count: number;
    resetAt: Date;
    denied?: true;
}

/**
 * Atomic fixed-window counter increment. Inserts a fresh bucket on first
 * hit; on conflict, rolls the window over when the existing bucket has
 * expired and otherwise increments the counter if permitted.
 *
 * Returns the post-write `(count, resetAt)`. Allowed/remaining math is
 * the caller's responsibility.
 *
 * postgres-js binds Date \u2192 timestamp reliably for Drizzle column-typed
 * values (`.values({...})`, `set: { updatedAt: now }`), but raw sql`...`
 * bypasses Drizzle's encoder and crashes with ERR_INVALID_ARG_TYPE
 * ("Received an instance of Date") under Bun/Next 16 when a Date sits
 * inside a `sql\`\`` template literal. Cast the ISO string explicitly so
 * postgres-js receives a string parameter and Postgres handles the
 * timestamp conversion.
 */
export async function upsertRateLimitBucket(
    { key, now, resetAt, maxCount }: UpsertRateLimitBucketInput,
    executor?: Pick<typeof db, "insert" | "select">,
): Promise<UpsertRateLimitBucketRow | undefined> {
    if (maxCount !== undefined && !executor) {
        return db.transaction((tx) =>
            upsertRateLimitBucket({ key, now, resetAt, maxCount }, tx),
        );
    }

    const store = executor ?? db;
    const nowIso = now.toISOString();
    const resetAtIso = resetAt.toISOString();

    const [bucket] = await store
        .insert(apiRateLimitBuckets)
        .values({
            key,
            count: 1,
            resetAt,
            createdAt: now,
            updatedAt: now,
        })
        .onConflictDoUpdate({
            target: apiRateLimitBuckets.key,
            set: {
                count: sql<number>`case when ${apiRateLimitBuckets.resetAt} <= ${nowIso}::timestamp then 1 else ${apiRateLimitBuckets.count} + 1 end`,
                resetAt: sql<Date>`case when ${apiRateLimitBuckets.resetAt} <= ${nowIso}::timestamp then ${resetAtIso}::timestamp else ${apiRateLimitBuckets.resetAt} end`,
                updatedAt: now,
            },
            setWhere:
                maxCount === undefined
                    ? undefined
                    : sql`(${apiRateLimitBuckets.resetAt} <= ${nowIso}::timestamp or ${apiRateLimitBuckets.count} < ${maxCount})`,
        })
        .returning({
            count: apiRateLimitBuckets.count,
            resetAt: apiRateLimitBuckets.resetAt,
        });

    if (bucket || maxCount === undefined) return bucket;
    const [full] = await store
        .select({
            count: apiRateLimitBuckets.count,
            resetAt: apiRateLimitBuckets.resetAt,
        })
        .from(apiRateLimitBuckets)
        .where(eq(apiRateLimitBuckets.key, key))
        .limit(1);
    return full && { ...full, denied: true };
}

/**
 * Delete up to `limit` buckets whose window closed before `olderThan`. An
 * expired bucket carries nothing: the next hit on its key starts a fresh
 * window either way. Rows another process is already deleting are skipped.
 */
export async function pruneExpiredRateLimitBuckets(
    olderThan: Date,
    limit: number,
): Promise<number> {
    const rows = await db.execute<{ key: string }>(sql`
        delete from ${apiRateLimitBuckets}
        where ${apiRateLimitBuckets.key} in (
            select ${apiRateLimitBuckets.key}
            from ${apiRateLimitBuckets}
            where ${apiRateLimitBuckets.resetAt} < ${olderThan.toISOString()}::timestamp
            order by ${apiRateLimitBuckets.resetAt} asc
            limit ${limit}
            for update skip locked
        )
        returning ${apiRateLimitBuckets.key}
    `);
    return rows.length;
}
