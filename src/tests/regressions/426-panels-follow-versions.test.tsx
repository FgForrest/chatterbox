// @vitest-environment jsdom

import {
    act,
    cleanup,
    fireEvent,
    render,
    renderHook,
    screen,
    waitFor,
    within,
} from "@testing-library/react";
import { NextIntlClientProvider } from "next-intl";
import { type ComponentProps, type ReactNode, useEffect } from "react";
import { afterEach, expect, it, vi } from "vitest";
import type { TranscriptView } from "@/components/dashboard/transcript-view";
import type { TranscriptOption } from "@/components/dashboard/transcription-panel";
import { WorkstationDetailPane } from "@/components/dashboard/workstation-detail-pane";
import { ItemDetailProvider } from "@/components/items/item-detail-store";
import {
    ItemOperationQueue,
    itemOperationResult,
} from "@/components/items/item-operation-queue";
import { openWidget } from "@/components/pipeline/workflow-widget";
import { useRecordingTasks } from "@/components/tasks/use-recording-tasks";
import { invalidateItemProcessing } from "@/lib/pipeline/item-processing-events";
import { projectProcessing } from "@/lib/pipeline/processing-status";
import { processingFixture } from "@/tests/pipeline/processing-fixture";
import type { RecordingFolder } from "@/types/folder";
import type { Recording } from "@/types/recording";

vi.mock("next/navigation", () => ({
    useRouter: () => ({ prefetch: vi.fn() }),
}));

const mounts = vi.hoisted(() => ({ transcript: vi.fn(), player: vi.fn() }));

vi.mock("@/components/dashboard/transcript-view", () => ({
    TranscriptView: ({
        text,
        topics,
    }: ComponentProps<typeof TranscriptView>) => {
        useEffect(() => {
            mounts.transcript();
        }, []);
        return (
            <div>
                {text}
                {topics?.map((topic) => (
                    <p key={topic.title}>{topic.title}</p>
                ))}
            </div>
        );
    },
}));
vi.mock("@/components/dashboard/recording-player", () => ({
    RecordingPlayer: () => {
        useEffect(() => {
            mounts.player();
        }, []);
        return null;
    },
    transcriptPlayback: () => null,
}));
vi.mock("@/components/meetings/recording-agenda", () => ({
    RecordingAgenda: ({
        children,
    }: {
        children: (parts: {
            agenda: ReactNode;
            nextMeeting: ReactNode;
        }) => ReactNode;
    }) => children({ agenda: null, nextMeeting: null }),
}));
vi.mock("@/components/recordings/ai-cost-summary", () => ({
    AiCostSummary: () => null,
}));

const item: Recording = {
    id: "versioned-panels",
    filename: "Planning session",
    duration: 5_000,
    filesize: 1,
    startTime: new Date(0).toISOString(),
    deviceSn: "local",
    hasTranscript: true,
    hasSummary: false,
    view: "private",
};

function transcript(source: string, revision = 1) {
    const text = `${source} transcript ${revision}`;
    return {
        source,
        text,
        language: "en",
        contentVersion: `${source}-${revision}`,
        version: { transcriptionId: source, revision },
        turns: [{ speaker: "speaker_0", startMs: 0, endMs: 5_000, text }],
    } satisfies TranscriptOption & { contentVersion: string };
}

