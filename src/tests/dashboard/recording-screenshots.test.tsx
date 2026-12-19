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
import { useRef } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useRecordingScreenshotGallery } from "@/components/dashboard/recording-screenshots";
import { TranscriptView } from "@/components/dashboard/transcript-view";
import { TranscriptionPanel } from "@/components/dashboard/transcription-panel";
import { ItemDetailProvider } from "@/components/items/item-detail-store";
import { useRecordingParts } from "@/components/items/use-recording-parts";
import { Markdown } from "@/components/markdown";
import { PlaybackProvider } from "@/components/playback/playback-context";
import type { ConnectionState } from "@/lib/events/client";
import type { ClientEvent } from "@/lib/events/types";
import {
    invalidateItemProcessing,
    onItemProcessingInvalidated,
} from "@/lib/pipeline/item-processing-events";
import type { RecordingScreenshot } from "@/lib/recordings/screenshot-metadata";
import type { RecordingView } from "@/lib/sharing/view";
import { processingFixture } from "@/tests/pipeline/processing-fixture";
import type { Recording } from "@/types/recording";

const mocks = vi.hoisted(() => ({
    subscribe: vi.fn(),
    undo: undefined as (() => void) | undefined,
    error: vi.fn(),
    dismiss: vi.fn(),
    success: vi.fn(),
    event: undefined as ((event: ClientEvent) => void) | undefined,
    state: undefined as ((state: ConnectionState) => void) | undefined,
    initialState: "connecting" as ConnectionState,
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
                return "screenshot-undo";
            },
        ),
        { dismiss: mocks.dismiss, error: mocks.error, success: mocks.success },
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
    recordingId = row.id,
    images = shots,
    version = "one",
    play,
    owner = false,
    onInvalidated,
    summary = false,
}: {
    recordingId?: string;
    images?: RecordingScreenshot[];
    version?: string;
    play?: (ms: number) => void;
    owner?: boolean;
    onInvalidated?: (reason: string) => void;
    summary?: boolean;
}) {
    const pane = useRef<HTMLDivElement>(null);
    const view = owner ? "private" : "received";
    const gallery = useRecordingScreenshotGallery({
        recordingId,
        view,
        screenshots: images,
        version,
        play,
        canDelete: owner,
        speakerAt: (ms) => (ms === 3500 ? "Robin Vale" : undefined),
        onInvalidated,
        focusFallback: pane,
    });
    return (
        <div ref={pane} tabIndex={-1} data-testid="recording-pane">
            {gallery.renderCount()}
            {gallery.renderShots(gallery.shots)}
            {gallery.lightbox}
            {gallery.unavailable}
            {summary && (
                <Markdown
                    screenshots={{
                        recordingId,
                        view,
                        attached: gallery.shots,
                    }}
                >
                    {"![Diagram](#screenshot-3)"}
                </Markdown>
            )}
        </div>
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

const thumbnail = (time: string) => {
    const image = screen
        .getByRole("button", {
            name: `Open screenshot at ${time}`,
            hidden: true,
        })
        .querySelector("img");
    if (!image) throw new Error(`no image at ${time}`);
    return image;
};

/** Fail every load of an image: the first one and both retries. */
async function failEveryLoad(image: () => HTMLImageElement) {
    for (const wait of [1000, 3000, 0]) {
        fireEvent.error(image());
        await act(async () => vi.advanceTimersByTimeAsync(wait));
    }
}

const peaks = () =>
    Response.json({ peaks: [], cutAt: null, audioReapedAt: null });

/** The images loaded in the background to check a broken one; jsdom loads none by itself. */
let checks: { src: string; onload?: () => void; onerror?: () => void }[];

const subscribers = new Set<{
    event: (event: ClientEvent) => void;
    status?: (state: ConnectionState) => void;
}>();

beforeEach(() => {
    checks = [];
    vi.stubGlobal(
        "Image",
        class {
            src = "";
            onload?: () => void;
            onerror?: () => void;
            constructor() {
                checks.push(this);
            }
        },
    );
    subscribers.clear();
    mocks.undo = undefined;
    mocks.event = undefined;
    mocks.state = undefined;
    mocks.initialState = "connecting";
    mocks.error.mockClear();
    mocks.dismiss.mockClear();
    mocks.success.mockClear();
    mocks.subscribe
        .mockReset()
        .mockImplementation(
            (
                event: (event: ClientEvent) => void,
                status?: (state: ConnectionState) => void,
            ) => {
                const subscriber = { event, status };
                subscribers.add(subscriber);
                mocks.event = (value) => {
                    for (const each of subscribers) each.event(value);
                };
                mocks.state = (value) => {
                    for (const each of subscribers) each.status?.(value);
                };
                status?.(mocks.initialState);
                return () => {
                    subscribers.delete(subscriber);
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
    it("opens from the count, browses with the keyboard, downloads the selected original and restores focus", async () => {
        const play = vi.fn();
        render(<Gallery play={play} />);
        const header = screen.getByRole("button", { name: "2 screenshots" });
        const thumbnail = screen.getByRole("button", {
            name: "Open screenshot at 00:02",
        });
        expect(thumbnail.querySelector(".aspect-video")).not.toBeNull();
        expect(thumbnail.querySelector("svg.lucide-camera")).not.toBeNull();
        expect(thumbnail.textContent).toBe("00:02");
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
        await waitFor(() => expect(document.activeElement).toBe(header));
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
        await waitFor(() => {
            expect(document.activeElement).toBe(
                screen.getByTestId("recording-pane"),
            );
        });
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
            const { unmount } = render(<Gallery owner summary />);
            expect(screen.getByRole("img", { name: "Diagram" })).toBeDefined();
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
            expect(screen.queryByRole("img", { name: "Diagram" })).toBeNull();
            await act(async () => {
                await vi.advanceTimersByTimeAsync(4999);
                mocks.undo?.();
                await vi.advanceTimersByTimeAsync(1);
            });
            expect(remove).not.toHaveBeenCalled();
            expect(screen.getByRole("img", { name: "Diagram" })).toBeDefined();
            expect(refreshed).not.toHaveBeenCalled();
            fireEvent.click(
                screen.getByRole("button", { name: "2 screenshots" }),
            );
            fireEvent.click(
                screen.getByRole("button", { name: "Delete screenshot" }),
            );
            unmount();
            await act(async () => vi.advanceTimersByTimeAsync(4999));
            expect(mocks.dismiss).not.toHaveBeenCalled();
            expect(remove).not.toHaveBeenCalled();
            await act(async () => vi.advanceTimersByTimeAsync(1));
            expect(mocks.dismiss).toHaveBeenCalledExactlyOnceWith(
                "screenshot-undo",
            );
            mocks.undo?.();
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
            expect(mocks.success).not.toHaveBeenCalled();
        } finally {
            stop();
        }
    });

    it("loads a failed image again after one and three more seconds and keeps its place meanwhile", async () => {
        vi.useFakeTimers();
        const revalidate = vi.fn();
        render(<Gallery recordingId="retried" onInvalidated={revalidate} />);
        const first = thumbnail("00:02");
        fireEvent.error(first);
        await act(async () => vi.advanceTimersByTimeAsync(999));
        expect(thumbnail("00:02")).toBe(first);
        expect(
            screen.getByRole("button", { name: "2 screenshots" }),
        ).toBeDefined();
        await act(async () => vi.advanceTimersByTimeAsync(1));
        const second = thumbnail("00:02");
        expect(second).not.toBe(first);
        fireEvent.error(second);
        await act(async () => vi.advanceTimersByTimeAsync(2999));
        expect(thumbnail("00:02")).toBe(second);
        await act(async () => vi.advanceTimersByTimeAsync(1));
        expect(thumbnail("00:02")).not.toBe(second);
        await act(async () => vi.advanceTimersByTimeAsync(60_000));
        expect(
            screen.getByRole("button", { name: "2 screenshots" }),
        ).toBeDefined();
        expect(screen.queryByText("Screenshot unavailable")).toBeNull();
        expect(revalidate).not.toHaveBeenCalled();
    });

    it("clears all displayed copies after a summary image fails and requests a fresh authorized set", async () => {
        vi.useFakeTimers();
        const revalidate = vi.fn();
        render(
            <Gallery
                recordingId="withdrawn"
                onInvalidated={revalidate}
                summary
            />,
        );
        fireEvent.click(screen.getByRole("button", { name: "2 screenshots" }));
        // The open dialog hides the summary from the accessibility tree.
        await failEveryLoad(() =>
            screen.getByRole("img", { name: "Diagram", hidden: true }),
        );
        expect(screen.queryByRole("img", { name: "Diagram" })).toBeNull();
        expect(
            screen.queryByRole("button", { name: "Open screenshot at 00:02" }),
        ).toBeNull();
        expect(
            screen.getByRole("button", { name: "1 screenshot" }),
        ).toBeDefined();
        expect(screen.queryByRole("dialog")).toBeNull();
        expect(screen.getByText("Screenshot unavailable")).toBeDefined();
        expect(
            screen.queryByRole("button", { name: /Delete screenshot/ }),
        ).toBeNull();
        expect(revalidate).toHaveBeenCalledTimes(1);
    });

    it.each([
        [
            "the storage fails",
            "outage",
            async () => new Response(null, { status: 500 }),
        ],
        [
            "the connection is lost",
            "offline",
            async () => Promise.reject(new TypeError("Failed to fetch")),
        ],
    ])("offers no Delete while %s, only once the original is missing", async (_, recordingId, answer) => {
        vi.useFakeTimers();
        const request = vi.fn<() => Promise<Response>>(answer);
        vi.stubGlobal("fetch", request);
        const gallery = () => (
            <Gallery recordingId={recordingId} images={[...shots]} owner />
        );
        const remove = () =>
            screen.queryByRole("button", { name: /Delete screenshot/ });
        const { rerender } = render(gallery());
        await failEveryLoad(() => thumbnail("00:02"));
        expect(screen.getByText("Screenshot unavailable")).toBeDefined();
        expect(remove()).toBeNull();
        request.mockResolvedValue(new Response(null, { status: 404 }));
        rerender(gallery());
        await act(async () => {});
        expect(remove()).not.toBeNull();
        expect(screen.getAllByText("Screenshot unavailable")).toHaveLength(1);
    });

    it("leaves a copy that has loaded alone while another one loads again", async () => {
        vi.useFakeTimers();
        render(<Gallery recordingId="two-copies" />);
        const loaded = thumbnail("00:02");
        fireEvent.load(loaded);
        fireEvent.click(screen.getByRole("button", { name: "2 screenshots" }));
        const large = () =>
            screen.getByRole("img", { name: "Screenshot at 00:02" });
        const failed = large();
        fireEvent.error(failed);
        await act(async () => vi.advanceTimersByTimeAsync(1000));
        expect(large()).not.toBe(failed);
        expect(thumbnail("00:02")).toBe(loaded);
    });

    it("shows the owner an image whose original is missing as a placeholder to delete", async () => {
        vi.useFakeTimers();
        const request = vi.fn(
            async (_url: string, init?: RequestInit) =>
                new Response(null, {
                    status: init?.method === "DELETE" ? 204 : 404,
                }),
        );
        vi.stubGlobal("fetch", request);
        render(<Gallery recordingId="broken" owner />);
        await failEveryLoad(() => thumbnail("00:02"));
        expect(
            screen.queryByRole("button", { name: "Open screenshot at 00:02" }),
        ).toBeNull();
        expect(
            screen.getByRole("button", { name: "1 screenshot" }),
        ).toBeDefined();
        expect(screen.getByText("Screenshot unavailable")).toBeDefined();
        fireEvent.click(
            screen.getByRole("button", { name: "Delete screenshot at 00:02" }),
        );
        expect(screen.queryByText("Screenshot unavailable")).toBeNull();
        expect(document.activeElement).toBe(
            screen.getByRole("button", { name: "1 screenshot" }),
        );
        await act(async () => vi.advanceTimersByTimeAsync(5000));
        expect(
            request.mock.calls.filter(([, init]) => init?.method === "DELETE"),
        ).toEqual([
            [
                "/api/recordings/broken/screenshots/image-3?view=private",
                expect.objectContaining({ method: "DELETE" }),
            ],
        ]);
        expect(mocks.success).toHaveBeenCalledWith("Screenshot deleted");
    });

    it("keeps a broken image off the screen through new reads and mounts until it has loaded", async () => {
        vi.useFakeTimers();
        const revalidate = vi.fn();
        let status = 500;
        const request = vi.fn(async () => new Response(null, { status }));
        vi.stubGlobal("fetch", request);
        const gallery = () => (
            <Gallery
                recordingId="reread"
                images={[...shots]}
                onInvalidated={revalidate}
            />
        );
        const shown = () =>
            screen.queryByRole("button", { name: "Open screenshot at 00:02" });
        const { rerender, unmount } = render(gallery());
        await failEveryLoad(() => thumbnail("00:02"));
        expect(revalidate).toHaveBeenCalledExactlyOnceWith("background");
        expect(request).toHaveBeenCalledTimes(1);

        rerender(gallery());
        rerender(gallery());
        await act(async () => {});
        expect(request).toHaveBeenCalledTimes(2);
        expect(request).toHaveBeenLastCalledWith(
            "/api/recordings/reread/screenshots/image-3?view=received",
            expect.anything(),
        );
        expect(shown()).toBeNull();
        unmount();
        status = 200;
        render(gallery());
        await act(async () => {});
        expect(request).toHaveBeenCalledTimes(3);
        expect(checks).toHaveLength(1);
        expect(shown()).toBeNull();

        await act(async () => checks[0].onload?.());
        expect(shown()).not.toBeNull();
        expect(screen.queryByText("Screenshot unavailable")).toBeNull();
        await failEveryLoad(() => thumbnail("00:02"));
        expect(shown()).toBeNull();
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

    it("keeps an image with the topic it was taken in, beside corrections and sentences that play", () => {
        const playback = {
            play: vi.fn(),
            pause: vi.fn(),
            seek: vi.fn(),
            subscribe: () => () => {},
        };
        const image = (ordinal: number, offsetMs: number) => ({
            ...shots[0],
            id: `image-${ordinal}`,
            ordinal,
            offsetMs,
        });
        const open = vi.fn();
        const { container } = render(
            <PlaybackProvider playback={playback}>
                <TranscriptView
                    text=""
                    storedTurns={[
                        {
                            speaker: "speaker_0",
                            startMs: 0,
                            endMs: 200_000,
                            text: "Costs first. Then Oriown. Now people. And plans.",
                            sentenceStartsMs: [0, 60_000, 120_000, 160_000],
                        },
                    ]}
                    topics={[
                        { title: "Budget", fromMs: 0, toMs: 118_000 },
                        { title: "Hiring", fromMs: 118_000, toMs: 200_000 },
                    ]}
                    corrections={{
                        canUndo: false,
                        list: [
                            {
                                id: "name",
                                turnIndex: 0,
                                charStart: 18,
                                charEnd: 24,
                                heard: "Oriown",
                                kind: "correct",
                                replacement: "Orion",
                                meaning: "Orion",
                            },
                        ],
                    }}
                    screenshots={[
                        image(1, 30_000),
                        image(2, 100_000),
                        image(3, 119_000),
                        image(4, 130_000),
                        image(5, 190_000),
                    ]}
                    renderScreenshots={(items) =>
                        items.map(({ id, ordinal }) => (
                            <button key={id} type="button" onClick={open}>
                                {`[${ordinal}]`}
                            </button>
                        ))
                    }
                />
            </PlaybackProvider>,
        );
        const read = (container.textContent ?? "").replace(/\d\d:\d\d/g, "");
        expect(read).toBe(
            "1.BudgetCosts first. [1]Then Orion. [2]2.Hiring[3]Now people. [4]And plans.[5]",
        );
        fireEvent.click(screen.getByRole("button", { name: "[2]" }));
        expect(open).toHaveBeenCalledOnce();
        expect(playback.play).not.toHaveBeenCalled();
        fireEvent.click(screen.getByText("Now people."));
        expect(playback.play).toHaveBeenLastCalledWith(119_700);
        fireEvent.click(screen.getByText("And plans."));
        expect(playback.play).toHaveBeenLastCalledWith(159_700);
    });
});

describe("screenshot revalidation in recording parts", () => {
    it.each([
        ["private", { type: "screenshots", recordingId: row.id }],
        ["org", { type: "tree" }],
        // The dashboard reloads a received item as a whole when its share changes.
        ["received", null],
    ] as const)("keeps %s screenshots through a hint until access is denied and ignores a late response from an old grant", async (view, event) => {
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
        expect(count).toBe(1);
        act(() => {
            mocks.state?.("error");
            mocks.state?.("open");
            mocks.event?.({ type: "resync" });
            // The dashboard reloads a received item as a whole.
            if (view === "received") invalidateItemProcessing(row.id, "reload");
        });
        expect(count).toBe(2);
        const shown = result.current.screenshots;
        act(() => {
            if (event) return mocks.event?.(event);
            mocks.event?.({ type: "share" });
            invalidateItemProcessing(row.id, "reload");
        });
        expect(count).toBe(3);
        expect(result.current.screenshots).toBe(shown);
        await act(async () => {
            denied.resolve(new Response(null, { status: 404 }));
            prewithdrawal.resolve(content());
        });
        expect(result.current.screenshots).toEqual([]);
        expect(result.current.contentStatus).toBe("unavailable");
    });

    it("swaps the set once when a hint brings a change and keeps it when the read fails", async () => {
        const answers = [
            () => content(),
            () => content([shots[1]], "two"),
            () => new Response(null, { status: 503 }),
        ];
        vi.stubGlobal(
            "fetch",
            vi.fn(async (path: string) =>
                path.endsWith("peaks") ? peaks() : answers.shift()?.(),
            ),
        );
        const sets: number[] = [];
        const { result } = renderHook(() => {
            const parts = useRecordingParts(row, false, true, null, false);
            if (sets.at(-1) !== parts.screenshots.length)
                sets.push(parts.screenshots.length);
            return parts;
        });
        await waitFor(() => expect(result.current.screenshots).toHaveLength(2));
        const hint = { type: "screenshots", recordingId: row.id } as const;
        act(() => mocks.event?.(hint));
        await waitFor(() => expect(result.current.screenshots).toHaveLength(1));
        act(() => mocks.event?.(hint));
        await waitFor(() => expect(answers).toHaveLength(0));
        await act(async () => {});
        expect(sets).toEqual([0, 2, 1]);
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

    it("keeps polling on schedule through repeated failures and stops after the stream opens", async () => {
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
                { ...row, view: "org" as RecordingView },
                true,
                true,
                null,
                false,
            ),
        );
        await act(async () => vi.advanceTimersByTimeAsync(1));
        expect(result.current.screenshots).toHaveLength(2);
        act(() => mocks.state?.("error"));
        for (let attempt = 0; attempt < 6; attempt++) {
            await act(async () => vi.advanceTimersByTimeAsync(5000));
            act(() => mocks.state?.("error"));
        }
        expect(reads).toBe(2);
        await act(async () => {
            mocks.state?.("open");
            mocks.event?.({ type: "resync" });
        });
        expect(result.current.screenshotVersion).toBe("cut");
        await act(async () => vi.advanceTimersByTimeAsync(30_000));
        expect(reads).toBe(3);
    });

    it("skips an already-open stream's initial status and supersedes a pending read when events were lost", async () => {
        mocks.initialState = "open";
        const stale = Promise.withResolvers<Response>();
        const fresh = Promise.withResolvers<Response>();
        const reads: AbortSignal[] = [];
        vi.stubGlobal(
            "fetch",
            vi.fn((path: string, { signal }: { signal: AbortSignal }) => {
                if (path.endsWith("peaks")) return Promise.resolve(peaks());
                reads.push(signal);
                if (reads.length === 1) return Promise.resolve(content());
                return reads.length === 2 ? stale.promise : fresh.promise;
            }),
        );
        const { result } = renderHook(() =>
            useRecordingParts(row, false, true, null, false),
        );
        await waitFor(() => expect(result.current.screenshots).toHaveLength(2));
        expect(reads).toHaveLength(1);
        act(() => window.dispatchEvent(new Event("focus")));
        expect(reads).toHaveLength(2);
        act(() => {
            mocks.state?.("error");
            mocks.state?.("open");
            mocks.event?.({ type: "resync" });
        });
        expect(reads).toHaveLength(3);
        expect(reads[1].aborted).toBe(true);
        await act(async () => {
            fresh.resolve(new Response(null, { status: 404 }));
            stale.resolve(content());
        });
        expect(result.current.screenshots).toEqual([]);
        expect(result.current.contentStatus).toBe("unavailable");
    });
});

describe("the screenshots of an open recording", () => {
    const turns = [
        { speaker: "speaker_0", startMs: 0, endMs: 3000, text: "Opening." },
        { speaker: "speaker_1", startMs: 3000, endMs: 5000, text: "Closing." },
    ];
    const at = "2026-12-01T09:00:00.000Z";
    const processing = (transcribing: boolean, legacy = false) =>
        processingFixture({
            itemId: row.id,
            kind: "audio",
            legacy,
            manualOnly: false,
            phases: {
                categorize: { state: "done", generation: 1, at },
                transcribe: {
                    state: transcribing ? "running" : "done",
                    generation: 1,
                    at,
                },
                ...(!transcribing && {
                    learn: { state: "done", generation: 1, at },
                    summary: { state: "pending", generation: 1, at },
                }),
            },
            profile: null,
            placements: [],
            intents: [],
            outputs: { transcript: true, learn: !transcribing, summary: false },
            processAgain: false,
            processAgainReason: null,
            learnFindingsWaiting: 0,
            latestLearnRun: null,
            taskReviewWaiting: 0,
            jobs: {
                transcription: transcribing ? "running" : null,
                summary: null,
            },
            failures: [],
        });
    let contentReads: number;

    beforeEach(() => {
        contentReads = 0;
        vi.stubGlobal(
            "fetch",
            vi.fn(async (path: string) => {
                if (path.includes("/peaks")) return peaks();
                if (!path.includes("?content=1"))
                    return Response.json({ speakers: [], corrections: [] });
                contentReads++;
                return Response.json({
                    screenshots: shots,
                    screenshotsVersion: "one",
                    canDeleteScreenshots: true,
                    variants: [
                        {
                            source: "plaud",
                            text: "Opening.\nClosing.",
                            turns,
                        },
                    ],
                    cutAt: null,
                    transcriptReapedAt: null,
                });
            }),
        );
    });

    afterEach(() => act(() => mocks.undo?.()));

    const card = (transcribing = false, legacy = false) => (
        <ItemDetailProvider
            itemId={row.id}
            kind="audio"
            isOwn
            enabled={false}
            recording={row}
        >
            <TranscriptionPanel
                recording={row}
                isTranscribing={false}
                onTranscribe={vi.fn()}
                processing={processing(transcribing, legacy)}
            />
        </ItemDetailProvider>
    );

    it.each([
        ["missing", []],
        [
            "untimed",
            [
                {
                    source: "plaud",
                    text: "Opening.\nClosing.",
                    turns: turns.map((turn) => ({
                        ...turn,
                        startMs: 0,
                        endMs: 0,
                    })),
                },
            ],
        ],
    ])("shows the images in one strip above a transcript that is %s", async (_, variants) => {
        const answer = vi.mocked(fetch).getMockImplementation();
        vi.mocked(fetch).mockImplementation(async (path, init) => {
            if (String(path).includes("?content=1"))
                return Response.json({
                    screenshots: shots,
                    screenshotsVersion: "one",
                    canDeleteScreenshots: false,
                    variants,
                    cutAt: null,
                    transcriptReapedAt: null,
                });
            return answer?.(path, init) as Promise<Response>;
        });
        render(card());
        await screen.findByRole("button", { name: "2 screenshots" });
        // Text folds the card into its header; the images are inside.
        const unfold = screen.queryByRole("button", {
            name: "Expand transcript",
        });
        expect(unfold !== null).toBe(variants.length > 0);
        if (unfold) fireEvent.click(unfold);
        const images = screen.getAllByRole("button", {
            name: /^Open screenshot at/,
        });
        expect(images.map(({ textContent }) => textContent)).toEqual([
            "00:02",
            "00:03",
        ]);
        expect(images[0].parentElement).toBe(images[1].parentElement);
        const text = screen.queryByText(/Opening\./);
        expect(text !== null).toBe(variants.length > 0);
        if (text)
            expect(
                images[1].compareDocumentPosition(text) &
                    Node.DOCUMENT_POSITION_FOLLOWING,
            ).toBeTruthy();
        fireEvent.click(images[1]);
        expect(screen.getByText("2 of 2 · 00:03")).toBeDefined();
    });

    it("brings a screenshot back on Undo without clearing the others or reading again", async () => {
        render(card());
        const other = await screen.findByRole("button", {
            name: "Open screenshot at 00:03",
            hidden: true,
        });
        expect(contentReads).toBe(1);
        fireEvent.click(screen.getByRole("button", { name: "2 screenshots" }));
        fireEvent.click(
            screen.getByRole("button", { name: "Delete screenshot" }),
        );
        expect(
            screen.queryByRole("button", {
                name: "Open screenshot at 00:02",
                hidden: true,
            }),
        ).toBeNull();
        act(() => mocks.undo?.());
        expect(
            screen.getByRole("button", {
                name: "Open screenshot at 00:02",
                hidden: true,
            }),
        ).toBeDefined();
        expect(other.isConnected).toBe(true);
        await act(async () => {});
        expect(contentReads).toBe(1);
    });

    it("does not bring a deleted screenshot back while the recording is read again", async () => {
        const answer = vi.mocked(fetch).getMockImplementation();
        vi.mocked(fetch).mockImplementation(async (path, init) => {
            if (init?.method === "DELETE")
                return new Response(null, { status: 204 });
            if (!String(path).includes("?content=1"))
                return answer?.(path, init) as Promise<Response>;
            if (contentReads++) return new Promise<Response>(() => {});
            return content([{ ...shots[0], id: "image-gone" }, shots[1]]);
        });
        render(card());
        const other = await screen.findByRole("button", {
            name: "Open screenshot at 00:03",
            hidden: true,
        });
        vi.useFakeTimers();
        fireEvent.click(screen.getByRole("button", { name: "2 screenshots" }));
        fireEvent.click(
            screen.getByRole("button", { name: "Delete screenshot" }),
        );
        await act(async () => vi.advanceTimersByTimeAsync(5000));
        expect(mocks.success).toHaveBeenCalledOnce();
        const deleted = () =>
            screen.queryByRole("button", {
                name: "Open screenshot at 00:02",
                hidden: true,
            });
        expect(deleted()).toBeNull();
        expect(contentReads).toBe(1);
        // The server announces the new set to this tab too, so one read is enough.
        await act(async () =>
            mocks.event?.({ type: "screenshots", recordingId: row.id }),
        );
        expect(contentReads).toBe(2);
        expect(deleted()).toBeNull();
        expect(other.isConnected).toBe(true);
    });

    it("reads the recording once more for an image that does not load, then waits for the next read", async () => {
        render(card());
        await screen.findByRole("button", {
            name: "Open screenshot at 00:02",
            hidden: true,
        });
        expect(contentReads).toBe(1);
        const answer = vi.mocked(fetch).getMockImplementation();
        let status = 404;
        let imageChecks = 0;
        vi.mocked(fetch).mockImplementation(async (path, init) => {
            if (!String(path).includes("/screenshots/"))
                return answer?.(path, init) as Promise<Response>;
            imageChecks++;
            return new Response(null, { status });
        });
        vi.useFakeTimers();
        const placeholder = () =>
            screen.queryByRole("button", {
                name: "Delete screenshot at 00:02",
                hidden: true,
            });
        await failEveryLoad(() => thumbnail("00:02"));
        expect(contentReads).toBe(2);
        await act(async () => vi.advanceTimersByTimeAsync(60_000));
        expect(contentReads).toBe(2);
        expect(imageChecks).toBe(2);
        expect(placeholder()).not.toBeNull();
        expect(thumbnail("00:03")).toBeDefined();

        status = 200;
        await act(async () =>
            mocks.event?.({ type: "screenshots", recordingId: row.id }),
        );
        expect(contentReads).toBe(3);
        expect(placeholder()).not.toBeNull();
        await act(async () => checks[0].onload?.());
        expect(placeholder()).toBeNull();
        expect(thumbnail("00:02")).toBeDefined();
    });

    it("keeps the count out of the title's way in the line and in the card", async () => {
        render(card());
        const line = await screen.findByRole("button", {
            name: "2 screenshots",
        });
        expect(line.closest("[data-workflow-widget-line]")).not.toBeNull();
        const [label, short] = line.querySelectorAll("span");
        expect(label.textContent).toBe("2 screenshots");
        expect(label.className).toBe(
            "hidden @min-[560px]/transcription:inline",
        );
        expect(short.textContent).toBe("2");
        expect(short.className).toBe("@min-[560px]/transcription:hidden");
        fireEvent.click(
            screen.getByRole("button", { name: "View transcript" }),
        );
        const count = screen.getByRole("button", { name: "2 screenshots" });
        expect(count.textContent).toBe("2 screenshots");
        const controls = screen.getByRole("button", {
            name: "Re-transcribe",
        }).parentElement;
        expect(controls?.contains(count)).toBe(false);
        expect(controls?.parentElement).toBe(count.parentElement);
        expect(count.parentElement?.classList.contains("flex-col")).toBe(true);
    });

    it("focuses the visible count after deleting the opened thumbnail of an expanded transcript", async () => {
        render(card());
        fireEvent.click(
            await screen.findByRole("button", { name: "View transcript" }),
        );
        fireEvent.click(
            await screen.findByRole("button", {
                name: "Open screenshot at 00:02",
            }),
        );
        fireEvent.click(
            screen.getByRole("button", { name: "Delete screenshot" }),
        );
        await waitFor(() =>
            expect(document.activeElement).toBe(
                screen.getByRole("button", { name: "1 screenshot" }),
            ),
        );
    });

    it("keeps the transcript and the opened thumbnail when the step finishes behind the screenshot", async () => {
        const { rerender } = render(card(true));
        const thumbnail = await screen.findByRole("button", {
            name: "Open screenshot at 00:02",
        });
        fireEvent.click(thumbnail);
        rerender(card());
        expect(thumbnail.closest("[hidden]")).toBeNull();
        fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" });
        await waitFor(() => expect(document.activeElement).toBe(thumbnail));
    });

    it("focuses the card's count when the workflow ends behind a screenshot opened from the line", async () => {
        const { rerender } = render(card());
        const count = await screen.findByRole("button", {
            name: "2 screenshots",
        });
        fireEvent.click(count);
        rerender(card(false, true));
        expect(count.isConnected && count.closest("[hidden]") === null).toBe(
            false,
        );
        fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" });
        await waitFor(() =>
            expect(document.activeElement).toBe(
                screen.getByRole("button", { name: "2 screenshots" }),
            ),
        );
    });
});
