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
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ItemProcessingPresentation } from "@/lib/pipeline/presentation";
import { processingFixture } from "@/tests/pipeline/processing-fixture";
import { SummaryWidgetWithSection } from "@/tests/summary/summary-widget-with-section";

const followUps = vi.hoisted(() => ({ held: false, correcting: false }));

vi.mock("next-intl", () => ({
    useLocale: () => "en",
    useExtracted: () => (text: string, values?: Record<string, unknown>) =>
        Object.entries(values ?? {}).reduce(
            (result, [key, value]) => result.replace(`{${key}}`, String(value)),
            text,
        ),
}));
vi.mock("sonner", () => ({
    toast: { error: vi.fn(), success: vi.fn(), warning: vi.fn() },
}));
vi.mock("@/components/dashboard/transcript-view", () => ({
    TranscriptView: () => <div>Transcript body</div>,
}));
vi.mock("@/components/dashboard/transcribe-in-browser-button", () => ({
    TranscribeInBrowserButton: () => null,
}));
vi.mock("@/components/dashboard/markdown-actions", () => ({
    MarkdownActions: () => null,
}));
vi.mock("@/components/people/speaker-tags", () => ({
    SpeakerTags: () => null,
    confirmedAttributions: () => ({}),
}));
vi.mock("@/components/tasks/use-recording-tasks", () => ({
    useRecordingTasks: () => ({}),
}));
vi.mock("@/components/tasks/recording-tasks", () => ({
    RecordingTasks: () => null,
}));
vi.mock("@/components/tasks/task-review-dialog", () => ({
    TaskReviewLink: () => null,
}));
vi.mock("@/hooks/use-transcript-topics", () => ({
    useTranscriptTopics: () => ({
        topics: null,
        detecting: false,
        detect: vi.fn(),
    }),
}));
vi.mock("@/hooks/use-learn-follow-ups", () => ({
    useLearnFollowUps: () => ({
        held: followUps.held,
        correcting: followUps.correcting,
        follow: vi.fn(),
    }),
}));

import { TranscriptionPanel } from "@/components/dashboard/transcription-panel";
import * as SelectComponents from "@/components/ui/select";
import { useTranscriptionSummary } from "@/hooks/use-transcription-summary";

function processing(
    overrides: Partial<ItemProcessingPresentation> = {},
): ItemProcessingPresentation {
    return processingFixture({
        itemId: "recording-1",
        kind: "audio",
        legacy: false,
        manualOnly: false,
        phases: {
            categorize: {
                state: "done",
                generation: 1,
                at: "2026-10-18T00:00:00.000Z",
            },
            transcribe: {
                state: "done",
                generation: 1,
                at: "2026-10-18T00:01:00.000Z",
            },
            learn: {
                state: "done",
                generation: 1,
                at: "2026-10-18T00:02:00.000Z",
            },
            summary: {
                state: "pending",
                generation: 1,
                at: "2026-10-18T00:03:00.000Z",
            },
        },
        profile: {
            id: "interview-profile",
            name: "Interviews",
            scope: "personal",
            revisionId: "revision-1",
            automatic: {
                transcribe: true,
                learn: true,
                summary: false,
                taskReview: false,
            },
        },
        placements: [],
        intents: [],
        outputs: { transcript: true, learn: true, summary: false },
        processAgain: false,
        processAgainReason: null,
        learnFindingsWaiting: 0,
        latestLearnRun: null,
        taskReviewWaiting: 0,
        jobs: { transcription: null, summary: null },
        failures: [],
        ...overrides,
    });
}

function renderSummary(processingState: ItemProcessingPresentation) {
    return render(
        <TranscriptionPanel
            recording={{
                id: "recording-1",
                filename: "Interview.ogg",
                duration: 60_000,
                filesize: 1024,
                startTime: new Date(0).toISOString(),
                deviceSn: "local",
                kind: "audio",
            }}
            transcripts={[
                {
                    source: "riffado",
                    text: "Interview transcript",
                    provider: "OpenAI",
                    model: "whisper-1",
                },
            ]}
            isTranscribing={false}
            onTranscribe={vi.fn()}
            processing={processingState}
        />,
    );
}

