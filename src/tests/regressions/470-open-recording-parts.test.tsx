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
import { afterEach, expect, it, vi } from "vitest";
import { TranscribeInBrowserButton } from "@/components/dashboard/transcribe-in-browser-button";
import {
    ItemDetailProvider,
    useItemDetail,
} from "@/components/items/item-detail-store";
import {
    type RecordingContent,
    RecordingPartLoader,
} from "@/components/items/recording-part-loader";
import {
    RecordingCutButton,
    RecordingCutProvider,
} from "@/components/recordings/recording-cut";
import { useWaveform } from "@/hooks/use-waveform";
import type * as waveform from "@/lib/audio/waveform";
import { invalidateItemProcessing } from "@/lib/pipeline/item-processing-events";
import type { ItemProcessingPresentation } from "@/lib/pipeline/presentation";
import { renderItemDetail } from "@/tests/pipeline/item-detail-test-harness";
import { processingFixture } from "@/tests/pipeline/processing-fixture";
import type { Recording } from "@/types/recording";

vi.mock("@/lib/audio/waveform", async (original) => ({
    ...(await original<typeof waveform>()),
    decodePeaks: async () => ({ peaks: [0.2, 0.8] }),
}));

vi.mock("@/lib/transcription/browser-transcriber", () => ({
    transcribeInBrowser: async () => ({
        text: "The saved recording",
        detectedLanguage: "en",
    }),
}));

const row: Recording = {
    id: "recording-470",
    filename: "Planning notes",
    startTime: new Date(0).toISOString(),
    duration: 3000,
    filesize: 10,
    deviceSn: "local",
};
const other = { ...row, id: "another-audio-470" };
const cutAt = "2026-11-29T15:00:00.000Z";

function content(
    revision = 1,
    markers: Partial<RecordingContent> = {},
): RecordingContent {
    return {
        cutAt: null,
        transcriptReapedAt: null,
        correctionVersions: { riffado: `correction-${revision}` },
        variants: [
            {
                source: "riffado",
                text: `Transcript ${revision}`,
                version: { transcriptionId: "variant", revision },
                contentVersion: `transcript-${revision}`,
                turns: null,
                topics: null,
            },
        ],
        ...markers,
    };
}

function projection(revision = 1) {
    return processingFixture({
        itemId: row.id,
        kind: "audio",
        legacy: true,
        manualOnly: false,
        phases: {},
        profile: null,
        placements: [],
        intents: [],
        outputs: { transcript: true, summary: false, learn: false },
        processAgain: false,
        processAgainReason: null,
        learnFindingsWaiting: 0,
        taskReviewWaiting: 0,
        jobs: { transcription: null, summary: null },
        failures: [],
        versions: {
            item: `item-${revision}`,
            title: "title",
            tasks: "tasks",
            folders: "folders",
            transcripts: { riffado: `transcript-${revision}` },
            corrections: { riffado: `correction-${revision}` },
            summaries: {},
            learn: {},
            speakers: {},
        },
    });
}

const options = {
    itemId: row.id,
    recording: row,
    kind: "audio" as const,
    initialData: null,
};

afterEach(() => {
    cleanup();
    vi.useRealTimers();
    vi.unstubAllGlobals();
});

it("waits for dwell and aborts an older hover on the same surface", async () => {
    vi.useFakeTimers();
    const fetchMock = vi.fn(
        (_url: string, _options?: RequestInit) =>
            new Promise<Response>(() => {}),
    );
    vi.stubGlobal("fetch", fetchMock);
    const loader = new RecordingPartLoader("viewer");
    loader.enter("list", row, false);
    await vi.advanceTimersByTimeAsync(149);
    loader.leave("list");
    await vi.advanceTimersByTimeAsync(1);
    expect(fetchMock).not.toHaveBeenCalled();
    loader.enter("list", row, false);
    await vi.advanceTimersByTimeAsync(150);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    const firstSignals = fetchMock.mock.calls.map(
        ([, options]) => options?.signal,
    );
    loader.enter("palette", other, false);
    await vi.advanceTimersByTimeAsync(150);
    expect(firstSignals.every((signal) => !signal?.aborted)).toBe(true);
    loader.enter("list", other, false);
    expect(firstSignals.every((signal) => signal?.aborted)).toBe(true);
    await vi.advanceTimersByTimeAsync(150);
    expect(fetchMock).toHaveBeenCalledTimes(4);
    loader.invalidate();
});

it.each([
    true,
    false,
])("adopts warmed reads when they agree with the first projection (pending %s)", async (pending) => {
    vi.useFakeTimers();
    const processing = Promise.withResolvers<Response>();
    const transcript = Promise.withResolvers<Response>();
    const peaks = Promise.withResolvers<Response>();
    const fetchMock = vi.fn((url: string) => {
        if (url.includes("processing=1")) return processing.promise;
        return url.endsWith("/peaks") ? peaks.promise : transcript.promise;
    });
    vi.stubGlobal("fetch", fetchMock);
    const loader = new RecordingPartLoader("viewer");
    const resolveParts = () => {
        transcript.resolve(Response.json(content()));
        peaks.resolve(
            Response.json({ peaks: [0.25], cutAt: null, audioReapedAt: null }),
        );
    };
    loader.enter("list", row, false);
    await vi.advanceTimersByTimeAsync(150);
    if (!pending) {
        resolveParts();
        await vi.advanceTimersByTimeAsync(1);
    }
    const { result } = renderItemDetail({
        ...options,
        initialData: undefined,
        partLoader: loader,
    });
    loader.enter("list", other, false);
    await act(async () => {
        processing.resolve(Response.json({ processing: projection() }));
        if (pending) resolveParts();
    });
    expect(result.current.recordingParts.variants[0]?.text).toBe(
        "Transcript 1",
    );
    expect(result.current.recordingParts.peaks).toEqual([0.25]);
    expect(fetchMock).toHaveBeenCalledTimes(3);
    loader.invalidate();
});

