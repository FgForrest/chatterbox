/**
 * The timeline a topic can be anchored to: time marks drawn from a
 * transcript's timed turns.
 *
 * A topic is only as good as its start time, and a model asked for times
 * invents plausible ones. So the model never produces a time of its own: it
 * reads the transcript with a time printed at the start of every line and
 * answers with one of those times, which `anchorTopics` then snaps back onto
 * this timeline. Everything here is pure, and shared by the generator and
 * the transcript view.
 */

import { formatSpeakerLabel } from "@/lib/transcription/diarization";
import {
    sentencesOf,
    validSentenceStarts,
} from "@/lib/transcription/sentences";
import type { TranscriptTurn } from "@/lib/transcription/turns";

/** One chapter of a transcript. */
export interface TranscriptTopic {
    title: string;
    /** Milliseconds from the start of the recording audio. */
    fromMs: number;
    /** The next topic's `fromMs`, or the end of the last turn. */
    toMs: number;
}

/** A point a topic may start at, and the line of transcript it heads. */
export interface TimeMark {
    ms: number;
    turnIndex: number;
    /** Set on the first mark of a turn; continuation marks have none. */
    speaker: string | null;
    text: string;
}

/** A turn longer than this gets extra marks inside it. */
const LONG_TURN_MS = 60_000;
/** Marks inside a long turn are at least this far apart. */
const MIN_MARK_SPACING_MS = 15_000;

/**
 * Where each of a turn's sentences starts, in its text and in the audio.
 * Stored sentence times take precedence; older transcripts use character interpolation.
 */
export function sentenceStarts(
    turn: Pick<
        TranscriptTurn,
        "startMs" | "endMs" | "text" | "sentenceStartsMs"
    >,
): { at: number; ms: number }[] {
    const length = turn.text.length;
    const duration = turn.endMs - turn.startMs;
    const stored = validSentenceStarts(turn.text, turn.sentenceStartsMs);
    let previous = turn.startMs;
    return sentencesOf(turn.text).map(({ at }, index) => {
        const ms = stored
            ? Math.max(previous, Math.min(turn.endMs, stored[index]))
            : index === 0 || length === 0
              ? turn.startMs
              : turn.startMs + Math.round((at / length) * duration);
        previous = ms;
        return { at, ms };
    });
}

/**
 * Time marks for every turn: one at its start, and for a long turn more at
 * sentence boundaries inside it.
 *
 * A diarized turn is one speaker's uninterrupted run, and a Plaud monologue
 * can run for minutes. With a mark only at its start, a topic beginning
 * halfway through could only be placed at the start of the turn, and clicking
 * it would play the end of the previous topic first. The inner marks are
 * taken from stored sentence times when available, otherwise interpolated.
 */
export function buildTimeMarks(
    turns: readonly TranscriptTurn[],
    {
        toHeard = (_turnIndex: number, fraction: number) => fraction,
    }: {
        /**
         * For corrected turns: where a fraction of a turn's text was in the
         * turn as heard (`correctedTimeline`), which is what the audio's
         * times follow.
         */
        toHeard?: (turnIndex: number, fraction: number) => number;
    } = {},
): TimeMark[] {
    const marks: TimeMark[] = [];

    turns.forEach((turn, turnIndex) => {
        const text = turn.text.replace(/\s+/g, " ").trim();
        if (!text) return;
        const speaker = formatSpeakerLabel(turn.speaker);
        const duration = turn.endMs - turn.startMs;

        const starts = sentenceStarts(turn);
        const stored = validSentenceStarts(turn.text, turn.sentenceStartsMs);
        if (duration <= LONG_TURN_MS) {
            marks.push({ ms: starts[0].ms, turnIndex, speaker, text });
            return;
        }

        let chunk: { ms: number; text: string } | null = null;
        for (const [index, { text: sentence, at }] of sentencesOf(
            turn.text,
        ).entries()) {
            // Placed by where it starts in the turn's text as it is, which
            // is what `toHeard` maps; only what is shown is tidied. The
            // first is the turn's start, whatever space leads its text.
            const ms = stored
                ? starts[index].ms
                : index === 0
                  ? turn.startMs
                  : turn.startMs +
                    Math.round(
                        toHeard(turnIndex, at / turn.text.length) * duration,
                    );
            if (chunk && ms - chunk.ms < MIN_MARK_SPACING_MS) {
                chunk.text = `${chunk.text} ${sentence}`;
                continue;
            }
            if (chunk) {
                marks.push({
                    ms: chunk.ms,
                    turnIndex,
                    speaker:
                        marks.at(-1)?.turnIndex === turnIndex ? null : speaker,
                    text: chunk.text,
                });
            }
            chunk = { ms, text: sentence };
        }
        if (chunk) {
            marks.push({
                ms: chunk.ms,
                turnIndex,
                speaker: marks.at(-1)?.turnIndex === turnIndex ? null : speaker,
                text: chunk.text,
            });
        }
    });

    return marks;
}

