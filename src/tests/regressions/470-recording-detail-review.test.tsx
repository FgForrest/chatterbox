// @vitest-environment jsdom

import {
    act,
    cleanup,
    fireEvent,
    render,
    screen,
    waitFor,
    within,
} from "@testing-library/react";
import type { ComponentProps, ReactNode } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { ConfirmDialogProvider } from "@/components/confirm-dialog";
import { TranscriptionPanel } from "@/components/dashboard/transcription-panel";
import { Workstation } from "@/components/dashboard/workstation";
import { WorkstationDetailPane } from "@/components/dashboard/workstation-detail-pane";
import { tabEventOrigin } from "@/lib/events/tab-origin";
import type { OrgClientEvent } from "@/lib/events/types";
import { invalidateItemProcessing } from "@/lib/pipeline/item-processing-events";
import type { ItemProcessingPresentation } from "@/lib/pipeline/presentation";
import type { TranscriptVariant } from "@/lib/recordings/transcript-variants";
import { INITIAL_SETTINGS_DEFAULTS } from "@/lib/settings/initial-settings";
import { processingFixture } from "@/tests/pipeline/processing-fixture";
import type { RecordingFolder } from "@/types/folder";
import type { Recording } from "@/types/recording";

const mocks = vi.hoisted(() => ({
    events: vi.fn<
        (_enabled: boolean, handler: (event: OrgClientEvent) => void) => void
    >(),
    router: { refresh: vi.fn(), replace: vi.fn() },
    paletteOpen: false,
}));

vi.mock("next/navigation", () => ({
    useRouter: () => mocks.router,
    useSearchParams: () => new URLSearchParams(window.location.search),
    usePathname: () => "/dashboard",
}));
vi.mock("@/components/app-chrome-provider", () => ({
    useAppChrome: () => ({
        paletteOpen: mocks.paletteOpen,
        setPaletteOpen: vi.fn(),
    }),
}));
vi.mock("@/components/app-header", () => ({ AppHeader: () => null }));
vi.mock("@/hooks/use-org-events", () => ({ useOrgEvents: mocks.events }));
vi.mock("@/hooks/use-transcribe-queue", () => ({
    useTranscribeQueue: () => ({
        inFlightActions: new Map(),
        observeTranscriptionById: vi.fn(),
    }),
}));
vi.mock("@/components/dashboard/recording-player", () => ({
    RecordingPlayer: () => null,
    transcriptPlayback: () => null,
}));
vi.mock("@/components/meetings/recording-agenda", () => ({
    RecordingAgenda: ({
        children,
    }: {
        children: (props: {
            agenda: ReactNode;
            nextMeeting: ReactNode;
        }) => ReactNode;
    }) => children({ agenda: null, nextMeeting: null }),
}));
vi.mock("@/components/recordings/ai-cost-summary", () => ({
    AiCostSummary: () => null,
}));

const row: Recording = {
    id: "recording-review",
    filename: "Planning session",
    view: "private",
    isOwn: true,
    duration: 4000,
    filesize: 10,
    startTime: new Date(0).toISOString(),
    deviceSn: "local",
    titleVersion: "title-1",
    hasTranscript: false,
    hasSummary: false,
};
const variant: TranscriptVariant = {
    source: "riffado",
    text: "Raw voice",
    contentVersion: "transcript-1",
    version: { transcriptionId: "transcript", revision: 1 },
    turns: [
        { speaker: "Speaker 1", startMs: 0, endMs: 4000, text: "Raw voice" },
    ],
    topics: null,
};
const cutAt = "2026-11-29T12:00:00.000Z";
const orgFolder: RecordingFolder = {
    id: "org-folder",
    scope: "org",
    kind: "public",
    parentId: null,
    name: "Organization",
    version: 1,
    sortOrder: 0,
};