it("revalidates a warm correction version that disagrees and avoids reads on unrelated refreshes", async () => {
    let reads = 0;
    const fetchMock = vi.fn(async (url: string) => {
        if (url.includes("processing=1"))
            return Response.json({ processing: projection() });
        if (url.endsWith("/peaks"))
            return Response.json({
                peaks: [0.1],
                cutAt: null,
                audioReapedAt: null,
            });
        return Response.json(
            ++reads === 1
                ? content(1, {
                      correctionVersions: { riffado: "stale-overlay" },
                  })
                : content(),
        );
    });
    vi.stubGlobal("fetch", fetchMock);
    const loader = new RecordingPartLoader("viewer");
    vi.useFakeTimers();
    loader.enter("list", row, false);
    await vi.advanceTimersByTimeAsync(150);
    const open = { ...options, initialData: projection(), partLoader: loader };
    const { result, rerender } = renderItemDetail(open);
    await act(async () => {});
    expect(result.current.recordingParts.variantsReady).toBe(true);
    expect(reads).toBe(2);
    await act(async () => {
        rerender({
            ...open,
            recording: { ...row, filename: "New title", hasSummary: true },
        });
        invalidateItemProcessing(other.id, "reload");
    });
    expect(reads).toBe(2);
    await act(async () => invalidateItemProcessing(row.id, "reload"));
    expect(reads).toBe(3);
    expect(
        fetchMock.mock.calls
            .filter(([url]) => url.includes("content=1"))
            .every(([url]) => url.includes(row.id)),
    ).toBe(true);
});

it("retries a 503 when the first processing projection arrives", async () => {
    const firstProjection = Promise.withResolvers<Response>();
    let contentReads = 0;
    vi.stubGlobal(
        "fetch",
        vi.fn(async (url: string) => {
            if (url.includes("processing=1")) return firstProjection.promise;
            if (url.endsWith("/peaks")) return peakReply();
            return ++contentReads === 1
                ? new Response(null, { status: 503 })
                : Response.json(content(2));
        }),
    );
    const { result } = renderItemDetail({ ...options, initialData: undefined });
    await act(async () => {});
    expect(result.current.recordingParts.contentStatus).toBe("error");
    expect(contentReads).toBe(1);

    await act(async () =>
        firstProjection.resolve(Response.json({ processing: projection(2) })),
    );
    expect(result.current.recordingParts.contentStatus).toBe("ready");
    expect(result.current.recordingParts.variants[0]?.text).toBe(
        "Transcript 2",
    );
    expect(contentReads).toBe(2);
});

it("stays ready through a repeated read and waits again after one that failed", async () => {
    const answers: (Response | Promise<Response>)[] = [
        Response.json(content()),
    ];
    vi.stubGlobal(
        "fetch",
        vi.fn(async (url: string) => {
            if (url.includes("processing=1"))
                return Response.json({ processing: projection() });
            if (url.endsWith("/peaks")) return peakReply();
            return answers.shift();
        }),
    );
    const { result } = renderItemDetail({
        ...options,
        initialData: projection(),
    });
    await act(async () => {});
    const status = () => result.current.recordingParts.contentStatus;
    const readAgain = () => {
        const answer = Promise.withResolvers<Response>();
        answers.push(answer.promise);
        act(() => invalidateItemProcessing(row.id, "screenshots"));
        return (response: Response) =>
            act(async () => answer.resolve(response));
    };
    expect(status()).toBe("ready");
    const fail = readAgain();
    expect(status()).toBe("ready");
    await fail(new Response(null, { status: 503 }));
    expect(status()).toBe("error");
    const succeed = readAgain();
    expect(status()).toBe("loading");
    await succeed(Response.json(content()));
    expect(status()).toBe("ready");
});

it("retries a 503 when the first projection arrives in the same update after switching items", async () => {
    const nextProjection = Promise.withResolvers<Response>();
    const nextContent = Promise.withResolvers<Response>();
    let nextContentReads = 0;
    vi.stubGlobal(
        "fetch",
        vi.fn(async (url: string) => {
            if (url.endsWith("/peaks")) return peakReply();
            if (url.includes(other.id)) {
                if (url.includes("processing=1")) return nextProjection.promise;
                return ++nextContentReads === 1
                    ? nextContent.promise
                    : Response.json(content(2));
            }
            return Response.json(content());
        }),
    );
    const { result, rerender } = renderItemDetail({
        ...options,
        initialData: projection(),
    });
    await act(async () => {});
    expect(result.current.recordingParts.contentStatus).toBe("ready");

    rerender({
        ...options,
        itemId: other.id,
        recording: other,
        initialData: undefined,
    });
    expect(result.current.recordingParts.contentStatus).toBe("loading");
    expect(nextContentReads).toBe(1);
    await act(async () => {
        nextContent.resolve(new Response(null, { status: 503 }));
        nextProjection.resolve(
            Response.json({
                processing: { ...projection(2), itemId: other.id },
            }),
        );
    });
    expect(nextContentReads).toBe(2);
    expect(result.current.recordingParts.contentStatus).toBe("ready");
    expect(result.current.recordingParts.variants[0]?.text).toBe(
        "Transcript 2",
    );
});