/** `mm:ss`, or `h:mm:ss` past the hour. The form the model reads and answers with. */
export function formatClock(ms: number): string {
    const total = Math.max(0, Math.floor(ms / 1000));
    const hours = Math.floor(total / 3600);
    const minutes = Math.floor((total % 3600) / 60);
    const seconds = String(total % 60).padStart(2, "0");
    return hours > 0
        ? `${hours}:${String(minutes).padStart(2, "0")}:${seconds}`
        : `${String(minutes).padStart(2, "0")}:${seconds}`;
}

/** Milliseconds for `m:ss` or `h:mm:ss`, or null for anything else. */
export function parseClock(value: unknown): number | null {
    if (typeof value !== "string") return null;
    const match = /^\s*\[?(?:(\d+):)?(\d{1,3}):(\d{2})\]?\s*$/.exec(value);
    if (!match) return null;
    const [, hours, minutes, seconds] = match;
    if (Number(seconds) >= 60) return null;
    return (
        ((Number(hours ?? 0) * 60 + Number(minutes)) * 60 + Number(seconds)) *
        1000
    );
}

/**
 * The transcript as the model reads it: one mark per line, its time first.
 * A line without a speaker continues the previous line's speaker.
 */
export function renderTimedTranscript(marks: readonly TimeMark[]): string {
    return marks
        .map((mark) =>
            mark.speaker
                ? `[${formatClock(mark.ms)}] ${mark.speaker}: ${mark.text}`
                : `[${formatClock(mark.ms)}] ${mark.text}`,
        )
        .join("\n");
}

/** A contiguous run of marks sent in one request. */
export interface MarkWindow {
    marks: TimeMark[];
    /** Topics from this window are kept from here on; see `joinWindowTopics`. */
    keepFromMs: number;
}

/**
 * Split marks into windows of at most `maxChars` rendered characters, each
 * overlapping the previous one by about `overlapChars`.
 *
 * The overlap is what lets a topic that straddles a window boundary be
 * seen whole by at least one request. Each window keeps its topics only from
 * the middle of its overlap with the previous window on, and the previous
 * window keeps them only up to that point, so every stretch of the
 * transcript is decided by exactly one window.
 */
export function splitIntoWindows(
    marks: readonly TimeMark[],
    maxChars: number,
    overlapChars: number,
): MarkWindow[] {
    const lengths = marks.map(
        (mark) => renderTimedTranscript([mark]).length + 1,
    );
    const windows: MarkWindow[] = [];
    let start = 0;

    while (start < marks.length) {
        let end = start;
        let size = 0;
        while (
            end < marks.length &&
            (end === start || size + lengths[end] <= maxChars)
        ) {
            size += lengths[end];
            end++;
        }

        let keepFromMs = Number.NEGATIVE_INFINITY;
        if (windows.length > 0) {
            // `start` was pulled back into the previous window; the handover
            // point is the middle of the shared stretch.
            const previous = windows.at(-1) as MarkWindow;
            const lastShared = previous.marks.at(-1) as TimeMark;
            keepFromMs = Math.round((marks[start].ms + lastShared.ms) / 2);
        }
        windows.push({ marks: marks.slice(start, end), keepFromMs });
        if (end >= marks.length) break;

        let back = end;
        let overlap = 0;
        while (
            back - 1 > start &&
            overlap + lengths[back - 1] <= overlapChars
        ) {
            back--;
            overlap += lengths[back];
        }
        start = back;
    }

    return windows;
}

