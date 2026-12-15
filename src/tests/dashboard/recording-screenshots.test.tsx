// @vitest-environment jsdom

import {
    act,
    cleanup,
    fireEvent,
    render,
    renderHook,
    screen,
    waitFor,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useRecordingScreenshotGallery } from "@/components/dashboard/recording-screenshots";
import { TranscriptView } from "@/components/dashboard/transcript-view";
import { useRecordingParts } from "@/components/items/use-recording-parts";
import type { ConnectionState } from "@/lib/events/client";
import type { ClientEvent } from "@/lib/events/types";
import { onItemProcessingInvalidated } from "@/lib/pipeline/item-processing-events";
import type { RecordingScreenshot } from "@/lib/recordings/screenshot-metadata";
import type { RecordingView } from "@/lib/sharing/view";
import type { Recording } from "@/types/recording";

const mocks = vi.hoisted(() => ({
    subscribe: vi.fn(),
    undo: undefined as (() => void) | undefined,
    error: vi.fn(),
    event: undefined as ((event: ClientEvent) => void) | undefined,
    state: undefined as ((state: ConnectionState) => void) | undefined,
}));
vi.mock("@/lib/events/client", () => ({ subscribeEvents: mocks.subscribe }));
vi.mock("sonner", () => ({
    toast: Object.assign(
        vi.fn(
            (
                _message: string,
                options: { action: { onClick: () => void } },
            ) => {
                mocks.undo = options.action.onClick;
            },
        ),
        { error: mocks.error },
    ),
}));

const shots: RecordingScreenshot[] = [
    { id: "image-3", ordinal: 3, offsetMs: 2000, width: 1200, height: 900 },
    { id: "image-5", ordinal: 5, offsetMs: 3500, width: 1200, height: 900 },
];
const row: Recording = {
    id: "rec",
    filename: "Notes",
    startTime: new Date(0).toISOString(),
    duration: 5000,
    filesize: 20,
    deviceSn: "local",
};

function Gallery({
    images = shots,
    version = "one",
    play,
    owner = false,
    onInvalidated,
}: {
    images?: RecordingScreenshot[];
    version?: string;
    play?: (ms: number) => void;
    owner?: boolean;
    onInvalidated?: () => void;
}) {
    const gallery = useRecordingScreenshotGallery({
        recordingId: row.id,
        view: owner ? "private" : "received",
        screenshots: images,
        version,
        play,
        canDelete: owner,
        speakerAt: (ms) => (ms === 3500 ? "Robin Vale" : undefined),
        onInvalidated,
    });
    return (
        <>
            {gallery.header}
            {gallery.renderShots(gallery.shots)}
            {gallery.lightbox}
            {gallery.unavailable}
        </>
    );
}

function content(images = shots, version = "one") {
    return Response.json({
        screenshots: images,
        screenshotsVersion: version,
        canDeleteScreenshots: true,
        variants: [],
        cutAt: null,
        transcriptReapedAt: null,
    });
}

const peaks = () =>
    Response.json({ peaks: [], cutAt: null, audioReapedAt: null });

beforeEach(() => {
    mocks.undo = undefined;
    mocks.event = undefined;
    mocks.state = undefined;
    mocks.error.mockClear();
    mocks.subscribe
        .mockReset()
        .mockImplementation(
            (
                event: (event: ClientEvent) => void,
                status: (state: ConnectionState) => void,
            ) => {
                mocks.event = event;
                mocks.state = status;
                status("connecting");
                return () => {
                    mocks.event = undefined;
                    mocks.state = undefined;
                };
            },
        );
});
afterEach(() => {
    cleanup();
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
});