it("discards late reads after switching items and clears received content on access loss", async () => {
    const late = Promise.withResolvers<Response>();
    const received: Recording = { ...other, view: "received", isOwn: false };
    let response: () => Response = () => Response.json(content(2));
    const fetchMock = vi.fn(async (url: string, _init?: RequestInit) => {
        if (url.endsWith("/peaks"))
            return Response.json({
                peaks: [0.1],
                cutAt: null,
                audioReapedAt: null,
            });
        return url.includes(row.id) ? late.promise : response();
    });
    vi.stubGlobal("fetch", fetchMock);
    const open = { ...options, enabled: false };
    const { result, rerender } = renderItemDetail(open);
    const signal = fetchMock.mock.calls.find(([url]) =>
        url.includes("content=1"),
    )?.[1]?.signal;
    await act(async () =>
        rerender({
            ...open,
            itemId: received.id,
            recording: received,
            view: "received",
        }),
    );
    expect(signal?.aborted).toBe(true);
    await act(async () => late.resolve(Response.json(content())));
    expect(result.current.recordingParts.variants[0]?.text).toBe(
        "Transcript 2",
    );
    response = () => new Response(null, { status: 503 });
    await act(async () => window.dispatchEvent(new Event("focus")));
    expect(result.current.recordingParts.variants[0]?.text).toBe(
        "Transcript 2",
    );
    response = () => new Response(null, { status: 404 });
    await act(async () => invalidateItemProcessing(received.id));
    expect(result.current.recordingParts.variants).toEqual([]);
    expect(result.current.recordingParts.peaks).toBeUndefined();
    expect(result.current.recordingParts.contentStatus).toBe("unavailable");
});

it("clears cut and reaped artifacts while marker-triggered reads are pending", async () => {
    const nextContent = Promise.withResolvers<Response>();
    const nextPeaks = Promise.withResolvers<Response>();
    let changed = false;
    vi.stubGlobal(
        "fetch",
        vi.fn(async (url: string) =>
            url.endsWith("/peaks")
                ? changed
                    ? nextPeaks.promise
                    : Response.json({
                          peaks: [0.1],
                          cutAt: null,
                          audioReapedAt: null,
                      })
                : changed
                  ? nextContent.promise
                  : Response.json(content()),
        ),
    );
    const received: Recording = { ...row, view: "received", isOwn: false };
    const open = {
        ...options,
        recording: received,
        enabled: false,
        view: "received" as const,
    };
    const { result, rerender } = renderItemDetail(open);
    await act(async () => {});
    expect(result.current.recordingParts.variantsReady).toBe(true);
    expect(result.current.recordingParts.peaks).toEqual([0.1]);
    changed = true;
    rerender({
        ...open,
        recording: {
            ...received,
            cutAt,
            audioReapedAt: cutAt,
            transcriptReapedAt: cutAt,
        },
    });
    expect(result.current.recordingParts.variants).toEqual([]);
    expect(result.current.recordingParts.peaks).toBeUndefined();
    expect(result.current.recordingParts.variantsReady).toBe(false);
    await act(async () => {
        nextContent.resolve(
            Response.json(
                content(2, { variants: [], cutAt, transcriptReapedAt: cutAt }),
            ),
        );
        nextPeaks.resolve(
            Response.json({ peaks: null, cutAt, audioReapedAt: cutAt }),
        );
    });
    expect(result.current.recordingParts.variants).toEqual([]);
    expect(result.current.recordingParts.peaks).toBeUndefined();
    expect(result.current.recordingParts.audioReaped).toBe(true);
});

it.each([
    false,
    true,
])("shows a browser save without reloading the page (switched %s)", async (switchItem) => {
    let saved = false;
    const posting = Promise.withResolvers<void>();
    const refreshMetadata = vi.fn();
    const fetchMock = vi.fn(async (url: string) => {
        if (url.endsWith("/audio")) return new Response("audio");
        if (url.endsWith("/transcription/from-browser")) {
            await posting.promise;
            saved = true;
            return Response.json({});
        }
        if (url.endsWith("/peaks"))
            return Response.json({
                peaks: null,
                cutAt: null,
                audioReapedAt: null,
            });
        return Response.json(
            content(1, {
                variants:
                    url.includes(row.id) && saved ? content().variants : [],
            }),
        );
    });
    vi.stubGlobal("fetch", fetchMock);
    function Pane({ recording }: { recording: Recording }) {
        const detail = useItemDetail();
        return (
            <>
                <div>{detail?.recordingParts.variants[0]?.text}</div>
                <TranscribeInBrowserButton
                    key={recording.id}
                    recordingId={recording.id}
                    onComplete={refreshMetadata}
                />
            </>
        );
    }
    const detail = (recording: Recording) => (
        <ItemDetailProvider
            {...options}
            itemId={recording.id}
            recording={recording}
            enabled={false}
        >
            <Pane recording={recording} />
        </ItemDetailProvider>
    );
    const screenView = render(detail(row));
    fireEvent.click(
        screen.getByRole("button", { name: "Transcribe in browser" }),
    );
    await waitFor(() =>
        expect(
            fetchMock.mock.calls.some(([url]) =>
                url.endsWith("/transcription/from-browser"),
            ),
        ).toBe(true),
    );
    if (switchItem) screenView.rerender(detail(other));
    const reads = () =>
        fetchMock.mock.calls.filter(([url]) => url.includes("content=1"))
            .length;
    const before = reads();
    await act(async () => posting.resolve());
    expect(refreshMetadata).toHaveBeenCalledTimes(1);
    if (switchItem) {
        expect(reads()).toBe(before);
        expect(screen.queryByText("Transcript 1")).toBeNull();
        screenView.rerender(detail(row));
    }
    expect(await screen.findByText("Transcript 1")).toBeTruthy();
    expect(reads()).toBe(before + 1);
});