/** A stretch of one turn shown as a paragraph of its own. */
export interface TranscriptParagraph {
    turnIndex: number;
    /** UTF-16 offset into the turn's text where the paragraph starts. */
    charStart: number;
    /** Milliseconds from the start of the audio. */
    startMs: number;
}

/** A paragraph inside a long turn ends at the first sentence end past this. */
const PARAGRAPH_MS = 30_000;

/**
 * Turns cut into paragraphs for reading, and the paragraph each topic heads.
 *
 * A lecture is one speaker's single turn, minutes long: shown whole it is
 * one block of text, and every topic heading would sit above it. A long
 * turn is therefore cut at sentence ends, every half a minute or so and
 * wherever a topic starts. Topic starts inside a long turn are the inner
 * marks of `buildTimeMarks`, so each is snapped back to the sentence nearest
 * its place in the text; corrections made since can shift it by a few
 * characters, never by a sentence. Short turns stay whole.
 */
export function paragraphsOf(
    turns: readonly TranscriptTurn[],
    topicStartsMs: readonly number[] = [],
): { paragraphs: TranscriptParagraph[]; topicParagraphs: number[] } {
    const paragraphs: TranscriptParagraph[] = [];
    const topicParagraphs: number[] = [];
    const headings = new Map<number, { ms: number; topicIndex: number }[]>();
    const orderedTopics = topicStartsMs
        .map((ms, topicIndex) => ({ ms, topicIndex }))
        .sort((a, b) => a.ms - b.ms);
    let containing = -1;
    for (const topic of orderedTopics) {
        while (
            containing + 1 < turns.length &&
            turns[containing + 1].startMs <= topic.ms
        ) {
            containing++;
        }
        const index = Math.max(0, containing);
        const headed = headings.get(index);
        if (headed) headed.push(topic);
        else headings.set(index, [topic]);
    }

    turns.forEach((turn, turnIndex) => {
        const duration = turn.endMs - turn.startMs;
        const first = paragraphs.length;
        const sentences = sentenceStarts(turn);
        paragraphs.push({ turnIndex, charStart: 0, startMs: sentences[0].ms });
        const headed = headings.get(turnIndex) ?? [];
        if (duration <= LONG_TURN_MS || !turn.text.trim()) {
            for (const { topicIndex } of headed) {
                topicParagraphs[topicIndex] = first;
            }
            return;
        }

        const topicAt = new Map<number, number[]>();
        const stored = validSentenceStarts(turn.text, turn.sentenceStartsMs);
        for (const { ms, topicIndex } of headed) {
            const at = ((ms - turn.startMs) / duration) * turn.text.length;
            const position = stored ? ms : at;
            let nearest = 0;
            sentences.forEach((sentence, index) => {
                if (
                    Math.abs((stored ? sentence.ms : sentence.at) - position) <
                    Math.abs(
                        (stored
                            ? sentences[nearest].ms
                            : sentences[nearest].at) - position,
                    )
                ) {
                    nearest = index;
                }
            });
            topicAt.set(nearest, [...(topicAt.get(nearest) ?? []), topicIndex]);
        }

        sentences.forEach((sentence, index) => {
            const current = paragraphs.at(-1) as TranscriptParagraph;
            if (
                index > 0 &&
                (topicAt.has(index) ||
                    sentence.ms - current.startMs >= PARAGRAPH_MS)
            ) {
                paragraphs.push({
                    turnIndex,
                    charStart: sentence.at,
                    startMs: sentence.ms,
                });
            }
            for (const topicIndex of topicAt.get(index) ?? []) {
                topicParagraphs[topicIndex] = paragraphs.length - 1;
            }
        });
    });

    return { paragraphs, topicParagraphs };
}

/** Index of the turn a moment falls in: the last one starting at or before it. */
export function containingTurnIndex(
    turns: readonly Pick<TranscriptTurn, "startMs">[],
    ms: number,
): number {
    let found = 0;
    for (let i = 0; i < turns.length; i++) {
        if (turns[i].startMs <= ms) found = i;
        else break;
    }
    return found;
}

/** Index of the topic being played at `ms`, or -1 before the first one. */
export function activeTopicIndex(
    topics: readonly TranscriptTopic[],
    ms: number,
): number {
    let found = -1;
    for (let i = 0; i < topics.length; i++) {
        if (topics[i].fromMs <= ms) found = i;
        else break;
    }
    return found;
}