describe("the recording screenshot gallery", () => {
    it("opens from the count, browses with the keyboard, downloads the selected original and restores focus", () => {
        const play = vi.fn();
        render(<Gallery play={play} />);
        const header = screen.getByRole("button", { name: "2 screenshots" });
        const thumbnail = screen.getByRole("button", {
            name: "Open screenshot at 00:02",
        });
        expect(thumbnail.className).toContain("aspect-video");
        expect(thumbnail.querySelector("img")?.getAttribute("loading")).toBe(
            "lazy",
        );
        header.focus();
        fireEvent.click(header);
        const dialog = screen.getByRole("dialog");
        expect(screen.getByText("1 of 2 · 00:02")).toBeDefined();
        fireEvent.keyDown(dialog, { key: "ArrowRight" });
        expect(screen.getByText("2 of 2 · 00:03 · Robin Vale")).toBeDefined();
        expect(
            screen.getByRole("link", { name: "Download" }).getAttribute("href"),
        ).toBe(
            "/api/recordings/rec/screenshots/image-5?view=received&download=1",
        );
        expect(
            screen.queryByRole("button", { name: "Delete screenshot" }),
        ).toBeNull();
        fireEvent.click(screen.getByRole("button", { name: "Play from here" }));
        expect(play).toHaveBeenCalledWith(3500);
        fireEvent.click(header);
        fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" });
        expect(screen.queryByRole("dialog")).toBeNull();
    });

    it("unmounts the displayed bitmap when the authoritative set is cleared", async () => {
        const { rerender } = render(<Gallery />);
        const trigger = screen.getByRole("button", { name: "2 screenshots" });
        fireEvent.click(trigger);
        expect(
            screen.queryByRole("button", { name: "Play from here" }),
        ).toBeNull();
        fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" });
        await waitFor(() => expect(document.activeElement).toBe(trigger));
        fireEvent.click(trigger);
        expect(
            screen.getByRole("img", { name: "Screenshot at 00:02" }),
        ).toBeDefined();
        rerender(<Gallery images={[]} version="two" />);
        expect(
            screen.queryByRole("img", { name: "Screenshot at 00:02" }),
        ).toBeNull();
        expect(screen.queryByRole("dialog")).toBeNull();
    });

    it("undoes without a DELETE, then sends one frozen target after the deadline and asks for a fresh read on failure", async () => {
        vi.useFakeTimers();
        const remove = vi
            .fn()
            .mockResolvedValue(new Response(null, { status: 500 }));
        vi.stubGlobal("fetch", remove);
        const refreshed = vi.fn();
        const stop = onItemProcessingInvalidated(row.id, refreshed);
        try {
            const { unmount } = render(<Gallery owner />);
            fireEvent.click(
                screen.getByRole("button", { name: "2 screenshots" }),
            );
            fireEvent.click(
                screen.getByRole("button", { name: "Delete screenshot" }),
            );
            expect(
                screen.queryByRole("button", {
                    name: "Open screenshot at 00:02",
                }),
            ).toBeNull();
            await act(async () => {
                await vi.advanceTimersByTimeAsync(4999);
                mocks.undo?.();
                await vi.advanceTimersByTimeAsync(1);
            });
            expect(remove).not.toHaveBeenCalled();
            fireEvent.click(
                screen.getByRole("button", { name: "2 screenshots" }),
            );
            fireEvent.click(
                screen.getByRole("button", { name: "Delete screenshot" }),
            );
            unmount();
            await act(async () => vi.advanceTimersByTimeAsync(5000));
            expect(remove).toHaveBeenCalledTimes(1);
            expect(remove).toHaveBeenCalledWith(
                "/api/recordings/rec/screenshots/image-3?view=private",
                expect.objectContaining({ method: "DELETE" }),
            );
            expect(refreshed).toHaveBeenCalledWith(
                expect.any(Number),
                "screenshots",
            );
            expect(mocks.error).toHaveBeenCalledWith(
                "Could not delete the screenshot",
            );
        } finally {
            stop();
        }
    });

    it("clears a failed image, closes the dialog and requests a fresh authorized set", () => {
        const revalidate = vi.fn();
        render(<Gallery onInvalidated={revalidate} />);
        fireEvent.click(screen.getByRole("button", { name: "2 screenshots" }));
        fireEvent.error(
            screen.getByRole("img", { name: "Screenshot at 00:02" }),
        );
        expect(screen.queryByRole("dialog")).toBeNull();
        expect(screen.getByText("Screenshot unavailable")).toBeDefined();
        expect(revalidate).toHaveBeenCalledTimes(1);
    });

    it("splits text around the shot in a timed transcript while audio is unavailable", () => {
        const turns = [
            {
                speaker: "speaker_1",
                startMs: 0,
                endMs: 4000,
                text: "First. Second.",
                sentenceStartsMs: [0, 3000],
            },
            { speaker: "speaker_2", startMs: 4000, endMs: 5000, text: "End." },
        ];
        render(
            <TranscriptView
                text="First. Second. End."
                storedTurns={turns}
                screenshots={[shots[0]]}
                renderScreenshots={(items) =>
                    items.map(({ id }) => (
                        <button key={id} type="button">
                            Open image
                        </button>
                    ))
                }
            />,
        );
        const image = screen.getByRole("button", { name: "Open image" });
        expect(
            screen
                .getByText("First.", { exact: false })
                .compareDocumentPosition(image) &
                Node.DOCUMENT_POSITION_FOLLOWING,
        ).toBeTruthy();
        expect(
            image.compareDocumentPosition(screen.getByText("Second.")) &
                Node.DOCUMENT_POSITION_FOLLOWING,
        ).toBeTruthy();
        expect(image.closest("p")).toBeNull();
        expect(screen.getAllByText("Speaker 1")).toHaveLength(1);
    });
});