describe("per-run summary profile picker", () => {
    let requests: Array<{ url: string; method: string; body: unknown }>;
    let itemProfileId: string | null;
    let itemProfileSource: "folder" | "manual" | undefined;
    let profiles: Array<Record<string, unknown>>;
    let summaryProfileId: string | null;

    beforeEach(() => {
        requests = [];
        summaryProfileId = null;
        followUps.held = false;
        followUps.correcting = false;
        itemProfileId = "interview-profile";
        itemProfileSource = undefined;
        localStorage.removeItem("summary-profile:audio:interview-profile");
        profiles = [
            {
                id: "default-profile",
                name: "Everyday recordings",
                description: null,
                channel: "audio",
                scope: "personal",
                isDefault: true,
                version: 1,
                canEdit: true,
                archivedAt: null,
                updatedAt: "2026-10-15T00:00:00.000Z",
            },
            {
                id: "interview-profile",
                name: "Interviews",
                description: null,
                channel: "audio",
                scope: "personal",
                isDefault: false,
                version: 1,
                canEdit: true,
                archivedAt: null,
                updatedAt: "2026-10-15T00:00:00.000Z",
            },
        ];
        Object.defineProperty(Element.prototype, "scrollIntoView", {
            configurable: true,
            value: vi.fn(),
        });
        vi.stubGlobal(
            "fetch",
            vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
                const url = String(input);
                const method = init?.method ?? "GET";
                const body = init?.body ? JSON.parse(String(init.body)) : null;
                requests.push({ url, method, body });
                if (
                    url === "/api/settings/profiles?channel=audio&pageSize=100"
                ) {
                    return Response.json({
                        profiles,
                        pagination: {
                            page: 1,
                            pageSize: 100,
                            total: 2,
                            totalPages: 1,
                        },
                    });
                }
                if (url.includes("/summary") && method === "POST") {
                    return Response.json({
                        summary: "Made with the selected profile",
                        keyPoints: [],
                        actionItems: [],
                        source: "riffado",
                    });
                }
                if (url.includes("/summary")) {
                    return Response.json({
                        summary: summaryProfileId ? "Previous summary" : null,
                        profileId: summaryProfileId,
                        source: "riffado",
                        availableSources: [],
                        itemProfileId,
                        itemProfileSource,
                    });
                }
                return Response.json({ speakers: [] });
            }),
        );
    });

    afterEach(async () => {
        cleanup();
        await new Promise<void>((resolve) => window.setTimeout(resolve, 0));
        vi.unstubAllGlobals();
    });

    it("lists usable profiles, preselects the item's profile, and posts profileId", async () => {
        render(
            <TranscriptionPanel
                recording={{
                    id: "recording-1",
                    filename: "Interview.ogg",
                    duration: 60_000,
                    filesize: 1024,
                    startTime: new Date(0).toISOString(),
                    deviceSn: "local",
                    kind: "audio",
                }}
                transcripts={[
                    {
                        source: "riffado",
                        text: "Interview transcript",
                        provider: "OpenAI",
                        model: "whisper-1",
                    },
                ]}
                isTranscribing={false}
                onTranscribe={vi.fn()}
            />,
        );

        fireEvent.click(
            await screen.findByRole("button", {
                name: "Change summary profile",
            }),
        );
        expect(
            (
                await screen.findByRole("option", { name: "Interviews" })
            ).getAttribute("data-state"),
        ).toBe("checked");
        fireEvent.click(
            await screen.findByRole("option", {
                name: "Everyday recordings",
            }),
        );
        fireEvent.click(
            screen.getAllByRole("button", { name: "Summarize" })[0],
        );

        await waitFor(() =>
            expect(
                requests.find(
                    (request) =>
                        request.url.includes("/summary") &&
                        request.method === "POST",
                )?.body,
            ).toEqual({ profileId: "default-profile" }),
        );
    });

    it("preselects the member's effective default profile", async () => {
        itemProfileId = null;
        profiles = [
            {
                id: "organization-default",
                name: "Organization recordings",
                description: null,
                channel: "audio",
                scope: "organization",
                isDefault: true,
                isYourDefault: false,
                version: 1,
                canEdit: false,
                archivedAt: null,
                updatedAt: "2026-10-15T00:00:00.000Z",
            },
            {
                id: "member-choice",
                name: "Member's interviews",
                description: null,
                channel: "audio",
                scope: "organization",
                isDefault: false,
                isYourDefault: true,
                version: 1,
                canEdit: false,
                archivedAt: null,
                updatedAt: "2026-10-15T00:00:00.000Z",
            },
        ];

        render(
            <TranscriptionPanel
                recording={{
                    id: "recording-1",
                    filename: "Interview.ogg",
                    duration: 60_000,
                    filesize: 1024,
                    startTime: new Date(0).toISOString(),
                    deviceSn: "local",
                    kind: "audio",
                }}
                transcripts={[
                    {
                        source: "riffado",
                        text: "Interview transcript",
                        provider: "OpenAI",
                        model: "whisper-1",
                    },
                ]}
                isTranscribing={false}
                onTranscribe={vi.fn()}
            />,
        );

        fireEvent.click(
            await screen.findByRole("button", {
                name: "Change summary profile",
            }),
        );
        expect(
            (
                await screen.findByRole("option", {
                    name: "Member's interviews",
                })
            ).getAttribute("data-state"),
        ).toBe("checked");
    });

    it.each([
        "folder",
        "manual",
        undefined,
    ] as const)("uses the right profile with a remembered override and a %s assignment", async (source) => {
        itemProfileSource = source;
        localStorage.setItem(
            "summary-profile:audio:interview-profile",
            "default-profile",
        );
        renderSummary(processing());
        fireEvent.click(
            await screen.findByRole("button", {
                name: "Change summary profile",
            }),
        );
        expect(
            (
                await screen.findByRole("option", {
                    name: source ? "Interviews" : "Everyday recordings",
                })
            ).getAttribute("data-state"),
        ).toBe("checked");
        fireEvent.keyDown(screen.getByRole("listbox"), { key: "Escape" });
        fireEvent.click(
            screen.getAllByRole("button", { name: "Summarize" })[0],
        );
        await waitFor(() =>
            expect(
                requests.find(
                    (request) =>
                        request.url.includes("/summary") &&
                        request.method === "POST",
                )?.body,
            ).toEqual(
                source
                    ? {}
                    : { profileId: "default-profile", rememberedProfile: true },
            ),
        );
    });

    it.each([
        "folder",
        "manual",
    ] as const)("marks a remembered recipe as implicit while the %s assignment refreshes", async (source) => {
        localStorage.setItem(
            "summary-profile:audio:interview-profile",
            "default-profile",
        );
        const refresh = Promise.withResolvers<Response>();
        const refreshing = Promise.withResolvers<void>();
        const baseFetch = vi.mocked(fetch).getMockImplementation();
        if (!baseFetch) throw new Error("Missing fetch implementation");
        vi.mocked(fetch).mockImplementation((input, init) => {
            if (
                itemProfileSource &&
                String(input).includes("/summary?") &&
                !init?.method
            ) {
                refreshing.resolve();
                return refresh.promise;
            }
            return baseFetch(input, init);
        });
        const { result, rerender } = renderHook(
            ({ version }) =>
                useTranscriptionSummary({
                    recordingId: "recording-1",
                    version,
                    transcriptionText: "Interview transcript",
                }),
            { initialProps: { version: "1" } },
        );
        await waitFor(() =>
            expect(result.current.summaryProfileId).toBe("default-profile"),
        );
        itemProfileSource = source;
        rerender({ version: "2" });
        await refreshing.promise;
        try {
            await act(() => result.current.handleSummarize());
            expect(
                requests.find(({ method }) => method === "POST")?.body,
            ).toEqual({
                profileId: "default-profile",
                rememberedProfile: true,
            });
        } finally {
            refresh.resolve(
                Response.json({ itemProfileId, itemProfileSource }),
            );
        }
    });

    it("preselects the folder profile when the previous summary used an override", async () => {
        itemProfileSource = "folder";
        summaryProfileId = "default-profile";
        localStorage.setItem(
            "summary-profile:audio:interview-profile",
            summaryProfileId,
        );
        renderSummary(processing());
        fireEvent.click(
            await screen.findByRole("button", {
                name: "Change summary profile",
            }),
        );
        expect(
            (
                await screen.findByRole("option", { name: "Interviews" })
            ).getAttribute("data-state"),
        ).toBe("checked");
        fireEvent.click(
            screen.getByRole("option", { name: "Everyday recordings" }),
        );
        await waitFor(() =>
            expect(
                requests
                    .filter(
                        (request) =>
                            request.url.includes("/summary") &&
                            request.method === "POST",
                    )
                    .map(({ body }) => body),
            ).toEqual([{ profileId: "default-profile" }]),
        );
        await waitFor(() =>
            expect(
                screen
                    .getAllByRole("button", { name: "Re-summarize" })[0]
                    .hasAttribute("disabled"),
            ).toBe(false),
        );
        fireEvent.click(
            screen.getAllByRole("button", { name: "Re-summarize" })[0],
        );
        await waitFor(() =>
            expect(
                requests
                    .filter(
                        (request) =>
                            request.url.includes("/summary") &&
                            request.method === "POST",
                    )
                    .map(({ body }) => body),
            ).toEqual([{ profileId: "default-profile" }, {}]),
        );
    });

    it("uses the assigned profile after cancelling a picker override for an edited summary", async () => {
        itemProfileSource = "folder";
        summaryProfileId = "interview-profile";
        const baseFetch = vi.mocked(fetch).getMockImplementation();
        if (!baseFetch) throw new Error("Missing fetch implementation");
        vi.mocked(fetch).mockImplementation(async (input, init) => {
            const response = await baseFetch(input, init);
            if (!String(input).includes("/summary?")) return response;
            return Response.json({
                ...(await response.json()),
                editedAt: "2026-10-15T00:00:00.000Z",
                summaryId: "edited-summary",
                revision: 1,
            });
        });
        renderSummary(processing());
        fireEvent.click(
            await screen.findByRole("button", {
                name: "Change summary profile",
            }),
        );
        fireEvent.click(
            await screen.findByRole("option", { name: "Everyday recordings" }),
        );
        fireEvent.click(
            within(await screen.findByRole("dialog")).getByRole("button", {
                name: "Cancel",
            }),
        );
        fireEvent.click(
            screen.getAllByRole("button", { name: "Re-summarize" })[0],
        );
        fireEvent.click(
            within(await screen.findByRole("dialog")).getByRole("button", {
                name: "Re-summarize",
            }),
        );
        await waitFor(() =>
            expect(
                requests.find(({ method }) => method === "POST")?.body,
            ).toEqual({
                replaceEdited: true,
                summaryId: "edited-summary",
                revision: 1,
            }),
        );
    });

    it("does not generate for the same profile or twice for duplicate picker events with the real hook", async () => {
        let choose: ((value: string) => void) | undefined;
        const RealSelect = SelectComponents.Select;
        vi.spyOn(SelectComponents, "Select").mockImplementation((props) => {
            choose = props.onValueChange;
            return <RealSelect {...props} />;
        });
        let complete: ((response: Response) => void) | undefined;
        const baseFetch = vi.mocked(fetch).getMockImplementation();
        vi.mocked(fetch).mockImplementation(async (input, init) => {
            if (String(input).includes("/summary") && init?.method === "POST") {
                requests.push({
                    url: String(input),
                    method: "POST",
                    body: JSON.parse(String(init.body)),
                });
                return new Promise<Response>((resolve) => {
                    complete = resolve;
                });
            }
            if (String(input).includes("/summary"))
                return Response.json({
                    summary: "Existing summary",
                    source: "riffado",
                    availableSources: ["riffado"],
                    itemProfileId,
                    profileId: "interview-profile",
                    profileName: "Interviews",
                });
            if (!baseFetch) throw new Error("Missing fetch implementation");
            return baseFetch(input, init);
        });
        try {
            render(
                <SummaryWidgetWithSection
                    itemId="recording-1"
                    kind="audio"
                    canChange
                    contentText="Interview"
                    workflowVisible={false}
                    widgetId="summary"
                    taskWidgetId="tasks"
                />,
            );
            const pencil = await screen.findByRole("button", {
                name: "Change summary profile",
            });
            await waitFor(() =>
                expect(pencil.hasAttribute("disabled")).toBe(false),
            );
            fireEvent.click(pencil);
            await screen.findByRole("option", { name: "Interviews" });
            expect(
                requests.filter((request) => request.method === "POST"),
            ).toEqual([]);
            act(() => choose?.("interview-profile"));
            expect(
                requests.filter((request) => request.method === "POST"),
            ).toEqual([]);
            fireEvent.click(
                screen.getByRole("button", { name: "Change summary profile" }),
            );
            await screen.findByRole("option", { name: "Everyday recordings" });
            const duplicate = choose;
            act(() => {
                duplicate?.("default-profile");
                duplicate?.("default-profile");
            });
            expect(
                requests.filter((request) => request.method === "POST"),
            ).toEqual([
                {
                    url: "/api/recordings/recording-1/summary",
                    method: "POST",
                    body: { profileId: "default-profile" },
                },
            ]);
            await act(async () =>
                complete?.(
                    Response.json({ summary: "Updated", source: "riffado" }),
                ),
            );
        } finally {
            vi.restoreAllMocks();
        }
    });

    it("says a held summary starts after Learn finishes running", async () => {
        followUps.held = true;

        renderSummary(
            processing({
                latestLearnRun: {
                    status: "running",
                    errorCode: null,
                    updatedAt: "2026-10-18T00:04:00.000Z",
                },
            }),
        );

        expect(
            await screen.findByText(
                /The summary waits while Learn checks the transcript, then starts by itself/,
            ),
        ).toBeTruthy();
        expect(screen.queryByText(/waits for your Learn review/)).toBeNull();
    });

    it("says a held summary starts after transcript correction", async () => {
        followUps.held = true;
        followUps.correcting = true;

        renderSummary(
            processing({
                phases: {
                    ...processing().phases,
                    learn: {
                        state: "running",
                        reason: "correcting",
                        generation: 1,
                        at: "2026-10-18T00:04:00.000Z",
                    },
                },
            }),
        );

        expect(
            await screen.findByText(
                /The summary waits while Learn corrects the transcript, then starts by itself/,
            ),
        ).toBeTruthy();
        expect(screen.queryByText(/waits for your Learn review/)).toBeNull();
        expect(
            screen.getAllByRole("button", { name: "Summarize" })[0],
        ).toBeTruthy();
    });

    it("says a held summary waits for findings to be reviewed", async () => {
        followUps.held = true;

        renderSummary(
            processing({
                phases: {
                    ...processing().phases,
                    learn: {
                        state: "waiting",
                        reason: "review_pending",
                        generation: 1,
                        at: "2026-10-18T00:04:00.000Z",
                    },
                },
                learnFindingsWaiting: 2,
                latestLearnRun: {
                    status: "ready",
                    errorCode: null,
                    updatedAt: "2026-10-18T00:04:00.000Z",
                },
            }),
        );

        expect(
            await screen.findByText(/waits for your Learn review/),
        ).toBeTruthy();
        expect(screen.queryByText(/while Learn checks/)).toBeNull();
    });

    it("uses the plain empty state for a hold with nothing left to do", async () => {
        followUps.held = true;

        renderSummary(processing());

        expect(
            await screen.findByText(
                'No custom summary yet. Click "Summarize" to generate one.',
            ),
        ).toBeTruthy();
        expect(screen.queryByText(/waits for your Learn review/)).toBeNull();
        expect(screen.queryByText(/while Learn checks/)).toBeNull();
        expect(screen.queryByText(/while Learn corrects/)).toBeNull();
    });
});
