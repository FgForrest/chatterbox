// @vitest-environment jsdom

import {
    act,
    cleanup,
    fireEvent,
    render,
    screen,
    waitFor,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TranscriptionPanel } from "@/components/dashboard/transcription-panel";
import { PlaybackProvider } from "@/components/playback/playback-context";
import type { TranscriptPlayback } from "@/hooks/use-transcript-follow";
import { createTestPlayback } from "@/tests/helpers/playback";
import type { Recording } from "@/types/recording";

vi.mock("@/hooks/use-transcription-summary", () => ({
    useTranscriptionSummary: () => ({
        summaryData: null,
        isSummarizing: false,
        summaryProgress: null,
        summaryElapsedMs: 0,
        summaryExpanded: true,
        setSummaryExpanded: vi.fn(),
        summaryPreset: "general",
        setSummaryPreset: vi.fn(),
        summaryPromptOptions: [],
        handleSummarize: vi.fn(),
    }),
}));
vi.mock("@/components/dashboard/transcribe-in-browser-button", () => ({
    TranscribeInBrowserButton: () => null,
}));
vi.mock("@/components/dashboard/markdown-actions", () => ({
    MarkdownActions: () => null,
}));

const recording: Recording = {
    id: "rec-1",
    filename: "Meeting.ogg",
    duration: 60_000,
    filesize: 1024,
    startTime: new Date(0).toISOString(),
    deviceSn: "local",
};

const turns = [
    { speaker: "speaker_0", startMs: 1000, endMs: 2000, text: "First." },
    { speaker: "speaker_1", startMs: 3000, endMs: 4000, text: "Reply." },
    { speaker: "speaker_0", startMs: 5000, endMs: 6000, text: "Again." },
];

function renderPendingSpeakerReview(playback?: TranscriptPlayback) {
    vi.stubGlobal(
        "fetch",
        vi.fn(async (url: string) =>
            Response.json(
                url.includes("/review")
                    ? {
                          run: { id: "run-1", status: "ready" },
                          available: true,
                          names: { "person-1": "Jan" },
                          types: {},
                          relations: {},
                          items: [
                              {
                                  id: "i-speaker",
                                  kind: "speaker",
                                  preTicked: false,
                                  decision: null,
                                  choice: null,
                                  version: 0,
                                  dependsOnLabel: null,
                                  payload: {
                                      label: "speaker_1",
                                      personId: "person-1",
                                      evidenceMs: [1000],
                                      reason: "",
                                  },
                              },
                          ],
                      }
                    : url.includes("/speakers")
                      ? {
                            speakerScope: "private",
                            transcriptionId: "tx-1",
                            revision: 1,
                            speakers: [],
                        }
                      : { topics: null },
            ),
        ),
    );
    const onPlayFromTurn = vi.fn();
    render(
        <PlaybackProvider
            playback={
                playback ??
                createTestPlayback({ play: onPlayFromTurn }).playback
            }
        >
            <TranscriptionPanel
                recording={recording}
                transcripts={[
                    {
                        source: "riffado",
                        text: turns
                            .map((turn) => `${turn.speaker}: ${turn.text}`)
                            .join("\n"),
                        turns,
                        version: { transcriptionId: "tx-1", revision: 1 },
                    },
                ]}
                isTranscribing={false}
                onTranscribe={vi.fn()}
            />
        </PlaybackProvider>,
    );
    return onPlayFromTurn;
}