it("drops received content across viewer, share and row identities before any new read settles", async () => {
    let settling = false;
    const fetchMock = vi.fn(async (url: string) => {
        if (url.endsWith("/peaks")) return peakReply();
        if (settling) return new Promise<Response>(() => {});
        return Response.json(content());
    });
    vi.stubGlobal("fetch", fetchMock);
    const shared = {
        ...row,
        view: "received" as const,
        receivedShare: { id: "grant", version: 1, filingFolderId: null },
    };
    const first = new RecordingPartLoader("first-viewer");
    const second = new RecordingPartLoader("second-viewer");
    const open = {
        ...options,
        enabled: false,
        view: shared.view,
        recording: shared,
        partLoader: first,
    };
    const { result, rerender } = renderItemDetail(open);
    await act(async () => {});
    expect(result.current.recordingParts.variants[0]?.text).toBe(
        "Transcript 1",
    );

    const changedShare = {
        ...shared,
        receivedShare: { ...shared.receivedShare, version: 2 },
    };
    for (const next of [
        { ...open, partLoader: second },
        { ...open, recording: changedShare },
        {
            ...open,
            recording: {
                ...shared,
                receivedShare: { ...shared.receivedShare, id: "new-grant" },
            },
        },
        {
            ...open,
            recording: { ...row, view: "org" as const },
            view: "org" as const,
        },
        {
            ...open,
            recording: other,
            itemId: other.id,
            view: "private" as const,
        },
    ]) {
        settling = true;
        rerender(next);
        expect(result.current.recordingParts.variants).toEqual([]);
        settling = false;
        await act(async () => window.dispatchEvent(new Event("focus")));
        await act(async () => invalidateItemProcessing(next.itemId, "reload"));
        expect(result.current.recordingParts.variants[0]?.text).toBe(
            "Transcript 1",
        );
    }
});

it("rekeys content when only the requested row view changes", async () => {
    const orgContent = Promise.withResolvers<Response>();
    const shared = { correctionScope: "org" } as const;
    const fetchMock = vi.fn(async (url: string) => {
        if (url.endsWith("/peaks")) return peakReply();
        if (url.includes("view=org")) return orgContent.promise;
        return Response.json(content(1, shared));
    });
    vi.stubGlobal("fetch", fetchMock);
    const open = { ...options, enabled: false, initialShared: true };
    const pane = renderItemDetail(open);
    await act(async () => {});
    expect(pane.result.current.recordingParts.variants[0]?.text).toBe(
        "Transcript 1",
    );

    pane.rerender({ ...open, view: "org", recording: { ...row, view: "org" } });
    expect(
        fetchMock.mock.calls
            .map(([url]) => url)
            .filter((url) => url.includes("content=1")),
    ).toEqual([
        `/api/recordings/${row.id}?content=1`,
        `/api/recordings/${row.id}?content=1&view=org`,
    ]);
    expect(pane.result.current.recordingParts.variants).toEqual([]);
    await act(async () =>
        orgContent.resolve(Response.json(content(2, shared))),
    );
    expect(pane.result.current.recordingParts.variants[0]?.text).toBe(
        "Transcript 2",
    );
});

function peakReply(peaks: number[] | null = [0.1], audioMd5?: string) {
    return Response.json({ peaks, audioMd5, cutAt: null, audioReapedAt: null });
}

it("lets the decoded peaks save finish after cached peaks arrive", async () => {
    const saving = Promise.withResolvers<Response>();
    const audioMd5 = "a".repeat(32);
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) =>
        init?.method === "POST"
            ? saving.promise
            : new Response("audio", { headers: { "X-Audio-Md5": audioMd5 } }),
    );
    vi.stubGlobal("fetch", fetchMock);
    const { result, rerender } = renderHook<
        ReturnType<typeof useWaveform>,
        number[] | null
    >(
        (cachedPeaks) =>
            useWaveform({
                recordingId: row.id,
                audioMd5,
                durationMs: row.duration,
                cachedPeaks,
            }),
        { initialProps: null },
    );
    await waitFor(() => expect(result.current.peaks).toEqual([0.2, 0.8]));
    expect(fetchMock).toHaveBeenCalledWith(
        `/api/recordings/${row.id}/peaks`,
        expect.objectContaining({
            method: "POST",
            body: JSON.stringify({
                peaks: [0.2, 0.8],
                audioCutAt: null,
                audioMd5,
            }),
        }),
    );
    const post = fetchMock.mock.calls.find(
        ([, init]) => init?.method === "POST",
    );

    rerender([0.9]);
    expect(post?.[1]?.signal?.aborted ?? false).toBe(false);
    await act(async () => saving.resolve(new Response(null, { status: 409 })));
    expect(result.current).toMatchObject({ peaks: [0.9], status: "ready" });
});

it("keeps locally generated peaks from the shared Organization row to the unshared private row", async () => {
    vi.useFakeTimers();
    const initialPeaks = Promise.withResolvers<Response>();
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
        if (url.endsWith("/audio")) return new Response("audio");
        if (url.endsWith("/peaks") && !init?.method)
            return initialPeaks.promise;
        return Response.json(content());
    });
    vi.stubGlobal("fetch", fetchMock);
    const loader = new RecordingPartLoader("owner");
    const orgRow = { ...row, view: "org" as const };
    function Waveform() {
        const parts = useItemDetail()?.recordingParts;
        const generated = useWaveform({
            recordingId: row.id,
            durationMs: row.duration,
            identity: parts?.peaksIdentity,
            cachedPeaks: parts?.peaks,
        });
        return <output>{generated.peaks?.join(",")}</output>;
    }
    const pane = (recording: Recording, shared: boolean) => (
        <ItemDetailProvider
            {...options}
            enabled={false}
            initialShared={shared}
            recording={recording}
            view={recording.view}
            partLoader={loader}
        >
            <Waveform />
        </ItemDetailProvider>
    );
    const view = render(pane(orgRow, true));
    loader.enter("list", orgRow, true);
    await act(async () => vi.advanceTimersByTimeAsync(150));
    expect(
        fetchMock.mock.calls.filter(([url]) => url.endsWith("/peaks")),
    ).toHaveLength(1);
    await act(async () => initialPeaks.resolve(peakReply(null)));
    expect(screen.getByText("0.2,0.8")).toBeTruthy();
    view.rerender(pane(row, false));
    expect(screen.getByText("0.2,0.8")).toBeTruthy();
    await act(async () => invalidateItemProcessing(row.id, "reload"));
    expect(screen.getByText("0.2,0.8")).toBeTruthy();
    expect(
        fetchMock.mock.calls.filter(
            ([url, init]) => url.endsWith("/peaks") && !init?.method,
        ),
    ).toHaveLength(1);
    expect(
        fetchMock.mock.calls.filter(([url]) => url.endsWith("/audio")),
    ).toHaveLength(1);
});

