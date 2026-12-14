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
import { useEffect } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { processingFixture } from "@/tests/pipeline/processing-fixture";

const { summaryOptions, transcriptSources, speakerTagMounts, summarize } =
    vi.hoisted(() => ({
        summarize: vi.fn(),
        summaryOptions: [] as Array<{
            summarySource?: string;
            transcriptionText?: string;
        }>,
        transcriptSources: [] as string[],
        speakerTagMounts: [] as string[],
    }));

vi.mock("@/hooks/use-transcription-summary", () => ({
    useTranscriptionSummary: (options: {
        summarySource?: string;
        transcriptionText?: string;
    }) => {
        summaryOptions.push(options);
        return {
            summaryData: null,
            isSummarizing: false,
            summaryProgress: null,
            summaryElapsedMs: 0,
            summaryExpanded: true,
            setSummaryExpanded: vi.fn(),
            summaryPreset: "general",
            setSummaryPreset: vi.fn(),
            summaryPromptOptions: [{ id: "general", name: "General" }],
            summaryProfileId: "profile-1",
            summaryProfileOptions: [{ id: "profile-1", name: "Notes" }],
            handleSummarize: summarize,
            handleDeleteSummary: vi.fn(),
        };
    },
}));

vi.mock("@/components/dashboard/transcript-view", () => ({
    TranscriptView: ({ source }: { source: string }) => {
        transcriptSources.push(source);
        return <div data-testid="transcript-source">{source}</div>;
    },
}));

vi.mock("@/components/people/speaker-tags", () => {
    return {
        SpeakerTags: ({ source }: { source: string }) => {
            useEffect(() => {
                speakerTagMounts.push(source);
            }, [source]);
            return null;
        },
        confirmedAttributions: () => ({}),
    };
});

vi.mock("@/components/dashboard/transcribe-in-browser-button", () => ({
    TranscribeInBrowserButton: () => null,
}));

vi.mock("@/components/dashboard/markdown-actions", () => ({
    MarkdownActions: () => null,
}));

import { TranscriptionPanel } from "@/components/dashboard/transcription-panel";
import { openWidget } from "@/components/pipeline/workflow-widget";
import type { ItemProcessingPresentation } from "@/lib/pipeline/presentation";

function completedProcessing(): ItemProcessingPresentation {
    const at = "2026-10-16T10:00:00.000Z";
    return processingFixture({
        itemId: "rec-focus",
        kind: "audio",
        legacy: false,
        manualOnly: false,
        phases: {
            categorize: { state: "done", generation: 1, at },
            transcribe: { state: "done", generation: 1, at },
            learn: { state: "done", generation: 1, at },
            summary: { state: "done", generation: 1, at },
            share: { state: "waiting", generation: 1, at },
        },
        profile: {
            id: "profile-1",
            name: "Meeting notes",
            scope: "personal",
            revisionId: "revision-1",
            automatic: {
                transcribe: true,
                learn: true,
                summary: true,
            },
        },
        placements: [],
        intents: [
            {
                folderId: "folder-1",
                name: "Team",
                path: "Organization › Team",
                confirmationRequired: true,
                confirmed: false,
            },
        ],
        outputs: { transcript: true, learn: true, summary: true },
        processAgain: false,
        processAgainReason: null,
        learnFindingsWaiting: 0,
        taskReviewWaiting: 0,
        jobs: { transcription: null, summary: null },
        failures: [],
    });
}

function activeProcessing(
    widget: "transcript" | "summary",
): ItemProcessingPresentation {
    const processing = completedProcessing();
    if (widget === "transcript") {
        return processingFixture({
            ...processing,
            phases: {
                categorize: processing.phases.categorize,
                transcribe: {
                    state: "running",
                    generation: 1,
                    at: "2026-10-16T10:00:00.000Z",
                },
            },
            outputs: { transcript: false, learn: false, summary: false },
            jobs: { transcription: "running", summary: null },
            intents: [],
        });
    }
    return processingFixture({
        ...processing,
        phases: {
            categorize: processing.phases.categorize,
            transcribe: processing.phases.transcribe,
            learn: processing.phases.learn,
            summary: {
                state: "running",
                generation: 1,
                at: "2026-10-16T10:00:00.000Z",
            },
        },
        outputs: { transcript: true, learn: true, summary: false },
        jobs: { transcription: null, summary: "running" },
        intents: [],
    });
}

