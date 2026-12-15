import type { RecordingScreenshot } from "./screenshot-metadata";

type Range = { startMs: number; endMs: number };

/** Place a moment in speech, after the last finished turn, or ahead of all speech. */
export function screenshotTurn(ranges: readonly Range[], at: number) {
    let active = -1;
    let finished = -1;
    let startsHere = false;
    let lastEnd = Number.NEGATIVE_INFINITY;
    for (const [index, range] of ranges.entries()) {
        if (range.startMs < range.endMs)
            lastEnd = Math.max(lastEnd, range.endMs);
        if (range.startMs === at) startsHere = true;
        if (
            range.startMs <= at &&
            at < range.endMs &&
            (active === -1 || range.startMs < ranges[active].startMs)
        )
            active = index;
        if (
            range.endMs <= at &&
            (finished === -1 ||
                range.endMs > ranges[finished].endMs ||
                (range.endMs === ranges[finished].endMs &&
                    range.startMs < ranges[finished].startMs))
        )
            finished = index;
    }
    if (
        active >= 0 &&
        !(
            startsHere &&
            ranges[active].startMs === at &&
            ranges[finished]?.endMs === at
        )
    )
        return { index: active, speaking: true };
    if (finished >= 0 && at >= lastEnd)
        return { index: ranges.length - 1, speaking: false };
    return {
        index: finished,
        speaking: startsHere && ranges[finished]?.endMs === at,
    };
}

/** Group ordered originals before a sentence, after a turn, or before the transcript. */
export function placeScreenshots(
    ranges: readonly Range[],
    screenshots: readonly RecordingScreenshot[],
    sentences: (turn: number) => readonly number[],
) {
    const leading: RecordingScreenshot[] = [];
    const turns = new Map<number, Map<number, RecordingScreenshot[]>>();
    for (const shot of [...screenshots].sort(
        (a, b) => a.offsetMs - b.offsetMs || a.ordinal - b.ordinal,
    )) {
        const { index, speaking } = screenshotTurn(ranges, shot.offsetMs);
        if (index < 0) {
            leading.push(shot);
            continue;
        }
        const sentence = speaking
            ? sentences(index).findIndex((at) => at > shot.offsetMs)
            : -1;
        const boundaries =
            turns.get(index) ?? new Map<number, RecordingScreenshot[]>();
        const shots = boundaries.get(sentence) ?? [];
        shots.push(shot);
        boundaries.set(sentence, shots);
        turns.set(index, boundaries);
    }
    return { leading, turns };
}