it("drops warmed and open peaks when a metadata refresh reports replacement audio with the same cut marker", async () => {
    vi.useFakeTimers();
    const before = { ...row, audioMd5: "a".repeat(32) };
    const after = { ...before, audioMd5: "b".repeat(32) };
    const nextPeaks = Promise.withResolvers<Response>();
    let changed = false;
    let held = true;
    const fetchMock = vi.fn(async (url: string) =>
        url.endsWith("/peaks")
            ? changed
                ? held
                    ? nextPeaks.promise
                    : peakReply([0.9], after.audioMd5)
                : peakReply([0.1], before.audioMd5)
            : Response.json(content()),
    );
    vi.stubGlobal("fetch", fetchMock);
    const loader = new RecordingPartLoader("viewer");
    loader.enter("palette", before, false);
    await vi.advanceTimersByTimeAsync(150);
    const open = {
        ...options,
        enabled: false,
        recording: before,
        partLoader: loader,
    };
    const { result, rerender } = renderItemDetail(open);
    await act(async () => {});
    expect(result.current.recordingParts.peaks).toEqual([0.1]);

    changed = true;
    rerender({ ...open, recording: after });
    expect(result.current.recordingParts.peaks).toBeUndefined();
    await act(async () => nextPeaks.resolve(peakReply([0.9], after.audioMd5)));
    expect(result.current.recordingParts.peaks).toEqual([0.9]);
    expect(
        fetchMock.mock.calls.filter(([url]) => url.includes("content=1")),
    ).toHaveLength(1);
    expect(
        fetchMock.mock.calls.filter(([url]) => url.endsWith("/peaks")),
    ).toHaveLength(2);

    const warmOnly = new RecordingPartLoader("other-viewer");
    loader.invalidate();
    changed = false;
    warmOnly.enter("list", before, false);
    await vi.advanceTimersByTimeAsync(150);
    changed = true;
    held = false;
    const fresh = renderItemDetail({
        ...open,
        recording: after,
        partLoader: warmOnly,
    });
    await act(async () => {});
    expect(fresh.result.current.recordingParts.peaks).toEqual([0.9]);
    expect(
        fetchMock.mock.calls.filter(([url]) => url.endsWith("/peaks")),
    ).toHaveLength(4);
});

it.each([
    "content",
    "peaks",
] as const)("rereads peaks on the private row after an Organization %s denial", async (part) => {
    const orgDenial = Promise.withResolvers<Response>();
    let openPrivate = false;
    const fetchMock = vi.fn(async (url: string) => {
        if (url.endsWith("/peaks"))
            return part === "peaks" && !openPrivate
                ? orgDenial.promise
                : peakReply();
        if (url.includes("view=org"))
            return part === "content"
                ? orgDenial.promise
                : Response.json(content());
        return Response.json(content(2));
    });
    vi.stubGlobal("fetch", fetchMock);
    const open = { ...options, enabled: false };
    const pane = renderItemDetail({
        ...open,
        view: "org",
        recording: { ...row, view: "org" },
        initialShared: true,
    });
    await act(async () => {});
    if (part === "content")
        expect(pane.result.current.recordingParts.peaks).toEqual([0.1]);
    await act(async () =>
        orgDenial.resolve(new Response(null, { status: 404 })),
    );
    expect(pane.result.current.recordingParts).toMatchObject({
        contentStatus: "unavailable",
        peaks: undefined,
    });
    expect(
        fetchMock.mock.calls.filter(([url]) => url.endsWith("/peaks")),
    ).toHaveLength(1);

    openPrivate = true;
    pane.rerender(open);
    await act(async () => {});
    expect(pane.result.current.recordingParts.variants[0]?.text).toBe(
        "Transcript 2",
    );
    expect(pane.result.current.recordingParts.peaks).toEqual([0.1]);
    expect(
        fetchMock.mock.calls.filter(([url]) => url.endsWith("/peaks")),
    ).toHaveLength(2);
});

