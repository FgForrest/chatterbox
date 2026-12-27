/** The words of a task's evidence and where they are. */
export interface KeyedEvidence {
    quote: string | null;
    evidenceStartMs: number | null;
    evidenceText: {
        segmentIndex: number;
        charStart: number;
        charEnd: number;
    } | null;
}

/** Equal for two rows heard in the same words at the same place. */
export function evidenceKey(evidence: KeyedEvidence): string {
    return storedEvidenceKey({
        quote: evidence.quote,
        evidenceStartMs: evidence.evidenceStartMs,
        evidenceSegmentIndex: evidence.evidenceText?.segmentIndex ?? null,
        evidenceCharStart: evidence.evidenceText?.charStart ?? null,
        evidenceCharEnd: evidence.evidenceText?.charEnd ?? null,
    });
}

/** The same key for a stored row, its quote already decrypted. */
export function storedEvidenceKey(row: {
    quote: string | null;
    evidenceStartMs: number | null;
    evidenceSegmentIndex: number | null;
    evidenceCharStart: number | null;
    evidenceCharEnd: number | null;
}): string {
    return JSON.stringify([
        row.quote,
        row.evidenceStartMs,
        row.evidenceSegmentIndex,
        row.evidenceCharStart,
        row.evidenceCharEnd,
    ]);
}

const NO_EVIDENCE = evidenceKey({
    quote: null,
    evidenceStartMs: null,
    evidenceText: null,
});

/** Rows without evidence all share one key, which pairs nothing. */
export function hasEvidence(key: string): boolean {
    return key !== NO_EVIDENCE;
}

/** The words a card's new task is made from: the mention's, else a change's. */
export function newTaskWords<T extends { quote: string | null }>(
    mentions: readonly T[],
    updates: readonly T[],
): T | null {
    return (
        mentions.find((row) => row.quote) ??
        updates.find((row) => row.quote) ??
        null
    );
}

/**
 * Whether a proposal is the "new task" answer of a card with these words. Any
 * other task said in the same sentence is a task of its own.
 */
export function isCardProposal(
    proposal: {
        key: string;
        /** Marked as the alternative to earlier tasks, by a summary or a card. */
        alternative: boolean;
    },
    wordsKey: string | null,
): boolean {
    return (
        wordsKey !== null &&
        hasEvidence(wordsKey) &&
        proposal.alternative &&
        proposal.key === wordsKey
    );
}