function projection({
    transcript = true,
    summary = false,
    shared = false,
    cut = false,
} = {}) {
    return {
        ...processingFixture({
            itemId: row.id,
            kind: "audio",
            legacy: true,
            manualOnly: false,
            phases: {},
            profile: null,
            placements: [],
            intents: [],
            outputs: { transcript, summary, learn: false },
            processAgain: false,
            processAgainReason: null,
            learnFindingsWaiting: 0,
            taskReviewWaiting: 0,
            jobs: { transcription: null, summary: null },
            failures: [],
        }),
        access: {
            role: "owner",
            shared,
            contentView: shared ? "org" : "private",
        },
        versions: {
            item: "item-1",
            title: "title-1",
            folders: "folders",
            tasks: "tasks",
            transcripts: Object.fromEntries(
                transcript ? [[variant.source, variant.contentVersion]] : [],
            ),
            corrections: {},
            speakers: {},
            summaries: {},
            learn: {},
        },
        recordingMarkers: {
            cutAt: cut ? cutAt : null,
            transcriptReapedAt: null,
            audioReapedAt: null,
        },
    } satisfies ItemProcessingPresentation;
}

function serve(
    initial: ItemProcessingPresentation,
    readContent?: () => Response | Promise<Response>,
) {
    let current = initial;
    const fetchMock = vi.fn(async (url: string, _init?: RequestInit) => {
        if (url.includes("processing=1"))
            return Response.json({ processing: current });
        const marker = current.recordingMarkers?.cutAt ?? null;
        if (url.includes("content=1"))
            return (
                readContent?.() ??
                Response.json({
                    variants: current.outputs.transcript ? [variant] : [],
                    cutAt: marker,
                    transcriptReapedAt: null,
                })
            );
        if (url.endsWith("/peaks"))
            return Response.json({
                peaks: [0.1],
                cutAt: marker,
                audioReapedAt: null,
            });
        if (url.includes("/summary"))
            return Response.json({
                summary: "The saved summary remains readable.",
                source: "riffado",
            });
        return Response.json({
            profiles: [],
            speakers: [],
            tasks: [],
            proposals: [],
            updates: [],
        });
    });
    vi.stubGlobal("fetch", fetchMock);
    return {
        set(next: ItemProcessingPresentation) {
            current = next;
        },
        async update(next: ItemProcessingPresentation) {
            current = next;
            await act(async () => invalidateItemProcessing(row.id));
        },
        fetchMock,
    };
}

function dashboard(recording: Recording, shared = recording.view === "org") {
    const folder =
        recording.view === "org"
            ? `&folder=${orgFolder.id}&view=org`
            : recording.view === "received"
              ? "&view=received"
              : "";
    window.history.replaceState(
        { mobileView: "detail" },
        "",
        `/dashboard?recording=${row.id}${folder}`,
    );
    const observers = class {
        observe() {}
        unobserve() {}
        disconnect() {}
    };
    vi.stubGlobal("ResizeObserver", observers);
    vi.stubGlobal("IntersectionObserver", observers);
    const app = (current: Recording) => (
        <ConfirmDialogProvider>
            <Workstation
                userId="owner"
                recordings={current.view === "org" ? [row] : [current]}
                initialSettings={{
                    ...INITIAL_SETTINGS_DEFAULTS,
                    onboardingCompleted: true,
                    autoSyncEnabled: false,
                }}
                plaudNeedsReconnect={false}
                isHosted={false}
                exportProviders={{
                    filesystem: false,
                    googleDrive: false,
                    mail: false,
                }}
                initialFolderOrganization={{
                    folders: [orgFolder],
                    assignments: shared
                        ? [
                              {
                                  recordingId: current.id,
                                  folderId: orgFolder.id,
                              },
                          ]
                        : [],
                }}
                organizationLibrary={{
                    recordings: current.view === "org" ? [current] : [],
                }}
            />
        </ConfirmDialogProvider>
    );
    const view = render(app(recording));
    return {
        ...view,
        receiveRow: (next: Recording) => view.rerender(app(next)),
    };
}

const paneProps = {
    currentRecording: row,
    isCurrentTranscribing: false,
    visibleRecordings: [row],
    onTranscribe: vi.fn(),
    onSelectRecording: vi.fn(),
    onDelete: vi.fn(),
    onArtifactsChanged: vi.fn(),
    onBackToList: vi.fn(),
    hiddenOnMobile: false,
    initialPlaybackSpeed: undefined,
    initialVolume: undefined,
    initialAutoPlayNext: undefined,
    scrubberStyle: undefined,
    folders: [],
    folderAssignments: [],
    onSelectFolder: vi.fn(),
    onAddToFolder: vi.fn(),
    onRemoveFromFolder: vi.fn(),
} satisfies ComponentProps<typeof WorkstationDetailPane>;

afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    vi.clearAllMocks();
    mocks.paletteOpen = false;
});

it("removes Organization corrections immediately on withdrawal, even if the private corrections read fails", async () => {
    const privateRead = Promise.withResolvers<Response>();
    const fetchMock = vi.fn(async (url: string) => {
        if (!url.includes("/corrections?"))
            return Response.json({
                speakers: [],
                topics: [],
                profiles: [],
                tasks: [],
            });
        if (!url.includes("view=org")) return privateRead.promise;
        return Response.json({
            correctionScope: "org",
            transcriptionId: variant.version.transcriptionId,
            revision: variant.version.revision,
            corrections: [
                {
                    kind: "fix",
                    turnIndex: 0,
                    charStart: 0,
                    charEnd: 3,
                    heard: "Raw",
                    replacement: "Organization",
                    meaning: "Organization",
                },
            ],
        });
    });
    vi.stubGlobal("fetch", fetchMock);
    const pane = (shared: boolean) => (
        <TranscriptionPanel
            recording={row}
            transcripts={[variant]}
            shared={shared}
            readOnly
            isTranscribing={false}
            onTranscribe={vi.fn()}
        />
    );
    const view = render(pane(true));
    const transcript = within(
        await screen.findByRole("region", { name: "Transcript content" }),
    );
    expect(await transcript.findByText("Organization")).toBeTruthy();
    view.rerender(pane(false));
    expect(transcript.queryByText("Organization")).toBeNull();
    expect(transcript.getByText("Raw voice")).toBeTruthy();
    expect(
        fetchMock.mock.calls.some(([url]) =>
            url.endsWith("/corrections?source=riffado"),
        ),
    ).toBe(true);
    await act(async () =>
        privateRead.resolve(new Response(null, { status: 503 })),
    );
    expect(transcript.queryByText("Organization")).toBeNull();
    expect(transcript.getByText("Raw voice")).toBeTruthy();
});

it.each([
    ["corrections", "changed"],
    ["speakers", "changed"],
    ["corrections", "unchanged"],
    ["speakers", "unchanged"],
    ["corrections", "still wrong"],
    ["speakers", "still wrong"],
    ["corrections", "changed during poll"],
    ["speakers", "changed during poll"],
] as const)("recovers from a wrong-scope %s reply when the scope is %s", async (part, outcome) => {
    const crossed = Promise.withResolvers<Response>();
    const refreshed = Promise.withResolvers<Response>();
    const oldPoll = Promise.withResolvers<Response>();
    let polling = false;
    let refreshing = false;
    const shared = outcome === "changed" || outcome === "changed during poll";
    let reads = 0;
    const fetchMock = vi.fn(async (url: string) => {
        if (url.includes("processing=1")) {
            if (polling) return oldPoll.promise;
            if (refreshing) return refreshed.promise;
            return Response.json({ processing: projection() });
        }
        if (url.includes("content=1"))
            return Response.json({
                variants: [variant],
                cutAt: null,
                transcriptReapedAt: null,
                correctionScope: refreshing && shared ? "org" : "private",
            });
        if (url.endsWith("/peaks"))
            return Response.json({
                peaks: [0.1],
                cutAt: null,
                audioReapedAt: null,
            });
        const scope = url.includes("view=org") ? "org" : "private";
        if (url.includes(`/${part}?`)) {
            if (++reads === 1) return crossed.promise;
            return outcome === "still wrong"
                ? response("Wrong scope name", "org")
                : response("Verified name", scope);
        }
        if (url.includes("/corrections?"))
            return Response.json({ correctionScope: scope, corrections: [] });
        if (url.includes("/speakers?"))
            return Response.json({ speakerScope: scope, speakers: [] });
        return Response.json({});
    });
    function response(name: string, scope: "private" | "org") {
        const result =
            part === "corrections"
                ? {
                      correctionScope: scope,
                      corrections: [
                          {
                              id: "overlay",
                              kind: "fix",
                              turnIndex: 0,
                              charStart: 0,
                              charEnd: 3,
                              heard: "Raw",
                              replacement: name,
                              meaning: name,
                          },
                      ],
                  }
                : {
                      speakerScope: scope,
                      speakers: [
                          {
                              label: "Speaker 1",
                              personName: name,
                              personId: "person",
                              status: "confirmed",
                          },
                      ],
                  };
        return Response.json({ ...variant.version, ...result });
    }
    vi.stubGlobal("fetch", fetchMock);
    render(
        <WorkstationDetailPane
            {...paneProps}
            currentRecording={{ ...row, hasTranscript: true }}
        />,
    );
    const transcript = within(
        await screen.findByRole("region", { name: "Transcript content" }),
    );
    await waitFor(() =>
        expect(
            fetchMock.mock.calls.some(
                ([url]) =>
                    url.includes(`/${part}?`) && !url.includes("view=org"),
            ),
        ).toBe(true),
    );
    const processingReads = () =>
        fetchMock.mock.calls.filter(([url]) => url.includes("processing=1"))
            .length;
    if (outcome === "changed during poll") {
        polling = true;
        await act(async () => window.dispatchEvent(new Event("focus")));
        polling = false;
    }
    const before = processingReads();
    refreshing = true;
    await act(async () => crossed.resolve(response("Wrong scope name", "org")));
    expect(screen.queryByText("Wrong scope name")).toBeNull();
    expect(transcript.getByText("Raw voice")).toBeTruthy();
    if (outcome === "changed during poll")
        await act(async () =>
            oldPoll.resolve(Response.json({ processing: projection() })),
        );
    expect(reads).toBe(1);
    expect(processingReads()).toBe(before + 1);
    await act(async () =>
        refreshed.resolve(
            Response.json({ processing: projection({ shared }) }),
        ),
    );
    if (outcome === "still wrong") {
        expect(reads).toBe(2);
        expect(processingReads()).toBe(before + 1);
        expect(screen.queryByText("Wrong scope name")).toBeNull();
        expect(transcript.getByText("Raw voice")).toBeTruthy();
        return;
    }
    expect(await screen.findByText("Verified name")).toBeTruthy();
    expect(
        fetchMock.mock.calls.some(
            ([url]) => url.includes(`/${part}?`) && url.includes("view=org"),
        ),
    ).toBe(shared);
    if (!shared) expect(reads).toBe(2);
});