it.each([
    "audioMd5",
    "cutAt",
    "audioReapedAt",
] as const)("reconciles a peaks %s mismatch once and adopts the response when the row agrees", async (marker) => {
    const checksum = "a".repeat(32);
    const before = {
        ...row,
        audioMd5: checksum,
        cutAt: null,
        audioReapedAt: null,
    };
    const after = {
        ...before,
        [marker]: marker === "audioMd5" ? "b".repeat(32) : cutAt,
    };
    const refreshed = vi.fn();
    const serverPeaks = {
        audioMd5: after.audioMd5,
        cutAt: after.cutAt,
        audioReapedAt: after.audioReapedAt,
        peaks: marker === "audioReapedAt" ? null : [0.9],
    };
    const fetchMock = vi.fn(async (url: string) =>
        url.endsWith("/peaks")
            ? Response.json(serverPeaks)
            : Response.json(content(1, { cutAt: serverPeaks.cutAt })),
    );
    vi.stubGlobal("fetch", fetchMock);
    const open = {
        ...options,
        enabled: false,
        recording: before,
        refreshDashboard: refreshed,
    };
    const pane = renderItemDetail(open);
    await act(async () => {});
    expect(pane.result.current.recordingParts.peaks).toBeUndefined();
    expect(refreshed).toHaveBeenCalledTimes(1);
    pane.rerender({
        ...open,
        recording: { ...before, filename: "Refreshed title" },
    });
    await act(async () => window.dispatchEvent(new Event("focus")));
    expect(refreshed).toHaveBeenCalledTimes(1);

    pane.rerender({ ...open, recording: after });
    await act(async () => {});
    expect(pane.result.current.recordingParts.audioReaped).toBe(
        marker === "audioReapedAt",
    );
    expect(pane.result.current.recordingParts.peaks).toEqual(
        marker === "audioReapedAt" ? undefined : [0.9],
    );
    expect(refreshed).toHaveBeenCalledTimes(1);
    expect(
        fetchMock.mock.calls.filter(([url]) => url.endsWith("/peaks")),
    ).toHaveLength(1);
});

it("restores the player from refreshed audio metadata while the projection still says reaped", async () => {
    const checksum = "b".repeat(32);
    const restored = "2026-11-29T15:05:00.000Z";
    const before = {
        ...row,
        audioMd5: "a".repeat(32),
        audioReapedAt: cutAt,
        audioReaped: true,
    };
    const after = {
        ...before,
        audioMd5: checksum,
        audioReapedAt: null,
        audioReaped: false,
        audioDownloadedAt: restored,
    };
    const staleProjection = {
        ...projection(),
        recordingMarkers: {
            audioReapedAt: cutAt,
            cutAt: null,
            transcriptReapedAt: null,
        },
    };
    const fetchMock = vi.fn(async (url: string) => {
        if (url.includes("processing=1"))
            return Response.json({ processing: staleProjection });
        return url.endsWith("/peaks")
            ? peakReply([0.8], checksum)
            : Response.json(content());
    });
    vi.stubGlobal("fetch", fetchMock);
    const open = {
        ...options,
        initialData: staleProjection,
        recording: before,
    };
    const pane = renderItemDetail(open);
    await act(async () => {});
    expect(pane.result.current.recordingParts.audioReaped).toBe(true);

    pane.rerender({ ...open, recording: after });
    await act(async () => {});
    expect(
        pane.result.current.projection?.recordingMarkers?.audioReapedAt,
    ).toBe(cutAt);
    expect(pane.result.current.recordingParts.audioReaped).toBe(false);
    expect(pane.result.current.recordingParts.peaks).toEqual([0.8]);
});

it.each([
    true,
    false,
])("ignores a stale peaks reap marker after audio is restored (reply pending: %s)", async (pending) => {
    const before = {
        ...row,
        audioMd5: "a".repeat(32),
        cutAt: null,
        audioReapedAt: null,
        audioDownloadedAt: "2026-11-29T14:55:00.000Z",
    };
    const after = {
        ...before,
        audioDownloadedAt: "2026-11-29T15:05:00.000Z",
    };
    const stale = Promise.withResolvers<Response>();
    const fresh = Promise.withResolvers<Response>();
    let peaksReads = 0;
    vi.stubGlobal(
        "fetch",
        vi.fn(async (url: string) =>
            url.endsWith("/peaks")
                ? ++peaksReads === 1
                    ? stale.promise
                    : fresh.promise
                : Response.json(content()),
        ),
    );
    const refreshDashboard = vi.fn();
    const open = { ...options, recording: before, refreshDashboard };
    const pane = renderItemDetail(open);
    const resolveStale = () =>
        act(async () =>
            stale.resolve(
                Response.json({
                    peaks: null,
                    audioMd5: before.audioMd5,
                    cutAt: null,
                    audioReapedAt: cutAt,
                }),
            ),
        );
    if (!pending) {
        await resolveStale();
        expect(pane.result.current.recordingParts.audioReaped).toBe(true);
        expect(refreshDashboard).toHaveBeenCalledTimes(1);
        refreshDashboard.mockClear();
    }
    pane.rerender({ ...open, recording: after });
    if (pending) await resolveStale();
    expect(pane.result.current.recordingParts.audioReaped).toBe(false);
    expect(pane.result.current.recordingParts.peaks).toBeUndefined();
    expect(peaksReads).toBe(2);
    expect(refreshDashboard).not.toHaveBeenCalled();

    await act(async () => fresh.resolve(peakReply([0.8], after.audioMd5)));
    expect(pane.result.current.recordingParts.peaks).toEqual([0.8]);
});

it("keeps settled recording data during mobile Back and a detail unmount", async () => {
    let revision = 1;
    const fetchMock = vi.fn(async (url: string) =>
        url.endsWith("/peaks") ? peakReply() : Response.json(content(revision)),
    );
    vi.stubGlobal("fetch", fetchMock);
    const open = {
        ...options,
        enabled: false,
        partLoader: new RecordingPartLoader("owner"),
        initialData: projection(),
    };
    const pane = renderItemDetail(open);
    await act(async () => {});
    expect(pane.result.current.recordingParts.variants).toHaveLength(1);
    pane.rerender({ ...open, detailVisible: false });
    expect(pane.result.current.recordingParts.variants).toHaveLength(1);
    expect(pane.result.current.recordingParts.peaks).toEqual([0.1]);
    pane.rerender(open);
    expect(pane.result.current.recordingParts.variants).toHaveLength(1);
    pane.unmount();
    const reopened = renderItemDetail(open);
    expect(reopened.result.current.recordingParts.variants).toHaveLength(1);
    expect(reopened.result.current.recordingParts.peaks).toEqual([0.1]);
    expect(fetchMock).toHaveBeenCalledTimes(2);

    reopened.unmount();
    revision = 2;
    const changed = renderItemDetail({ ...open, initialData: projection(2) });
    expect(changed.result.current.recordingParts.variants[0]?.text).toBe(
        "Transcript 1",
    );
    await act(async () => {});
    expect(changed.result.current.recordingParts.variants[0]?.text).toBe(
        "Transcript 2",
    );
    expect(fetchMock).toHaveBeenCalledTimes(3);
});

