import { and, eq, inArray, ne, sql } from "drizzle-orm";
import type { MeetTx } from "@/db/queries/meet-identities";
import {
    meetRosterMembers,
    meetRosterSnapshots,
    meetSpeakerEvidence,
    recordings,
} from "@/db/schema";

/** Removes both projections when the original audio or source is invalidated. */
export async function purgeMeetSourceInTx(
    tx: Pick<MeetTx, "update" | "delete">,
    ownerId: string,
    recordingId: string,
) {
    await tx
        .delete(meetRosterSnapshots)
        .where(
            and(
                eq(meetRosterSnapshots.recordingId, recordingId),
                eq(meetRosterSnapshots.recordingOwnerId, ownerId),
            ),
        );
    await tx
        .update(recordings)
        .set({
            meetRosterGeneration: sql`${recordings.meetRosterGeneration} + 1`,
        })
        .where(
            and(eq(recordings.id, recordingId), eq(recordings.userId, ownerId)),
        );
}

/** Drops the withdrawn Organization copy while preserving source erasure. */
export async function withdrawMeetSourcesInTx(
    tx: MeetTx,
    orgId: string,
    itemIds: readonly string[],
) {
    if (!itemIds.length) return;
    const targets = and(
        eq(meetRosterSnapshots.userId, orgId),
        inArray(meetRosterSnapshots.recordingId, [...itemIds]),
    );
    const tombstones = await tx
        .update(meetRosterSnapshots)
        .set({ state: "erased", pruned: false })
        .where(and(targets, eq(meetRosterSnapshots.pruned, true)))
        .returning({ id: meetRosterSnapshots.id });
    if (tombstones.length) {
        const ids = tombstones.map(({ id }) => id);
        await tx
            .delete(meetRosterMembers)
            .where(
                and(
                    eq(meetRosterMembers.userId, orgId),
                    inArray(meetRosterMembers.snapshotId, ids),
                ),
            );
        await tx
            .delete(meetSpeakerEvidence)
            .where(
                and(
                    eq(meetSpeakerEvidence.userId, orgId),
                    inArray(meetSpeakerEvidence.snapshotId, ids),
                ),
            );
    }
    await tx
        .delete(meetRosterSnapshots)
        .where(and(targets, ne(meetRosterSnapshots.state, "erased")));
}
