import { eq } from "drizzle-orm";
import { db } from "@/db";
import {
    knowledgeFacts,
    transcriptCorrections,
    transcriptions,
} from "@/db/schema";
import type { KnowledgeTarget } from "@/lib/knowledge/aliases";
import {
    type AcceptCorrectionArgs,
    acceptCorrectionInTx,
} from "@/lib/knowledge/corrections";
import { factsForPage } from "@/lib/knowledge/fact-page";
import {
    confirmFactFromRecordingInTx,
    type RecordingFactArgs,
} from "@/lib/knowledge/facts";
import { lockOrgPeopleShared } from "@/lib/knowledge/org-people";
import { bumpScopeInTx } from "@/lib/knowledge/scope-generation";
import { getOrgUserId } from "@/lib/org/config";
import { requestAdvanceInTx } from "@/lib/pipeline/trigger";

/**
 * Accept one correction as a finished review does: the Organization-people
 * lock first, then the correction, the request for a new summary and the
 * bump of the scope it went into. Returns its id.
 */
export function acceptCorrection(args: AcceptCorrectionArgs): Promise<string> {
    return db.transaction(async (tx) => {
        await lockOrgPeopleShared(tx);
        const id = await acceptCorrectionInTx(tx, args);
        const [written] = await tx
            .select({
                scopeUserId: transcriptCorrections.userId,
                recordingId: transcriptions.recordingId,
            })
            .from(transcriptCorrections)
            .innerJoin(
                transcriptions,
                eq(transcriptions.id, transcriptCorrections.transcriptionId),
            )
            .where(eq(transcriptCorrections.id, id));
        if (!written) throw new Error("the correction was not written");
        await requestAdvanceInTx(tx, {
            itemId: written.recordingId,
            userId: args.userId,
            view: "private",
            reason: "summary-input-changed",
        });
        await bumpScopeInTx(tx, [written.scopeUserId]);
        return id;
    });
}

/** Confirm one fact from a recording as a finished review does. Returns its id. */
export function confirmFactFromRecording(
    args: RecordingFactArgs,
): Promise<string> {
    return db.transaction(async (tx) => {
        await lockOrgPeopleShared(tx);
        const factId = await confirmFactFromRecordingInTx(tx, args);
        const [written] = await tx
            .select({ scopeUserId: knowledgeFacts.userId })
            .from(knowledgeFacts)
            .where(eq(knowledgeFacts.id, factId));
        if (!written) throw new Error("the fact was not written");
        await bumpScopeInTx(tx, [written.scopeUserId]);
        return factId;
    });
}

/** The facts the page of a person or an entity shows `viewerUserId`, in one list. */
export async function shownFacts(
    viewerUserId: string,
    target: KnowledgeTarget,
) {
    const relations = await factsForPage(
        viewerUserId,
        await getOrgUserId(),
        target,
    );
    return relations.flatMap((relation) =>
        relation.facts.map((fact) => ({ ...fact, relationKey: relation.key })),
    );
}
