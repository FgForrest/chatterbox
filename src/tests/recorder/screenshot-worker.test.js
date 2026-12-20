import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { screenshotCapability } from "../../../extensions/recorder/lib/screenshot-capability.js";
import { screenshotManifestDigest } from "../../../extensions/recorder/lib/screenshot-upload.js";
import {
    extension,
    h,
    meeting,
    message,
    offscreen,
    settle,
    startFromPopup,
} from "./meeting-worker-fixture.js";

const {
    rows,
    editScreenshot,
    listScreenshots,
    freezeScreenshots,
    purgeScreenshots,
    screenshotBody,
    saveScreenshotUpload,
} = vi.hoisted(() => {
    const rows = new Map();
    return {
        rows,
        editScreenshot: vi.fn(),
        listScreenshots: vi.fn(),
        freezeScreenshots: vi.fn(),
        purgeScreenshots: vi.fn(),
        screenshotBody: vi.fn(),
        saveScreenshotUpload: vi.fn(),
    };
});
vi.mock("../../../extensions/recorder/lib/screenshot-store.js", () => ({
    editScreenshot,
    freezeScreenshots,
    listScreenshots,
    purgeScreenshots,
    screenshotBody,
    saveScreenshotUpload,
}));

let captureId;
const firstId = "20000000-0000-4000-8000-000000000001";
const secondId = "20000000-0000-4000-8000-000000000002";
const serverUrl = "https://example.com";
const sessionId = "example-session";
const documentId = "example-meeting-document";
const hostId = "example-offscreen-document";
const panel = {
    ...extension,
    url: "chrome-extension://test/agenda/agenda.html?tab=7",
};
const options = {
    ...extension,
    url: "chrome-extension://test/options/options.html",
};
const pill = {
    id: extension.id,
    frameId: 0,
    url: meeting.url,
    tab: { id: 7, windowId: 3 },
    documentId,
};
const stop = () => message({ type: "stop-recording", captureId }, extension);
const take = (sender = extension, patch = {}) =>
    message(
        {
            type: "take-screenshot",
            captureId,
            tabId: 7,
            gesture: true,
            ...patch,
        },
        sender,
    );
const check = () =>
    message({ type: "check-finalization", captureId }, extension);
const limits = screenshotCapability(1);
const body = new Blob(["example encrypted envelope"]);
const later = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const retry = () => message({ type: "retry-upload", captureId }, extension);

function seed({ stopped = false, protocol = 2, ...patch } = {}) {
    const startedAt = new Date(Date.now() - 60000).toISOString();
    const stoppedAt = stopped ? new Date().toISOString() : null;
    h.session.recordingState = {
        captureId,
        bufferId: captureId,
        sessionId,
        state: "recording",
        protocol,
        stopped,
        captureMode: "tab",
        screenshotEligible: !stopped,
        startedAt,
        tabId: 7,
        meetingTarget: { platformId: "google-meet", meetingId: "abc-defg-hij" },
        chunkCount: 1,
        uploaded: [0],
        stopReason: "user",
        ...patch,
    };
    h.metas.set(captureId, {
        captureId,
        startedAt,
        stoppedAt,
        serverUrl,
        serverSessionId: sessionId,
        pairing: {
            serverOrigin: serverUrl,
            accountId: "example-account",
            connectionId: "1.2.3",
        },
        protocol,
        ...(protocol === 2
            ? { screenshotLimits: limits, sealing: { kid: "example-kid" } }
            : {}),
        highestCommittedIndex: 0,
        verifiedPrefix: 0,
        chunkCount: 1,
        stopReason: "user",
    });
}

function row(id = firstId, patch = {}) {
    return {
        id,
        offsetMs: 1200,
        capturedAt: new Date().toISOString(),
        hash: "f".repeat(64),
        ...patch,
    };
}

function fakeHost(patch = {}) {
    const received = [];
    const clients = [];
    chrome.runtime.sendMessage.mockImplementation(async (request) => {
        if (request.type === "ping") return { captureId, recording: true };
        if (request.type !== "screenshot-connect") return { ok: true };
        const { operation, requestId } = request.payload;
        let receive;
        let disconnected;
        const port = {
            name: `recorder-screenshot:${requestId}`,
            sender: { ...offscreen, ...patch.sender },
            disconnect: vi.fn(() => disconnected?.()),
            onDisconnect: {
                addListener: (listener) => {
                    disconnected = listener;
                },
            },
            onMessage: {
                addListener: (listener) => {
                    receive = listener;
                },
                removeListener: vi.fn(),
            },
            postMessage: vi.fn((input) => {
                received.push(input);
                const reply = (extra) =>
                    receive?.({
                        ...input,
                        frame: undefined,
                        replyTo: input.type,
                        ok: true,
                        ...extra,
                    });
                if (input.type === "frame") {
                    const shot = row(firstId, { capturedAt: input.capturedAt });
                    if (!patch.noCommit) rows.set(captureId, [shot]);
                    reply({ type: "screenshot-ready", shot });
                } else if (input.type === "mark") {
                    if (patch.mark) patch.mark(reply);
                    else reply({ at: Date.now() });
                } else if (operation === "small" || operation === "large") {
                    reply({
                        previews: input.ids.map((id) => ({
                            id,
                            dataUrl: "data:image/webp;base64,ZXhhbXBsZQ==",
                        })),
                    });
                } else reply({});
            }),
        };
        clients.push(port);
        for (const listener of h.listeners.connect) listener(port);
        return { nonce: "example-nonce" };
    });
    return { received, clients };
}

function staged(id = firstId, stagedAt = Date.now()) {
    return row(id, { upload: { sessionId, status: "staged", stagedAt } });
}

function changeDefaults(newValue) {
    const oldValue = h.local.serverDefaults;
    h.local.serverDefaults = newValue;
    h.listeners.storage({ serverDefaults: { oldValue, newValue } }, "local");
}

function expiredWait() {
    const now = Date.now();
    return {
        deadline: now - 30_000,
        pausedAt: null,
        excludedUntil: 0,
        progressAt: now - 150_000,
    };
}

function holdPicture() {
    h.uploadScreenshot.mockImplementation(
        (_auth, _session, _shot, _bytes, signal) =>
            new Promise((_, reject) =>
                signal.addEventListener("abort", () => reject(signal.reason)),
            ),
    );
}

beforeEach(() => {
    captureId = crypto.randomUUID();
    rows.clear();
    listScreenshots.mockImplementation(async (id) => [...(rows.get(id) ?? [])]);
    h.local.serverUrl = serverUrl;
    h.local.encryptedApiKey = { nonce: [1, 2, 3] };
    Object.assign(h.local.serverDefaults, {
        screenshots: 1,
        screenshotLimits: limits,
        accountId: "example-account",
    });
    Object.assign(h.tabs.get(7), { active: true, status: "complete" });
    chrome.windows.get.mockResolvedValue({
        id: 3,
        // What Chrome reports while the extension's popup is open.
        focused: false,
        state: "normal",
        type: "normal",
    });
    chrome.runtime.getContexts.mockResolvedValue([
        { documentId: hostId, documentUrl: offscreen.url },
    ]);
    chrome.tabs.captureVisibleTab.mockResolvedValue(
        "data:image/jpeg;base64,ZXhhbXBsZQ==",
    );
    chrome.scripting.executeScript.mockImplementation(
        async ({ func, target }) => {
            if (func?.name !== "inspectDocument") return [];
            return [
                {
                    documentId: target.documentIds?.[0] ?? documentId,
                    frameId: 0,
                    result: {
                        url: h.tabs.get(7).url,
                        mounted: false,
                        visible: true,
                    },
                },
            ];
        },
    );
    h.listLocalSessions.mockImplementation(async () => [...h.metas.keys()]);
    h.listChunkIndices.mockResolvedValue([0]);
    h.sha256Hex.mockImplementation(async (body) =>
        Buffer.from(
            await crypto.subtle.digest("SHA-256", await body.arrayBuffer()),
        ).toString("hex"),
    );
    h.uploadChunk.mockResolvedValue(undefined);
    h.uploadScreenshot.mockReset().mockResolvedValue(undefined);
    h.getSession.mockReset().mockImplementation(async (_auth, id) => ({
        id,
        status: "open",
        received_chunks: [0],
    }));
    h.completeSession.mockReset().mockResolvedValue({
        id: sessionId,
        status: "completing",
        job_id: "example-job",
    });
    h.recoverSession.mockReset();
    h.getRecorderConfig.mockReset().mockResolvedValue({
        encrypted_recording_protocol: 1,
        account: { id: "example-account" },
        features: { screenshots: 1 },
    });
    freezeScreenshots.mockImplementation(async (id, meta) => {
        const ids = (rows.get(id) ?? [])
            .filter((shot) => !shot.deleted)
            .map((shot) => shot.id);
        meta.retainedScreenshotIds = ids;
        meta.screenshotSweepComplete = true;
        Object.assign(h.metas.get(id), {
            retainedScreenshotIds: ids,
            screenshotSweepComplete: true,
        });
        return ids;
    });
    purgeScreenshots.mockImplementation(async (id, _limits, ids) => {
        const remaining = (rows.get(id) ?? []).filter(
            (shot) => !ids.includes(shot.id),
        );
        rows.set(id, remaining);
        return remaining;
    });
    screenshotBody.mockResolvedValue(body);
    saveScreenshotUpload.mockImplementation(
        async (id, _limits, shotId, upload, isCurrent) => {
            if (!(await isCurrent())) return false;
            rows.get(id).find((shot) => shot.id === shotId).upload = upload;
            return true;
        },
    );
    fakeHost();
});

