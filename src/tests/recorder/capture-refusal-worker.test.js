import { afterEach, expect, it, vi } from "vitest";
import { STATE } from "../../../extensions/recorder/lib/constants.js";
import {
    extension,
    h,
    message,
    offscreen,
    settle,
    startFromPopup,
} from "./meeting-worker-fixture.js";

const NOT_INVOKED =
    "Extension has not been invoked for the current page (see activeTab permission). Chrome pages cannot be captured.";
const ACTIVE_STREAM = "Cannot capture a tab with an active stream.";
const panel = {
    ...extension,
    url: "chrome-extension://test/agenda/agenda.html?tab=7",
};

function refuse(text) {
    chrome.tabCapture.getMediaStreamId.mockImplementationOnce(
        (_input, callback) => {
            chrome.runtime.lastError = { message: text };
            try {
                callback(undefined);
            } finally {
                delete chrome.runtime.lastError;
            }
        },
    );
}

afterEach(() => {
    vi.restoreAllMocks();
    chrome.runtime.getContexts.mockResolvedValue([]);
});

it("keeps Chrome's reason with the tab's last invocation and hands it to the picker", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    h.listeners.clicked(h.tabs.get(7));
    await settle();
    await h.listeners.updated(7, { status: "loading" }, h.tabs.get(7));
    refuse(NOT_INVOKED);

    expect(
        await message(
            {
                type: "start-recording",
                payload: {
                    tabId: 7,
                    noticeAcknowledgedAt: "2026-10-20T12:30:00Z",
                },
            },
            panel,
        ),
    ).toMatchObject({ ok: true, pending: true });

    expect(chrome.windows.create).toHaveBeenCalledWith(
        expect.objectContaining({
            url: expect.stringContaining("picker/picker.html?requestId="),
        }),
    );
    expect(h.session.recordingState).toMatchObject({
        state: STATE.awaitingPicker,
        captureRefusal: { cause: "not-invoked", message: NOT_INVOKED },
    });
    expect(h.local.captureRefusals).toEqual([
        expect.objectContaining({
            cause: "not-invoked",
            message: NOT_INVOKED,
            source: "panel",
            invokedVia: "toolbar",
            invokedSecondsBefore: expect.any(Number),
            loadedSinceInvocation: true,
            lastCaptureSecondsBefore: null,
            offscreenOpen: false,
            extensionVersion: chrome.runtime.getManifest().version,
        }),
    ]);
    expect(JSON.stringify(h.local.captureRefusals)).not.toMatch(
        /meet\.google|abc-defg-hij|recorder\.example/,
    );
    expect(warn).toHaveBeenCalledWith(
        expect.stringContaining("refused direct tab capture"),
        NOT_INVOKED,
    );
});

it("notes a popup start and a capture document that was already open", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    chrome.runtime.getContexts.mockResolvedValue([
        { contextType: "OFFSCREEN_DOCUMENT" },
    ]);
    refuse(ACTIVE_STREAM);

    expect(await startFromPopup()).toMatchObject({ ok: true, pending: true });

    expect(h.local.captureRefusals).toEqual([
        expect.objectContaining({
            cause: "active-stream",
            source: "popup",
            invokedVia: "popup",
            loadedSinceInvocation: false,
            offscreenOpen: true,
        }),
    ]);
    expect(h.session.recordingState.captureRefusal).toEqual({
        cause: "active-stream",
        message: ACTIVE_STREAM,
    });
});

it("records nothing when Chrome grants the tab capture", async () => {
    expect(await startFromPopup()).toMatchObject({ ok: true });

    expect(chrome.windows.create).not.toHaveBeenCalled();
    expect(h.local.captureRefusals).toBeUndefined();
    expect(h.session.recordingState.captureRefusal ?? null).toBeNull();
});

it("notes when a tab's capture stops and forgets the tab when it closes", async () => {
    expect(await startFromPopup()).toMatchObject({ ok: true });
    const { captureId } = h.session.recordingState;

    h.listeners.message(
        {
            type: "recording-stopped",
            captureId,
            stoppedAt: "2026-10-20T12:40:00Z",
            chunkCount: 1,
        },
        offscreen,
        () => {},
    );
    await vi.waitFor(() =>
        expect(h.session["capture-stopped:7"]).toEqual(expect.any(Number)),
    );
    expect(h.session["capture-invoked:7"]).toMatchObject({ via: "popup" });

    await h.listeners.tabRemoved(7);
    expect(h.session).not.toHaveProperty("capture-stopped:7");
    expect(h.session).not.toHaveProperty("capture-invoked:7");
});

it("notes when a picker capture started from the meeting tab stops", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    refuse(NOT_INVOKED);
    expect(
        await message(
            {
                type: "start-recording",
                payload: {
                    tabId: 7,
                    noticeAcknowledgedAt: "2026-10-20T12:30:00Z",
                },
            },
            panel,
        ),
    ).toMatchObject({ ok: true, pending: true });
    const { pickerRequestId } = h.session.recordingState;
    const picker = {
        ...extension,
        url: `chrome-extension://test/picker/picker.html?requestId=${pickerRequestId}`,
        tab: { windowId: 77 },
    };
    expect(
        await message(
            { type: "desktop-capture-ready", requestId: pickerRequestId },
            picker,
        ),
    ).toMatchObject({ ok: true });
    const { captureId, captureMode, tabId } = h.session.recordingState;
    expect({ captureMode, tabId }).toEqual({
        captureMode: "desktop",
        tabId: 7,
    });

    h.listeners.message(
        {
            type: "recording-stopped",
            captureId,
            stoppedAt: "2026-10-20T12:40:00Z",
            chunkCount: 1,
        },
        picker,
        () => {},
    );
    await vi.waitFor(() =>
        expect(h.session["capture-stopped:7"]).toEqual(expect.any(Number)),
    );
});
