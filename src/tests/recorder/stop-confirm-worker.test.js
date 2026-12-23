import { expect, it, vi } from "vitest";
import {
    ALARMS,
    MEETING_ACTIVE_WINDOW_MS,
    SOURCE_ENDED_STOP_MS,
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

function pickerSender() {
    const { pickerRequestId, captureWindowId } = h.session.recordingState;
    return {
        ...extension,
        url: `chrome-extension://test/picker/picker.html?requestId=${pickerRequestId}`,
        tab: { windowId: captureWindowId },
    };
}

async function startDesktop() {
    expect(await startFromPopup({ forceDesktop: true })).toMatchObject({
        ok: true,
    });
    expect(
        await message(
            {
                type: "desktop-capture-ready",
                requestId: h.session.recordingState.pickerRequestId,
            },
            pickerSender(),
        ),
    ).toMatchObject({ ok: true });
    await vi.waitFor(() =>
        expect(h.session.recordingState.sessionId).toBeTruthy(),
    );
    await settle();
    return h.session.recordingState.captureId;
}

async function hostEvent(event, from) {
    h.listeners.message(event, from, () => {});
    for (let i = 0; i < 4; i++) await settle();
}

const levels = (captureId, systemDb, from = offscreen) =>
    hostEvent({ type: "levels", captureId, micDb: -70, systemDb }, from);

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

const sourceNotice = (captureId) => `source-ended:${captureId}`;

async function stopSharing(captureId) {
    await levels(captureId, -20, pickerSender());
    await hostEvent({ type: "stream-ended", captureId }, pickerSender());
}

it("keeps a picker recording's microphone after Stop sharing while others were just heard", async () => {
    const captureId = await startDesktop();
    await stopSharing(captureId);
    expect(stopCalls()).toHaveLength(0);
    expect(h.session.recordingState).toMatchObject({
        stopped: false,
        captureStopping: false,
        sourceEndedAt: expect.any(Number),
    });
    expect(chrome.alarms.create).toHaveBeenCalledWith(ALARMS.sourceEnded, {
        delayInMinutes: SOURCE_ENDED_STOP_MS / 60_000,
    });
    expect(chrome.windows.update).toHaveBeenCalledWith(77, {
        state: "normal",
        focused: true,
    });
    expect(chrome.notifications.create).toHaveBeenCalledWith(
        sourceNotice(captureId),
        expect.objectContaining({
            title: "sourceEndedTitle",
            message: "sourceEndedBody",
            requireInteraction: true,
        }),
    );
    expect(chrome.tabs.sendMessage).toHaveBeenCalledWith(
        7,
        expect.objectContaining({
            view: "recording",
            state: expect.objectContaining({ sourceEnded: true }),
        }),
        { frameId: 0 },
    );
    expect(JSON.stringify(chrome.tabs.sendMessage.mock.calls)).not.toContain(
        "sourceEndedAt",
    );

    expect(await clickStop(captureId)).toEqual({ ok: true });
    expect(stopCalls()).toHaveLength(1);
    expect(chrome.alarms.clear).toHaveBeenCalledWith(ALARMS.sourceEnded);
    expect(chrome.notifications.clear).toHaveBeenCalledWith(
        sourceNotice(captureId),
    );
});

it("returns to a full recording when the picker shares a source again", async () => {
    const captureId = await startDesktop();
    await stopSharing(captureId);
    chrome.alarms.clear.mockClear();
    await hostEvent({ type: "source-resumed", captureId }, pickerSender());
    expect(h.session.recordingState.sourceEndedAt).toBeNull();
    expect(chrome.alarms.clear).toHaveBeenCalledWith(ALARMS.sourceEnded);
    expect(chrome.notifications.clear).toHaveBeenCalledWith(
        sourceNotice(captureId),
    );
    expect(stopCalls()).toHaveLength(0);

    await levels(captureId, -20, pickerSender());
    expect(await clickStop(captureId)).toEqual({
        ok: true,
        meetingActive: true,
    });
});

it("ignores a source-resumed message that does not come from the picker window", async () => {
    const captureId = await startDesktop();
    await stopSharing(captureId);
    await hostEvent({ type: "source-resumed", captureId }, extension);
    expect(h.session.recordingState.sourceEndedAt).toEqual(expect.any(Number));
});

it("stops and saves when sharing does not resume in time", async () => {
    const captureId = await startDesktop();
    await stopSharing(captureId);
    await h.listeners.alarm({ name: ALARMS.sourceEnded });
    expect(stopCalls()).toHaveLength(1);
    expect(h.session.recordingState.stopReason).toBe("stream-ended");
    expect(chrome.notifications.create).toHaveBeenLastCalledWith(
        undefined,
        expect.objectContaining({
            title: "recordingStopped",
            message: "sourceEndedStopped",
        }),
    );

    await h.listeners.alarm({ name: ALARMS.sourceEnded });
    expect(stopCalls()).toHaveLength(1);
});

it.each([
    [
        "a tab recording",
        async () => {
            const captureId = await start();
            await levels(captureId, -20);
            return { captureId, from: offscreen };
        },
    ],
    [
        "a picker recording after the meeting went quiet",
        async () => ({ captureId: await startDesktop(), from: pickerSender() }),
    ],
    [
        "a picker recording without a working microphone",
        async () => {
            const captureId = await startDesktop();
            await levels(captureId, -20, pickerSender());
            h.session.recordingState.micWarning = "Microphone unavailable";
            return { captureId, from: pickerSender() };
        },
    ],
])("ends %s at once when sharing stops", async (_case, setup) => {
    const { captureId, from } = await setup();
    await hostEvent({ type: "stream-ended", captureId }, from);
    expect(stopCalls()).toHaveLength(1);
    expect(h.session.recordingState.sourceEndedAt).toBeNull();
    expect(chrome.alarms.create).not.toHaveBeenCalledWith(
        ALARMS.sourceEnded,
        expect.anything(),
    );
});

it.each([
    ["Stop sharing first", true],
    ["the tab close first", false],
])("leaves no microphone notice when the shared meeting tab closes, %s", async (_order, endedFirst) => {
    const captureId = await startDesktop();
    await levels(captureId, -20, pickerSender());
    const ended = () =>
        h.listeners.message(
            { type: "stream-ended", captureId },
            pickerSender(),
            () => {},
        );
    if (endedFirst) ended();
    const closing = h.listeners.tabRemoved(7);
    if (!endedFirst) ended();
    await closing;
    await hostEvent(
        {
            type: "recording-stopped",
            captureId,
            chunkCount: 1,
            stoppedAt: new Date().toISOString(),
        },
        pickerSender(),
    );
    expect(stopCalls()).toHaveLength(1);
    const id = sourceNotice(captureId);
    const order = (mock) =>
        mock.mock.calls.flatMap(([callId], index) =>
            callId === id ? [mock.mock.invocationCallOrder[index]] : [],
        );
    const created = order(chrome.notifications.create);
    const cleared = order(chrome.notifications.clear);
    if (created.length)
        expect(Math.max(...cleared)).toBeGreaterThan(Math.max(...created));
});

it("stops when the microphone also fails while only it was recording", async () => {
    const captureId = await startDesktop();
    await stopSharing(captureId);
    await hostEvent(
        { type: "mic-unavailable", captureId, errorName: "TrackEnded" },
        pickerSender(),
    );
    expect(stopCalls()).toHaveLength(1);
    expect(h.session.recordingState.stopReason).toBe("stream-ended");
    expect(chrome.notifications.clear).toHaveBeenCalledWith(
        sourceNotice(captureId),
    );
});
