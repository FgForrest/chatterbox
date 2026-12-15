import type { RecordingScreenshot } from "@/lib/recordings/screenshot-metadata";
import { screenshotTurn } from "@/lib/recordings/screenshot-placement";
import type { ReadableTurn } from "./data/transcripts";

type Window = { fromMs?: number; toMs?: number };

/** Whether a timed paragraph overlaps the requested audio window. */
export function inTranscriptWindow(
    turn: ReadableTurn,
    { fromMs, toMs }: Window,
) {
    if (fromMs === undefined && toMs === undefined) return true;
    if (turn.startMs === null || turn.endMs === null) return false;
    return (
        (fromMs === undefined || turn.endMs >= fromMs) &&
        (toMs === undefined || turn.startMs <= toMs)
    );
}

/** Pick the shots owned by this page's emitted source pieces. */
export function screenshotsOnTranscriptPage(
    screenshots: readonly RecordingScreenshot[],
    paragraphs: readonly ReadableTurn[],
    page: {
        window: Window;
        chapterStart: number;
        chapterEnd: number;
        firstChapter: boolean;
        firstPage: boolean;
        emittedFirstPieces: ReadonlySet<number>;
        timed: boolean;
    },
) {
    const { fromMs, toMs } = page.window;
    const shots = screenshots.filter(
        ({ offsetMs }) =>
            (fromMs === undefined || offsetMs >= fromMs) &&
            (toMs === undefined || offsetMs <= toMs),
    );
    if (!page.timed || !paragraphs.length) return page.firstPage ? shots : [];
    const ranges = paragraphs.map(({ startMs, endMs }) => ({
        startMs: startMs ?? 0,
        endMs: endMs ?? 0,
    }));
    const eligible = paragraphs.flatMap((paragraph, index) =>
        index >= page.chapterStart &&
        index < page.chapterEnd &&
        inTranscriptWindow(paragraph, page.window)
            ? [index]
            : [],
    );
    const included = new Set(eligible);
    return shots.filter(({ offsetMs }) => {
        const owner = Math.max(0, screenshotTurn(ranges, offsetMs).index);
        if (
            owner >= page.chapterEnd ||
            (!page.firstChapter && owner < page.chapterStart)
        )
            return false;
        if (included.has(owner)) return page.emittedFirstPieces.has(owner);
        if (!eligible.length) return page.firstPage;
        let nearest = eligible[0];
        let nearestDistance = Number.POSITIVE_INFINITY;
        for (const index of eligible) {
            const { startMs, endMs } = ranges[index];
            const distance = Math.max(startMs - offsetMs, offsetMs - endMs, 0);
            if (distance < nearestDistance) {
                nearestDistance = distance;
                nearest = index;
            }
        }
        return page.emittedFirstPieces.has(nearest);
    });
}