describe("speaker playback navigation", () => {
    beforeEach(() => {
        Element.prototype.scrollTo = vi.fn();
        vi.stubGlobal(
            "fetch",
            vi.fn(
                async (url: string) =>
                    new Response(
                        JSON.stringify(
                            url.includes("/speakers")
                                ? {
                                      speakerScope: "private",
                                      transcriptionId: "tx-1",
                                      revision: 1,
                                      speakers: [
                                          {
                                              label: "speaker_1",
                                              personId: "person-1",
                                              personName: "Jan",
                                              status: "confirmed",
                                          },
                                      ],
                                  }
                                : { topics: null },
                        ),
                        { status: 200 },
                    ),
            ),
        );
    });

    afterEach(() => {
        cleanup();
        vi.unstubAllGlobals();
    });

    it.each([
        { query: "Vít Šedý", choice: { personId: "p2" }, navigate: false },
        { query: "Vít", choice: { displayName: "Vít" }, navigate: false },
        { query: "Vít", choice: { personId: "p2" }, navigate: true },
    ])("names a transcript speaker with Enter ($query, navigate=$navigate)", async ({
        query,
        choice,
        navigate,
    }) => {
        const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
            if (url === "/api/people") {
                return Response.json({
                    people: [
                        { id: "p2", displayName: "Vít Šedý" },
                        { id: "p3", displayName: "Vít Šedý Zimní" },
                    ],
                });
            }
            if (url.includes("/speakers")) {
                return Response.json({
                    speakerScope: "private",
                    transcriptionId: "tx-1",
                    revision: 1,
                    speakers:
                        init?.method === "PUT"
                            ? [
                                  {
                                      label: "speaker_0",
                                      personId: "p2",
                                      personName: query,
                                  },
                              ]
                            : [],
                });
            }
            return Response.json({ topics: null });
        });
        vi.stubGlobal("fetch", fetchMock);
        render(
            <TranscriptionPanel
                recording={recording}
                transcripts={[
                    {
                        source: "riffado",
                        text: "speaker_0: First.\nspeaker_1: Reply.\nspeaker_0: Again.",
                        turns,
                        version: { transcriptionId: "tx-1", revision: 1 },
                    },
                ]}
                isTranscribing={false}
                onTranscribe={vi.fn()}
            />,
        );
        fireEvent.click(
            await screen.findByRole("button", { name: "Speaker 0" }),
        );
        const search = await screen.findByRole("combobox", {
            name: "Who is Speaker 0?",
        });
        await screen.findByRole("option", { name: "Vít Šedý" });
        fireEvent.change(search, { target: { value: query } });
        if (navigate) fireEvent.keyDown(search, { key: "ArrowDown" });
        fireEvent.keyDown(search, { key: "Enter" });
        await waitFor(() =>
            expect(
                fetchMock.mock.calls
                    .filter(([, init]) => init?.method === "PUT")
                    .map(([, init]) => JSON.parse(String(init?.body))),
            ).toEqual([
                expect.objectContaining({ label: "speaker_0", ...choice }),
            ]),
        );
    });

    it("plays and scrolls through one speaker, then starts another at their first turn", async () => {
        const onPlayFromTurn = vi.fn();
        render(
            <PlaybackProvider
                playback={createTestPlayback({ play: onPlayFromTurn }).playback}
            >
                <TranscriptionPanel
                    recording={recording}
                    transcripts={[
                        {
                            source: "riffado",
                            text: turns
                                .map((turn) => `${turn.speaker}: ${turn.text}`)
                                .join("\n"),
                            turns,
                            version: { transcriptionId: "tx-1", revision: 1 },
                        },
                    ]}
                    isTranscribing={false}
                    onTranscribe={vi.fn()}
                />
            </PlaybackProvider>,
        );

        const firstSpeaker = screen.getByRole("button", { name: "Speaker 0" });
        const secondSpeaker = await screen.findByRole("button", {
            name: "Jan",
        });
        expect(
            screen.queryByText("Right-click a speaker to hear their next turn"),
        ).toBeNull();

        fireEvent.click(
            screen.getByRole("button", {
                name: "Play the next turn of Speaker 0",
            }),
        );
        expect(onPlayFromTurn).toHaveBeenLastCalledWith(
            1000,
            expect.any(String),
            undefined,
        );
        expect(
            document.querySelector('[data-turn-index="0"]')?.className,
        ).toContain("bg-primary/10");

        fireEvent.contextMenu(firstSpeaker);
        expect(onPlayFromTurn).toHaveBeenLastCalledWith(
            5000,
            expect.any(String),
            undefined,
        );
        expect(
            document.querySelector('[data-turn-index="2"]')?.className,
        ).toContain("bg-primary/10");

        fireEvent.contextMenu(secondSpeaker);
        expect(onPlayFromTurn).toHaveBeenLastCalledWith(
            3000,
            expect.any(String),
            undefined,
        );
        expect(
            document.querySelector('[data-turn-index="1"]')?.className,
        ).toContain("bg-primary/10");

        fireEvent.click(
            screen.getByRole("button", { name: "Collapse transcript" }),
        );
        fireEvent.contextMenu(firstSpeaker);
        expect(onPlayFromTurn).toHaveBeenLastCalledWith(
            1000,
            expect.any(String),
            undefined,
        );
        await waitFor(() =>
            expect(
                screen.getByRole("button", { name: "Collapse transcript" }),
            ).toBeDefined(),
        );
        expect(Element.prototype.scrollTo).toHaveBeenCalled();
    });

    it("keeps a coloured button without audio that only scrolls through the speaker's turns", async () => {
        render(
            <PlaybackProvider playback={null}>
                <TranscriptionPanel
                    recording={recording}
                    transcripts={[
                        {
                            source: "riffado",
                            text: turns
                                .map((turn) => `${turn.speaker}: ${turn.text}`)
                                .join("\n"),
                            turns,
                            version: { transcriptionId: "tx-1", revision: 1 },
                        },
                    ]}
                    isTranscribing={false}
                    onTranscribe={vi.fn()}
                />
            </PlaybackProvider>,
        );

        const secondSpeaker = await screen.findByRole("button", {
            name: "Jan",
        });
        const show = screen.getByRole("button", {
            name: "Show the next turn of Speaker 0 in the transcript",
        });
        expect(show.title).toBe("Show in transcript");
        expect(show.getAttribute("aria-pressed")).toBeNull();
        expect(show.className).toContain("text-primary");
        expect(
            screen.getByRole("button", {
                name: "Show the next turn of Jan in the transcript",
            }).className,
        ).toContain("text-emerald-600");
        expect(screen.queryByRole("button", { name: /^Play/ })).toBeNull();

        fireEvent.click(show);
        expect(
            document.querySelector('[data-turn-index="0"]')?.className,
        ).toContain("bg-primary/10");
        fireEvent.click(show);
        expect(
            document.querySelector('[data-turn-index="2"]')?.className,
        ).toContain("bg-primary/10");

        const menu = fireEvent.contextMenu(secondSpeaker);
        expect(menu).toBe(false);
        expect(
            document.querySelector('[data-turn-index="1"]')?.className,
        ).toContain("bg-primary/10");
        expect(Element.prototype.scrollTo).toHaveBeenCalled();
    });

    it("keeps waiting speaker proposals in the review without a duplicate region", async () => {
        renderPendingSpeakerReview();
        const review = await screen.findByRole("button", { name: "Review" });
        expect(
            screen.queryByRole("region", { name: /speaker guesses/i }),
        ).toBeNull();
        fireEvent.click(review);
        expect(
            await screen.findByRole("checkbox", {
                name: "Accept Speaker 1 as Jan",
            }),
        ).toHaveProperty("checked", false);
        expect(screen.getByText("Speakers")).toBeTruthy();
        expect(
            screen.queryByRole("region", { name: /speaker guesses/i }),
        ).toBeNull();
        expect(
            screen.getByRole("group", { name: "Transcript speakers" }),
        ).toBeTruthy();
    });

    it("plays only the speaker's turn from a review's speaker", async () => {
        const onPlayFromTurn = renderPendingSpeakerReview();
        fireEvent.click(await screen.findByRole("button", { name: "Review" }));
        fireEvent.click(
            await screen.findByRole("button", {
                name: "Play a turn of Speaker 1",
            }),
        );
        expect(onPlayFromTurn).toHaveBeenLastCalledWith(
            3000,
            expect.any(String),
            4000,
        );
    });

    it.each([
        false,
        true,
    ])("review playback keeps transcript expansion and window position (expanded: %s)", async (expanded) => {
        const { playback, emit } = createTestPlayback();
        renderPendingSpeakerReview(playback);
        fireEvent.click(await screen.findByRole("button", { name: "Review" }));
        await screen.findByRole("button", { name: "Play a turn of Speaker 1" });
        if (!expanded)
            fireEvent.click(
                screen.getByRole("button", { name: "Collapse transcript" }),
            );
        const windowScroll = vi
            .spyOn(window, "scrollTo")
            .mockImplementation(() => {});
        const intoView = vi.fn();
        Element.prototype.scrollIntoView = intoView;
        const before = window.scrollY;
        for (const name of [
            "Play a turn of Speaker 1",
            "Play from 00:02",
            "Play from 00:01",
        ]) {
            fireEvent.click(screen.getByRole("button", { name }));
            const owner = vi.mocked(playback.play).mock.calls.at(-1)?.[1];
            act(() => emit({ ms: 3500, owner, playing: true }));
            expect(
                screen.getByRole("button", {
                    name: expanded
                        ? "Collapse transcript"
                        : "Expand transcript",
                }),
            ).toBeTruthy();
            expect(window.scrollY).toBe(before);
            expect(windowScroll).not.toHaveBeenCalled();
            expect(intoView).not.toHaveBeenCalled();
        }
        windowScroll.mockRestore();
    });
});

