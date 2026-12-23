import { and, eq, sql } from "drizzle-orm";
import { db } from "@/db";
import { recordingSessions, recordings } from "@/db/schema";

/** Confirm an insert did not publish after acquiring the session lock used by publication. */
export async function canDeleteUncommittedRecorderAudio(input: {
    userId: string;
    sessionId: string;
    recordingId: string;
}): Promise<"unpublished" | "published" | "uncertain"> {
    return db.transaction(
        async (tx) => {
            await tx.execute(sql`set local lock_timeout = '5s'`);
            const [session] = await tx
                .select({ id: recordingSessions.id })
                .from(recordingSessions)
                .where(
                    and(
                        eq(recordingSessions.id, input.sessionId),
                        eq(recordingSessions.userId, input.userId),
                    ),
                )
                .for("update");
            if (!session) return "uncertain";

            const [published] = await tx
                .select({ id: recordings.id })
                .from(recordings)
                .where(
                    and(
                        eq(recordings.id, input.recordingId),
                        eq(recordings.userId, input.userId),
                    ),
                );
            return published ? "published" : "unpublished";
        },
        { isolationLevel: "read committed" },
    );
}
