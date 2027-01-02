import { and, eq, isNull, lt, notInArray, or, sql } from "drizzle-orm";
import { db } from "@/db";
import { plaudConnections, users } from "@/db/schema";
import { env } from "@/lib/env";
import { AppError, ErrorCode } from "@/lib/errors";
import {
    syncRecordingsForUser,
    usersWithStuckSync,
} from "@/lib/sync/sync-recordings";

// ponytail: skip users synced in the last 4 min -- they likely just client-synced
const STALE_THRESHOLD_MS = 4 * 60 * 1000;
const MAX_USERS_PER_TICK = 20;
const INVALIDATED_RETRY_MS = 60 * 60 * 1000;

/**
 * Claim users due for a server-side sync tick.
 *
 * Every user with a Plaud connection who is not suspended is eligible:
 * unattended background sync is the whole point of running the container
 * without a browser open (#159).
 *
 * Never-synced connections come first, then the longest unsynced. A
 * connection Plaud rejected (`invalidatedAt`) keeps its old `lastSync`, so
 * it is retried at most once per `INVALIDATED_RETRY_MS` (each rejection
 * restamps `invalidatedAt`) instead of taking a slot every tick.
 *
 * A user whose earlier sync is stuck is left out, so that it takes no place in
 * the round.
 *
 * Exported for testing.
 */
export async function claimUsersForSync(): Promise<string[]> {
    const now = Date.now();
    const staleThreshold = new Date(now - STALE_THRESHOLD_MS);
    const invalidatedRetryThreshold = new Date(now - INVALIDATED_RETRY_MS);

    const conditions = [
        isNull(users.suspendedAt),
        or(
            isNull(plaudConnections.lastSync),
            lt(plaudConnections.lastSync, staleThreshold),
        ),
        or(
            isNull(plaudConnections.invalidatedAt),
            lt(plaudConnections.invalidatedAt, invalidatedRetryThreshold),
        ),
    ];

    const stuck = usersWithStuckSync();
    if (stuck.length > 0) {
        console.warn(
            `[background-sync] skipping users whose earlier sync is stuck: ${stuck.join(",")}`,
        );
        conditions.push(notInArray(plaudConnections.userId, stuck));
    }

    const rows = await db
        .select({ userId: plaudConnections.userId })
        .from(plaudConnections)
        .innerJoin(users, eq(users.id, plaudConnections.userId))
        .where(and(...conditions))
        .orderBy(sql`${plaudConnections.lastSync} asc nulls first`)
        .limit(MAX_USERS_PER_TICK);

    return rows.map((r) => r.userId);
}

async function tick(): Promise<void> {
    if (running) {
        console.warn(
            `[background-sync] round skipped, the previous one is still running since=${running.since.toISOString()} user=${running.userId ?? "none"}`,
        );
        return;
    }
    running = { since: new Date() };
    try {
        const userIds = await claimUsersForSync();
        if (userIds.length === 0) return;

        let synced = 0;
        let errors = 0;
        for (const userId of userIds) {
            running.userId = userId;
            try {
                const result = await syncRecordingsForUser(userId);
                if (result.skipped) continue;
                if (result.errors.length > 0 || result.needsReconnect) {
                    errors++;
                    const code = result.errorCode
                        ? ` code=${result.errorCode}`
                        : "";
                    console.error(
                        `[background-sync] user=${userId} errors=${result.errors.length} needsReconnect=${Boolean(result.needsReconnect)} skipped=false${code}`,
                    );
                } else {
                    synced++;
                }
            } catch (error) {
                errors++;
                const code =
                    error instanceof AppError
                        ? error.code
                        : ErrorCode.INTERNAL_ERROR;
                console.error(
                    `[background-sync] user=${userId} errors=1 needsReconnect=false skipped=false code=${code}`,
                );
            }
        }

        if (synced > 0 || errors > 0) {
            console.log(`[background-sync] synced=${synced} errors=${errors}`);
        }
    } catch (error) {
        const code =
            error instanceof AppError ? error.code : ErrorCode.INTERNAL_ERROR;
        console.error("[background-sync] tick failed", { code });
    } finally {
        running = null;
    }
}

let started = false;
let running: { since: Date; userId?: string } | null = null;

/**
 * Start the server-side background sync worker. It syncs recordings
 * independently of any open browser tab or the client-side `useAutoSync`
 * polling. Tick interval is configurable via `BACKGROUND_SYNC_INTERVAL_MS`
 * (default 5 min); the whole worker can be disabled via
 * `BACKGROUND_SYNC_ENABLED=false`. Safe to call more than once.
 */
export function startBackgroundSyncWorker(): void {
    if (started) return;
    if (!env.BACKGROUND_SYNC_ENABLED) return;
    started = true;
    const interval = setInterval(() => {
        void tick();
    }, env.BACKGROUND_SYNC_INTERVAL_MS);
    interval.unref?.();
    setTimeout(() => void tick(), 30_000);
}