describe("screenshot revalidation in recording parts", () => {
    it.each([
        ["private", { type: "screenshots", recordingId: row.id }],
        ["org", { type: "tree" }],
        ["received", { type: "share" }],
    ] as const)("clears %s screenshots immediately and ignores a late response from an old grant", async (view, event) => {
        const prewithdrawal = Promise.withResolvers<Response>();
        const denied = Promise.withResolvers<Response>();
        const current = { ...row, view };
        let count = 0;
        vi.stubGlobal(
            "fetch",
            vi.fn((path: string) => {
                if (path.endsWith("peaks")) return Promise.resolve(peaks());
                count++;
                if (count === 1) return Promise.resolve(content());
                return count === 2 ? prewithdrawal.promise : denied.promise;
            }),
        );
        const { result } = renderHook(() =>
            useRecordingParts(current, view === "org", true, null, false),
        );
        await waitFor(() => expect(result.current.screenshots).toHaveLength(2));
        act(() => mocks.state?.("open"));
        expect(count).toBe(2);
        act(() => mocks.event?.(event));
        expect(result.current.screenshots).toEqual([]);
        await act(async () => {
            denied.resolve(new Response(null, { status: 404 }));
            prewithdrawal.resolve(content());
        });
        expect(result.current.screenshots).toEqual([]);
        expect(result.current.contentStatus).toBe("unavailable");
    });

    it("never subscribes or polls for a recording without screenshots", async () => {
        vi.stubGlobal(
            "fetch",
            vi.fn(async (path: string) =>
                path.endsWith("peaks") ? peaks() : content([]),
            ),
        );
        const { result } = renderHook(() =>
            useRecordingParts(row, false, true, null, false),
        );
        await waitFor(() =>
            expect(result.current.screenshotVersion).toBe("one"),
        );
        expect(mocks.subscribe).not.toHaveBeenCalled();
    });

    it("reconciles changed versions after cut and stops fallback polling when the visible stream opens", async () => {
        vi.useFakeTimers();
        let reads = 0;
        vi.stubGlobal(
            "fetch",
            vi.fn(async (path: string) => {
                if (path.endsWith("peaks")) return peaks();
                reads++;
                return reads <= 2 ? content() : content([shots[1]], "cut");
            }),
        );
        const { result } = renderHook(() =>
            useRecordingParts(
                { ...row, view: "received" as RecordingView },
                false,
                true,
                null,
                false,
            ),
        );
        await act(async () => vi.advanceTimersByTimeAsync(1));
        expect(result.current.screenshots).toHaveLength(2);
        await act(async () => vi.advanceTimersByTimeAsync(30_000));
        expect(reads).toBe(2);
        await act(async () => mocks.state?.("open"));
        expect(result.current.screenshotVersion).toBe("cut");
        await act(async () => vi.advanceTimersByTimeAsync(30_000));
        expect(reads).toBe(3);
    });
});
