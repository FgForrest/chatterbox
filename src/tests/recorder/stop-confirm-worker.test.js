import { expect, it, vi } from "vitest";
import {
    MEETING_ACTIVE_WINDOW_MS,
    STOP_CONFIRM_KEY,
} from "../../../extensions/recorder/lib/constants.js";
import {
    extension,
    h,
    message,
    offscreen,
    sender,
    settle,
    startFromPopup,
} from "./meeting-worker-fixture.js";

const confirmUrl = (captureId) =>
    `chrome-extension://test/confirm/confirm.html?captureId=${captureId}`;

async function start() {
    expect(await startFromPopup()).toMatchObject({ ok: true });
    await vi.waitFor(() =>
        expect(h.session.recordingState.sessionId).toBeTruthy(),
    );
    await settle();
    return h.session.recordingState.captureId;
}

async function levels(captureId, systemDb) {
    h.listeners.message(
        { type: "levels", captureId, micDb: -70, systemDb },
        offscreen,
        () => {},
    );
    await settle();
    await settle();
}

const stopCalls = () =>
    chrome.runtime.sendMessage.mock.calls.filter(
        ([request]) => request.type === "stop",
    );
const confirmWindows = () =>
    chrome.windows.create.mock.calls.filter(([options]) =>
        options.url.includes("/confirm/confirm.html"),
    );
const clickStop = (captureId, from = extension, fields = {}) =>
    message(
        { type: "stop-recording", captureId, askAgenda: true, ...fields },
        from,
    );

it("notes when the other side was last heard, ignoring silence", async () => {
    const captureId = await start();
    expect(h.session.recordingState.sourceHeardAt).toBeNull();
    await levels(captureId, -62);
    expect(h.session.recordingState.sourceHeardAt).toBeNull();
    const before = Date.now();
    await levels(captureId, -30);
    expect(h.session.recordingState.sourceHeardAt).toBeGreaterThanOrEqual(
        before,
    );
    expect(h.session.recordingState.levels).toEqual({
        micDb: -70,
        systemDb: -30,
    });
});

it.each([
    ["popup", () => extension],
    ["pill", () => sender()],
])("asks the %s before stopping while others were just heard", async (_surface, from) => {
    const captureId = await start();
    await levels(captureId, -20);
    expect(await clickStop(captureId, from())).toEqual({
        ok: true,
        meetingActive: true,
    });
    expect(stopCalls()).toHaveLength(0);
    expect(h.session.recordingState).toMatchObject({
        stopped: false,
        captureStopping: false,
    });

    expect(
        await message(
            { type: "stop-recording", reason: "user", captureId },
            from(),
        ),
    ).toEqual({ ok: true });
    expect(stopCalls()).toHaveLength(1);
});

it("stops at once when the other side has been quiet for the whole window", async () => {
    const captureId = await start();
    await levels(captureId, -20);
    h.session.recordingState.sourceHeardAt =
        Date.now() - MEETING_ACTIVE_WINDOW_MS - 1;
    expect(await clickStop(captureId)).toEqual({ ok: true });
    expect(stopCalls()).toHaveLength(1);
});

it("lets the confirmation window ask even after the meeting went quiet", async () => {
    const captureId = await start();
    expect(
        await clickStop(
            captureId,
            { id: "test", url: confirmUrl(captureId) },
            { askConfirm: true },
        ),
    ).toEqual({ ok: true, meetingActive: true });
    expect(stopCalls()).toHaveLength(0);
});

it("opens one centered confirmation for the shortcut and never stops on a repeated press", async () => {
    const captureId = await start();
    await levels(captureId, -20);
    chrome.windows.getLastFocused.mockResolvedValue({
        left: 100,
        top: 50,
        width: 1400,
        height: 900,
    });
    chrome.windows.create.mockClear();
    await h.listeners.command("toggle-recording");
    expect(confirmWindows()).toEqual([
        [
            {
                url: confirmUrl(captureId),
                type: "popup",
                focused: true,
                width: 400,
                height: 260,
                left: 600,
                top: 370,
            },
        ],
    ]);
    expect(h.session[STOP_CONFIRM_KEY]).toEqual({ captureId, windowId: 77 });
    expect(stopCalls()).toHaveLength(0);

    h.session.recordingState.sourceHeardAt =
        Date.now() - MEETING_ACTIVE_WINDOW_MS - 1;
    await h.listeners.command("toggle-recording");
    expect(confirmWindows()).toHaveLength(1);
    expect(chrome.windows.update).toHaveBeenCalledWith(77, { focused: true });
    expect(stopCalls()).toHaveLength(0);

    h.listeners.windowRemoved(77);
    await settle();
    await settle();
    expect(h.session[STOP_CONFIRM_KEY]).toBeUndefined();
    await h.listeners.command("toggle-recording");
    expect(confirmWindows()).toHaveLength(1);
    expect(stopCalls()).toHaveLength(1);
});

it("replaces a confirmation window that Chrome no longer has", async () => {
    const captureId = await start();
    await levels(captureId, -20);
    h.session[STOP_CONFIRM_KEY] = { captureId, windowId: 12 };
    chrome.windows.update.mockRejectedValueOnce(
        new Error("No window with id: 12"),
    );
    chrome.windows.create.mockClear();
    await h.listeners.command("toggle-recording");
    expect(confirmWindows()).toHaveLength(1);
    expect(h.session[STOP_CONFIRM_KEY]).toEqual({ captureId, windowId: 77 });
    expect(stopCalls()).toHaveLength(0);
});

it("stops from the shortcut at once when nobody else was heard", async () => {
    await start();
    chrome.windows.create.mockClear();
    await h.listeners.command("toggle-recording");
    expect(confirmWindows()).toHaveLength(0);
    expect(stopCalls()).toHaveLength(1);
});

it("keeps lifecycle stops immediate while the meeting still sounds", async () => {
    const captureId = await start();
    await levels(captureId, -20);
    await h.listeners.tabRemoved(7);
    expect(stopCalls()).toHaveLength(1);
    expect(confirmWindows()).toHaveLength(0);
});
