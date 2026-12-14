// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import { act } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import * as bundle from "../../../extensions/recorder/bundle/folders.jsx";
import {
    PICKER_WINDOW_SIZE,
    SOURCE_SPEECH_DB,
    STATE,
} from "../../../extensions/recorder/lib/constants.js";
import { mountRecordingControls } from "../../../extensions/recorder/lib/recording-controls.js";
import { isWaitingForUpload } from "../../../extensions/recorder/lib/upload-state.js";

vi.mock("../../../extensions/recorder/lib/connection-notice.js", () => ({
    mountConnectionNotice: () => ({
        ready: Promise.resolve(),
        update: vi.fn(),
        destroy: vi.fn(),
    }),
}));

vi.mock("../../../extensions/recorder/generated/folders.js", () => ({
    createFolderField: (...args) => bundle.createFolderField(...args),
    createRecordingFolder: (...args) => bundle.createRecordingFolder(...args),
}));

const catalog = JSON.parse(
    readFileSync("extensions/recorder/_locales/en/messages.json", "utf8"),
);
const t = (key, substitution = "") =>
    (catalog[key]?.message ?? key).replace("$1", substitution);
const state = {
    state: "recording",
    sessionId: "one",
    pickerRequestId: "request-1",
    startedAt: new Date().toISOString(),
    uploaded: [],
    folderId: "work",
    folderLabel: "Organization / Planning",
    folderScope: "org",
    recordingFolderOverride: true,
};
let widget;
let pickerFolder;
let listener;
let send;
beforeEach(() => {
    vi.useFakeTimers();
    send = vi.fn(async (message) => {
        if (message.type === "get-state") return { state };
        if (message.type === "get-folders")
            return message.id
                ? { ok: false, status: 404 }
                : {
                      ok: true,
                      folders: [{ id: "review", path: "Private / Review" }],
                  };
        if (message.type === "set-recording-folder")
            return { ok: false, error: "Folder save refused" };
        return { ok: true };
    });
    vi.stubGlobal("chrome", {
        i18n: { getMessage: t, getUILanguage: () => "en" },
        runtime: {
            getURL: (path) => `chrome-extension://test/${path}`,
            sendMessage: send,
            onMessage: {
                addListener: (fn) => {
                    listener = fn;
                },
                removeListener: vi.fn(),
            },
        },
        storage: {
            local: {
                get: async () => ({
                    serverUrl: "https://recorder.example.com",
                    encryptedApiKey: { nonce: [1] },
                    dataUseAcknowledgedAt: "now",
                    serverDefaults: { recordingFolderOverride: true },
                }),
                set: vi.fn(async () => {}),
            },
            session: { get: async () => ({}) },
            onChanged: { addListener: vi.fn(), removeListener: vi.fn() },
        },
        tabs: { query: async () => [{ id: 8, url: "https://example.com" }] },
        desktopCapture: { chooseDesktopMedia: vi.fn() },
    });
    vi.stubGlobal("navigator", {
        permissions: { query: async () => ({ state: "granted" }) },
    });
});
afterEach(async () => {
    await act(async () => {
        widget?.destroy();
        pickerFolder?.destroy();
    });
    widget = undefined;
    pickerFolder = undefined;
    vi.clearAllTimers();
    vi.useRealTimers();
    vi.unstubAllGlobals();
    document.body.replaceChildren();
});

async function refuseThenStop(container, stopId, message) {
    const remove = container.querySelector(
        'button[aria-label="Remove from Planning"]',
    );
    expect(remove).toBeTruthy();
    await act(async () => remove.click());
    expect(send).toHaveBeenCalledWith({
        type: "set-recording-folder",
        sessionId: "one",
        folderId: null,
        folderLabel: null,
        folderScope: null,
    });
    expect(container.textContent).toContain("Folder save refused");
    expect(
        container.querySelector(".recorder-folder-target button").textContent,
    ).toBe("Planning");
    await act(async () => document.getElementById(stopId).click());
    expect(send).toHaveBeenCalledWith(message);
}

it.each([
    "popup",
    "panel",
])("sends stop-recording from %s after the real bundled folder save is refused", async (variant) => {
    document.documentElement.innerHTML = readFileSync(
        "extensions/recorder/popup/popup.html",
        "utf8",
    );
    await act(async () => {
        widget = await mountRecordingControls(document.body, { variant });
    });
    await refuseThenStop(
        document.getElementById("recording-folder-row"),
        "stop",
        {
            type: "stop-recording",
            reason: "user",
            sessionId: "one",
            askAgenda: true,
        },
    );
});