describe("independent transcript and summary pipelines", () => {
    beforeEach(() => {
        summaryOptions.length = 0;
        transcriptSources.length = 0;
        speakerTagMounts.length = 0;
        vi.stubGlobal(
            "fetch",
            vi.fn().mockResolvedValue(
                new Response(JSON.stringify({ speakers: [] }), {
                    headers: { "Content-Type": "application/json" },
                }),
            ),
        );
    });

    afterEach(() => {
        cleanup();
        vi.unstubAllGlobals();
        vi.restoreAllMocks();
    });

    describe.each([
        ["transcript", "recording-transcription-rec-focus", "Transcription"],
        ["summary", "recording-summary-rec-focus", "Summary"],
    ] as const)("%s workflow widget", (name, widgetId, headingName) => {
        it("focuses its collapsed-line heading when opened", async () => {
            HTMLElement.prototype.scrollIntoView = vi.fn();
            vi.stubGlobal(
                "requestAnimationFrame",
                (callback: FrameRequestCallback) =>
                    window.setTimeout(() => callback(0), 0),
            );
            render(
                <TranscriptionPanel
                    recording={{
                        id: "rec-focus",
                        filename: "Meeting.ogg",
                        duration: 60_000,
                        filesize: 1024,
                        startTime: new Date(0).toISOString(),
                        deviceSn: "local",
                    }}
                    transcripts={[
                        {
                            source: "riffado",
                            text: "Custom text",
                            provider: "openai",
                            model: "whisper-1",
                        },
                    ]}
                    isTranscribing={false}
                    onTranscribe={vi.fn()}
                    processing={completedProcessing()}
                />,
            );

            openWidget(widgetId);

            await waitFor(() =>
                expect(screen.getByRole("heading", { name: headingName })).toBe(
                    document.activeElement,
                ),
            );
        });

        it("focuses its active full-card heading when opened", async () => {
            HTMLElement.prototype.scrollIntoView = vi.fn();
            vi.stubGlobal(
                "requestAnimationFrame",
                (callback: FrameRequestCallback) =>
                    window.setTimeout(() => callback(0), 0),
            );
            render(
                <TranscriptionPanel
                    recording={{
                        id: "rec-focus",
                        filename: "Meeting.ogg",
                        duration: 60_000,
                        filesize: 1024,
                        startTime: new Date(0).toISOString(),
                        deviceSn: "local",
                    }}
                    transcripts={[
                        {
                            source: "riffado",
                            text: "Custom text",
                            provider: "openai",
                            model: "whisper-1",
                        },
                    ]}
                    isTranscribing={name === "transcript"}
                    onTranscribe={vi.fn()}
                    processing={activeProcessing(name)}
                />,
            );

            openWidget(widgetId);

            await waitFor(() =>
                expect(screen.getByRole("heading", { name: headingName })).toBe(
                    document.activeElement,
                ),
            );
        });
    });

    it("summarizes a Plaud-only transcript from the custom view", () => {
        render(
            <TranscriptionPanel
                recording={{
                    id: "mira-recording",
                    filename: "Planning.ogg",
                    duration: 60_000,
                    filesize: 1024,
                    startTime: new Date(0).toISOString(),
                    deviceSn: "mira-device",
                }}
                transcripts={[
                    { source: "plaud", text: "Mira's planning transcript" },
                ]}
                isTranscribing={false}
                onTranscribe={vi.fn()}
            />,
        );
        fireEvent.click(screen.getByRole("button", { name: "Custom" }));
        expect(summaryOptions.at(-1)).toMatchObject({
            summarySource: "riffado",
            transcriptionText: "Mira's planning transcript",
        });
        expect(
            screen.getByText(
                'No custom summary yet. Click "Summarize" to generate one.',
            ),
        ).toBeTruthy();
        const button = screen.getAllByRole<HTMLButtonElement>("button", {
            name: "Summarize",
        })[0];
        expect(button.disabled).toBe(false);
        summarize.mockClear();
        fireEvent.click(button);
        expect(summarize).toHaveBeenCalledOnce();
    });

    it("opens the own summary when the strip's Summarize opens a Plaud-only card", () => {
        render(
            <TranscriptionPanel
                recording={{
                    id: "rec-plaud-only",
                    filename: "Meeting.ogg",
                    duration: 60_000,
                    filesize: 1024,
                    startTime: new Date(0).toISOString(),
                    deviceSn: "SN-1",
                }}
                transcripts={[
                    {
                        source: "plaud",
                        text: "Plaud text",
                        provider: "plaud",
                        model: "plaud-native",
                    },
                ]}
                isTranscribing={false}
                onTranscribe={vi.fn()}
            />,
        );
        expect(summaryOptions.at(-1)?.summarySource).toBe("plaud");
        act(() => openWidget("recording-summary-rec-plaud-only", "plaud"));
        expect(summaryOptions.at(-1)).toMatchObject({
            summarySource: "riffado",
            transcriptionText: "Plaud text",
        });
    });

    it("switches the summary without changing the visible transcript", () => {
        render(
            <TranscriptionPanel
                recording={{
                    id: "rec-1",
                    filename: "Meeting.ogg",
                    duration: 60_000,
                    filesize: 1024,
                    startTime: new Date(0).toISOString(),
                    deviceSn: "SN-1",
                }}
                transcripts={[
                    {
                        source: "plaud",
                        text: "Plaud text",
                        provider: "plaud",
                        model: "plaud-native",
                    },
                    {
                        source: "riffado",
                        text: "Custom text",
                        provider: "openai",
                        model: "whisper-1",
                    },
                ]}
                isTranscribing={false}
                onTranscribe={vi.fn()}
            />,
        );

        expect(screen.getByTestId("transcript-source").textContent).toBe(
            "plaud",
        );
        expect(summaryOptions.at(-1)?.summarySource).toBe("plaud");

        const transcriptSource = screen.getByRole("group", {
            name: "Transcript source",
        });
        const summarySource = screen.getByRole("group", {
            name: "Summary source",
        });
        expect(summarySource.className).toContain(
            "@min-[560px]/workflow:inline-flex",
        );
        expect(
            transcriptSource.querySelector<HTMLButtonElement>(
                'button[aria-pressed="true"]',
            )?.className,
        ).toBe(
            summarySource.querySelector<HTMLButtonElement>(
                'button[aria-pressed="true"]',
            )?.className,
        );

        const customButtons = screen.getAllByRole("button", {
            name: "Custom",
        });
        fireEvent.click(customButtons[1]);

        expect(screen.getByTestId("transcript-source").textContent).toBe(
            "plaud",
        );
        expect(summaryOptions.at(-1)?.summarySource).toBe("riffado");

        fireEvent.click(screen.getAllByRole("button", { name: "Custom" })[0]);
        expect(screen.getByTestId("transcript-source").textContent).toBe(
            "riffado",
        );
        expect(summaryOptions.at(-1)?.summarySource).toBe("riffado");
    });

    it.each([
        false,
        true,
    ])("selects available sources on the Organization row with Plaud transcript selected %s", (selectPlaudTranscript) => {
        const custom = {
            source: "riffado",
            text: "Custom text",
            provider: "openai",
            model: "whisper-1",
        };
        const plaud = {
            source: "plaud",
            text: "Plaud text",
            provider: "plaud",
            model: "plaud-native",
        };
        const row = (view: "private" | "org") => (
            <TranscriptionPanel
                recording={{
                    id: "rec-summary-row-swap",
                    filename: "Meeting.ogg",
                    duration: 60_000,
                    filesize: 1024,
                    startTime: new Date(0).toISOString(),
                    deviceSn: "SN-1",
                    view,
                }}
                transcripts={view === "private" ? [custom, plaud] : [custom]}
                isTranscribing={false}
                onTranscribe={vi.fn()}
            />
        );
        const { rerender } = render(row("private"));
        fireEvent.click(
            within(
                screen.getByRole("group", { name: "Summary source" }),
            ).getByRole("button", { name: "Plaud" }),
        );
        expect(summaryOptions.at(-1)?.summarySource).toBe("plaud");
        if (selectPlaudTranscript) {
            fireEvent.click(
                within(
                    screen.getByRole("group", { name: "Transcript source" }),
                ).getByRole("button", { name: "Plaud" }),
            );
            expect(screen.getByTestId("transcript-source").textContent).toBe(
                "plaud",
            );
        } else {
            expect(screen.getByTestId("transcript-source").textContent).toBe(
                "riffado",
            );
        }

        rerender(row("org"));
        expect(screen.getByTestId("transcript-source").textContent).toBe(
            "riffado",
        );
        expect(
            screen.queryByRole("group", { name: "Summary source" }),
        ).toBeNull();
        expect(summaryOptions.at(-1)).toMatchObject({
            summarySource: "riffado",
            transcriptionText: "Custom text",
        });
    });

    it("opens the linked automatic summary before the workflow reaches it, with Plaud still selected for the transcript", async () => {
        const base = completedProcessing();
        render(
            <TranscriptionPanel
                recording={{
                    id: "rec-focus",
                    filename: "Meeting.ogg",
                    duration: 60_000,
                    filesize: 1024,
                    startTime: new Date(0).toISOString(),
                    deviceSn: "local",
                }}
                itemLinkQuery="recording=rec-focus&widget=summary"
                transcripts={[
                    { source: "plaud", text: "Plaud text" },
                    { source: "riffado", text: "Custom text" },
                ]}
                isTranscribing={false}
                onTranscribe={vi.fn()}
                processing={processingFixture({
                    ...base,
                    phases: { categorize: base.phases.categorize },
                    outputs: { transcript: true, learn: false, summary: false },
                })}
            />,
        );
        expect(screen.getByTestId("transcript-source").textContent).toBe(
            "plaud",
        );
        expect(summaryOptions.at(-1)).toMatchObject({
            summarySource: "riffado",
            transcriptionText: "Custom text",
        });
        await waitFor(() =>
            expect(document.activeElement).toBe(
                screen.getByRole("heading", { name: "Summary" }),
            ),
        );
    });

    it("opens the owner's linked task review before a summary exists", async () => {
        const base = completedProcessing();
        vi.stubGlobal(
            "fetch",
            vi.fn(async (url: string) =>
                Response.json(
                    url === "/api/recordings/rec-focus/tasks"
                        ? {
                              canEdit: true,
                              reviewed: false,
                              tasks: [],
                              updates: [],
                              matches: [],
                              proposals: [
                                  {
                                      id: "task-proposal",
                                      text: "Send the draft",
                                      version: 0,
                                      status: "proposed",
                                      ticked: true,
                                      canEdit: true,
                                      assignee: null,
                                      dueDate: null,
                                      duePhrase: null,
                                      quote: null,
                                      evidenceStartMs: null,
                                      evidenceText: null,
                                      evidenceProvenance: null,
                                  },
                              ],
                          }
                        : { speakers: [] },
                ),
            ),
        );
        render(
            <TranscriptionPanel
                recording={{
                    id: "rec-focus",
                    filename: "Meeting.ogg",
                    duration: 60_000,
                    filesize: 1024,
                    startTime: new Date(0).toISOString(),
                    deviceSn: "local",
                }}
                itemLinkQuery="recording=rec-focus&widget=tasks"
                transcripts={[{ source: "riffado", text: "Send the draft." }]}
                isTranscribing={false}
                onTranscribe={vi.fn()}
                processing={processingFixture({
                    ...base,
                    phases: { categorize: base.phases.categorize },
                    outputs: { transcript: true, learn: false, summary: false },
                    taskReviewWaiting: 1,
                })}
            />,
        );
        const review = await screen.findByRole("heading", {
            name: /Task review/,
        });
        await waitFor(() => expect(document.activeElement).toBe(review));
        expect(screen.getByDisplayValue("Send the draft")).toBeTruthy();
        expect(screen.queryByRole("heading", { name: "Summary" })).toBeNull();
    });

    it("selects the preferred transcript for a Learn link when Plaud is listed first", () => {
        render(
            <TranscriptionPanel
                recording={{
                    id: "rec-focus",
                    filename: "Meeting.ogg",
                    duration: 60_000,
                    filesize: 1024,
                    startTime: new Date(0).toISOString(),
                    deviceSn: "local",
                }}
                itemLinkQuery="recording=rec-focus&widget=learn"
                transcripts={[
                    { source: "plaud", text: "Plaud text" },
                    { source: "riffado", text: "Custom text" },
                ]}
                isTranscribing={false}
                onTranscribe={vi.fn()}
            />,
        );
        expect(screen.getByTestId("transcript-source").textContent).toBe(
            "riffado",
        );
    });

    it("keeps the speaker tags mounted through a refetch and re-transcription", () => {
        const recording = {
            id: "rec-1",
            filename: "Meeting.ogg",
            duration: 60_000,
            filesize: 1024,
            startTime: new Date(0).toISOString(),
            deviceSn: "SN-1",
        };
        const transcript = (text: string) => [
            {
                source: "riffado",
                text,
                provider: "openai",
                model: "gpt-4o-transcribe-diarize",
            },
        ];
        const panel = (text: string) => (
            <TranscriptionPanel
                recording={recording}
                transcripts={transcript(text)}
                isTranscribing={false}
                onTranscribe={vi.fn()}
            />
        );
        const { rerender } = render(panel("speaker_0: Hi\nspeaker_1: Hello"));
        expect(speakerTagMounts).toEqual(["riffado"]);

        // The same transcript, fetched again.
        rerender(panel("speaker_0: Hi\nspeaker_1: Hello"));
        expect(speakerTagMounts).toEqual(["riffado"]);

        // Re-transcribed: the voices are numbered the other way round.
        rerender(panel("speaker_1: Hi\nspeaker_0: Hello"));
        expect(speakerTagMounts).toEqual(["riffado"]);
    });

    it("hides the summary source switch for an uploaded recording", () => {
        render(
            <TranscriptionPanel
                recording={{
                    id: "rec-uploaded",
                    filename: "Uploaded.ogg",
                    duration: 60_000,
                    filesize: 1024,
                    startTime: new Date(0).toISOString(),
                    deviceSn: "local",
                }}
                transcripts={[
                    {
                        source: "riffado",
                        text: "Custom text",
                        provider: "openai",
                        model: "whisper-1",
                    },
                ]}
                isTranscribing={false}
                onTranscribe={vi.fn()}
            />,
        );

        expect(
            screen.queryByRole("group", { name: "Summary source" }),
        ).toBeNull();
        expect(summaryOptions.at(-1)?.summarySource).toBe("riffado");
    });

    it("keeps the summary source switch for Plaud recordings awaiting import", () => {
        render(
            <TranscriptionPanel
                recording={{
                    id: "rec-plaud",
                    filename: "Meeting.ogg",
                    duration: 60_000,
                    filesize: 1024,
                    startTime: new Date(0).toISOString(),
                    deviceSn: "SN-1",
                }}
                transcripts={[
                    {
                        source: "riffado",
                        text: "Custom text",
                        provider: "openai",
                        model: "whisper-1",
                    },
                ]}
                isTranscribing={false}
                onTranscribe={vi.fn()}
            />,
        );

        expect(
            screen.getByRole("group", { name: "Summary source" }),
        ).toBeTruthy();
    });
    it("offers no transcription or summary of a recording the viewer may not change", () => {
        const recording = {
            id: "rec-1",
            filename: "Meeting.ogg",
            duration: 60_000,
            filesize: 1024,
            startTime: new Date(0).toISOString(),
            deviceSn: "SN-1",
        };
        const transcripts = [
            {
                source: "riffado",
                text: "Custom text",
                provider: "openai",
                model: "whisper-1",
            },
        ];
        const { rerender } = render(
            <TranscriptionPanel
                recording={recording}
                transcripts={transcripts}
                isTranscribing={false}
                onTranscribe={vi.fn()}
            />,
        );
        expect(
            screen.getAllByRole("button", { name: /Summarize/ }),
        ).toHaveLength(2);
        expect(
            screen.getByRole("button", { name: /Re-transcribe/ }),
        ).toBeTruthy();

        // Shared: the organization account's to change.
        rerender(
            <TranscriptionPanel
                recording={recording}
                transcripts={transcripts}
                isTranscribing={false}
                onTranscribe={vi.fn()}
                readOnly
            />,
        );
        expect(screen.queryByRole("button", { name: /Summarize/ })).toBeNull();
        expect(
            screen.queryByRole("button", { name: /Re-transcribe/ }),
        ).toBeNull();
    });
});
