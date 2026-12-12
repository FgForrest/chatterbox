/**
 * The two renderings of a corrected transcript (Task 5.1). Corrections are
 * an overlay anchored to a turn and character offsets; the stored turns
 * never change, and these apply the overlay when something reads them.
 *
 * - For people: a replacement (a correction's, or the correction pass's
 *   fix) is applied; a link (a nickname, slang) is
 *   kept as spoken and carries what it means, for the view to show on
 *   hover.
 * - For the model: a replacement is applied; a link is written with its
 *   meaning, "Honza [= Jan Novotný]". Speaker labels stay as they are.
 *
 * Which corrections apply is the caller's to choose (confirmed ones, and
 * the ticked items of a review not yet finished; never unticked ones).
 * Pure: no keys, no database, so the browser renders with it too.
 */

import { anchorMatches } from "@/lib/knowledge/correction-anchors";
import {
    renderTurnsAsText,
    type TranscriptTurn,
    withTurnText,
} from "@/lib/transcription/turns";

export interface OverlayCorrection {
    /** The stored correction's id, where there is one (to undo it). */
    id?: string;
    turnIndex: number;
    /** UTF-16 offsets into the turn's text. */
    charStart: number;
    charEnd: number;
    /** The words at the offsets when the correction was made. */
    heard: string;
    kind: "correct" | "link" | "fix";
    /** What replaces the words; null on a link. */
    replacement: string | null;
    /** What the words mean: the target's current name. */
    meaning: string;
}

export interface RenderedSegment {
    text: string;
    /** Set on the words a correction changed or explained. */
    correction?: {
        id?: string;
        kind: "correct" | "link" | "fix";
        heard: string;
        meaning: string;
    };
}

type PlainPiece = { text: string; mark?: undefined; correction?: undefined };

/**
 * Cut rendered pieces at offsets into the stored turn. A cut inside corrected
 * or marked words moves to their end. Each paragraph also reports its end
 * offset in the full rendered text, including any leading space trimmed here.
 */
export function piecesByParagraph<
    Piece extends RenderedSegment & { mark?: unknown },
>(
    pieces: readonly Piece[],
    cuts: readonly number[],
): { pieces: (Piece | PlainPiece)[]; endOffset: number }[] {
    const out: { pieces: (Piece | PlainPiece)[]; endOffset: number }[] = [
        { pieces: [], endOffset: 0 },
    ];
    let paragraph = out[0];
    const push = (piece: Piece | PlainPiece) => {
        paragraph.endOffset += piece.text.length;
        if (paragraph.pieces.length === 0 && !piece.correction && !piece.mark) {
            const text = piece.text.trimStart();
            if (text) paragraph.pieces.push({ text });
            return;
        }
        paragraph.pieces.push(piece);
    };
    const split = () => {
        paragraph = { pieces: [], endOffset: paragraph.endOffset };
        out.push(paragraph);
    };
    let at = 0;
    let next = 0;
    for (const piece of pieces) {
        const end = at + (piece.correction?.heard.length ?? piece.text.length);
        if (piece.correction || piece.mark) {
            for (; next < cuts.length && cuts[next] <= at; next++) split();
            push(piece);
        } else {
            let from = at;
            for (; next < cuts.length && cuts[next] < end; next++) {
                const cut = Math.max(cuts[next], from);
                if (cut > from) {
                    push({ text: piece.text.slice(from - at, cut - at) });
                }
                split();
                from = cut;
            }
            if (from < end) push({ text: piece.text.slice(from - at) });
        }
        at = end;
    }
    for (; next < cuts.length; next++) split();
    return out;
}

export interface RenderedTurn extends TranscriptTurn {
    /** The turn's text in pieces; `text` is them joined. */
    segments: RenderedSegment[];
}

/**
 * Each turn's corrections that still stand where they were made, in
 * reading order. They are placed in the order given, so one given earlier
 * wins over one overlapping it (callers give the confirmed ones first).
 */
function standingByTurn(
    turns: readonly TranscriptTurn[],
    corrections: readonly OverlayCorrection[],
): Map<number, OverlayCorrection[]> {
    const byTurn = new Map<number, OverlayCorrection[]>();
    for (const correction of corrections) {
        if (!anchorMatches(correction, turns)) continue;
        const held = byTurn.get(correction.turnIndex) ?? [];
        if (
            held.some(
                (other) =>
                    correction.charStart < other.charEnd &&
                    other.charStart < correction.charEnd,
            )
        ) {
            continue;
        }
        held.push(correction);
        byTurn.set(correction.turnIndex, held);
    }
    for (const held of byTurn.values()) {
        held.sort((a, b) => a.charStart - b.charStart);
    }
    return byTurn;
}