afterEach(async () => {
    await settle();
    vi.restoreAllMocks();
});

describe("screenshot capture source and caller", () => {
    it("keeps a legacy recording audio-only even when the server offers screenshots", async () => {
        expect(await startFromPopup()).toMatchObject({ ok: true });
        const [start] = chrome.runtime.sendMessage.mock.calls.find(
            ([m]) => m.target === "offscreen" && m.type === "start",
        );
        expect(start.payload).not.toHaveProperty("screenshotLimits");
        expect(h.metas.get(start.payload.captureId)).not.toHaveProperty(
            "screenshotLimits",
        );
        expect(h.session.recordingState.screenshotEligible).toBe(false);
    });

    it.each([
        undefined,
        true,
        "1",
        2,
    ])("keeps advertisement %s on the audio-only start path", async (advertised) => {
        h.local.serverDefaults.screenshots = advertised;
        expect(await startFromPopup()).toMatchObject({ ok: true });
        const start = chrome.runtime.sendMessage.mock.calls.find(
            ([m]) => m.target === "offscreen" && m.type === "start",
        )[0];
        expect(start.payload).not.toHaveProperty("screenshotLimits");
        expect(h.metas.get(start.payload.captureId)).not.toHaveProperty(
            "screenshotLimits",
        );
    });

    it("freezes sane limits only on a tab start; live host evidence turns the camera on", async () => {
        Object.assign(h.local.serverDefaults, {
            offlineRecording: true,
            offlineRecipient: {
                serverOrigin: serverUrl,
                accountId: "example-account",
                kid: "example-kid",
            },
        });
        h.local.serverDefaults.screenshotLimits = {
            max_screenshots: 2,
            max_screenshot_bytes: -1,
            max_session_screenshot_bytes: Infinity,
        };
        expect(await startFromPopup()).toMatchObject({ ok: true });
        const id = h.session.recordingState.captureId;
        expect(h.metas.get(id).screenshotLimits).toEqual({
            ...limits,
            max_screenshots: 2,
        });
        expect(h.session.recordingState.screenshotEligible).toBe(false);
        h.listeners.message(
            { type: "recording-started", captureId: id },
            { ...offscreen, documentId: "wrong" },
            () => {},
        );
        await settle();
        expect(h.session.recordingState.screenshotEligible).toBe(false);
        h.listeners.message(
            { type: "recording-started", captureId: id },
            offscreen,
            () => {},
        );
        await vi.waitFor(() =>
            expect(h.session.recordingState.screenshotEligible).toBe(true),
        );
    });

    it.each([
        { ...extension, id: "foreign" },
        { ...extension, frameId: 1 },
        { ...panel, url: panel.url.replace("tab=7", "tab=8") },
        { ...pill, documentId: undefined },
        options,
        offscreen,
    ])("refuses an unauthorized %j without a shutter", async (sender) => {
        seed();
        expect(await take(sender)).toMatchObject({ ok: false });
        expect(chrome.tabs.captureVisibleTab).not.toHaveBeenCalled();
    });

    it("refuses page bridge messages, stale captures and invented command tabs", async () => {
        seed();
        const external = vi.fn();
        expect(
            h.listeners.external(
                { type: "take-screenshot", captureId },
                { url: "https://example.com", tab: { id: 7 } },
                external,
            ),
        ).toBe(false);
        expect(external).not.toHaveBeenCalled();
        expect(await take(extension, { captureId: secondId })).toMatchObject({
            ok: false,
        });
        expect(await take(extension, { tabId: 8 })).toMatchObject({
            code: "screenshotWrongTab",
        });
        await h.listeners.command("take-screenshot", { id: 8, windowId: 3 });
        expect(chrome.tabs.captureVisibleTab).not.toHaveBeenCalled();
        expect(h.session.recordingState.captureStopping).toBeUndefined();
    });

    it("captures the recorded tab after navigation, with a single request across surfaces", async () => {
        seed();
        fakeHost();
        h.tabs.get(7).url = "https://example.com/visible";
        let finish;
        chrome.tabs.captureVisibleTab.mockImplementation(
            () =>
                new Promise((resolve) => {
                    finish = resolve;
                }),
        );
        const first = take(panel);
        await vi.waitFor(() =>
            expect(chrome.tabs.captureVisibleTab).toHaveBeenCalledOnce(),
        );
        expect(await take()).toMatchObject({ code: "screenshotBusy" });
        await h.listeners.command("take-screenshot", h.tabs.get(7));
        finish("data:image/jpeg;base64,ZXhhbXBsZQ==");
        expect(await first).toMatchObject({ ok: true, id: firstId, count: 1 });
        expect(chrome.tabs.captureVisibleTab).toHaveBeenCalledExactlyOnceWith(
            3,
            { format: "jpeg", quality: 92 },
        );
        expect(await take()).toMatchObject({ code: "screenshotBusy" });
        expect(h.session.recorderLastScreenshot).toBeGreaterThan(
            Date.now() - 800,
        );
        expect(chrome.action.setBadgeText).toHaveBeenCalledWith({
            tabId: 7,
            text: "+1",
        });
        expect(
            chrome.runtime.sendMessage.mock.calls.flat().every((m) => !m.frame),
        ).toBe(true);
    });

    it.each([
        "activation",
        "navigation",
        "replacement",
        "attach",
        "detach",
        "minimize",
        "document",
        "stop",
    ])("withholds frame bytes across %s before Chrome replies", async (event) => {
        seed();
        const { received } = fakeHost();
        let finish;
        chrome.tabs.captureVisibleTab.mockImplementation(
            () =>
                new Promise((resolve) => {
                    finish = resolve;
                }),
        );
        const capture = take();
        await vi.waitFor(() =>
            expect(chrome.tabs.captureVisibleTab).toHaveBeenCalledOnce(),
        );
        if (event === "activation") {
            h.listeners.activated({ tabId: 8, windowId: 3 });
            h.listeners.activated({ tabId: 7, windowId: 3 });
        } else if (event === "navigation") {
            await h.listeners.updated(
                7,
                { url: "https://example.com/b" },
                { ...meeting, id: null },
            );
        } else if (event === "replacement") h.listeners.replaced(8, 7);
        else if (event === "attach")
            h.listeners.attached(7, { newWindowId: 4 });
        else if (event === "detach")
            h.listeners.detached(7, { oldWindowId: 3 });
        else if (event === "minimize")
            chrome.windows.get.mockResolvedValue({ state: "minimized" });
        else if (event === "document") {
            chrome.scripting.executeScript.mockResolvedValueOnce([
                {
                    documentId: "new-document",
                    frameId: 0,
                    result: { url: meeting.url, visible: true },
                },
            ]);
        } else expect(await stop()).toMatchObject({ ok: true });
        finish("data:image/jpeg;base64,ZXhhbXBsZQ==");
        expect(await capture).toMatchObject({ ok: false });
        expect(received.every((item) => item.type !== "frame")).toBe(true);
        expect(chrome.scripting.executeScript).toHaveBeenCalledWith(
            expect.objectContaining({
                target:
                    event === "minimize"
                        ? { tabId: 7, frameIds: [0] }
                        : { tabId: 7, documentIds: [documentId] },
                args: [expect.anything(), true],
            }),
        );
    });

    it("leaves an existing Stop confirmation untouched and never invokes the toggle path", async () => {
        seed();
        h.session.recorderStopConfirm = { captureId, windowId: 19 };
        expect(await take()).toMatchObject({ code: "screenshotStopPending" });
        await h.listeners.command("take-screenshot", h.tabs.get(7));
        expect(chrome.tabs.captureVisibleTab).not.toHaveBeenCalled();
        expect(chrome.windows.remove).not.toHaveBeenCalled();
        expect(chrome.windows.update).not.toHaveBeenCalled();
        expect(h.session.recorderStopConfirm).toEqual({
            captureId,
            windowId: 19,
        });
    });

    it("blocks capture during inline Stop and resumes capture admission after cancellation", async () => {
        seed();
        let close;
        for (const listener of h.listeners.connect)
            listener({
                name: `recorder-inline-stop:${captureId}`,
                sender: panel,
                onDisconnect: {
                    addListener: (listener) => {
                        close = listener;
                    },
                },
            });
        expect(await take()).toMatchObject({ code: "screenshotStopPending" });
        close();
        expect(await take()).toMatchObject({ ok: true });
    });

    it("accepts a frame Chrome needs longer than the clock mark to deliver", async () => {
        seed();
        chrome.tabs.captureVisibleTab.mockImplementation(
            () =>
                new Promise((resolve) =>
                    setTimeout(
                        () => resolve("data:image/jpeg;base64,ZXhhbXBsZQ=="),
                        1350,
                    ),
                ),
        );
        expect(await take()).toMatchObject({ ok: true, count: 1 });
    });

    it("asks for invocation after permission loss without passing pixels or acting on Stop", async () => {
        seed();
        chrome.tabs.captureVisibleTab.mockRejectedValueOnce(
            new Error(
                "Either the <all_urls> or activeTab permission is required",
            ),
        );
        const { received } = fakeHost();
        expect(await take()).toMatchObject({ code: "screenshotNeedsInvoke" });
        expect(received.filter((request) => request.type === "frame")).toEqual(
            [],
        );
        expect(h.session.recordingState.stopped).toBe(false);
    });

    it("requires a hidden pill in the recorded document and returns no pixels to the pill", async () => {
        seed();
        chrome.scripting.executeScript.mockImplementation(async () => [
            {
                documentId,
                frameId: 0,
                result: {
                    url: meeting.url,
                    mounted: true,
                    visible: true,
                    hidden: true,
                },
            },
        ]);
        expect(await take(pill)).toEqual({
            ok: true,
            id: firstId,
            offsetMs: 1200,
            count: 1,
        });
        expect(chrome.scripting.executeScript).toHaveBeenCalledWith(
            expect.objectContaining({
                target: { tabId: 7, documentIds: [documentId] },
                args: [expect.objectContaining({ captureId }), false],
            }),
        );
        expect(chrome.scripting.executeScript).toHaveBeenLastCalledWith(
            expect.objectContaining({
                target: { tabId: 7, frameIds: [0] },
                args: [expect.objectContaining({ captureId }), true],
            }),
        );
        expect(chrome.action.setBadgeText).not.toHaveBeenCalledWith({
            tabId: 7,
            text: "+1",
        });
        expect(
            await message({ type: "get-screenshot-previews", captureId }, pill),
        ).toMatchObject({ ok: false });
        expect(
            await message(
                { type: "get-screenshot-preview", captureId, id: firstId },
                panel,
            ),
        ).toEqual({
            ok: true,
            previews: [
                { id: firstId, dataUrl: "data:image/webp;base64,ZXhhbXBsZQ==" },
            ],
        });
    });

    it("fails closed when the injected inspection cannot prove that the pill is hidden", async () => {
        seed();
        chrome.scripting.executeScript.mockResolvedValue([
            {
                documentId,
                frameId: 0,
                result: {
                    url: meeting.url,
                    mounted: true,
                    visible: true,
                    hidden: false,
                },
            },
        ]);
        expect(await take()).toMatchObject({ code: "screenshotTryAgain" });
        expect(chrome.tabs.captureVisibleTab).not.toHaveBeenCalled();
    });

    it("refuses a spoofed offscreen endpoint even if it supplies the expected request name", async () => {
        seed();
        const { received } = fakeHost({
            sender: { documentId: "another-offscreen-document" },
        });
        expect(await take()).toMatchObject({ code: "screenshotTryAgain" });
        expect(received).toEqual([]);
        expect(chrome.tabs.captureVisibleTab).not.toHaveBeenCalled();
    });

    it("uses the last Chrome invocation persisted before the worker woke", async () => {
        seed();
        h.session.recorderLastScreenshot = Date.now() - 400;
        expect(await take()).toMatchObject({ code: "screenshotBusy" });
        expect(chrome.tabs.captureVisibleTab).not.toHaveBeenCalled();
        h.session.recorderLastScreenshot = Date.now() - 800;
        expect(await take()).toMatchObject({ ok: true });
    });

    it("refuses during creation of a Stop confirmation, even before its window is stored", async () => {
        seed({ sourceHeardAt: Date.now() });
        let finish;
        chrome.windows.create.mockImplementationOnce(
            () =>
                new Promise((resolve) => {
                    finish = resolve;
                }),
        );
        const confirming = h.listeners.command(
            "toggle-recording",
            h.tabs.get(7),
        );
        await vi.waitFor(() =>
            expect(chrome.windows.create).toHaveBeenCalledOnce(),
        );
        expect(h.session.recorderStopConfirm).toBeUndefined();
        expect(await take()).toMatchObject({ code: "screenshotStopPending" });
        expect(chrome.tabs.captureVisibleTab).not.toHaveBeenCalled();
        finish({ id: 21 });
        await confirming;
        expect(h.session.recorderStopConfirm).toEqual({
            captureId,
            windowId: 21,
        });
    });

    it("keeps image previews paged and lets the page ask again after the host was unreachable", async () => {
        seed();
        rows.set(
            captureId,
            Array.from({ length: 10 }, (_, index) =>
                row(
                    `20000000-0000-4000-8000-${String(index + 1).padStart(12, "0")}`,
                ),
            ),
        );
        const previews = () =>
            message({ type: "get-screenshot-previews", captureId }, panel);
        const first = await previews();
        expect(first.previews).toHaveLength(8);
        expect(first.nextOffset).toBe(8);
        chrome.runtime.getContexts.mockResolvedValueOnce([]);
        expect(await previews()).toEqual({
            ok: true,
            previews: [],
            nextOffset: 8,
        });
        expect(await previews()).toEqual(first);
    });

    it("deletes a picture and skips waiting pictures from a side panel of another tab", async () => {
        const otherPanel = { ...panel, url: panel.url.replace("7", "9") };
        seed();
        rows.set(captureId, [row()]);
        const deleted = { generation: "example", undoUntil: Date.now() + 8000 };
        editScreenshot.mockResolvedValue([row(firstId, { deleted })]);
        expect(
            await message(
                { type: "delete-screenshot", captureId, id: firstId },
                otherPanel,
            ),
        ).toEqual({ ok: true });
        expect(await take(otherPanel)).toMatchObject({
            code: "screenshotWrongTab",
        });
        seed({ stopped: true });
        expect(
            await message(
                { type: "complete-without-screenshots", captureId },
                otherPanel,
            ),
        ).toEqual({ ok: true });
    });

    it("does not say that a picture could not be taken when a deletion fails", async () => {
        seed();
        rows.set(captureId, [row()]);
        editScreenshot.mockRejectedValue(new Error("Example disk failure"));
        expect(
            await message(
                { type: "delete-screenshot", captureId, id: firstId },
                panel,
            ),
        ).toMatchObject({ ok: false, code: "screenshotActionFailed" });
    });

    it("does not accept ready without a durable descriptor", async () => {
        seed();
        fakeHost({ noCommit: true });
        expect(await take()).toMatchObject({ code: "screenshotTryAgain" });
        expect(chrome.action.setBadgeText).not.toHaveBeenCalledWith({
            tabId: 7,
            text: "+1",
        });
    });
});