it("bounds wrong-scope corrections retries when a received content reload pauses the read", async () => {
    const reloaded = Promise.withResolvers<Response>();
    const wrongScope = {
        ...variant.version,
        correctionScope: "org",
        corrections: [
            {
                kind: "fix",
                turnIndex: 0,
                charStart: 0,
                charEnd: 3,
                heard: "Raw",
                replacement: "Wrong scope name",
                meaning: "Wrong scope name",
            },
        ],
    };
    const receivedContent = () =>
        Response.json({
            variants: [variant],
            correctionScope: "received",
            receivedCorrectionScope: "private",
            cutAt: null,
            transcriptReapedAt: null,
        });
    let contentReads = 0;
    let correctionReads = 0;
    vi.stubGlobal(
        "fetch",
        vi.fn(async (url: string) => {
            if (url.includes("content=1")) {
                if (++contentReads === 1) return receivedContent();
                if (contentReads === 2) return reloaded.promise;
                return new Promise<Response>(() => {});
            }
            if (url.includes("/corrections?")) {
                correctionReads++;
                return Response.json(wrongScope);
            }
            return Response.json({ peaks: null, speakers: [], profiles: [] });
        }),
    );
    render(
        <WorkstationDetailPane
            {...paneProps}
            currentRecording={{
                ...row,
                view: "received",
                isOwn: false,
                hasTranscript: true,
            }}
        />,
    );
    await act(async () => {});
    expect(contentReads).toBe(2);
    expect(correctionReads).toBe(1);

    await act(async () => reloaded.resolve(receivedContent()));
    expect(correctionReads).toBe(2);
    expect(contentReads).toBe(2);
    expect(screen.queryByText("Wrong scope name")).toBeNull();
    expect(screen.getByText("Raw voice")).toBeTruthy();
});

