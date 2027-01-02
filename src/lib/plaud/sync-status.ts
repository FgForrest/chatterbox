import { and, eq } from "drizzle-orm";
import { db } from "@/db";
import { plaudConnections } from "@/db/schema";
import { ErrorCode } from "@/lib/errors";

/** Stored in place of an `ErrorCode` for a sync that stopped responding. */
export const SYNC_STALLED = "SYNC_STALLED";

/** Why the last sync failed, as far as its user can tell the causes apart. */
export type SyncFailureKind = "rate-limited" | "plaud" | "stalled" | "internal";

/** Sort a stored failure code; a code this version does not know is `internal`. */
export function syncFailureKind(code: string): SyncFailureKind {
    if (code === SYNC_STALLED) return "stalled";
    if (code === ErrorCode.PLAUD_RATE_LIMITED) return "rate-limited";
    return code.startsWith("PLAUD_") ? "plaud" : "internal";
}

/** A run given up as stalled ended well after all: take its mark back. */
export async function clearSyncStall(
    userId: string,
    connectionId: string,
): Promise<void> {
    try {
        await db
            .update(plaudConnections)
            .set({ lastSyncErrorCode: null, lastSyncErrorAt: null })
            .where(
                and(
                    eq(plaudConnections.id, connectionId),
                    eq(plaudConnections.userId, userId),
                    eq(plaudConnections.lastSyncErrorCode, SYNC_STALLED),
                ),
            );
    } catch {
        console.error(`[sync] user=${userId} could not clear the sync stall`);
    }
}

/** Keep a failed sync's code with its connection. Never throws. */
export async function recordSyncFailure(
    userId: string,
    connectionId: string,
    code: ErrorCode | typeof SYNC_STALLED,
): Promise<void> {
    try {
        await db
            .update(plaudConnections)
            .set({ lastSyncErrorCode: code, lastSyncErrorAt: new Date() })
            .where(
                and(
                    eq(plaudConnections.id, connectionId),
                    eq(plaudConnections.userId, userId),
                ),
            );
    } catch {
        console.error(`[sync] user=${userId} could not store the sync failure`);
    }
}