it("starts a live received content read on selection and clears warmed artifacts on denial", async () => {
    vi.useFakeTimers();
    const live = Promise.withResolvers<Response>();
    let revoked = false;
    const fetchMock = vi.fn(async (url: string) => {
        if (url.endsWith("/peaks")) return peakReply();
        return revoked ? live.promise : Response.json(content());
    });
    vi.stubGlobal("fetch", fetchMock);
    const received = { ...row, view: "received" as const, isOwn: false };
    const loader = new RecordingPartLoader("receiver");
    loader.enter("list", received, false);
    await vi.advanceTimersByTimeAsync(150);
    revoked = true;
    const { result } = renderItemDetail({
        ...options,
        enabled: false,
        recording: received,
        view: "received",
        partLoader: loader,
    });
    await act(async () => {});
    expect(result.current.recordingParts.variants).toHaveLength(1);
    expect(result.current.recordingParts.peaks).toEqual([0.1]);
    expect(
        fetchMock.mock.calls.filter(([url]) => url.includes("content=1")),
    ).toHaveLength(2);
    await act(async () => live.resolve(new Response(null, { status: 404 })));
    expect(result.current.recordingParts).toMatchObject({
        variants: [],
        contentStatus: "unavailable",
        peaks: undefined,
    });
});

it("limits received focus reads to one per item every 30 seconds across selections", async () => {
    vi.useFakeTimers();
    const fetchMock = vi.fn(async (url: string) =>
        url.endsWith("/peaks") ? peakReply() : Response.json(content()),
    );
    vi.stubGlobal("fetch", fetchMock);
    const open = {
        ...options,
        enabled: false,
        view: "received" as const,
        recording: { ...row, view: "received" as const },
        partLoader: new RecordingPartLoader("viewer"),
    };
    const pane = renderItemDetail(open);
    const focus = () =>
        act(async () => window.dispatchEvent(new Event("focus")));
    const contentReads = (id: string) =>
        fetchMock.mock.calls.filter(
            ([url]) => url.includes(id) && url.includes("content=1"),
        ).length;
    await act(async () => {});
    await focus();
    await focus();
    pane.unmount();
    const reopened = renderItemDetail({
        ...open,
        itemId: other.id,
        recording: { ...other, view: "received" },
    });
    await act(async () => {});
    await focus();
    expect(contentReads(other.id)).toBe(2);
    await act(async () => reopened.rerender(open));
    await vi.advanceTimersByTimeAsync(29_999);
    await focus();
    expect(contentReads(row.id)).toBe(3);
    await vi.advanceTimersByTimeAsync(1);
    await focus();
    expect(contentReads(row.id)).toBe(4);
    expect(
        fetchMock.mock.calls.filter(([url]) => url.endsWith("/peaks")),
    ).toHaveLength(3);
});

it("times out the stalled warm reads taken over on selection and retries them on focus", async () => {
    vi.useFakeTimers();
    const started: AbortSignal[] = [];
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
        if (started.length >= 4) return new Response(null, { status: 503 });
        if (init?.signal) started.push(init.signal);
        return new Promise<Response>(() => {});
    });
    vi.stubGlobal("fetch", fetchMock);
    const loader = new RecordingPartLoader("owner");
    loader.enter("list", row, false);
    await vi.advanceTimersByTimeAsync(150);
    await vi.advanceTimersByTimeAsync(1000);
    const { result } = renderItemDetail({
        ...options,
        enabled: false,
        partLoader: loader,
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    await act(async () => vi.advanceTimersByTimeAsync(28_999));
    expect(result.current.recordingParts.contentStatus).toBe("loading");
    expect(started.every((signal) => !signal.aborted)).toBe(true);
    await act(async () => vi.advanceTimersByTimeAsync(1));
    expect(started.every((signal) => signal.aborted)).toBe(true);
    expect(result.current.recordingParts.contentStatus).toBe("error");
    expect(result.current.recordingParts.peaks).toBeUndefined();
    await act(async () => window.dispatchEvent(new Event("focus")));
    expect(fetchMock).toHaveBeenCalledTimes(4);
    vi.setSystemTime(Date.now() + 30_000);
    expect(started.slice(2).every((signal) => !signal.aborted)).toBe(true);
    await act(async () => window.dispatchEvent(new Event("focus")));
    expect(started.slice(2).every((signal) => signal.aborted)).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(6);
});

it("retries the timed-out peaks on focus after mobile Back and reopen", async () => {
    vi.useFakeTimers();
    let reads = 0;
    const fetchMock = vi.fn(async (url: string) => {
        if (!url.endsWith("/peaks")) return Response.json(content());
        return ++reads === 1
            ? new Promise<Response>(() => {})
            : peakReply([0.4]);
    });
    vi.stubGlobal("fetch", fetchMock);
    const open = { ...options, enabled: false };
    const pane = renderItemDetail(open);
    await act(async () => vi.advanceTimersByTimeAsync(30_000));
    expect(pane.result.current.recordingParts.peaks).toBeUndefined();
    pane.rerender({ ...open, detailVisible: false });
    pane.rerender(open);
    expect(reads).toBe(1);
    await act(async () => window.dispatchEvent(new Event("focus")));
    expect(reads).toBe(2);
    expect(pane.result.current.recordingParts.peaks).toEqual([0.4]);
});