function segmentsOf(
    text: string,
    corrections: readonly OverlayCorrection[],
    shown: (correction: OverlayCorrection) => string,
): RenderedSegment[] {
    const segments: RenderedSegment[] = [];
    let at = 0;
    for (const correction of corrections) {
        if (correction.charStart > at) {
            segments.push({ text: text.slice(at, correction.charStart) });
        }
        segments.push({
            text: shown(correction),
            correction: {
                ...(correction.id ? { id: correction.id } : {}),
                kind: correction.kind,
                heard: correction.heard,
                meaning: correction.meaning,
            },
        });
        at = correction.charEnd;
    }
    if (at < text.length || segments.length === 0) {
        segments.push({ text: text.slice(at) });
    }
    return segments;
}

function render(
    turns: readonly TranscriptTurn[],
    corrections: readonly OverlayCorrection[],
    shown: (correction: OverlayCorrection) => string,
): RenderedTurn[] {
    const byTurn = standingByTurn(turns, corrections);
    return turns.map((turn, index) => {
        const segments = segmentsOf(turn.text, byTurn.get(index) ?? [], shown);
        return {
            ...withTurnText(
                turn,
                segments.map((segment) => segment.text).join(""),
            ),
            segments,
        };
    });
}

/** The rendering people read: replacements applied, links as spoken. */
export function renderTurnsForPeople(
    turns: readonly TranscriptTurn[],
    corrections: readonly OverlayCorrection[],
): RenderedTurn[] {
    return render(turns, corrections, (correction) =>
        correction.kind !== "link" && correction.replacement !== null
            ? correction.replacement
            : correction.heard,
    );
}

/**
 * A transcript's text as people read it, its corrections applied, the way
 * the transcript is stored; null when no correction changes it (the stored
 * text then reads as it is).
 */
export function readTextOf(
    turns: readonly TranscriptTurn[] | null,
    corrections: readonly OverlayCorrection[] | undefined,
): string | null {
    if (!turns?.length || !corrections?.length) return null;
    const read = renderTurnsForPeople(turns, corrections);
    if (read.every((turn, index) => turn.text === turns[index]?.text)) {
        return null;
    }
    return flattenTurns(read.map(({ segments: _segments, ...turn }) => turn));
}

/** The rendering a model reads: replacements applied, links explained. */
export function renderTurnsForLlm(
    turns: readonly TranscriptTurn[],
    corrections: readonly OverlayCorrection[],
): TranscriptTurn[] {
    return render(turns, corrections, llmShown).map(
        ({ segments: _segments, ...turn }) => turn,
    );
}

/** Turns as one text, the way the transcript is stored. */
export function flattenTurns(turns: readonly TranscriptTurn[]): string {
    return renderTurnsAsText(turns);
}

/** How the model's rendering shows a correction's words. */
function llmShown(correction: OverlayCorrection): string {
    return correction.kind !== "link" && correction.replacement !== null
        ? correction.replacement
        : `${correction.heard} [= ${correction.meaning}]`;
}

/**
 * Where a place in a turn of the model's rendering was in the turn as
 * heard, both as a fraction of the turn's text: a replacement changes the
 * text's length but not the audio's, so what is placed in time by its
 * position in a turn (topics' inner marks) is placed by the words as
 * heard. Identity for a turn nothing corrected.
 */
export function correctedTimeline(
    turns: readonly TranscriptTurn[],
    corrections: readonly OverlayCorrection[],
): (turnIndex: number, fraction: number) => number {
    const byTurn = standingByTurn(turns, corrections);
    // Per corrected turn: pieces of [length as heard, length as read].
    const pieces = new Map<number, [number, number][]>();
    for (const [turnIndex, standing] of byTurn) {
        const text = turns[turnIndex]?.text ?? "";
        const parts: [number, number][] = [];
        let at = 0;
        for (const correction of standing) {
            const before = correction.charStart - at;
            if (before > 0) parts.push([before, before]);
            parts.push([
                correction.charEnd - correction.charStart,
                llmShown(correction).length,
            ]);
            at = correction.charEnd;
        }
        if (at < text.length) parts.push([text.length - at, text.length - at]);
        pieces.set(turnIndex, parts);
    }
    return (turnIndex, fraction) => {
        const parts = pieces.get(turnIndex);
        if (!parts) return fraction;
        const heardLength = parts.reduce((sum, [heard]) => sum + heard, 0);
        const readLength = parts.reduce((sum, [, read]) => sum + read, 0);
        if (heardLength === 0 || readLength === 0) return fraction;
        let read = fraction * readLength;
        let heard = 0;
        for (const [heardPart, readPart] of parts) {
            if (read <= readPart) {
                return (
                    (heard +
                        (readPart === 0 ? 0 : (read / readPart) * heardPart)) /
                    heardLength
                );
            }
            read -= readPart;
            heard += heardPart;
        }
        return 1;
    };
}
