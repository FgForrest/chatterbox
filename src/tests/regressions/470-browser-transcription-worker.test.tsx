// @vitest-environment jsdom

import {
    act,
    cleanup,
    fireEvent,
    render,
    screen,
} from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { TranscribeInBrowserButton } from "@/components/dashboard/transcribe-in-browser-button";
import {
    RecordingCutButton,
    RecordingCutProvider,
} from "@/components/recordings/recording-cut";
import { BrowserTranscriber } from "@/lib/transcription/browser-transcriber";
import { decodeAudioToMono16k } from "@/lib/transcription/decode-audio";
import type { Recording } from "@/types/recording";

vi.mock("@/lib/transcription/decode-audio", () => ({
    decodeAudioToMono16k: vi.fn(),
}));

class TestWorker extends EventTarget {
    static instances: TestWorker[] = [];
    postMessage = vi.fn();
    terminate = vi.fn();

    constructor() {
        super();
        TestWorker.instances.push(this);
    }

    ready() {
        this.dispatchEvent(
            new MessageEvent("message", { data: { type: "ready" } }),
        );
    }

    fail() {
        this.dispatchEvent(
            new ErrorEvent("error", { message: "Worker failed" }),
        );
    }
}

const recording: Recording = {
    id: "browser-worker-recording",
    filename: "Planning notes",
    startTime: new Date(0).toISOString(),
    duration: 3_000,
    filesize: 10,
    deviceSn: "local",
};

function Pane({ id }: { id: string }) {
    return (
        <RecordingCutProvider
            recording={{ ...recording, id }}
            transcripts={[]}
            transcribing={false}
            shared={false}
            onChanged={vi.fn()}
        >
            <TranscribeInBrowserButton recordingId={id} onComplete={vi.fn()} />
            <RecordingCutButton />
        </RecordingCutProvider>
    );
}

const transcribe = () =>
    screen.getByRole<HTMLButtonElement>("button", {
        name: "Transcribe in browser",
    });
const cut = () =>
    screen.getByRole<HTMLButtonElement>("button", {
        name: /cut the start and end/i,
    });

beforeEach(() => {
    TestWorker.instances = [];
    vi.stubGlobal("Worker", TestWorker);
    vi.mocked(decodeAudioToMono16k).mockResolvedValue(new Float32Array([0.1]));
});

afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
});

it.each([
    "mounted",
    "unmounted",
] as const)("releases the browser run when its active worker errors while the pane is %s", async (state) => {
    const fetchMock = vi.fn(async (_url: string) => new Response("audio"));
    vi.stubGlobal("fetch", fetchMock);
    const pane = render(<Pane id={state} />);
    await act(async () => fireEvent.click(transcribe()));
    const [worker] = TestWorker.instances;
    await act(async () => worker.ready());
    expect(worker.postMessage).toHaveBeenCalledTimes(1);
    expect(
        screen.getByRole<HTMLButtonElement>("button", {
            name: /wait for transcription/i,
        }).disabled,
    ).toBe(true);

    if (state === "unmounted") pane.rerender(<div />);
    expect(worker.terminate).not.toHaveBeenCalled();
    await act(async () => worker.fail());
    if (state === "unmounted") pane.rerender(<Pane id={state} />);
    expect(worker.terminate).toHaveBeenCalledTimes(1);
    expect(transcribe().disabled).toBe(false);
    expect(cut().disabled).toBe(false);
    expect(
        fetchMock.mock.calls.filter(([url]) => url.endsWith("/audio")),
    ).toHaveLength(1);
    expect(
        fetchMock.mock.calls.some(([url]) =>
            url.endsWith("/transcription/from-browser"),
        ),
    ).toBe(false);
});

it("releases the browser run when audio fetch aborts", async () => {
    vi.stubGlobal(
        "fetch",
        vi.fn(async () => {
            throw new DOMException("Aborted", "AbortError");
        }),
    );
    render(<Pane id={recording.id} />);
    await act(async () => fireEvent.click(transcribe()));
    expect(transcribe().disabled).toBe(false);
    expect(cut().disabled).toBe(false);
    expect(TestWorker.instances).toHaveLength(0);
});

it.each([
    "initialize",
    "decode",
] as const)("settles the pending %s when the worker is terminated", async (phase) => {
    const transcriber = new BrowserTranscriber();
    const initialized = transcriber.initialize();
    let operation: Promise<unknown> = initialized;
    if (phase === "decode") {
        TestWorker.instances[0].ready();
        await initialized;
        vi.mocked(decodeAudioToMono16k).mockReturnValueOnce(
            new Promise(() => {}),
        );
        operation = transcriber.transcribe(new File(["audio"], "audio.ogg"));
    }
    const settled = expect(operation).rejects.toMatchObject({
        name: "AbortError",
    });
    transcriber.terminate();
    await settled;
}, 1_000);