it("keeps browser transcription running and the cut blocked when returning before the save", async () => {
    const saving = Promise.withResolvers<Response>();
    const fetchMock = vi.fn(async (url: string) => {
        if (url.endsWith("/audio")) return new Response("audio");
        if (url.endsWith("/transcription/from-browser")) return saving.promise;
        return Response.json({});
    });
    vi.stubGlobal("fetch", fetchMock);
    const pane = (recording: Recording) => (
        <RecordingCutProvider
            recording={recording}
            transcripts={[]}
            transcribing={false}
            shared={false}
            onChanged={vi.fn()}
        >
            <TranscribeInBrowserButton
                key={recording.id}
                recordingId={recording.id}
                onComplete={vi.fn()}
            />
            <RecordingCutButton />
        </RecordingCutProvider>
    );
    const view = render(pane(row));
    fireEvent.click(
        screen.getByRole("button", { name: "Transcribe in browser" }),
    );
    await waitFor(() =>
        expect(
            fetchMock.mock.calls.some(([url]) =>
                url.endsWith("/transcription/from-browser"),
            ),
        ).toBe(true),
    );
    view.rerender(<div>Tasks folder</div>);
    expect(screen.queryByRole("button", { name: /transcrib/i })).toBeNull();
    view.rerender(pane(other));
    expect(
        screen.getByRole<HTMLButtonElement>("button", {
            name: "Transcribe in browser",
        }).disabled,
    ).toBe(false);
    view.rerender(pane(row));
    expect(
        screen.getByRole<HTMLButtonElement>("button", {
            name: "Transcribing audio…",
        }).disabled,
    ).toBe(true);
    expect(
        screen.getByRole<HTMLButtonElement>("button", {
            name: /wait for transcription/i,
        }).disabled,
    ).toBe(true);
    fireEvent.click(
        screen.getByRole("button", { name: "Transcribing audio…" }),
    );
    expect(
        fetchMock.mock.calls.filter(([url]) => url.endsWith("/audio")),
    ).toHaveLength(1);
    await act(async () => saving.resolve(Response.json({})));
    expect(
        screen.getByRole<HTMLButtonElement>("button", {
            name: "Transcribe in browser",
        }).disabled,
    ).toBe(false);
    expect(
        screen.getByRole<HTMLButtonElement>("button", {
            name: /cut the start and end/i,
        }).disabled,
    ).toBe(false);
});

it.each([
    false,
    true,
])("follows the new workflow transcript on arrival only while unpicked (picked %s)", async (picked) => {
    const riffado = content().variants[0];
    const plaud = { ...riffado, source: "plaud", contentVersion: "plaud-1" };
    const old = projection();
    if (!old.versions) throw new Error("Missing projection versions");
    let current: ItemProcessingPresentation & {
        versions: NonNullable<ItemProcessingPresentation["versions"]>;
    } = {
        ...old,
        versions: {
            ...old.versions,
            transcripts: { plaud: plaud.contentVersion },
            corrections: {},
        },
    };
    let variants = [plaud];
    vi.stubGlobal(
        "fetch",
        vi.fn(async (url: string) => {
            if (url.includes("processing=1"))
                return Response.json({ processing: current });
            if (url.endsWith("/peaks")) return peakReply();
            return Response.json(
                content(1, { variants, preferredSource: "plaud" }),
            );
        }),
    );
    const pane = renderItemDetail({ ...options, initialData: current });
    await act(async () => {});
    expect(pane.result.current.workflow?.visible).toBe(false);
    expect(pane.result.current.transcriptSource).toBe("plaud");
    if (picked) act(() => pane.result.current.selectTranscript("plaud"));

    current = {
        ...current,
        legacy: false,
        steps: {
            ...current.steps,
            transcribe: {
                state: "running",
                reason: "job_running",
                waitingFor: null,
                actions: [],
            },
        },
    };
    await act(async () => invalidateItemProcessing(row.id));
    expect(pane.result.current.workflow?.visible).toBe(true);
    expect(pane.result.current.transcriptSource).toBe("plaud");

    variants = [plaud, riffado];
    current = {
        ...current,
        versions: {
            ...current.versions,
            item: "workflow-with-custom",
            transcripts: {
                ...current.versions.transcripts,
                riffado: riffado.contentVersion,
            },
        },
    };
    await act(async () => invalidateItemProcessing(row.id));
    expect(pane.result.current.recordingParts.variantsReady).toBe(true);
    expect(pane.result.current.transcriptSource).toBe(
        picked ? "plaud" : "riffado",
    );
});

it("keeps the replacement tab after the picked source disappears and returns", async () => {
    const custom = content().variants[0];
    const plaud = { ...custom, source: "plaud" };
    let candidates = [custom, plaud];
    vi.stubGlobal(
        "fetch",
        vi.fn(async (url: string) =>
            url.endsWith("/peaks")
                ? peakReply()
                : Response.json(content(1, { variants: candidates })),
        ),
    );
    const pane = renderItemDetail({ ...options, enabled: false });
    await act(async () => {});
    act(() => pane.result.current.selectTranscript("plaud"));
    expect(pane.result.current.transcriptSource).toBe("plaud");
    candidates = [custom];
    await act(async () => invalidateItemProcessing(row.id, "reload"));
    expect(pane.result.current.transcriptSource).toBe("riffado");
    candidates = [plaud, custom];
    await act(async () => invalidateItemProcessing(row.id, "reload"));
    expect(pane.result.current.transcriptSource).toBe("riffado");
});