it("uses projection-only Organization recording events for shared items in this tab and other tabs", async () => {
    for (const view of ["private", "org"] as const) {
        const initial = projection({ shared: true });
        const remote = serve(initial);
        const viewHandle = dashboard(
            { ...row, view, hasTranscript: true },
            true,
        );
        expect(await screen.findByText("Raw voice")).toBeTruthy();
        const processReads = () =>
            remote.fetchMock.mock.calls.filter(([url]) =>
                url.includes("processing=1"),
            ).length;
        const partReads = () =>
            remote.fetchMock.mock.calls.filter(
                ([url]) => url.includes("content=1") || url.endsWith("/peaks"),
            );
        const receive = mocks.events.mock.lastCall?.[1];
        if (!receive) throw new Error("Missing Organization event subscriber");
        expect(partReads()).toHaveLength(2);
        let reads = processReads();
        remote.set({
            ...initial,
            versions: {
                ...initial.versions,
                item: "learn-decision",
                learn: { riffado: "decided" },
            },
        });
        await act(async () =>
            receive({
                type: "recording",
                recordingId: row.id,
                origin: tabEventOrigin(),
            }),
        );
        expect(processReads()).toBeGreaterThan(reads);
        expect(partReads()).toHaveLength(2);
        reads = processReads();
        remote.set({
            ...initial,
            versions: {
                ...initial.versions,
                item: "title-change",
                title: "new-title",
            },
        });
        await act(async () =>
            receive({
                type: "recording",
                recordingId: row.id,
                origin: "another-tab",
            }),
        );
        expect(processReads()).toBeGreaterThan(reads);
        expect(partReads()).toHaveLength(2);
        viewHandle.unmount();
    }
});

it("reloads a received row's content on an Organization event through the workstation", async () => {
    let text = "First received transcript";
    const remote = serve(projection(), () =>
        Response.json({
            variants: [{ ...variant, text, turns: null }],
            correctionScope: "received",
            cutAt: null,
            transcriptReapedAt: null,
        }),
    );
    dashboard({
        ...row,
        isOwn: false,
        hasTranscript: true,
        view: "received",
        receivedShare: {
            id: "received-grant",
            version: 1,
            filingFolderId: null,
        },
    });
    expect(await screen.findByText(text)).toBeTruthy();
    const [listening, receive] = mocks.events.mock.lastCall ?? [];
    if (!receive) throw new Error("Missing Organization event subscriber");
    expect(listening).toBe(true);
    text = "Second received transcript";
    await act(async () =>
        receive({
            type: "recording",
            recordingId: row.id,
            origin: "another-tab",
        }),
    );
    expect(screen.getByText(text)).toBeTruthy();
    expect(screen.queryByText("First received transcript")).toBeNull();
    expect(
        remote.fetchMock.mock.calls
            .map(([url]) => url)
            .filter((url) => url.includes("content=1")),
    ).toEqual(
        Array(2).fill(`/api/recordings/${row.id}?content=1&view=received`),
    );
    expect(
        remote.fetchMock.mock.calls.filter(([url]) =>
            url.includes("processing=1"),
        ),
    ).toHaveLength(0);
    expect(
        remote.fetchMock.mock.calls.filter(([url]) => url.endsWith("/peaks")),
    ).toHaveLength(1);
});