it.each([
    "popup",
    "panel",
])("shows both folder recovery choices in the %s", async (variant) => {
    document.documentElement.innerHTML = readFileSync(
        "extensions/recorder/popup/popup.html",
        "utf8",
    );
    await act(async () => {
        widget = await mountRecordingControls(document.body, { variant });
    });
    expect(
        send.mock.calls.some(
            ([request]) => request.type === "set-recording-folder",
        ),
    ).toBe(false);
    await act(async () =>
        widget.render({
            ...state,
            captureId: "capture-one",
            state: "error",
            stopped: true,
            blocked: true,
            completionFolderRefused: true,
            startFolderId: "original",
            startFolderLabel: "Private / Original",
            error: t("completionFolderRefused", state.folderLabel),
        }),
    );
    const recovery = document.getElementById("folder-recovery");
    const folderRow = document.getElementById("recording-folder-row");
    expect(recovery.hidden).toBe(false);
    expect(recovery.contains(folderRow)).toBe(true);
    expect(document.getElementById("error-text").textContent).toContain(
        state.folderLabel,
    );
    expect(document.getElementById("retry").hidden).toBe(true);
    const original = document.getElementById("save-start-folder");
    expect(original.textContent).toContain("Private / Original");
    await act(async () => original.click());
    expect(send).toHaveBeenCalledWith({
        type: "retry-completion-folder",
        captureId: "capture-one",
        useStartFolder: true,
    });
    await act(async () =>
        folderRow.querySelector(".recorder-folder-target button").click(),
    );
    await act(async () =>
        [...document.querySelectorAll('[role="option"]')]
            .find((option) => option.textContent.includes("Review"))
            .click(),
    );
    expect(send).toHaveBeenCalledWith(
        expect.objectContaining({
            type: "retry-completion-folder",
            captureId: "capture-one",
            folderId: "review",
            folderLabel: "Private / Review",
        }),
    );
    await act(async () => widget.render(state));
    expect(recovery.hidden).toBe(true);
    expect(folderRow.nextElementSibling).toBe(
        document.getElementById("start-folder-notice"),
    );
});

it.each([
    "popup",
    "panel",
])("links a sealed recording the server saved without its folder in the %s", async (variant) => {
    document.documentElement.innerHTML = readFileSync(
        "extensions/recorder/popup/popup.html",
        "utf8",
    );
    await act(async () => {
        widget = await mountRecordingControls(document.body, { variant });
    });
    const completed = {
        state: "completed",
        protocol: 2,
        folderId: "work",
        folderLabel: "Organization / Planning",
        recordingUrl: "https://recorder.example.com/recordings/one",
    };
    const notice = document.getElementById("completion-folder-notice");
    const link = document.getElementById("open-unfiled-recording");
    await act(async () =>
        widget.render({ ...completed, folderFilingDeferred: true }),
    );
    expect(notice.hidden).toBe(false);
    expect(notice.textContent).toBe(
        "The server saved this recording without a folder because “Organization / Planning” was unavailable.",
    );
    expect(link.hidden).toBe(false);
    expect(link.textContent).toBe("Open recording to choose a folder");
    expect(link.getAttribute("href")).toBe(completed.recordingUrl);
    await act(async () =>
        widget.render({ ...completed, folderFilingDeferred: false }),
    );
    expect(notice.hidden).toBe(true);
    expect(notice.textContent).toBe("");
    expect(link.hidden).toBe(true);
});

it.each([
    "popup",
    "panel",
])("shows the named start refusal and an Add to folder action in the %s", async (variant) => {
    document.documentElement.innerHTML = readFileSync(
        "extensions/recorder/popup/popup.html",
        "utf8",
    );
    await act(async () => {
        widget = await mountRecordingControls(document.body, { variant });
    });
    await act(async () =>
        widget.render({
            ...state,
            folderId: null,
            folderLabel: null,
            folderScope: null,
            startFolderNotice: t("startFolderRefused", state.folderLabel),
        }),
    );
    const notice = document.getElementById("start-folder-notice");
    const folderRow = document.getElementById("recording-folder-row");
    expect(notice.hidden).toBe(false);
    expect(notice.textContent).toBe(
        "The server refused “Organization / Planning”. Recording without a folder.",
    );
    expect(folderRow.querySelector("button").textContent).toBe("Add to folder");
    await act(async () => widget.render({ ...state, startFolderNotice: null }));
    expect(notice.hidden).toBe(true);
});

it("sends stop-recording from the picker after the real bundled folder save is refused", async () => {
    document.documentElement.innerHTML = readFileSync(
        "extensions/recorder/picker/picker.html",
        "utf8",
    );
    vi.stubGlobal("location", {
        href: "https://example.com/picker?requestId=request-1",
    });
    const source = readFileSync(
        "extensions/recorder/picker/picker.js",
        "utf8",
    ).replace(/^import[\s\S]*?from "[^"]+";\s*/gm, "");
    new Function(
        "createCaptureHost",
        "openSystemAudio",
        "PICKER_WINDOW_SIZE",
        "RECORDER_WINDOW_WIDTH",
        "SOURCE_SPEECH_DB",
        "STATE",
        "isWaitingForUpload",
        "fitWindowToContent",
        "localizeDocument",
        "t",
        "createRecordingFolder",
        "mountConnectionNotice",
        "captureRefusalNotice",
        source,
    )(
        () => ({}),
        vi.fn(),
        PICKER_WINDOW_SIZE,
        430,
        SOURCE_SPEECH_DB,
        STATE,
        isWaitingForUpload,
        vi.fn(),
        vi.fn(),
        t,
        (options) => {
            pickerFolder = bundle.createRecordingFolder(options);
            return pickerFolder;
        },
        () => ({ update: vi.fn(), destroy: vi.fn() }),
        vi.fn(),
    );
    await act(async () => listener({ type: "state", state }));
    await refuseThenStop(
        document.getElementById("picker-folder-row"),
        "picker-stop",
        {
            type: "stop-recording",
            reason: "user",
            sessionId: "one",
            askAgenda: true,
        },
    );
});