describe("screenshot upload and publication", () => {
    it("sends a fresh kept picture after audio at Stop and includes it in Complete", async () => {
        seed({ stopped: true, uploaded: [] });
        rows.set(captureId, [
            row(),
            row(secondId, { deleted: { undoUntil: Date.now() + 8000 } }),
        ]);
        await check();
        await vi.waitFor(() =>
            expect(h.completeSession).toHaveBeenCalledOnce(),
        );
        expect(h.uploadChunk).toHaveBeenCalledOnce();
        expect(h.uploadScreenshot).toHaveBeenCalledExactlyOnceWith(
            expect.anything(),
            sessionId,
            expect.objectContaining({ id: firstId }),
            body,
            expect.any(AbortSignal),
        );
        expect(h.uploadChunk.mock.invocationCallOrder[0]).toBeLessThan(
            h.uploadScreenshot.mock.invocationCallOrder[0],
        );
        expect(h.uploadScreenshot.mock.invocationCallOrder[0]).toBeLessThan(
            h.completeSession.mock.invocationCallOrder[0],
        );
        expect(h.completeSession.mock.calls[0][2].screenshots).toEqual([
            firstId,
        ]);
    });

    it("replays an identical PUT after losing the acknowledgement and offers the picture", async () => {
        seed({ stopped: true });
        rows.set(captureId, [row()]);
        h.uploadScreenshot.mockRejectedValueOnce({ kind: "unreachable" });
        await check();
        await vi.waitFor(() =>
            expect(rows.get(captureId)[0].upload?.status).toBe("retry"),
        );
        expect(h.completeSession).not.toHaveBeenCalled();

        h.getSession.mockResolvedValue({
            id: sessionId,
            status: "open",
            received_chunks: [0],
            received_screenshots: [firstId],
        });
        rows.get(captureId)[0].upload.at = Date.now() - 1;
        expect(await retry()).toEqual({ ok: true });
        await vi.waitFor(() =>
            expect(h.completeSession).toHaveBeenCalledOnce(),
        );
        expect(h.getSession).toHaveBeenCalledWith(expect.anything(), sessionId);
        expect(
            h.uploadScreenshot.mock.calls.map(([, id, shot, bytes]) => [
                id,
                shot.id,
                shot.hash,
                bytes,
            ]),
        ).toEqual([
            [sessionId, firstId, "f".repeat(64), body],
            [sessionId, firstId, "f".repeat(64), body],
        ]);
        expect(h.completeSession.mock.calls[0][2].screenshots).toEqual([
            firstId,
        ]);
    });

    it.each([
        400,
        409,
        410,
        413,
        415,
        422,
        "proxy-413",
        "file",
    ])("omits a permanent refusal %s immediately and retains local data", async (status) => {
        seed({ stopped: true });
        rows.set(captureId, [row()]);
        if (status === "file")
            screenshotBody.mockRejectedValue(new Error("Unreadable file"));
        else if (status === "proxy-413")
            h.uploadScreenshot.mockRejectedValue({
                kind: "unreachable",
                httpStatus: 413,
            });
        else h.uploadScreenshot.mockRejectedValue({ kind: "server", status });
        await check();
        await vi.waitFor(() =>
            expect(h.completeSession).toHaveBeenCalledOnce(),
        );
        expect(h.completeSession.mock.calls[0][2]).not.toHaveProperty(
            "screenshots",
        );
        expect(rows.get(captureId)).toHaveLength(1);
        expect(h.metas.get(captureId).screenshotOutcome.omitted).toEqual({
            [rows.get(captureId)[0].upload.reason]: 1,
        });
    });

    it.each([
        { kind: "unreachable", httpStatus: 404 },
        { kind: "unreachable", httpStatus: 405 },
        { kind: "server", status: 404, code: "SCREENSHOTS_DISABLED" },
    ])("refreshes config after %j before disabling picture transport", async (refusal) => {
        seed({ stopped: true });
        rows.set(captureId, [row()]);
        h.uploadScreenshot.mockRejectedValue(refusal);
        await check();
        await vi.waitFor(() => expect(h.getRecorderConfig).toHaveBeenCalled());
        await settle();
        expect(h.completeSession).not.toHaveBeenCalled();
        expect(h.local.serverDefaults.screenshots).toBe(1);
        expect(h.session.serverConnection).toBeUndefined();
        h.getRecorderConfig.mockResolvedValue({
            encrypted_recording_protocol: 1,
            account: { id: "example-account" },
        });
        h.metas.get(captureId).screenshotRetry.at = Date.now() - 1;
        rows.get(captureId)[0].upload.at = Date.now() - 1;
        const setLocal = chrome.storage.local.set.getMockImplementation();
        chrome.storage.local.set.mockImplementationOnce(
            async ({ serverDefaults, ...patch }) => {
                await setLocal(patch);
                changeDefaults(serverDefaults);
            },
        );
        await check();
        await vi.waitFor(() =>
            expect(h.completeSession).toHaveBeenCalledOnce(),
        );
        expect(h.local.serverDefaults.screenshots).toBe(0);
        expect(h.completeSession.mock.calls[0][2]).not.toHaveProperty(
            "screenshots",
        );
        expect(h.metas.get(captureId).screenshotOutcome.omitted).toEqual({
            screenshotDisabled: 1,
        });
    });

    it("uses pictures kept through a capability change and repairs a lost server copy", async () => {
        seed();
        rows.set(captureId, [staged()]);
        changeDefaults({ ...h.local.serverDefaults, screenshots: 0 });
        await vi.waitFor(() =>
            expect(h.session.recordingState.screenshotEligible).toBe(false),
        );
        expect(await take()).toMatchObject({ code: "screenshotUnavailable" });

        changeDefaults({ ...h.local.serverDefaults, screenshots: 1 });
        await vi.waitFor(() =>
            expect(h.session.recordingState.screenshotEligible).toBe(true),
        );
        h.completeSession.mockRejectedValueOnce({
            status: 422,
            code: "SCREENSHOTS_MISSING",
            missing: [firstId],
        });
        await stop();
        h.listeners.message(
            { type: "recording-stopped", captureId, chunkCount: 1 },
            offscreen,
            () => {},
        );
        await vi.waitFor(() =>
            expect(h.completeSession).toHaveBeenCalledTimes(2),
        );
        expect(h.uploadScreenshot).toHaveBeenCalledOnce();
        expect(
            h.completeSession.mock.calls.map(
                ([, , request]) => request.screenshots,
            ),
        ).toEqual([[firstId], [firstId]]);
        expect(h.uploadScreenshot.mock.invocationCallOrder[0]).toBeGreaterThan(
            h.completeSession.mock.invocationCallOrder[0],
        );
    });

    it("refuses a protocol 2 capture after changing to another account on the same origin", async () => {
        seed();
        changeDefaults({
            ...h.local.serverDefaults,
            accountId: "another-account",
        });
        expect(await take()).toMatchObject({ code: "screenshotUnavailable" });
        await h.listeners.command("take-screenshot", h.tabs.get(7));
        expect(chrome.tabs.captureVisibleTab).not.toHaveBeenCalled();
    });

    it("stages the other kept shots while one picture backs off and resets the deadline on progress", async () => {
        seed({ stopped: true });
        rows.set(captureId, [row(firstId), row(secondId)]);
        const start = Date.now();
        h.metas.get(captureId).screenshotWait = {
            deadline: start + 30000,
            pausedAt: null,
            progressAt: start - 1000,
        };
        h.uploadScreenshot.mockRejectedValueOnce({
            kind: "server",
            status: 500,
        });
        await check();
        await vi.waitFor(() =>
            expect(rows.get(captureId)[1].upload?.status).toBe("staged"),
        );
        expect(h.uploadScreenshot.mock.calls.map((call) => call[2].id)).toEqual(
            [firstId, secondId],
        );
        expect(rows.get(captureId)[0].upload).toMatchObject({
            status: "retry",
            attempt: 1,
        });
        await vi.waitFor(() =>
            expect(
                h.metas.get(captureId).screenshotWait.deadline,
            ).toBeGreaterThanOrEqual(start + 120000),
        );
        expect(h.completeSession).not.toHaveBeenCalled();
    });

    it("abandons only the unstaged picture when the user ends a stalled wait", async () => {
        seed({ stopped: true });
        rows.set(captureId, [
            row(firstId, { upload: { sessionId, status: "staged" } }),
            row(secondId),
        ]);
        h.uploadScreenshot.mockImplementation(
            (_auth, _session, _shot, _bytes, signal) =>
                new Promise((_, reject) =>
                    signal.addEventListener("abort", () =>
                        reject(signal.reason),
                    ),
                ),
        );
        await check();
        await vi.waitFor(() =>
            expect(h.uploadScreenshot).toHaveBeenCalledOnce(),
        );
        expect(h.completeSession).not.toHaveBeenCalled();
        expect(
            chrome.runtime.sendMessage.mock.calls.filter(
                ([sent]) => sent.state?.state === "finalizing",
            ),
        ).toEqual([]);
        expect(
            await message(
                { type: "complete-without-screenshots", captureId },
                options,
            ),
        ).toMatchObject({ ok: false });
        expect(
            await message(
                { type: "complete-without-screenshots", captureId },
                extension,
            ),
        ).toEqual({ ok: true });
        await vi.waitFor(() =>
            expect(h.completeSession).toHaveBeenCalledOnce(),
        );
        expect(h.completeSession.mock.calls[0][2].screenshots).toEqual([
            firstId,
        ]);
        expect(h.metas.get(captureId).screenshotOutcome.omitted).toEqual({
            screenshotSkipped: 1,
        });
    });

    it("uses the persisted no-progress deadline when it only just expired", async () => {
        seed({ stopped: true });
        rows.set(captureId, [row()]);
        h.metas.get(captureId).screenshotWait = {
            deadline: Date.now() - 1,
            pausedAt: null,
        };
        await check();
        expect(h.uploadScreenshot).not.toHaveBeenCalled();
        expect(h.completeSession).toHaveBeenCalledOnce();
        expect(h.metas.get(captureId).screenshotOutcome.omitted).toEqual({
            screenshotStalled: 1,
        });
    });

    it("re-PUTs a missing ID once and then omits it on a second missing receipt", async () => {
        seed({ stopped: true });
        rows.set(captureId, [
            row(firstId, { upload: { sessionId, status: "staged" } }),
            row(secondId, { upload: { sessionId, status: "staged" } }),
        ]);
        const missing = {
            status: 422,
            code: "SCREENSHOTS_MISSING",
            missing: [firstId],
        };
        h.completeSession
            .mockRejectedValueOnce(missing)
            .mockRejectedValueOnce(missing);
        await check();
        await vi.waitFor(() =>
            expect(h.completeSession).toHaveBeenCalledTimes(3),
        );
        expect(h.uploadScreenshot).toHaveBeenCalledExactlyOnceWith(
            expect.anything(),
            sessionId,
            expect.objectContaining({ id: firstId }),
            body,
            expect.any(AbortSignal),
        );
        expect(
            h.completeSession.mock.calls.map((call) => call[2].screenshots),
        ).toEqual([[firstId, secondId], [firstId, secondId], [secondId]]);
    });

    it("does not reuse a staging acknowledgement after actual session replacement", async () => {
        seed({ stopped: true });
        rows.set(captureId, [
            row(firstId, { upload: { sessionId, status: "staged" } }),
        ]);
        h.getSession.mockResolvedValueOnce({ id: sessionId, status: "failed" });
        h.recoverSession.mockResolvedValueOnce({
            id: "replacement-session",
            status: "open",
            encryption: { protocol: 2, kid: "example-kid" },
            received_chunks: [0],
        });
        expect(
            await message({ type: "retry-upload", captureId }, extension),
        ).toEqual({ ok: true });
        await vi.waitFor(() =>
            expect(h.completeSession).toHaveBeenCalledOnce(),
        );
        expect(h.uploadScreenshot).toHaveBeenCalledExactlyOnceWith(
            expect.anything(),
            "replacement-session",
            expect.objectContaining({ id: firstId }),
            body,
            expect.any(AbortSignal),
        );
        expect(h.completeSession.mock.calls[0][1]).toBe("replacement-session");
        expect(h.completeSession.mock.calls[0][2].screenshots).toEqual([
            firstId,
        ]);
    });

    it("sends the next audio beside a hung picture request and still stops", async () => {
        seed();
        rows.set(captureId, [
            row(firstId, {
                capturedAt: new Date(Date.now() - 9000).toISOString(),
            }),
        ]);
        h.session.recordingState.screenshots = { nextUploadAt: Date.now() - 1 };
        const request = {};
        h.uploadScreenshot.mockImplementationOnce(
            (_auth, _session, _shot, _bytes, signal) =>
                new Promise((resolve) => {
                    Object.assign(request, { signal, finish: resolve });
                }),
        );
        await h.listeners.alarm({ name: "upload-retry" });
        await vi.waitFor(() =>
            expect(h.uploadScreenshot).toHaveBeenCalledOnce(),
        );
        h.listChunkIndices.mockResolvedValue([0, 1]);
        h.listeners.message(
            { type: "chunk-ready", captureId, index: 1 },
            offscreen,
            () => {},
        );
        await vi.waitFor(() => expect(h.uploadChunk).toHaveBeenCalled());
        expect(request.signal.aborted).toBe(false);
        expect(await stop()).toMatchObject({ ok: true });
        expect(chrome.runtime.sendMessage).toHaveBeenCalledWith(
            expect.objectContaining({ type: "stop", target: "offscreen" }),
        );
        request.finish();
    });

    it("keeps a picture PUT in flight while another capture sends Complete", async () => {
        seed();
        const now = Date.now();
        rows.set(captureId, [
            row(firstId, { capturedAt: new Date(now - 9000).toISOString() }),
        ]);
        h.session.recordingState.screenshots = { nextUploadAt: now - 1 };
        const request = Promise.withResolvers();
        h.uploadScreenshot.mockReturnValueOnce(request.promise);
        await h.listeners.alarm({ name: "upload-retry" });
        await vi.waitFor(() =>
            expect(h.uploadScreenshot).toHaveBeenCalledOnce(),
        );
        const signal = h.uploadScreenshot.mock.calls[0][4];

        h.metas.set(secondId, {
            ...h.metas.get(captureId),
            captureId: secondId,
            serverSessionId: "another-session",
            stoppedAt: new Date(now).toISOString(),
        });
        h.completeSession.mockResolvedValue({
            id: "another-session",
            status: "completing",
            job_id: "another-job",
        });
        try {
            await h.listeners.alarm({ name: "upload-retry" });
            expect(h.completeSession).toHaveBeenCalledExactlyOnceWith(
                expect.anything(),
                "another-session",
                expect.anything(),
            );
            expect(signal.aborted).toBe(false);
        } finally {
            request.resolve();
        }
        await vi.waitFor(() =>
            expect(rows.get(captureId)[0].upload?.status).toBe("staged"),
        );
    });

    it("ignores an acknowledgement that arrives after whole-capture discard", async () => {
        seed({ stopped: true });
        h.local.serverDefaults.offlineRecording = true;
        rows.set(captureId, [row()]);
        let finish;
        h.uploadScreenshot.mockImplementation(
            () =>
                new Promise((resolve) => {
                    finish = resolve;
                }),
        );
        await check();
        await vi.waitFor(() =>
            expect(h.uploadScreenshot).toHaveBeenCalledOnce(),
        );
        expect(
            await message({ type: "discard-session", captureId }, extension),
        ).toEqual({ ok: true });
        finish();
        await settle();
        expect(h.metas.has(captureId)).toBe(false);
        expect(saveScreenshotUpload).not.toHaveBeenCalled();
        expect(h.completeSession).not.toHaveBeenCalled();
    });

    it("publishes audio after a wrong digest and discards the retained picture locally only", async () => {
        seed({ stopped: true });
        rows.set(captureId, [
            row(firstId, { upload: { sessionId, status: "staged" } }),
        ]);
        h.completeSession.mockResolvedValue({
            id: sessionId,
            status: "completed",
            recording_id: "example-recording",
            screenshots: {
                digest: await screenshotManifestDigest([secondId]),
                accepted: 1,
                attached: 1,
                dropped: 0,
            },
        });
        void check();
        await vi.waitFor(() =>
            expect(h.session.recordingState.state).toBe("completed"),
        );
        expect(h.metas.get(captureId).audioPublished).toBe("example-recording");
        expect(h.clearPublishedAudio).toHaveBeenCalledWith(captureId);
        expect(rows.get(captureId)).toHaveLength(1);
        expect(
            await message(
                { type: "discard-local-screenshots", captureId },
                options,
            ),
        ).toEqual({ ok: true });
        expect(h.abortSession).not.toHaveBeenCalled();
        expect(h.deleteLocalSession).toHaveBeenCalledWith(captureId);
    });

    it("keeps the notice about left-out pictures but frees the tab for the next meeting in the same room", async () => {
        seed({ stopped: true });
        h.metas.get(captureId).screenshotSkipWaiting = true;
        rows.set(captureId, [row(firstId)]);
        const complete = {
            id: sessionId,
            status: "completed",
            recording_id: "example-recording",
            received_chunks: [0],
        };
        h.completeSession.mockResolvedValue(complete);
        h.getSession.mockImplementation(async () =>
            h.completeSession.mock.calls.length
                ? complete
                : { id: sessionId, status: "open", received_chunks: [0] },
        );
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
        try {
            void check();
            await vi.waitFor(() =>
                expect(h.session.recordingState.state).toBe("completed"),
            );
            expect(h.session.recordingState.tabId).toBe(7);
            chrome.tabs.sendMessage.mockClear();
            await vi.advanceTimersByTimeAsync(3500);
            expect(h.session.recordingState).toMatchObject({
                state: "completed",
                captureId,
                tabId: null,
                screenshots: { outcome: { omitted: { screenshotSkipped: 1 } } },
            });
            await vi.advanceTimersByTimeAsync(400);
            expect(chrome.tabs.create).toHaveBeenCalledWith(
                expect.objectContaining({
                    url: expect.stringContaining("recording=example-recording"),
                }),
            );
        } finally {
            vi.useRealTimers();
        }
        await h.listeners.updated(7, { status: "complete" }, h.tabs.get(7));
        await vi.waitFor(() =>
            expect(chrome.tabs.sendMessage).toHaveBeenCalledWith(
                7,
                expect.objectContaining({ view: "prompt" }),
                expect.anything(),
            ),
        );
    });

    it("keeps the notice about left-out pictures during another upload, but not when a refused folder needs a decision", async () => {
        seed({
            stopped: true,
            state: "completed",
            tabId: null,
            screenshots: { outcome: { omitted: { screenshotStalled: 1 } } },
        });
        const saved = h.metas.get(captureId);
        const other = crypto.randomUUID();
        h.metas.set(other, {
            ...saved,
            captureId: other,
            serverSessionId: "other-session",
        });
        Object.assign(saved, { audioPublished: "example-recording" });
        await h.listeners.alarm({ name: "upload-retry" });
        await vi.waitFor(() =>
            expect(h.completeSession).toHaveBeenCalledWith(
                expect.anything(),
                "other-session",
                expect.anything(),
            ),
        );
        expect(h.session.recordingState).toMatchObject({
            state: "completed",
            captureId,
        });

        h.metas.set(other, {
            ...h.metas.get(other),
            refusal: { field: "folderId" },
        });
        await h.listeners.alarm({ name: "upload-retry" });
        await vi.waitFor(() =>
            expect(h.session.recordingState).toMatchObject({
                captureId: other,
                completionFolderRefused: true,
            }),
        );
    });

    it("cleans only verified pictures and reports drops after a matching published receipt", async () => {
        seed({ stopped: true });
        rows.set(captureId, [
            row(firstId, { upload: { sessionId, status: "staged" } }),
        ]);
        h.completeSession.mockResolvedValue({
            id: sessionId,
            status: "completed",
            recording_id: "example-recording",
            screenshots: {
                digest: await screenshotManifestDigest([firstId]),
                accepted: 1,
                attached: 0,
                dropped: 1,
            },
        });
        void check();
        await vi.waitFor(() =>
            expect(h.session.recordingState.state).toBe("completed"),
        );
        expect(purgeScreenshots).toHaveBeenCalledWith(
            captureId,
            limits,
            [firstId],
            { ifAvailable: true },
        );
        expect(h.session.recordingState.screenshots.outcome).toMatchObject({
            attached: 0,
            dropped: 1,
            unverified: false,
        });
    });
});