it("reloads a failed content read when an Organization event brings a newer projection", async () => {
    let fail = true;
    const initial = projection({ shared: true });
    const saved = {
        ...variant,
        contentVersion: "transcript-2",
        version: { ...variant.version, revision: 2 },
        text: "New revision",
        turns: null,
    };
    const remote = serve(initial, () =>
        fail
            ? new Response(null, { status: 503 })
            : Response.json({
                  variants: [saved],
                  cutAt: null,
                  transcriptReapedAt: null,
              }),
    );
    dashboard({ ...row, view: "org", hasTranscript: true });
    expect(await screen.findByRole("button", { name: "Retry" })).toBeTruthy();
    const contentReads = () =>
        remote.fetchMock.mock.calls.filter(([url]) => url.includes("content=1"))
            .length;
    await waitFor(() => expect(contentReads()).toBe(2));
    const receive = mocks.events.mock.lastCall?.[1];
    if (!receive) throw new Error("Missing Organization event subscriber");
    fail = false;
    remote.set({
        ...initial,
        versions: {
            ...initial.versions,
            item: "item-2",
            transcripts: { riffado: saved.contentVersion },
        },
    });
    await act(async () =>
        receive({
            type: "recording",
            recordingId: row.id,
            origin: "another-tab",
        }),
    );
    expect(screen.getByText(saved.text)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Retry" })).toBeNull();
    expect(contentReads()).toBe(3);
});

it("offers Retry after the content response still disagrees with the projection", async () => {
    let available = false;
    const initial = projection();
    const stale = { ...variant, contentVersion: "old-version" };
    const remote = serve(initial, () =>
        Response.json({
            variants: [available ? variant : stale],
            cutAt: null,
            transcriptReapedAt: null,
        }),
    );
    render(
        <WorkstationDetailPane
            {...paneProps}
            currentRecording={{ ...row, hasTranscript: true }}
        />,
    );
    const retry = await screen.findByRole("button", { name: "Retry" });
    expect(screen.getByRole("alert").textContent).toContain("Unavailable");
    expect(screen.queryByText("Loading…")).toBeNull();
    const contentReads = () =>
        remote.fetchMock.mock.calls.filter(([url]) => url.includes("content=1"))
            .length;
    expect(contentReads()).toBe(2);
    available = true;
    fireEvent.click(retry);
    expect(await screen.findByText("Raw voice")).toBeTruthy();
    expect(contentReads()).toBe(3);
});

it("refreshes row actions once for a same-title transcription and once for a cut from another tab", async () => {
    const remote = serve(projection({ transcript: false }));
    const app = dashboard(row);
    const palette = async (recording: Recording) => {
        mocks.paletteOpen = true;
        app.receiveRow(recording);
        return screen.findByRole("dialog", { name: "Command palette" });
    };
    const menu = async () => {
        fireEvent.keyDown(
            screen.getByRole("button", { name: "Erase recording artifacts" }),
            { key: "Enter" },
        );
        return screen.findByRole("menuitem", { name: "Erase transcripts" });
    };
    const closeMenu = async () => {
        fireEvent.keyDown(screen.getByRole("menu"), { key: "Escape" });
        await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
    };
    expect((await menu()).hasAttribute("data-disabled")).toBe(true);
    await closeMenu();
    expect(
        within(await palette(row)).getByRole("button", {
            name: `Transcribe ${row.filename}`,
        }),
    ).toBeTruthy();
    mocks.paletteOpen = false;
    app.receiveRow(row);
    await waitFor(() =>
        expect(
            screen.queryByRole("dialog", { name: "Command palette" }),
        ).toBeNull(),
    );
    mocks.router.refresh.mockClear();

    const transcribed = { ...row, hasTranscript: true };
    await remote.update(projection());
    expect(mocks.router.refresh).toHaveBeenCalledTimes(1);
    await remote.update(projection());
    expect(mocks.router.refresh).toHaveBeenCalledTimes(1);
    app.receiveRow(transcribed);
    expect((await menu()).hasAttribute("data-disabled")).toBe(false);
    await closeMenu();
    expect(
        within(await palette(transcribed)).queryByRole("button", {
            name: `Transcribe ${row.filename}`,
        }),
    ).toBeNull();
    mocks.paletteOpen = false;
    app.receiveRow(transcribed);
    await waitFor(() =>
        expect(
            screen.queryByRole("dialog", { name: "Command palette" }),
        ).toBeNull(),
    );
    const scissors = () =>
        screen.getByRole<HTMLButtonElement>("button", {
            name: /cut the start and end|loading/i,
        });
    expect(scissors().disabled).toBe(false);
    await remote.update(projection({ cut: true }));
    expect(scissors().disabled).toBe(true);
    expect(mocks.router.refresh).toHaveBeenCalledTimes(2);
    await remote.update(projection({ cut: true }));
    expect(mocks.router.refresh).toHaveBeenCalledTimes(2);
    app.receiveRow({ ...transcribed, cutAt });
    expect(scissors().disabled).toBe(false);
    expect(mocks.router.refresh).toHaveBeenCalledTimes(2);
});

it("lets an owner erase only the screenshots when the recording has no transcript", async () => {
    const remote = serve(projection({ transcript: false }));
    dashboard({ ...row, hasTranscript: false, hasScreenshots: true });
    fireEvent.keyDown(
        screen.getByRole("button", { name: "Erase recording artifacts" }),
        { key: "Enter" },
    );
    const menuItem = await screen.findByRole("menuitem", {
        name: "Erase screenshots",
    });
    expect(menuItem.hasAttribute("data-disabled")).toBe(false);
    fireEvent.click(menuItem);
    const dialog = await screen.findByRole("dialog", {
        name: "Erase screenshots for this recording?",
    });
    expect(
        within(dialog).getByText(
            "This removes every screenshot attached to the recording.",
        ),
    ).toBeTruthy();
    fireEvent.click(
        within(dialog).getByRole("button", { name: "Erase screenshots" }),
    );
    // A transcript that appears or is still being made stays.
    await waitFor(() =>
        expect(
            remote.fetchMock.mock.calls
                .filter(([url]) => url.endsWith("/erase"))
                .map(([, init]) => JSON.parse(String(init?.body))),
        ).toEqual([{ scope: "screenshots" }]),
    );
});

it("keeps the manual Transcribe action and skips a dashboard refresh for an alternate-only item", async () => {
    const alternate = {
        ...variant,
        source: "alternate",
        turns: null,
        text: "Stored alternate transcript",
    };
    const initial = projection({ transcript: false });
    const remote = serve(
        processingFixture({
            ...initial,
            legacy: false,
            manualOnly: true,
            phases: {
                categorize: { state: "done", generation: 1, at: cutAt },
                transcribe: {
                    state: "waiting",
                    reason: "needs_transcript",
                    generation: 1,
                    at: cutAt,
                },
            },
            versions: {
                ...initial.versions,
                transcripts: { alternate: alternate.contentVersion },
            },
        }),
        () =>
            Response.json({
                variants: [alternate],
                cutAt: null,
                transcriptReapedAt: null,
            }),
    );
    dashboard(row);
    expect(await screen.findByText(alternate.text)).toBeTruthy();
    expect(
        within(screen.getByLabelText("Workflow")).getByRole<HTMLButtonElement>(
            "button",
            { name: "Transcribe" },
        ).disabled,
    ).toBe(false);
    expect(
        remote.fetchMock.mock.calls.filter(([url]) =>
            url.includes("content=1"),
        ),
    ).toHaveLength(1);
    expect(mocks.router.refresh).not.toHaveBeenCalled();
});

it("labels pending and failed workflow actions and opens the saved summary after a content failure", async () => {
    const held = Promise.withResolvers<Response>();
    const base = projection({ summary: true });
    const workflow = {
        ...base,
        legacy: false,
        steps: {
            ...base.steps,
            categorize: {
                state: "done",
                reason: "done",
                actions: [],
                waitingFor: null,
            },
            learn: {
                state: "waiting",
                reason: "review_pending",
                waitingFor: { kind: "learnReview" },
                actions: ["reviewLearn"],
            },
        },
    } satisfies ItemProcessingPresentation;
    const remote = serve(workflow, () => held.promise);
    render(
        <WorkstationDetailPane
            {...paneProps}
            currentRecording={{ ...row, hasSummary: true, hasTranscript: true }}
        />,
    );
    const strip = within(await screen.findByLabelText("Workflow"));
    const busy = strip.getByRole<HTMLButtonElement>("button", {
        name: /review.*loading/i,
    });
    expect(busy.disabled).toBe(true);
    expect(busy.getAttribute("aria-busy")).toBe("true");
    await act(async () => held.resolve(new Response(null, { status: 503 })));
    expect(
        strip.getByRole<HTMLButtonElement>("button", {
            name: /review.*unavailable/i,
        }).disabled,
    ).toBe(true);
    expect(screen.getByRole("button", { name: "Retry" })).toBeTruthy();

    const summaryWorkflow = {
        ...workflow,
        steps: {
            ...workflow.steps,
            learn: {
                state: "done",
                reason: "done",
                actions: [],
                waitingFor: null,
            },
            summary: {
                state: "failed",
                reason: "PROVIDER_ERROR",
                waitingFor: null,
                actions: ["retry"],
            },
        },
    } satisfies ItemProcessingPresentation;
    await remote.update({
        ...summaryWorkflow,
        outputs: { ...summaryWorkflow.outputs, summary: false },
    });
    expect(
        strip.getByRole<HTMLButtonElement>("button", {
            name: /try again.*unavailable/i,
        }).disabled,
    ).toBe(true);
    await remote.update(summaryWorkflow);
    const open = strip.getByRole<HTMLButtonElement>("button", {
        name: /^try again$/i,
    });
    expect(open.disabled).toBe(false);
    fireEvent.click(open);
    expect(
        await screen.findByText("The saved summary remains readable."),
    ).toBeTruthy();
});
