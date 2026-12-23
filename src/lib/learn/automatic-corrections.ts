/**
 * The corrections a Learn run writes without asking: a misheard name of a
 * thing the Almanac holds. They are written as the correction pass writes
 * its own (kind `fix`): underlined, undone one by one, and never teaching
 * how a name is heard, which only a person confirms.
 */

import { and, eq } from "drizzle-orm";
import type { db } from "@/db";
import { type learnRuns, transcriptCorrections } from "@/db/schema";
import { encryptText } from "@/lib/encryption/fields";
import { AppError } from "@/lib/errors";
import {
    type KnowledgeTarget,
    resolveTargetInTx,
} from "@/lib/knowledge/aliases";
import { anchorsOverlap, wordsAt } from "@/lib/knowledge/correction-anchors";
import { correctionHeardHmac } from "@/lib/knowledge/corrections";
import { bumpScopeInTx } from "@/lib/knowledge/scope-generation";
import type { ReviewCandidate } from "@/lib/learn/validate";
import type { TranscriptTurn } from "@/lib/transcription/turns";

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

type AutomaticCorrection = Extract<ReviewCandidate, { kind: "correction" }> & {
    payload: { kind: "correct"; replacement: string; target: KnowledgeTarget };
};

/**
 * Whether a proposal is written without asking. People (namesakes),
 * nicknames, and records the same run proposes to add stay with the
 * reviewer.
 */
export function isAutomaticCorrection(
    item: ReviewCandidate,
): item is AutomaticCorrection {
    return (
        item.kind === "correction" &&
        item.payload.kind === "correct" &&
        item.payload.replacement !== null &&
        "entityId" in item.payload.target
    );
}

/**
 * Write a run's automatic corrections into its scope, on the revision it
 * read; the caller holds the transcript's lock and checked both. Words that
 * carry a correction already are left alone. Returns how many places were
 * corrected, and the proposals it took: one whose target the scope does not
 * resolve is not among them, and stays with the reviewer.
 */
export async function writeAutomaticCorrectionsInTx(
    tx: Tx,
    run: Pick<
        typeof learnRuns.$inferSelect,
        "scopeUserId" | "transcriptRevision"
    > & { transcriptionId: string },
    turns: readonly TranscriptTurn[],
    items: readonly AutomaticCorrection[],
): Promise<{ written: number; taken: ReadonlySet<ReviewCandidate> }> {
    const handled = new Set<ReviewCandidate>();
    if (items.length === 0) return { written: 0, taken: handled };
    const taken = await tx
        .select({
            turnIndex: transcriptCorrections.turnIndex,
            charStart: transcriptCorrections.charStart,
            charEnd: transcriptCorrections.charEnd,
        })
        .from(transcriptCorrections)
        .where(
            and(
                eq(transcriptCorrections.transcriptionId, run.transcriptionId),
                eq(transcriptCorrections.userId, run.scopeUserId),
            ),
        );
    const rows: (typeof transcriptCorrections.$inferInsert)[] = [];
    for (const item of items) {
        const { payload } = item;
        const replacement = payload.replacement.trim().normalize("NFC");
        const target = await liveTarget(tx, run.scopeUserId, payload.target);
        if (!target || !replacement) continue;
        // Also with every place corrected already: nothing is left to ask.
        handled.add(item);
        for (const { turnIndex, charStart, charEnd } of payload.anchors) {
            const place = { turnIndex, charStart, charEnd };
            const heard = wordsAt(
                turns[turnIndex]?.text,
                charStart,
                charEnd,
                payload.heard,
            );
            if (
                heard === null ||
                heard === replacement ||
                taken.some((other) => anchorsOverlap(other, place))
            )
                continue;
            taken.push(place);
            rows.push({
                ...place,
                userId: run.scopeUserId,
                transcriptionId: run.transcriptionId,
                transcriptRevision: run.transcriptRevision,
                heard: encryptText(heard),
                heardHmac: correctionHeardHmac(heard),
                kind: "fix",
                targetPersonId: null,
                targetEntityId: target.entityId,
                replacement: encryptText(replacement),
                createdByUserId: null,
            });
        }
    }
    if (rows.length > 0) {
        await tx.insert(transcriptCorrections).values(rows);
        await bumpScopeInTx(tx, [run.scopeUserId]);
    }
    return { written: rows.length, taken: handled };
}

async function liveTarget(
    tx: Tx,
    scopeUserId: string,
    target: KnowledgeTarget,
): Promise<{ entityId: string } | null> {
    try {
        const live = await resolveTargetInTx(tx, scopeUserId, target);
        return "entityId" in live ? live : null;
    } catch (error) {
        if (error instanceof AppError) return null;
        throw error;
    }
}
