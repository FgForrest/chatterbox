// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import "../../../extensions/recorder/lib/recording-stop.js";
import {
    PICKER_WINDOW_SIZE,
    RECORDER_WINDOW_WIDTH,
    SOURCE_SPEECH_DB,
    STATE,
} from "../../../extensions/recorder/lib/constants.js";
import { formatBufferedBytes } from "../../../extensions/recorder/lib/pending-recordings.js";
import { isWaitingForUpload } from "../../../extensions/recorder/lib/upload-state.js";

const catalog = JSON.parse(
    readFileSync("extensions/recorder/_locales/en/messages.json", "utf8"),
);
const t = (key, substitution = "") =>
    (catalog[key]?.message ?? key).replace("$1", substitution);
const state = {
    state: STATE.recording,
    captureId: "capture-1",
    pickerRequestId: "request-1",
    startedAt: new Date().toISOString(),
    uploaded: [],
    sourceEndedAt: Date.now(),
};
let listener;
let choices;
let capture;
let openSystemAudio;

function liveStream() {
    const track = { readyState: "live", stop: vi.fn() };
    return {
        track,
        stream: { getAudioTracks: () => [track], getTracks: () => [track] },
    };
}

beforeEach(() => {
    document.documentElement.innerHTML = readFileSync(
        "extensions/recorder/picker/picker.html",
        "utf8",
    );
    vi.stubGlobal("location", {
        href: "chrome-extension://test/picker/picker.html?requestId=request-1",
    });
    choices = [];
    capture = { replaceSystemSource: vi.fn(() => true) };
    openSystemAudio = vi.fn();
    vi.stubGlobal("chrome", {
        i18n: { getMessage: t, getUILanguage: () => "en" },
        runtime: {
            sendMessage: vi.fn(async () => ({ ok: true })),
            onMessage: {
                addListener: (fn) => {
                    listener = fn;
                },
            },
        },
        storage: { session: { get: async () => ({}) } },
        desktopCapture: {
            chooseDesktopMedia: vi.fn((_sources, callback) => {
                choices.push(callback);
                return choices.length;
            }),
            cancelChooseDesktopMedia: vi.fn(),
        },
        windows: {
            getCurrent: vi.fn(async () => ({ id: 5, state: "normal" })),
            update: vi.fn(async () => ({})),
        },
    });
    const source = readFileSync(
        "extensions/recorder/picker/picker.js",
        "utf8",
    ).replace(/^import[\s\S]*?from "[^"]+";\s*/gm, "");
    new Function(
        "createCaptureHost",
        "openSystemAudio",
        "captureRefusalNotice",
        "mountConnectionNotice",
        "PICKER_WINDOW_SIZE",
        "RECORDER_WINDOW_WIDTH",
        "SOURCE_SPEECH_DB",
        "STATE",
        "fitWindowToContent",
        "localizeDocument",
        "t",
        "formatBufferedBytes",
        "isWaitingForUpload",
        "createRecordingFolder",
        source,
    )(
        () => capture,
        openSystemAudio,
        vi.fn(),
        () => ({ update: vi.fn(), destroy: vi.fn() }),
        PICKER_WINDOW_SIZE,
        RECORDER_WINDOW_WIDTH,
        SOURCE_SPEECH_DB,
        STATE,
        vi.fn(),
        vi.fn(),
        t,
        formatBufferedBytes,
        isWaitingForUpload,
        () => ({ render: vi.fn(), close: vi.fn(), destroy: vi.fn() }),
    );
});

afterEach(() => {
    vi.unstubAllGlobals();
    document.body.replaceChildren();
});

const card = () => document.getElementById("picker-source-ended");
const sourceError = () => document.getElementById("picker-source-error");
const choosing = () =>
    document.documentElement.classList.contains("choosing-source");

async function shareAgain() {
    listener({ type: "state", state });
    expect(card().hidden).toBe(false);
    document.getElementById("picker-share-again").click();
    await vi.waitFor(() => expect(choices).toHaveLength(2));
    expect(choosing()).toBe(true);
    expect(chrome.windows.update).toHaveBeenCalledWith(5, {
        width: PICKER_WINDOW_SIZE.width,
        height: PICKER_WINDOW_SIZE.height,
    });
    return choices[1];
}

async function windowRestored() {
    await vi.waitFor(() =>
        expect(chrome.windows.update).toHaveBeenLastCalledWith(5, {
            width: RECORDER_WINDOW_WIDTH,
        }),
    );
    expect(choosing()).toBe(false);
    expect(document.getElementById("picker-share-again").disabled).toBe(false);
}

it("feeds a newly chosen source into the running recording", async () => {
    const next = liveStream();
    openSystemAudio.mockResolvedValueOnce(next.stream);
    const choose = await shareAgain();
    choose("stream-2", { canRequestAudioTrack: true });
    await vi.waitFor(() =>
        expect(capture.replaceSystemSource).toHaveBeenCalledWith(next.stream),
    );
    expect(openSystemAudio).toHaveBeenCalledWith("stream-2");
    await windowRestored();
    expect(next.track.stop).not.toHaveBeenCalled();

    listener({ type: "state", state: { ...state, sourceEndedAt: null } });
    expect(card().hidden).toBe(true);
});

it("releases a source chosen after the recording already stopped", async () => {
    const next = liveStream();
    openSystemAudio.mockResolvedValueOnce(next.stream);
    capture.replaceSystemSource.mockReturnValueOnce(false);
    const choose = await shareAgain();
    choose("stream-2", { canRequestAudioTrack: true });
    await windowRestored();
    expect(next.track.stop).toHaveBeenCalledOnce();
});

it("keeps the card and says why when the chosen source has no audio", async () => {
    const choose = await shareAgain();
    choose("stream-2", { canRequestAudioTrack: false });
    await windowRestored();
    expect(openSystemAudio).not.toHaveBeenCalled();
    expect(capture.replaceSystemSource).not.toHaveBeenCalled();
    expect(card().hidden).toBe(false);
    expect(sourceError().hidden).toBe(false);
    expect(sourceError().textContent).toBe(t("sourceHasNoAudio"));
});

it("leaves the window alone when Chrome's dialog is dismissed", async () => {
    const choose = await shareAgain();
    choose("", {});
    await windowRestored();
    expect(capture.replaceSystemSource).not.toHaveBeenCalled();
    expect(sourceError().hidden).toBe(true);
    expect(card().hidden).toBe(false);
});