it("gives an unattributed placeholder turn its own colour", async () => {
    vi.stubGlobal(
        "fetch",
        vi.fn(async (url: string) =>
            Response.json(
                url.includes("/speakers")
                    ? {
                          speakerScope: "private",
                          transcriptionId: "tx-1",
                          revision: 1,
                          speakers: [],
                      }
                    : { topics: null },
            ),
        ),
    );
    const withPlaceholder = [
        turns[0],
        { speaker: "speaker", startMs: 2000, endMs: 2500, text: "Noise." },
        turns[1],
    ];
    try {
        render(
            <TranscriptionPanel
                recording={recording}
                transcripts={[
                    {
                        source: "riffado",
                        text: "speaker_0: First.\nspeaker: Noise.\nspeaker_1: Reply.",
                        turns: withPlaceholder,
                        version: { transcriptionId: "tx-1", revision: 1 },
                    },
                ]}
                isTranscribing={false}
                onTranscribe={vi.fn()}
            />,
        );
        await screen.findByRole("button", { name: "Speaker 0" });
        const accents = [...document.querySelectorAll("[data-turn-index]")].map(
            (turn) => turn.getAttribute("data-accent"),
        );
        expect(accents).toEqual(["0", "2", "1"]);
    } finally {
        cleanup();
        vi.unstubAllGlobals();
    }
});

