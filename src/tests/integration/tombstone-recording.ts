import { and, eq } from "drizzle-orm";
import { markItemDeleted } from "@/db/items";
import { recordings } from "@/db/schema";
import type { TestDatabase } from "@/tests/integration/postgres";

/**
 * Leaves a recording and its item as a delete does, without its files. Loads
 * application code, so the test has to mock `@/lib/env`.
 */
export async function tombstoneRecording(
    db: TestDatabase,
    input: { id: string; userId: string },
): Promise<void> {
    const at = new Date();
    await db
        .update(recordings)
        .set({ deletedAt: at, updatedAt: at })
        .where(
            and(
                eq(recordings.id, input.id),
                eq(recordings.userId, input.userId),
            ),
        );
    await markItemDeleted(db, { ...input, at });
}
