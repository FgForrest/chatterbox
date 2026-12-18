// @vitest-environment jsdom

import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { TranscriptionPanel } from "@/components/dashboard/transcription-panel";
import {
    ItemDetailProvider,
    useItemDetail,
} from "@/components/items/item-detail-store";
import { invalidateItemProcessing } from "@/lib/pipeline/item-processing-events";
import { processingFixture } from "@/tests/pipeline/processing-fixture";
import type { Recording } from "@/types/recording";

vi.mock("@/components/summary/summary-widget", () => ({
    SummaryWidget: () => null,
}));
vi.mock("@/components/learn/learn-review", () => ({ LearnReview: () => null }));

const row: Recording = {
    id: "recording-run",
    filename: "Planning notes",
    startTime: new Date(0).toISOString(),
    duration: 3000,
    filesize: 10,
    deviceSn: "local",
};

function projection(revision: number, running: boolean) {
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
        jobs: {
            transcription: running ? "running" : null,
            summary: null,
        },
        failures: [],
        versions: {
            item: `item-${revision}`,
            title: "title",
            tasks: "tasks",
            folders: "folders",
            transcripts: { riffado: `transcript-${revision}` },
            corrections: {},
            summaries: {},
            learn: {},
            speakers: {},
        },
    });
}

function contentReply(revision: number) {
    return Response.json({
        cutAt: null,
        transcriptReapedAt: null,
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
    });
}

function Panel() {
    return (
        <TranscriptionPanel
            recording={row}
            isTranscribing={false}
            onTranscribe={vi.fn()}
            processing={useItemDetail()?.projection}
        />
    );
}

function shownTranscript() {
    const box = screen.queryByRole("region", { name: "Transcript content" });
    return box?.textContent ?? null;
}

afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
});

it("does not show the replaced transcript before the new one is read", async () => {
    let current = projection(1, true);
    const newText = Promise.withResolvers<Response>();
    let reads = 0;
    vi.stubGlobal(
        "fetch",
        vi.fn(async (url: string) => {
            if (url.includes("processing=1"))
                return Response.json({ processing: current });
            if (url.includes("content=1"))
                return reads++ === 0 ? contentReply(1) : newText.promise;
            return Response.json({});
        }),
    );
    render(
        <ItemDetailProvider
            itemId={row.id}
            kind="audio"
            recording={row}
            initialData={current}
        >
            <Panel />
        </ItemDetailProvider>,
    );
    await act(async () => {});
    expect(screen.getByText("Transcribing audio…")).toBeTruthy();
    expect(shownTranscript()).toBeNull();

    current = projection(2, false);
    await act(async () => invalidateItemProcessing(row.id, "check"));
    expect(reads).toBe(2);
    expect(shownTranscript()).toBeNull();
    expect(screen.getByText("Transcribing audio…")).toBeTruthy();

    await act(async () => newText.resolve(contentReply(2)));
    expect(shownTranscript()).toContain("Transcript 2");
    expect(screen.queryByText("Transcribing audio…")).toBeNull();
});

it("shows the transcript again at once when a run ended without a new one", async () => {
    let current = projection(1, true);
    vi.stubGlobal(
        "fetch",
        vi.fn(async (url: string) => {
            if (url.includes("processing=1"))
                return Response.json({ processing: current });
            return url.includes("content=1")
                ? contentReply(1)
                : Response.json({});
        }),
    );
    render(
        <ItemDetailProvider
            itemId={row.id}
            kind="audio"
            recording={row}
            initialData={current}
        >
            <Panel />
        </ItemDetailProvider>,
    );
    await act(async () => {});
    expect(shownTranscript()).toBeNull();

    current = projection(1, false);
    await act(async () => invalidateItemProcessing(row.id, "check"));
    expect(shownTranscript()).toContain("Transcript 1");
    expect(screen.queryByText("Transcribing audio…")).toBeNull();
});
