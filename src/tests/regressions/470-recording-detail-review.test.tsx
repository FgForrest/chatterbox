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
    initialContent?: Promise<Response>,
) {
    let current = initial;
    const fetchMock = vi.fn(async (url: string) => {
        if (url.includes("processing=1"))
            return Response.json({ processing: current });
        const marker = current.recordingMarkers?.cutAt ?? null;
        if (url.includes("content=1"))
            return (
                initialContent ??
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
        recording.view === "org" ? `&folder=${orgFolder.id}&view=org` : "";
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
    const remote = serve(workflow, held.promise);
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