const props = {
    currentRecording: item,
    isCurrentTranscribing: false,
    visibleRecordings: [item],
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

const reviewPhase = {
    state: "waiting",
    reason: "review_pending",
    generation: 1,
    at: item.startTime,
    waitingFor: { kind: "learnReview" },
} as const;
const categorized = {
    state: "done",
    generation: 1,
    at: item.startTime,
} as const;
function projection() {
    return {
        ...processingFixture({
            itemId: item.id,
            kind: "audio",
            legacy: false,
            manualOnly: false,
            phases: { categorize: categorized, learn: reviewPhase },
            profile: null,
            placements: [],
            intents: [],
            outputs: { transcript: true, summary: false, learn: false },
            processAgain: false,
            processAgainReason: null,
            learnFindingsWaiting: 1,
            taskReviewWaiting: 0,
            jobs: { transcription: null, summary: null },
            failures: [],
        }),
        access: {
            shared: false,
            role: "owner" as const,
            contentView: "private" as "private" | "org",
        },
        versions: {
            item: "item-1",
            folders: "folders",
            tasks: "tasks-1",
            title: "title-1",
            transcripts: { plaud: "plaud-1", riffado: "riffado-1" },
            summaries: {},
            learn: { riffado: "run-1" },
            speakers: { riffado: "speakers-1" },
            corrections: {},
            language: "language-1",
        },
    };
}

type Projection = Omit<ReturnType<typeof projection>, "versions"> & {
    versions: NonNullable<ReturnType<typeof processingFixture>["versions"]>;
    recordingMarkers?: ReturnType<typeof processingFixture>["recordingMarkers"];
};
type Reply = (
    url: string,
    options?: RequestInit,
) => Response | Promise<Response> | undefined;

function server(reply?: Reply, initial: Projection = projection()) {
    let current = initial;
    const fetch = vi.fn(async (url: string, options?: RequestInit) => {
        const response = reply?.(url, options);
        if (response) return response;
        if (url.includes("processing=1"))
            return Response.json({ processing: current });
        if (url.includes("content=1")) {
            return Response.json({
                variants: Object.entries(current.versions.transcripts).map(
                    ([source, version]) =>
                        transcript(source, Number(version.split("-").at(-1))),
                ),
                cutAt: null,
                transcriptReapedAt: null,
                correctionVersions: current.versions.corrections,
            });
        }
        if (url.endsWith("/peaks"))
            return Response.json({
                peaks: null,
                cutAt: null,
                audioReapedAt: null,
            });
        if (url.includes("/corrections?"))
            return Response.json({
                correctionScope: current.access.contentView,
                corrections: [],
            });
        if (url.includes("/speakers?"))
            return Response.json({
                speakerScope: current.access.contentView,
                speakers: [],
            });
        return Response.json({
            profiles: [],
            tasks: [],
            proposals: [],
            updates: [],
            matches: [],
        });
    });
    vi.stubGlobal("fetch", fetch);
    return {
        fetch,
        set(next: Projection) {
            current = next;
        },
        async update(next: Projection) {
            current = next;
            await act(async () => invalidateItemProcessing(item.id));
        },
    };
}

afterEach(() => {
    cleanup();
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.clearAllMocks();
});

it("reads each recording part once on a cold open and once when its version changes", async () => {
    const projectionRead = Promise.withResolvers<Response>();
    const initial = projection();
    const base = {
        ...initial,
        outputs: { ...initial.outputs, summary: true },
        versions: {
            ...initial.versions,
            summaries: { riffado: "summary-1" },
            corrections: { riffado: "corrections-1" },
        },
    };
    const api = `/api/recordings/${item.id}`;
    const parts = [
        `${api}/summary?source=riffado`,
        `${api}/corrections?source=riffado`,
        `${api}/speakers?source=riffado`,
        `${api}/language`,
        `${api}/review?source=riffado`,
        `${api}/topics?source=riffado`,
        `${api}/tasks`,
    ];
    const replies = new Map<string, unknown>([
        [
            parts[0],
            { summary: "The schedule is confirmed.", source: "riffado" },
        ],
        [parts[1], { correctionScope: "private", corrections: [] }],
        [parts[2], { speakerScope: "private", speakers: [] }],
        [parts[3], { confirmedLanguage: "cs", canChange: true }],
        [parts[4], review()],
        [parts[5], { topics: [] }],
        [parts[6], { tasks: [], proposals: [], updates: [], matches: [] }],
    ]);
    const inFlight = new Map(
        [parts[0], parts[1], parts[4], parts[5], parts[6]].map((url) => [
            url,
            Promise.withResolvers<Response>(),
        ]),
    );
    let projectionResolved = false;
    const remote = server((url) => {
        if (url.includes("processing=1") && !projectionResolved)
            return projectionRead.promise;
        if (!replies.has(url)) return;
        return inFlight.get(url)?.promise ?? Response.json(replies.get(url));
    }, base);
    const requests = () =>
        parts.map((part) =>
            remote.fetch.mock.calls.filter(([url]) => url === part),
        );

    render(
        <WorkstationDetailPane
            {...props}
            currentRecording={{ ...item, view: undefined, hasSummary: true }}
        />,
    );
    await waitFor(() =>
        expect(requests().map((calls) => calls.length)).toEqual(
            parts.map(() => 1),
        ),
    );
    expect(await screen.findByText("Czech")).toBeTruthy();
    projectionResolved = true;
    await act(async () =>
        projectionRead.resolve(Response.json({ processing: base })),
    );
    expect(requests().map((calls) => calls.length)).toEqual(parts.map(() => 1));
    for (const calls of requests())
        expect(calls[0][1]?.signal?.aborted).toBe(false);
    await act(async () => {
        for (const [url, reply] of inFlight)
            reply.resolve(Response.json(replies.get(url)));
        inFlight.clear();
    });
    expect(await screen.findByText("The schedule is confirmed.")).toBeTruthy();
    expect(requests().map((calls) => calls.length)).toEqual(parts.map(() => 1));

    await remote.update({
        ...base,
        versions: {
            ...base.versions,
            item: "item-2",
            summaries: { riffado: "summary-2" },
            corrections: { riffado: "corrections-2" },
            speakers: { riffado: "speakers-2" },
            language: "language-2",
            learn: { riffado: "run-2" },
            transcripts: { riffado: "riffado-2" },
            tasks: "tasks-2",
        },
    });
    expect(requests().map((calls) => calls.length)).toEqual(parts.map(() => 2));
});

it.each([
    ["the content is read again unchanged", "screenshots", "content=1"],
    ["a change may not concern the item", "check", "processing=1"],
] as const)("reads nothing else when %s", async (_, change, read) => {
    const base = projection();
    const remote = server(undefined, {
        ...base,
        outputs: { ...base.outputs, summary: true },
        versions: {
            ...base.versions,
            summaries: { riffado: "summary-1" },
            corrections: { riffado: "corrections-1" },
        },
    });
    render(<WorkstationDetailPane {...props} />);
    await screen.findByText("riffado transcript 1");
    await act(async () => {});
    const reads = () => {
        const counts: Record<string, number> = {};
        for (const [url] of remote.fetch.mock.calls)
            counts[url] = (counts[url] ?? 0) + 1;
        return counts;
    };
    const before = reads();
    const url = `/api/recordings/${item.id}?${read}`;
    await act(async () => invalidateItemProcessing(item.id, change));
    await act(async () => {});
    expect(reads()).toEqual({ ...before, [url]: before[url] + 1 });
});

it("defaults to Custom during a workflow with Plaud first in the response", async () => {
    server();
    render(<WorkstationDetailPane {...props} />);
    await screen.findByLabelText("Workflow");
    expect(screen.getByText("riffado transcript 1")).toBeTruthy();
});

it("shows the workflow default throughout a cold open with Plaud preferred", async () => {
    let sendProjection!: (response: Response) => void;
    const pending = new Promise<Response>((resolve) => {
        sendProjection = resolve;
    });
    server((url) => (url.includes("processing=1") ? pending : undefined));
    render(<WorkstationDetailPane {...props} />);
    expect(await screen.findByText("riffado transcript 1")).toBeTruthy();
    await act(async () =>
        sendProjection(Response.json({ processing: projection() })),
    );
    expect(screen.getByText("riffado transcript 1")).toBeTruthy();
});

it("keeps the unpicked tab when the workflow finishes during the visit", async () => {
    const remote = server();
    render(<WorkstationDetailPane {...props} />);
    await screen.findByLabelText("Workflow");
    expect(screen.getByText("riffado transcript 1")).toBeTruthy();
    const base = projection();
    await remote.update({
        ...base,
        phases: { categorize: categorized },
        steps: {
            ...base.steps,
            learn: {
                ...base.steps.learn,
                state: "done",
                waitingFor: null,
                actions: [],
            },
        },
    });
    expect(screen.queryByLabelText("Workflow")).toBeNull();
    expect(screen.getByText("riffado transcript 1")).toBeTruthy();
});

it("keeps the settings default when a workflow starts after the first projection", async () => {
    const base = projection();
    const remote = server(undefined, { ...base, legacy: true });
    render(<WorkstationDetailPane {...props} />);
    expect(await screen.findByText("plaud transcript 1")).toBeTruthy();
    await remote.update(base);
    expect(await screen.findByLabelText("Workflow")).toBeTruthy();
    expect(screen.getByText("plaud transcript 1")).toBeTruthy();
});

it.each([
    false,
    true,
])("follows the first higher-ranked transcript once per visit (workflow finished %s)", async (finished) => {
    const base = projection();
    const initial = {
        ...base,
        versions: { ...base.versions, transcripts: { plaud: "plaud-1" } },
    };
    const remote = server(undefined, initial);
    render(<WorkstationDetailPane {...props} />);
    expect(await screen.findByText("plaud transcript 1")).toBeTruthy();

    const updated = { ...base, legacy: finished };
    await remote.update(updated);
    expect(screen.getByText("riffado transcript 1")).toBeTruthy();

    await remote.update({ ...updated, versions: initial.versions });
    expect(screen.getByText("plaud transcript 1")).toBeTruthy();
    await remote.update(updated);
    expect(screen.getByText("plaud transcript 1")).toBeTruthy();
});

it("keeps the picked Plaud tab when Custom disappears and returns during a workflow", async () => {
    const base = projection();
    const remote = server(undefined, base);
    render(<WorkstationDetailPane {...props} />);
    await screen.findByLabelText("Workflow");
    expect(screen.getByText("riffado transcript 1")).toBeTruthy();
    fireEvent.click(screen.getByText("Plaud", { selector: "button" }));
    expect(screen.getByText("plaud transcript 1")).toBeTruthy();

    await remote.update({
        ...base,
        versions: { ...base.versions, transcripts: { plaud: "plaud-1" } },
    });
    await remote.update(base);
    expect(screen.getByText("plaud transcript 1")).toBeTruthy();
});

it("keeps the Plaud setting when Custom arrives without a workflow", async () => {
    const base = { ...projection(), legacy: true };
    const remote = server(undefined, {
        ...base,
        versions: { ...base.versions, transcripts: { plaud: "plaud-1" } },
    });
    render(<WorkstationDetailPane {...props} />);
    await act(async () => {});
    expect(screen.queryByLabelText("Workflow")).toBeNull();
    expect(screen.getByText("plaud transcript 1")).toBeTruthy();

    await remote.update(base);
    expect(screen.queryByLabelText("Workflow")).toBeNull();
    expect(screen.getByText("plaud transcript 1")).toBeTruthy();
});

it("switches to the transcript targeted by a workflow review", async () => {
    server();
    render(<WorkstationDetailPane {...props} />);
    const workflow = within(await screen.findByLabelText("Workflow"));
    fireEvent.click(screen.getByText("Plaud", { selector: "button" }));
    expect(screen.getByText("plaud transcript 1")).toBeTruthy();
    fireEvent.click(workflow.getByRole("button", { name: /review/i }));
    expect(screen.getByText("riffado transcript 1")).toBeTruthy();
});

it("opens the Plaud Learn review while Custom is the preferred transcript", async () => {
    const base = projection();
    server(
        (url) =>
            url.includes("/review?source=plaud")
                ? Response.json(review("Plaud proposal"))
                : undefined,
        {
            ...base,
            phases: {
                ...base.phases,
                learn: {
                    ...reviewPhase,
                    inputs: {
                        contentId: "plaud",
                        contentRevision: 1,
                        contentSourceId: "plaud",
                    },
                },
            },
        },
    );
    render(<WorkstationDetailPane {...props} />);
    const workflow = within(await screen.findByLabelText("Workflow"));
    expect(screen.getByText("riffado transcript 1")).toBeTruthy();
    fireEvent.click(workflow.getByRole("button", { name: /review/i }));
    expect(screen.getByText("plaud transcript 1")).toBeTruthy();
    expect(await screen.findByText(/Plaud proposal/)).toBeTruthy();
});

it("enables the Learn review action when the pending content read resolves", async () => {
    const queued = Promise.withResolvers<Response>();
    const base = projection();
    server(
        (url) => {
            if (url.includes("content=1")) return queued.promise;
            if (url.includes("/review?source=plaud"))
                return Response.json(review("Queued review"));
        },
        {
            ...base,
            phases: {
                ...base.phases,
                learn: {
                    ...reviewPhase,
                    inputs: {
                        contentId: "plaud",
                        contentRevision: 1,
                        contentSourceId: "plaud",
                    },
                },
            },
        },
    );
    render(<WorkstationDetailPane {...props} />);
    const workflow = within(await screen.findByLabelText("Workflow"));
    expect(screen.getByText("Loading…")).toBeTruthy();
    expect(
        workflow.getByRole<HTMLButtonElement>("button", {
            name: /review.*loading/i,
        }).disabled,
    ).toBe(true);
    await act(async () =>
        queued.resolve(
            Response.json({
                variants: [transcript("plaud"), transcript("riffado")],
                cutAt: null,
                transcriptReapedAt: null,
            }),
        ),
    );
    fireEvent.click(workflow.getByRole("button", { name: /review/i }));
    expect(await screen.findByText(/Queued review/)).toBeTruthy();
});

it("disables the workflow Summarize action until the transcript can be read", async () => {
    const pending = Promise.withResolvers<Response>();
    const base = projection();
    const awaitingSummary = processingFixture({
        ...base,
        phases: {
            categorize: categorized,
            learn: categorized,
            summary: {
                ...categorized,
                steps: {
                    summary: {
                        ...categorized,
                        state: "skipped",
                        reason: "no_provider",
                        contentId: "riffado",
                        contentRevision: 1,
                    },
                },
            },
        },
        learnFindingsWaiting: 0,
    });
    let transcriptReply: Promise<Response> | undefined = pending.promise;
    server(
        (url) => {
            if (url.includes("content=1")) return transcriptReply;
        },
        { ...awaitingSummary, access: base.access, versions: base.versions },
    );

    render(<WorkstationDetailPane {...props} />);
    const workflow = within(await screen.findByLabelText("Workflow"));
    expect(
        workflow.getByRole<HTMLButtonElement>("button", {
            name: /summarize.*loading/i,
        }).disabled,
    ).toBe(true);

    await act(async () => pending.resolve(new Response(null, { status: 500 })));
    expect(
        workflow.getByRole<HTMLButtonElement>("button", {
            name: /summarize.*unavailable/i,
        }).disabled,
    ).toBe(true);

    transcriptReply = undefined;
    fireEvent.click(
        within(screen.getByRole("alert")).getByRole("button", {
            name: "Retry",
        }),
    );
    expect(
        (
            await workflow.findByRole<HTMLButtonElement>("button", {
                name: "Summarize",
            })
        ).disabled,
    ).toBe(false);
});

it("keeps an available summary readable while a newer transcript read fails", async () => {
    const pending = Promise.withResolvers<Response>();
    const base = projection();
    const available = {
        ...base,
        outputs: { ...base.outputs, summary: true },
        versions: { ...base.versions, summaries: { riffado: "summary-1" } },
    };
    const summary = "The schedule is confirmed.";
    let transcriptReply: Promise<Response> | undefined;
    const remote = server((url) => {
        if (url.includes("content=1")) return transcriptReply;
        if (url.includes("/summary?source=riffado"))
            return Response.json({ summary, source: "riffado" });
    }, available);
    render(
        <WorkstationDetailPane
            {...props}
            itemLinkQuery={`recording=${item.id}&widget=summary`}
        />,
    );
    expect(await screen.findByText(summary)).toBeTruthy();

    transcriptReply = pending.promise;
    await remote.update({
        ...available,
        versions: {
            ...available.versions,
            item: "item-2",
            transcripts: {
                ...available.versions.transcripts,
                riffado: "riffado-2",
            },
        },
    });
    expect(screen.getByText(summary)).toBeTruthy();
    await act(async () => pending.resolve(new Response(null, { status: 500 })));
    expect(screen.getByRole("alert").textContent).toContain("Unavailable");
    expect(screen.getByText(summary)).toBeTruthy();
});

it("folds finished sections by the answer read on entering and by nothing after it", async () => {
    const running = projection();
    const finished = {
        ...running,
        ...processingFixture({
            ...running,
            phases: { categorize: categorized, learn: categorized },
            outputs: { transcript: true, summary: false, learn: true },
            learnFindingsWaiting: 0,
        }),
        access: running.access,
        versions: { ...running.versions, item: "item-2" },
    };
    const queue = new ItemOperationQueue(item.id);
    queue.acceptRead(running, []);
    const answer = Promise.withResolvers<Response>();
    let entering: Promise<Response> | undefined = answer.promise;
    const remote = server(
        (url) => (url.includes("processing=1") ? entering : undefined),
        finished,
    );
    render(<WorkstationDetailPane {...props} operationQueue={queue} />);
    const text = await screen.findByText("riffado transcript 1");
    expect(text.closest("[hidden]")).not.toBeNull();
    entering = undefined;
    await act(async () =>
        answer.resolve(Response.json({ processing: finished })),
    );
    expect(text.closest("[hidden]")).toBeNull();

    await remote.update({
        ...running,
        versions: { ...running.versions, item: "item-3" },
    });
    expect(screen.getByLabelText("Workflow")).toBeTruthy();
    expect(text.isConnected).toBe(true);
    expect(text.closest("[hidden]")).toBeNull();
});

it.each([
    ["a folder change", { folders: "folders-2" }],
    ["a return to the tab", undefined],
    [
        "a summary made elsewhere",
        { item: "item-2", summaries: { riffado: "summary-2" } },
    ],
])("keeps unsaved text, the scroll position, the player and an open dialog through %s", async (_, versions) => {
    const base = projection();
    const summarized = {
        ...base,
        outputs: { ...base.outputs, summary: true },
        versions: { ...base.versions, summaries: { riffado: "summary-1" } },
    };
    const remote = server((url) => {
        if (url.includes("/summary?source=riffado"))
            return Response.json({
                summaryId: "summary",
                revision: 1,
                summary: "The schedule is confirmed.",
                keyPoints: [],
                actionItems: [],
                source: "riffado",
                canEditSummary: true,
            });
    }, summarized);
    render(
        <WorkstationDetailPane
            {...props}
            itemLinkQuery={`recording=${item.id}&widget=summary`}
        />,
    );
    await screen.findByText("The schedule is confirmed.");
    fireEvent.click(screen.getByRole("button", { name: "Edit summary" }));
    const draft = screen.getByLabelText<HTMLTextAreaElement>(/Summary text/);
    fireEvent.change(draft, { target: { value: "My unsaved wording" } });
    const transcriptSection = screen.getByRole("region", {
        name: "Transcript content",
        hidden: true,
    });
    transcriptSection.scrollTop = 120;
    fireEvent.click(
        screen.getByRole("button", { name: "Re-transcribe", hidden: true }),
    );
    const dialog = screen.getByRole("alertdialog");

    const readsBefore = remote.fetch.mock.calls.length;
    if (versions)
        await remote.update({
            ...summarized,
            versions: { ...summarized.versions, ...versions },
        });
    else
        await act(async () => {
            document.dispatchEvent(new Event("visibilitychange"));
            window.dispatchEvent(new Event("focus"));
        });
    await waitFor(() =>
        expect(remote.fetch.mock.calls.length).toBeGreaterThan(readsBefore),
    );
    await act(async () => {});

    expect(draft.isConnected).toBe(true);
    expect(draft.value).toBe("My unsaved wording");
    expect(transcriptSection.isConnected).toBe(true);
    expect(transcriptSection.scrollTop).toBe(120);
    expect(dialog.isConnected).toBe(true);
    expect(mounts.player).toHaveBeenCalledOnce();
    expect(mounts.transcript).toHaveBeenCalledOnce();
});

const opened = (name: "transcript" | "summary") =>
    screen.queryByRole("button", { name: `Collapse ${name}` }) !== null;

function summaryDone(waiting = true) {
    const base = projection();
    return {
        ...base,
        ...processingFixture({
            ...base,
            phases: {
                categorize: categorized,
                transcribe: categorized,
                learn: categorized,
                summary: categorized,
                taskReview: waiting
                    ? { ...categorized, state: "waiting" as const }
                    : categorized,
            },
            outputs: { transcript: true, summary: true, learn: true },
            learnFindingsWaiting: 0,
            taskReviewWaiting: waiting ? 1 : 0,
        }),
        access: base.access,
        versions: { ...base.versions, summaries: { riffado: "summary-1" } },
    };
}

const savedSummary = (url: string) =>
    url.includes("/summary?source=")
        ? Response.json({
              summary: "The schedule is confirmed.",
              source: new URL(url, "http://localhost").searchParams.get(
                  "source",
              ),
          })
        : undefined;

it("decides on a phone when the item is opened from the list, every time", async () => {
    const unfinished = {
        ...projection(),
        ...processingFixture({
            ...projection(),
            phases: {
                categorize: categorized,
                transcribe: { ...categorized, state: "running" },
            },
            jobs: { transcription: "running", summary: null },
            learnFindingsWaiting: 0,
        }),
        access: projection().access,
        versions: projection().versions,
    };
    const remote = server(savedSummary, unfinished);
    const pane = (detailVisible: boolean) => (
        <WorkstationDetailPane
            {...props}
            hiddenOnMobile={!detailVisible}
            detailVisible={detailVisible}
        />
    );
    const view = render(pane(false));
    await waitFor(() =>
        expect(remote.fetch.mock.calls.length).toBeGreaterThan(0),
    );
    await remote.update({
        ...summaryDone(),
        versions: { ...summaryDone().versions, item: "item-2" },
    });

    view.rerender(pane(true));
    await screen.findByRole("button", { name: "View transcript" });
    await screen.findByRole("button", { name: "View summary" });
    fireEvent.click(screen.getByRole("button", { name: "View transcript" }));
    expect(opened("transcript")).toBe(true);

    view.rerender(pane(false));
    view.rerender(pane(true));
    expect(opened("transcript")).toBe(false);
    expect(opened("summary")).toBe(false);
});

it("opens a summary that first appears finished during the visit", async () => {
    const remote = server(savedSummary);
    render(<WorkstationDetailPane {...props} />);
    await screen.findByLabelText("Workflow");
    expect(screen.queryByRole("heading", { name: /^Summary/ })).toBeNull();
    await remote.update({
        ...summaryDone(),
        versions: { ...summaryDone().versions, item: "item-2" },
    });
    expect(screen.getByLabelText("Workflow")).toBeTruthy();
    expect(await screen.findByText("The schedule is confirmed.")).toBeTruthy();
    expect(opened("summary")).toBe(true);
});

it("keeps the person's choice through a cut and shows no run line for the lost summary", async () => {
    const cutAt = "2026-12-01T09:00:00.000Z";
    const projectionRead = Promise.withResolvers<Response>();
    let cut = false;
    const remote = server((url) => {
        if (!cut) return savedSummary(url);
        if (url.includes("processing=1"))
            return projectionRead.promise.then((answer) => answer.clone());
        if (url.includes("content=1"))
            return Response.json({
                variants: [transcript("plaud"), transcript("riffado")],
                cutAt,
                transcriptReapedAt: null,
                correctionVersions: {},
            });
        if (url.includes("/summary?source="))
            return Response.json({ summary: null });
    }, summaryDone(false));
    render(<WorkstationDetailPane {...props} />);
    await screen.findByText("The schedule is confirmed.");
    fireEvent.click(screen.getByRole("button", { name: "Collapse summary" }));

    cut = true;
    await act(async () => invalidateItemProcessing(item.id, "clear"));
    await act(async () =>
        projectionRead.resolve(
            Response.json({
                processing: {
                    ...projection(),
                    recordingMarkers: {
                        cutAt,
                        audioReapedAt: null,
                        transcriptReapedAt: null,
                    },
                    versions: { ...projection().versions, item: "item-2" },
                },
            }),
        ),
    );
    const heading = await screen.findByRole("heading", { name: /^Summary/ });
    expect(heading.closest("[data-workflow-widget-line]")).toBeNull();

    cut = false;
    await remote.update({
        ...summaryDone(false),
        versions: { ...summaryDone(false).versions, item: "item-3" },
    });
    expect(
        await screen.findByRole("button", { name: "Expand summary" }),
    ).toBeTruthy();
});

it("keeps the summary's place through a cut without the old text", async () => {
    const base = projection();
    const summarized = {
        ...base,
        outputs: { ...base.outputs, summary: true },
        versions: { ...base.versions, summaries: { riffado: "summary-1" } },
    };
    const pending = Promise.withResolvers<Response>();
    let cut = false;
    const remote = server((url) => {
        if (url.includes("content=1") && cut)
            return pending.promise.then((response) => response.clone());
        if (url.includes("/summary?source=riffado"))
            return cut
                ? new Promise<Response>(() => {})
                : Response.json({
                      summary: "The schedule is confirmed.",
                      source: "riffado",
                  });
    }, summarized);
    render(<WorkstationDetailPane {...props} />);
    const old = await screen.findByText("The schedule is confirmed.");
    const place = () => screen.getByRole("heading", { name: /^Summary/ });
    expect(place()).toBeTruthy();

    cut = true;
    remote.set({
        ...base,
        recordingMarkers: {
            cutAt: "2026-12-01T09:00:00.000Z",
            audioReapedAt: null,
            transcriptReapedAt: null,
        },
        versions: { ...base.versions, item: "item-2" },
    });
    await act(async () => invalidateItemProcessing(item.id, "clear"));
    expect(old.isConnected).toBe(false);
    expect(place()).toBeTruthy();
    await act(async () =>
        pending.resolve(
            Response.json({
                variants: [transcript("plaud"), transcript("riffado")],
                cutAt: "2026-12-01T09:00:00.000Z",
                transcriptReapedAt: null,
                correctionVersions: {},
            }),
        ),
    );
    expect(await screen.findByText("riffado transcript 1")).toBeTruthy();
    expect(place()).toBeTruthy();
});

it("refreshes once for a newer title and renders the title from RSC props", async () => {
    const base = projection();
    const remote = server();
    const refresh = vi.fn();
    const row = { ...item, titleVersion: "title-1" };
    const renderRow = (recording: Recording) => (
        <WorkstationDetailPane
            {...props}
            currentRecording={recording}
            onArtifactsChanged={refresh}
        />
    );
    const view = render(renderRow(row));
    await screen.findByLabelText("Workflow");
    expect(refresh).not.toHaveBeenCalled();
    const newer = {
        ...base,
        versions: { ...base.versions, title: "title-2", item: "item-2" },
    };
    await remote.update(newer);
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(screen.getByText(item.filename)).toBeTruthy();
    await remote.update(newer);
    expect(refresh).toHaveBeenCalledTimes(1);
    view.rerender(
        renderRow({
            ...row,
            titleVersion: "title-2",
            filename: "Updated title",
        }),
    );
    expect(screen.getByText("Updated title")).toBeTruthy();
    expect(refresh).toHaveBeenCalledTimes(1);
});

it("keeps a picked tab and the card instance through a first summary, revision signal and row swap", async () => {
    server();
    const view = render(<WorkstationDetailPane {...props} />);
    await screen.findByLabelText("Workflow");
    fireEvent.click(screen.getByText("Plaud", { selector: "button" }));
    expect(screen.getByText("plaud transcript 1")).toBeTruthy();
    view.rerender(
        <WorkstationDetailPane
            {...props}
            currentRecording={{ ...item, hasSummary: true }}
            organizationEventRevision={1}
        />,
    );
    expect(screen.getByText("plaud transcript 1")).toBeTruthy();
    view.rerender(
        <WorkstationDetailPane
            {...props}
            currentRecording={{ ...item, hasSummary: true, view: "org" }}
            organizationEventRevision={1}
        />,
    );
    expect(await screen.findByText("plaud transcript 1")).toBeTruthy();
    expect(mounts.player).toHaveBeenCalledTimes(1);
});

it("starts from the workflow default when the same recording is reopened", async () => {
    const remote = server();
    const view = render(<WorkstationDetailPane {...props} />);
    await screen.findByLabelText("Workflow");
    fireEvent.click(screen.getByText("Plaud", { selector: "button" }));
    expect(screen.getByText("plaud transcript 1")).toBeTruthy();
    const other = { ...item, id: "other-item", filename: "Other recording" };
    remote.set({ ...projection(), itemId: other.id });
    view.rerender(
        <WorkstationDetailPane {...props} currentRecording={other} />,
    );
    await screen.findByText(other.filename);
    remote.set(projection());
    view.rerender(<WorkstationDetailPane {...props} />);
    expect(await screen.findByText("riffado transcript 1")).toBeTruthy();
    expect(mounts.player).toHaveBeenCalledTimes(1);
});

it("replaces a private topic read on an Organization row swap", async () => {
    const privateTopic = { title: "Private topic", fromMs: 0, toMs: 4_000 };
    const orgTopic = { ...privateTopic, title: "Organization topic" };
    const remote = server((url) =>
        url.includes("/topics?")
            ? Response.json({
                  topics: [url.includes("view=org") ? orgTopic : privateTopic],
              })
            : undefined,
    );
    const options = {
        ...props,
    };
    const rendered = render(<WorkstationDetailPane {...options} />);
    expect(await screen.findAllByText(privateTopic.title)).toHaveLength(2);
    const base = projection();
    remote.set({
        ...base,
        access: { ...base.access, shared: true, contentView: "org" },
    });
    rendered.rerender(
        <WorkstationDetailPane
            {...options}
            currentRecording={{ ...item, view: "org" }}
        />,
    );
    await waitFor(() =>
        expect(screen.getAllByText(orgTopic.title)).toHaveLength(2),
    );
    expect(screen.queryByText(privateTopic.title)).toBeNull();
});

function review(id?: string) {
    return {
        run: id ? { id, status: "ready" } : null,
        available: true,
        names: {},
        types: {},
        relations: {},
        items: id
            ? [
                  {
                      id,
                      kind: "correction",
                      preTicked: true,
                      decision: null,
                      choice: null,
                      version: 0,
                      dependsOnLabel: null,
                      payload: {
                          kind: "correct",
                          heard: id,
                          replacement: "Roadmap",
                          anchors: [{ turnIndex: 0, charStart: 0, charEnd: 3 }],
                      },
                  },
              ]
            : [],
    };
}

it("holds Learn on the displayed revision until the new transcript read settles", async () => {
    let answer = review("old proposal");
    let pending: ReturnType<typeof Promise.withResolvers<Response>> | undefined;
    const refresh = vi.fn();
    const base = projection();
    const initial = {
        ...base,
        versions: { ...base.versions, transcripts: { riffado: "riffado-1" } },
    };
    const remote = server((url) => {
        if (url.includes("/review?")) return Response.json(answer);
        if (url.includes("content=1")) return pending?.promise;
    }, initial);
    render(<WorkstationDetailPane {...props} onArtifactsChanged={refresh} />);
    expect(await screen.findByText("riffado transcript 1")).toBeTruthy();
    act(() => openWidget(`recording-learn-review-${item.id}`, "riffado"));
    expect(await screen.findByText(/old proposal/)).toBeTruthy();
    const reads = () =>
        remote.fetch.mock.calls.filter(([url]) => url.includes("/review?"))
            .length;
    const before = reads();
    pending = Promise.withResolvers<Response>();
    answer = review("new proposal");
    await remote.update({
        ...initial,
        versions: {
            ...initial.versions,
            item: "item-2",
            transcripts: { riffado: "riffado-2" },
            learn: { riffado: "run-2" },
        },
    });
    expect(reads()).toBe(before);
    expect(screen.getByText("riffado transcript 1")).toBeTruthy();
    await act(async () =>
        pending?.resolve(
            Response.json({
                variants: [transcript("riffado", 2)],
                cutAt: null,
                transcriptReapedAt: null,
            }),
        ),
    );
    expect(await screen.findByText("riffado transcript 2")).toBeTruthy();
    expect(await screen.findByText(/new proposal/)).toBeTruthy();
    expect(screen.queryByText(/old proposal/)).toBeNull();
    expect(refresh).not.toHaveBeenCalled();
});

it("uses the content endpoint after a speaker revision mismatch", async () => {
    const base = projection();
    const newer = {
        ...base,
        versions: {
            ...base.versions,
            item: "item-2",
            transcripts: { ...base.versions.transcripts, riffado: "riffado-2" },
        },
    };
    const refresh = vi.fn();
    const remote = server((url) => {
        if (url.includes("/speakers?source=riffado")) {
            remote.set(newer);
            return Response.json({
                speakerScope: "private",
                transcriptionId: "riffado",
                revision: 2,
                speakers: [],
            });
        }
    });
    render(<WorkstationDetailPane {...props} onArtifactsChanged={refresh} />);
    expect(await screen.findByText("riffado transcript 2")).toBeTruthy();
    expect(refresh).not.toHaveBeenCalled();
});

it("waits for a Learn draft before applying a version-triggered reload", async () => {
    const original = review("Road map");
    let answer = original;
    let finishDraft: ((response: Response) => void) | undefined;
    const pending = new Promise<Response>((resolve) => {
        finishDraft = resolve;
    });
    const remote = server((url, init) => {
        if (url.includes("/review/items/") && init?.method === "PATCH")
            return pending;
        if (url.includes("/review?")) return Response.json(answer);
    });
    render(<WorkstationDetailPane {...props} />);
    await screen.findByLabelText("Workflow");
    act(() => openWidget(`recording-learn-review-${item.id}`, "riffado"));
    const checkbox = await screen.findByRole<HTMLInputElement>("checkbox", {
        name: "Correct Road map",
    });
    expect(checkbox.checked).toBe(true);
    fireEvent.click(checkbox);
    await waitFor(() =>
        expect(
            remote.fetch.mock.calls.some(([url]) =>
                url.includes("/review/items/"),
            ),
        ).toBe(true),
    );

    const reads = () =>
        remote.fetch.mock.calls.filter(([url]) => url.includes("/review?"))
            .length;
    const before = reads();
    const base = projection();
    await remote.update({
        ...base,
        versions: { ...base.versions, learn: { riffado: "run-updated" } },
    });
    expect(reads()).toBe(before);
    answer = {
        ...original,
        items: original.items.map((proposal) => ({
            ...proposal,
            preTicked: false,
            version: 1,
        })),
    };
    await act(async () => finishDraft?.(Response.json({ version: 1 })));
    expect(reads()).toBe(before + 1);
    expect(checkbox.checked).toBe(false);
});

it("refetches speaker names and language on their versions and retains them on errors", async () => {
    let name = "Jitka Dvořáková";
    let language = "cs";
    let fail = false;
    const remote = server((url) => {
        if (url.includes("/speakers?"))
            return fail
                ? new Response(null, { status: 500 })
                : Response.json({
                      speakerScope: "private",
                      speakers: [
                          {
                              label: "speaker_0",
                              personId: "person",
                              personName: name,
                              status: "confirmed",
                          },
                      ],
                  });
        if (url.endsWith("/language"))
            return fail
                ? new Response(null, { status: 500 })
                : Response.json({
                      confirmedLanguage: language,
                      canChange: true,
                  });
    });
    render(<WorkstationDetailPane {...props} />);
    expect(await screen.findByText(name)).toBeTruthy();
    expect(await screen.findByText("Czech")).toBeTruthy();
    const next = (n: number) => {
        const base = projection();
        return {
            ...base,
            versions: {
                ...base.versions,
                item: `item-${n}`,
                speakers: { riffado: `speakers-${n}` },
                language: `language-${n}`,
            },
        };
    };
    name = "Eva Nováková";
    language = "de";
    await remote.update(next(2));
    expect(await screen.findByText(name)).toBeTruthy();
    expect(await screen.findByText("German")).toBeTruthy();
    const count = (part: string) =>
        remote.fetch.mock.calls.filter(([url]) => url.includes(part)).length;
    const before = [count("/speakers?"), count("/language")];
    fail = true;
    await remote.update(next(3));
    expect([count("/speakers?"), count("/language")]).toEqual(
        before.map((n) => n + 1),
    );
    expect(screen.getByText(name)).toBeTruthy();
    expect(screen.getByText("German")).toBeTruthy();
});

it("keeps summary speaker names when the same source is read independently of the tab", async () => {
    let name = "Jitka Dvořáková";
    let fail = false;
    const base = projection();
    const initial = { ...base, outputs: { ...base.outputs, summary: true } };
    const remote = server((url) => {
        if (url.includes("/summary?source=riffado"))
            return Response.json({
                summary: "### Attendees\n\n- Speaker 0 — leads the meeting",
                source: "riffado",
            });
        if (url.includes("/speakers?source=riffado"))
            return fail
                ? new Response(null, { status: 500 })
                : Response.json({
                      speakerScope: "private",
                      speakers: [
                          {
                              label: "speaker_0",
                              personId: "person",
                              personName: name,
                              status: "confirmed",
                          },
                      ],
                  });
    }, initial);
    render(
        <WorkstationDetailPane
            {...props}
            itemLinkQuery={`recording=${item.id}&widget=summary`}
        />,
    );
    const summaryLine = await screen.findByText(/leads the meeting/);
    await waitFor(() => expect(summaryLine.textContent).toContain(name));
    fail = true;
    fireEvent.click(
        within(
            screen.getByLabelText("Transcript source", {
                selector: "fieldset",
            }),
        ).getByText("Plaud"),
    );
    expect(screen.getByText(/leads the meeting/).textContent).toContain(name);
    name = "Eva Nováková";
    fail = false;
    await remote.update({
        ...initial,
        versions: { ...base.versions, speakers: { riffado: "speakers-2" } },
    });
    await waitFor(() =>
        expect(screen.getByText(/leads the meeting/).textContent).toContain(
            name,
        ),
    );
});

it("refetches task review on its version and keeps the data on an error", async () => {
    let changed = false;
    let fail = false;
    const remote = server((url) =>
        url.endsWith("/tasks")
            ? fail
                ? new Response(null, { status: 500 })
                : Response.json({
                      tasks: [],
                      proposals: [],
                      updates: [],
                      matches: [],
                      taskReviewChanged: changed,
                  })
            : undefined,
    );
    const { result } = renderHook(() => useRecordingTasks(item.id, 0), {
        wrapper: ({ children }) => (
            <NextIntlClientProvider locale="en" timeZone="UTC">
                <ItemDetailProvider itemId={item.id} kind="audio" isOwn>
                    {children}
                </ItemDetailProvider>
            </NextIntlClientProvider>
        ),
    });
    await waitFor(() =>
        expect(result.current.data?.taskReviewChanged).toBe(false),
    );
    const base = projection();
    changed = true;
    await remote.update({
        ...base,
        versions: { ...base.versions, tasks: "tasks-2" },
    });
    expect(result.current.data?.taskReviewChanged).toBe(true);
    fail = true;
    await remote.update({
        ...base,
        versions: { ...base.versions, tasks: "tasks-3" },
    });
    expect(result.current.failed).toBe(true);
    expect(result.current.data?.taskReviewChanged).toBe(true);
});

it.each([
    false,
    true,
])("moves the workflow strip within five seconds of filing (stale write projection %s)", async (stale) => {
    vi.useFakeTimers();
    const base = projection();
    const {
        steps: _steps,
        nextCheckAt: _at,
        nextCheckInMs: _delay,
        ...input
    } = base;
    const pending = projectProcessing(input, [], {
        advancePending: true,
        canFile: true,
        canChange: true,
    });
    const advanced = {
        ...base,
        steps: {
            ...base.steps,
            learn: {
                ...base.steps.learn,
                state: "running" as const,
                waitingFor: null,
            },
        },
    };
    const folder: RecordingFolder = {
        id: "file-here",
        parentId: null,
        name: "Notes",
        kind: "custom",
        scope: "personal",
        sortOrder: 0,
        version: 1,
    };
    const queue = new ItemOperationQueue(item.id);
    const remote = server((url, request) => {
        if (url.endsWith("/folders") && request?.method === "POST") {
            remote.set({
                ...pending,
                versions: base.versions,
                access: base.access,
            });
            return Response.json(
                stale
                    ? { placement: "filed", processingStale: true }
                    : { placement: "filed", processing: pending },
            );
        }
    });
    render(
        <WorkstationDetailPane
            {...props}
            folders={[folder]}
            operationQueue={queue}
            onAddToFolder={async (id, folderId) => {
                await queue.enqueueOperation({
                    write: async () =>
                        itemOperationResult(
                            await fetch(`/api/recordings/${id}/folders`, {
                                method: "POST",
                                body: JSON.stringify({ folderId }),
                            }),
                        ),
                });
            }}
        />,
    );
    await act(async () => {});
    const workflow = () => within(screen.getByLabelText("Workflow"));
    const original = workflow().getByRole("button", { name: /review/i });
    fireEvent.click(screen.getByRole("combobox", { name: "Add to folder" }));
    fireEvent.click(screen.getByRole("option", { name: "Notes" }));
    await act(async () => {});
    expect(remote.fetch).toHaveBeenCalledWith(
        `/api/recordings/${item.id}/folders`,
        expect.objectContaining({ method: "POST" }),
    );
    expect(workflow().getByRole("button", { name: /review/i })).toBe(original);
    await act(async () => vi.advanceTimersByTimeAsync(2_000));
    remote.set(advanced);
    await act(async () => vi.advanceTimersByTimeAsync(3_000));
    expect(workflow().queryByRole("button", { name: /review/i })).toBeNull();
});