it("cycles all confirmed voices chronologically with matching transcript colours", async () => {
    Element.prototype.scrollTo = vi.fn();
    vi.stubGlobal(
        "fetch",
        vi.fn(async (url: string) =>
            Response.json(
                url.includes("/speakers")
                    ? {
                          speakerScope: "private",
                          transcriptionId: "tx-1",
                          revision: 1,
                          speakers: ["speaker_0", "speaker_1"].map((label) => ({
                              label,
                              personId: "person-1",
                              personName: "Jan",
                              status: "confirmed",
                          })),
                      }
                    : { topics: null },
            ),
        ),
    );
    const onPlayFromTurn = vi.fn();
    const mixedTurns = [
        turns[0],
        { ...turns[1], startMs: 5000, endMs: 6000 },
        { ...turns[2], startMs: 3000, endMs: 4000 },
    ];
    try {
        render(
            <PlaybackProvider
                playback={createTestPlayback({ play: onPlayFromTurn }).playback}
            >
                <TranscriptionPanel
                    recording={recording}
                    transcripts={[
                        {
                            source: "riffado",
                            text: "speaker_0: First.\nspeaker_1: Reply.\nspeaker_0: Again.",
                            turns: mixedTurns,
                            version: { transcriptionId: "tx-1", revision: 1 },
                        },
                    ]}
                    isTranscribing={false}
                    onTranscribe={vi.fn()}
                />
            </PlaybackProvider>,
        );
        const play = await screen.findByRole("button", {
            name: "Play the next turn of Jan",
        });
        expect(play.className).toContain("text-primary");
        expect(document.querySelectorAll("[data-speaker]")).toHaveLength(1);
        const renderedTurns = document.querySelectorAll("[data-turn-index]");
        expect(renderedTurns).toHaveLength(3);
        for (const turn of renderedTurns) {
            expect(turn.getAttribute("data-accent")).toBe("0");
            expect(turn.querySelector(".text-primary")).toBeTruthy();
        }
        for (const time of [1000, 3000, 5000, 1000]) {
            fireEvent.click(play);
            expect(onPlayFromTurn).toHaveBeenLastCalledWith(
                time,
                expect.any(String),
                undefined,
            );
        }
        fireEvent.click(screen.getByRole("button", { name: "Jan" }));
        fireEvent.click(
            screen.getByRole("button", {
                name: "Play the next turn of Speaker 1",
            }),
        );
        expect(onPlayFromTurn).toHaveBeenLastCalledWith(
            5000,
            expect.any(String),
            undefined,
        );
    } finally {
        cleanup();
        vi.unstubAllGlobals();
    }
});