describe("screenshot recovery regressions", () => {
    it("P1 includes both staged pictures after a 350 ms listing", async () => {
        seed({ stopped: true });
        rows.set(captureId, [staged(), staged(secondId)]);
        listScreenshots.mockImplementationOnce(async (id) => {
            await later(350);
            return rows.get(id);
        });
        await check();
        expect(h.completeSession).toHaveBeenCalledOnce();
        expect(h.completeSession.mock.calls[0][2].screenshots).toEqual([
            firstId,
            secondId,
        ]);
    });

    it("P1b waits for the freeze lock and keeps a staged picture", async () => {
        seed({ stopped: true });
        rows.set(captureId, [staged()]);
        freezeScreenshots.mockRejectedValueOnce(
            new DOMException("Busy", "TimeoutError"),
        );
        await check();
        expect(h.completeSession).not.toHaveBeenCalled();
        expect(h.metas.get(captureId).screenshotWait.deadline).toBeGreaterThan(
            Date.now(),
        );
        await check();
        expect(h.completeSession).toHaveBeenCalledOnce();
        expect(h.completeSession.mock.calls[0][2].screenshots).toEqual([
            firstId,
        ]);
    });

    it("P1c removes an empty screenshot folder after a slow store read", async () => {
        seed({ stopped: true });
        const complete = {
            id: sessionId,
            status: "completed",
            recording_id: "example-recording",
            received_chunks: [0],
        };
        h.completeSession.mockResolvedValue(complete);
        h.getSession.mockImplementation(async () =>
            h.completeSession.mock.calls.length
                ? complete
                : { id: sessionId, status: "open", received_chunks: [0] },
        );
        freezeScreenshots.mockRejectedValueOnce(
            new DOMException("Busy", "TimeoutError"),
        );
        listScreenshots.mockImplementationOnce(async () => {
            await later(350);
            return [];
        });
        await check();
        expect(h.completeSession).not.toHaveBeenCalled();
        await check();
        await vi.waitFor(() => expect(h.metas.has(captureId)).toBe(false));
        expect(h.deleteLocalSession).toHaveBeenCalledWith(captureId);
        expect(h.session.recordingState.screenshots?.outcome).toBeNull();
        expect(chrome.notifications.create).toHaveBeenCalledExactlyOnceWith(
            expect.any(String),
            expect.objectContaining({ message: "recordingSentBody" }),
        );
    });

    it("bounds a silent store read and completes audio at the persisted deadline", async () => {
        seed({ stopped: true });
        const now = vi.spyOn(Date, "now").mockReturnValue(Date.now());
        listScreenshots.mockImplementation(() => new Promise(() => {}));
        await check();
        expect(listScreenshots).toHaveBeenCalledExactlyOnceWith(
            captureId,
            limits,
            { ifAvailable: true },
        );
        expect(h.completeSession).not.toHaveBeenCalled();
        const { deadline } = h.metas.get(captureId).screenshotWait;
        now.mockReturnValue(deadline);
        await check();
        expect(h.completeSession).toHaveBeenCalledOnce();
        expect(h.completeSession.mock.calls[0][2]).not.toHaveProperty(
            "screenshots",
        );
        expect(h.metas.get(captureId).screenshotWait.deadline).toBe(deadline);
    });

    it("P2 re-uploads a staged picture when recovery replaces an expired session", async () => {
        seed({ stopped: true });
        rows.set(captureId, [staged(firstId, Date.now() - 200_000)]);
        Object.assign(h.metas.get(captureId), {
            retainedScreenshotIds: [firstId],
            screenshotSweepComplete: true,
            completeIntent: { chunkCount: 2 },
            completeDispatched: true,
            screenshotManifest: {
                sessionId,
                ids: [firstId],
                digest: "old-digest",
            },
            screenshotWait: expiredWait(),
            screenshotSkipWaiting: true,
        });
        h.getSession.mockResolvedValueOnce({
            id: sessionId,
            status: "failed",
            received_chunks: [0],
        });
        h.recoverSession.mockResolvedValueOnce({
            id: "replacement-session",
            status: "open",
            received_chunks: [0],
            encryption: { protocol: 2, kid: "example-kid" },
        });
        expect(await retry()).toEqual({ ok: true });
        await vi.waitFor(() =>
            expect(h.completeSession).toHaveBeenCalledOnce(),
        );
        expect(h.uploadScreenshot.mock.calls.map((call) => call[1])).toEqual([
            "replacement-session",
        ]);
        expect(h.completeSession.mock.calls[0][2].screenshots).toEqual([
            firstId,
        ]);
        expect(h.metas.get(captureId).retainedScreenshotIds).toEqual([firstId]);
    });

    it("P2b gives the missing picture a fresh wait when Complete rejects the manifest", async () => {
        seed({ stopped: true });
        const old = Date.now() - 200_000;
        rows.set(captureId, [staged(firstId, old), staged(secondId, old)]);
        h.metas.get(captureId).screenshotWait = expiredWait();
        h.completeSession.mockRejectedValueOnce({
            kind: "server",
            status: 422,
            code: "SCREENSHOTS_MISSING",
            missing: [firstId],
        });
        await check();
        await vi.waitFor(() =>
            expect(h.completeSession).toHaveBeenCalledTimes(2),
        );
        expect(h.uploadScreenshot).toHaveBeenCalledOnce();
        expect(
            h.completeSession.mock.calls.map((call) => call[2].screenshots),
        ).toEqual([
            [firstId, secondId],
            [firstId, secondId],
        ]);
    });

    it("P2c allows Save without screenshots after recovery replaces the session", async () => {
        seed({ stopped: true });
        rows.set(captureId, [staged()]);
        h.metas.get(captureId).completeDispatched = true;
        h.getSession.mockResolvedValueOnce({
            id: sessionId,
            status: "failed",
            received_chunks: [0],
        });
        h.recoverSession.mockResolvedValueOnce({
            id: "replacement-session",
            status: "open",
            received_chunks: [0],
            encryption: { protocol: 2, kid: "example-kid" },
        });
        holdPicture();
        expect(await retry()).toEqual({ ok: true });
        await vi.waitFor(() =>
            expect(h.uploadScreenshot).toHaveBeenCalledOnce(),
        );
        expect(h.session.recordingState.state).not.toBe("error");
        expect(
            await message(
                { type: "complete-without-screenshots", captureId },
                extension,
            ),
        ).toEqual({ ok: true });
        await vi.waitFor(() =>
            expect(h.completeSession).toHaveBeenCalledOnce(),
        );
        expect(h.completeSession.mock.calls[0][2]).not.toHaveProperty(
            "screenshots",
        );
    });

    it("polls a session already finalizing on Retry, including an audio-only Complete intent", async () => {
        seed({ stopped: true, state: "error", blocked: true });
        Object.assign(h.metas.get(captureId), {
            blocked: true,
            completeDispatched: true,
            completeIntent: { chunkCount: 1 },
        });
        h.getSession.mockResolvedValue({
            id: sessionId,
            status: "completing",
            job_id: "example-job",
            received_chunks: [0],
        });
        expect(await retry()).toEqual({ ok: true });
        expect(h.recoverSession).not.toHaveBeenCalled();
        expect(h.completeSession).not.toHaveBeenCalled();
        expect(h.session.recordingState).toMatchObject({
            state: "finalizing",
            serverCompleting: true,
        });
    });

    it.each([
        { kind: "unreachable", httpStatus: 403 },
        { kind: "unreachable", httpStatus: 401 },
        { kind: "unreachable", httpStatus: 400 },
        { kind: "server", status: 403, code: "ACCESS_NOT_GRANTED" },
        { kind: "server", status: 401 },
    ])("P3 retries a picture after a transient %j", async (refusal) => {
        seed();
        rows.set(captureId, [
            row(firstId, {
                capturedAt: new Date(Date.now() - 20_000).toISOString(),
            }),
        ]);
        h.session.recordingState.screenshots = { nextUploadAt: Date.now() - 1 };
        h.uploadScreenshot.mockRejectedValueOnce(refusal);
        await h.listeners.alarm({ name: "upload-retry" });
        await vi.waitFor(() =>
            expect(rows.get(captureId)[0].upload?.status).toBe("retry"),
        );
        expect(h.uploadScreenshot).toHaveBeenCalledOnce();
        vi.spyOn(Date, "now").mockReturnValue(
            rows.get(captureId)[0].upload.at + 1,
        );
        h.session.recordingState.stopped = true;
        h.metas.get(captureId).stoppedAt = new Date().toISOString();
        await check();
        await vi.waitFor(() =>
            expect(h.completeSession).toHaveBeenCalledOnce(),
        );
        expect(h.completeSession.mock.calls[0][2].screenshots).toEqual([
            firstId,
        ]);
    });

    it("looks up a 409 and retries when the session lookup cannot answer", async () => {
        seed({ stopped: true });
        rows.set(captureId, [row()]);
        h.uploadScreenshot.mockRejectedValueOnce({
            kind: "server",
            status: 409,
            message: "Example conflict",
        });
        h.getSession.mockRejectedValueOnce({ kind: "unreachable" });
        await check();
        await vi.waitFor(() =>
            expect(rows.get(captureId)[0].upload?.status).toBe("retry"),
        );
        expect(h.getSession).toHaveBeenCalledWith(
            expect.anything(),
            sessionId,
            expect.any(AbortSignal),
            { observe: false },
        );
        vi.spyOn(Date, "now").mockReturnValue(
            rows.get(captureId)[0].upload.at + 1,
        );
        await check();
        await vi.waitFor(() =>
            expect(h.completeSession).toHaveBeenCalledOnce(),
        );
        expect(h.completeSession.mock.calls[0][2].screenshots).toEqual([
            firstId,
        ]);
    });

    it("reconciles instead of sending Complete when a 409 lookup finds a finalizing session", async () => {
        seed({ stopped: true });
        rows.set(captureId, [row()]);
        h.uploadScreenshot.mockRejectedValueOnce({
            kind: "server",
            status: 409,
            message: "Example conflict",
        });
        h.getSession.mockResolvedValue({
            id: sessionId,
            status: "completing",
            job_id: "example-job",
            received_chunks: [0],
        });
        await check();
        await vi.waitFor(() =>
            expect(h.session.recordingState).toMatchObject({
                state: "finalizing",
                serverCompleting: true,
            }),
        );
        expect(h.completeSession).not.toHaveBeenCalled();
        expect(rows.get(captureId)[0].upload).toBeUndefined();
    });

    it("P5 uploads five audio slices without listing screenshots when none are due", async () => {
        seed();
        await message({ type: "get-state" }, extension);
        await vi.waitFor(() =>
            expect(
                h.session.recordingState.screenshots?.nextUploadAt,
            ).toBeNull(),
        );
        listScreenshots.mockClear();
        for (let index = 1; index <= 5; index++) {
            h.listChunkIndices.mockResolvedValue(
                Array.from({ length: index + 1 }, (_, part) => part),
            );
            h.listeners.message(
                { type: "chunk-ready", captureId, index },
                offscreen,
                () => {},
            );
            await vi.waitFor(() =>
                expect(h.uploadChunk).toHaveBeenCalledTimes(index),
            );
            await settle();
        }
        expect(listScreenshots).not.toHaveBeenCalled();
    });

    it("uses the persisted picture due time and expires a tombstone on an audio slice", async () => {
        seed();
        const now = Date.now();
        const clock = vi.spyOn(Date, "now").mockReturnValue(now);
        rows.set(captureId, [
            row(firstId, {
                deleted: {
                    undoUntil: now + 8000,
                    generation: "example-generation",
                },
            }),
            row(secondId, {
                upload: { sessionId, status: "retry", at: now + 20_000 },
            }),
        ]);
        await message({ type: "get-state" }, extension);
        await vi.waitFor(() =>
            expect(h.session.recordingState.screenshots?.nextUploadAt).toBe(
                now + 8000,
            ),
        );
        h.session.recordingState = JSON.parse(
            JSON.stringify(h.session.recordingState),
        );
        listScreenshots.mockClear();
        await message({ type: "get-state" }, extension);
        await h.listeners.alarm({ name: "upload-retry" });
        expect(listScreenshots).not.toHaveBeenCalled();

        clock.mockReturnValue(now + 8000);
        h.listChunkIndices.mockResolvedValue([0, 1]);
        h.listeners.message(
            { type: "chunk-ready", captureId, index: 1 },
            offscreen,
            () => {},
        );
        await vi.waitFor(() =>
            expect(purgeScreenshots).toHaveBeenCalledWith(
                captureId,
                limits,
                [firstId],
                { expired: true },
            ),
        );
        await vi.waitFor(() =>
            expect(h.session.recordingState.screenshots?.nextUploadAt).toBe(
                now + 20_000,
            ),
        );
        expect(h.uploadScreenshot).not.toHaveBeenCalled();
        expect(chrome.alarms.create).not.toHaveBeenCalledWith(
            "upload-retry",
            expect.anything(),
        );

        clock.mockReturnValue(now + 20_000);
        h.listChunkIndices.mockResolvedValue([0, 1, 2]);
        h.listeners.message(
            { type: "chunk-ready", captureId, index: 2 },
            offscreen,
            () => {},
        );
        await vi.waitFor(() =>
            expect(rows.get(captureId)[0].upload?.status).toBe("staged"),
        );
        expect(h.uploadScreenshot.mock.calls.map((call) => call[2].id)).toEqual(
            [secondId],
        );
    });

    it("P6 counts a 503 from the config API as a reached server", async () => {
        seed({ stopped: true });
        rows.set(captureId, [row()]);
        h.uploadScreenshot.mockRejectedValue({ kind: "unreachable" });
        h.getRecorderConfig.mockRejectedValue({ kind: "server", status: 503 });
        const now = Date.now();
        const clock = vi.spyOn(Date, "now").mockReturnValue(now);
        await check();
        await vi.waitFor(() =>
            expect(rows.get(captureId)[0].upload?.at).toBeGreaterThan(now),
        );
        clock.mockReturnValue(now + 120_000);
        await check();
        expect(h.completeSession).toHaveBeenCalledOnce();
    });

    it("pauses on foreign picture and config responses, then resumes without retrying a throttled picture early", async () => {
        seed({ stopped: true });
        rows.set(captureId, [row()]);
        h.uploadScreenshot.mockRejectedValue({
            kind: "unreachable",
            httpStatus: 401,
            retryAfterSeconds: 86400,
        });
        h.getRecorderConfig.mockRejectedValue({
            kind: "unreachable",
            httpStatus: 200,
        });
        const now = Date.now();
        const clock = vi.spyOn(Date, "now").mockReturnValue(now);
        await check();
        await vi.waitFor(() =>
            expect(h.metas.get(captureId).screenshotWait.pausedAt).toBe(
                now + 600_000,
            ),
        );
        clock.mockReturnValue(now + 720_000);
        await check();
        await settle();
        expect(h.completeSession).not.toHaveBeenCalled();
        h.getRecorderConfig.mockRejectedValue({ kind: "server", status: 503 });
        await check();
        await vi.waitFor(() =>
            expect(h.metas.get(captureId).screenshotWait.pausedAt).toBeNull(),
        );
        clock.mockReturnValue(h.metas.get(captureId).screenshotWait.deadline);
        await check();
        expect(h.completeSession).toHaveBeenCalledOnce();
        expect(h.uploadScreenshot).toHaveBeenCalledOnce();
    });

    it("P7 retries once following sleep and includes the staged picture", async () => {
        seed({ stopped: true });
        rows.set(captureId, [row()]);
        h.uploadScreenshot.mockRejectedValueOnce({
            kind: "server",
            status: 503,
        });
        const now = Date.now();
        const clock = vi.spyOn(Date, "now").mockReturnValue(now);
        await check();
        await vi.waitFor(() =>
            expect(rows.get(captureId)[0].upload?.status).toBe("retry"),
        );
        clock.mockReturnValue(now + 8 * 3_600_000);
        await check();
        await vi.waitFor(() =>
            expect(h.completeSession).toHaveBeenCalledOnce(),
        );
        expect(h.uploadScreenshot).toHaveBeenCalledTimes(2);
        expect(h.completeSession.mock.calls[0][2].screenshots).toEqual([
            firstId,
        ]);
    });

    it("persists one sleep extension per wait until a picture makes progress", async () => {
        seed({ stopped: true });
        rows.set(captureId, [row()]);
        h.uploadScreenshot.mockRejectedValue({ kind: "server", status: 503 });
        const now = Date.now();
        const clock = vi.spyOn(Date, "now").mockReturnValue(now);
        h.metas.get(captureId).screenshotWait = {
            ...expiredWait(),
            deadline: now - 60_001,
        };
        await check();
        await vi.waitFor(() =>
            expect(rows.get(captureId)[0].upload?.status).toBe("retry"),
        );
        expect(h.metas.get(captureId).screenshotWait).toMatchObject({
            deadline: now + 30_000,
            sleepGraceUsed: true,
        });
        clock.mockReturnValue(now + 90_001);
        await check();
        expect(h.completeSession).toHaveBeenCalledOnce();
        expect(h.uploadScreenshot).toHaveBeenCalledOnce();
    });

    it("Q1 caps a day-long Retry-After at ten additional minutes for audio", async () => {
        seed({ stopped: true });
        rows.set(captureId, [row()]);
        h.uploadScreenshot.mockRejectedValue({
            kind: "server",
            status: 503,
            retryAfterSeconds: 86_400,
        });
        const now = Date.now();
        const clock = vi.spyOn(Date, "now").mockReturnValue(now);
        await check();
        await vi.waitFor(() =>
            expect(h.metas.get(captureId).screenshotRetry?.at).toBe(
                now + 86_400_000,
            ),
        );
        clock.mockReturnValue(now + 719_999);
        await check();
        expect(h.completeSession).not.toHaveBeenCalled();
        clock.mockReturnValue(now + 720_000);
        await check();
        expect(h.completeSession).toHaveBeenCalledOnce();
        expect(h.uploadScreenshot).toHaveBeenCalledOnce();
    });

    it("Q2 presents the stopped upload state while a protocol 2 picture sends", async () => {
        seed({
            stopped: true,
            state: "error",
            blocked: true,
            error: "Example failure",
        });
        h.metas.get(captureId).blocked = true;
        rows.set(captureId, [row()]);
        holdPicture();
        expect(await retry()).toEqual({ ok: true });
        await vi.waitFor(() =>
            expect(h.uploadScreenshot).toHaveBeenCalledOnce(),
        );
        expect(h.session.recordingState).toMatchObject({
            state: "recording",
            stopped: true,
            error: null,
        });
        expect(await stop()).toEqual({ ok: true });
        expect(
            chrome.runtime.sendMessage.mock.calls.some(
                ([m]) => m.target === "offscreen" && m.type === "stop",
            ),
        ).toBe(false);
        expect(h.abortSession).not.toHaveBeenCalled();
        await message(
            { type: "complete-without-screenshots", captureId },
            extension,
        );
        await vi.waitFor(() =>
            expect(h.completeSession).toHaveBeenCalledOnce(),
        );
    });

    it("leaves the error state when saving a verified audio prefix that also has pictures", async () => {
        seed({
            stopped: true,
            state: "error",
            blocked: true,
            error: "Example gap",
            chunkCount: 2,
            recoverablePrefix: 1,
        });
        Object.assign(h.metas.get(captureId), {
            blocked: true,
            chunkCount: 2,
            highestCommittedIndex: 1,
        });
        rows.set(captureId, [row()]);
        holdPicture();
        expect(
            await message(
                { type: "save-prefix", captureId, chunkCount: 1 },
                extension,
            ),
        ).toEqual({ ok: true });
        await vi.waitFor(() =>
            expect(h.uploadScreenshot).toHaveBeenCalledOnce(),
        );
        expect(h.session.recordingState).toMatchObject({
            state: "recording",
            stopped: true,
            error: null,
        });
        await message(
            { type: "complete-without-screenshots", captureId },
            extension,
        );
        await vi.waitFor(() =>
            expect(h.completeSession).toHaveBeenCalledOnce(),
        );
        expect(h.completeSession.mock.calls[0][2].truncatedAtChunk).toBe(1);
    });

    it.each([
        1, 2,
    ])("Q2/Q3 enter finalizing directly on Retry without screenshot limits, protocol %s", async (protocol) => {
        seed({ stopped: true, state: "error", blocked: true, protocol });
        const meta = h.metas.get(captureId);
        meta.blocked = true;
        delete meta.screenshotLimits;
        const seen = [];
        h.completeSession.mockImplementation(async () => {
            seen.push(h.session.recordingState.state);
            return {
                id: sessionId,
                status: "completing",
                job_id: "example-job",
            };
        });
        expect(await retry()).toEqual({ ok: true });
        expect(seen).toEqual(["finalizing"]);
        expect(h.uploadScreenshot).not.toHaveBeenCalled();
        expect(listScreenshots).not.toHaveBeenCalled();
    });
});
