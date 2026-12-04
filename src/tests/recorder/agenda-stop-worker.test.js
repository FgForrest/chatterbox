import { afterEach, beforeEach, expect, it, vi } from "vitest";
import vectors from "../fixtures/recorder-sealed-vectors.json";
import {
    extension,
    h,
    meeting,
    message,
    offscreen,
    sender,
    settle,
    startFromPopup,
} from "./meeting-worker-fixture.js";

const agendaId = "agenda-one";
const detailPath = `/api/v1/recorder/agendas/${agendaId}`;
const stoppedAt = "2026-12-04T10:00:00.000Z";
const accountId = "test-account";
const plannedFolder = {
    folderId: "agenda-folder",
    folderLabel: "Organization / Planning",
    folderScope: "org",
};
const defaultFolder = {
    folderId: "default-folder",
    folderLabel: "Private / Default",
    folderScope: "personal",
};
const chosenFolder = {
    folderId: "chosen-folder",
    folderLabel: "Private / Calls",
    folderScope: "personal",
};
const response = (body) => ({ json: async () => body });
let detail;

beforeEach(() => {
    detail = {
        id: agendaId,
        title: "Planning",
        own: false,
        permissions: { edit: true },
        folderPath: plannedFolder.folderLabel,
        folders: [
            {
                id: plannedFolder.folderId,
                name: "Planning",
                scope: plannedFolder.folderScope,
            },
        ],
        points: [
            { id: "parent", discussedAt: null },
            { id: "child", parentId: "parent", discussedAt: null },
        ],
    };
    Object.assign(h.local.serverDefaults, {
        agendas: true,
        sessionAgenda: true,
        accountId,
    });
    Object.assign(h.local, defaultFolder);
    h.session.recorderAgendaSelection = {
        serverUrl: h.local.serverUrl,
        connectionId: null,
        target: "null",
        at: Date.now(),
        explicit: true,
        agenda: detail,
    };
    h.request.mockImplementation(async (_auth, path) =>
        response(path === detailPath ? detail : { data: [] }),
    );
    h.listLocalSessions.mockImplementation(async () => [...h.metas.keys()]);
    h.listChunkIndices.mockResolvedValue([]);
    h.completeSession.mockResolvedValue({ status: "completing" });
    h.getSession.mockImplementation(async (_auth, id) => ({
        id,
        status: "open",
        received_chunks: [],
    }));
    chrome.runtime.sendMessage.mockImplementation(async (request) => {
        if (request.type === "start" && request.payload.recipient) {
            h.metas.get(request.payload.captureId).sealing = {
                protocol: 2,
                kid: vectors.kid,
                ephemeralPublicKey: vectors.ephemeral.publicKey,
                salt: vectors.salt,
            };
        }
        return { ok: true };
    });
});

afterEach(() => vi.useRealTimers());

async function start(protocol = 1, { bound = true, desktop = false } = {}) {
    if (protocol === 2) {
        Object.assign(h.local.serverDefaults, {
            offlineRecording: true,
            offlineRecipient: {
                serverOrigin: h.local.serverUrl,
                accountId,
                kid: vectors.kid,
                publicKey: vectors.recipient.publicKey,
            },
        });
        if (!bound)
            h.createSealedSession.mockRejectedValueOnce(
                Object.assign(new Error("Unavailable"), { status: 503 }),
            );
    }
    expect(await startFromPopup({ forceDesktop: desktop })).toMatchObject({
        ok: true,
    });
    if (desktop) {
        expect(
            await message(
                {
                    type: "desktop-capture-ready",
                    requestId: h.session.recordingState.pickerRequestId,
                },
                pickerSender(),
            ),
        ).toMatchObject({ ok: true });
    }
    const { captureId } = h.session.recordingState;
    expect(h.session.recordingState).toMatchObject({
        agendaId,
        agendaExplicit: true,
    });
    await vi.waitFor(() => {
        if (bound) expect(h.session.recordingState.sessionId).toBeTruthy();
        else expect(h.metas.get(captureId).nextRetryAt).toBeTruthy();
    });
    await settle();
    return captureId;
}

function clickStop(captureId, from = extension) {
    return message(
        { type: "stop-recording", captureId, askAgenda: true },
        from,
    );
}

function pickerSender() {
    const { pickerRequestId, captureWindowId } = h.session.recordingState;
    return {
        ...extension,
        url: `chrome-extension://test/picker/picker.html?requestId=${pickerRequestId}`,
        tab: { windowId: captureWindowId },
    };
}

function chooseStop(captureId, agenda, from = extension) {
    return message(
        {
            type: "stop-recording",
            captureId,
            agenda,
            expectedAgendaId: agendaId,
        },
        from,
    );
}

const stopCalls = () =>
    chrome.runtime.sendMessage.mock.calls.filter(
        ([request]) => request.type === "stop",
    );
const detailCalls = () =>
    h.request.mock.calls.filter(([, path]) => path === detailPath);

function offline() {
    h.session.serverConnection = {
        serverUrl: h.local.serverUrl,
        connectionId: null,
        state: "unreachable",
    };
}

async function captureStopped(captureId) {
    h.listChunkIndices.mockResolvedValue([0]);
    h.listeners.message(
        { type: "recording-stopped", captureId, stoppedAt, chunkCount: 1 },
        offscreen,
        () => {},
    );
    await vi.waitFor(() => expect(h.session.recordingState.stopped).toBe(true));
    await settle();
}

it.each([
    "pill",
    "popup",
    "panel",
    "picker",
])("asks on %s Stop while every point is unticked", async (surface) => {
    const captureId = await start(1, { desktop: surface === "picker" });
    const from = {
        pill: sender(),
        popup: extension,
        panel: {
            ...extension,
            url: "chrome-extension://test/agenda/agenda.html?tab=7",
        },
        picker: pickerSender(),
    }[surface];
    expect(await clickStop(captureId, from)).toEqual({
        ok: true,
        agendaChoice: true,
        agendaId,
    });
    expect(h.session.recordingState).toMatchObject({
        stopped: false,
        captureStopping: false,
        agendaId,
    });
    expect(stopCalls()).toHaveLength(0);
    expect(h.metas.get(captureId).stopRequestedAt).toBeUndefined();
    expect(detailCalls()).toHaveLength(1);
});

it.each([
    "subpoint ticked",
    "read-only",
    "missing status",
    "failed request",
])("stops directly with %s", async (condition) => {
    const captureId = await start();
    if (condition === "subpoint ticked")
        detail.points[1].discussedAt = stoppedAt;
    if (condition === "read-only") detail.permissions.edit = false;
    if (condition === "missing status") delete detail.points[1].discussedAt;
    if (condition === "failed request")
        h.request.mockRejectedValueOnce(new Error("Unavailable"));
    expect(await clickStop(captureId)).toEqual({ ok: true });
    expect(stopCalls()).toHaveLength(1);
    expect(detailCalls()).toHaveLength(1);
    expect(h.metas.get(captureId).agendaId).toBe(agendaId);
});

it.each([
    "unlinked",
    "unsupported",
    "offline",
])("skips the agenda request when %s", async (condition) => {
    const captureId = await start();
    if (condition === "unlinked") h.session.recordingState.agendaId = null;
    if (condition === "unsupported") h.local.serverDefaults.agendas = false;
    if (condition === "offline") offline();
    expect(await clickStop(captureId)).toEqual({ ok: true });
    expect(stopCalls()).toHaveLength(1);
    expect(detailCalls()).toHaveLength(0);
});

it("stops directly after the short agenda request timeout", async () => {
    const captureId = await start();
    vi.useFakeTimers();
    h.request.mockImplementationOnce(
        (_auth, _path, _init, _default, { timeoutMs }) =>
            new Promise((_resolve, reject) => {
                setTimeout(() => reject(new Error("Timed out")), timeoutMs);
            }),
    );
    const stop = clickStop(captureId);
    await vi.advanceTimersByTimeAsync(1499);
    expect(stopCalls()).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(await stop).toEqual({ ok: true });
    expect(stopCalls()).toHaveLength(1);
});

it.each([
    1, 2,
])("keeps the existing agenda in protocol %i when Attach is chosen", async (protocol) => {
    const captureId = await start(protocol);
    expect(await clickStop(captureId)).toMatchObject({ agendaChoice: true });
    detail.points[1].discussedAt = stoppedAt;
    expect(await chooseStop(captureId, "attach")).toEqual({ ok: true });
    await captureStopped(captureId);
    expect(h.completeSession).toHaveBeenCalledWith(
        expect.anything(),
        expect.any(String),
        expect.objectContaining({ agendaId, endedAt: stoppedAt }),
    );
    expect(detailCalls()).toHaveLength(1);
});

it.each([
    [1, false, false],
    [1, true, true],
    [2, false, true],
    [2, true, false],
])("completes protocol %i with the shown folder after Stop without agenda (queued=%s, manual folder=%s)", async (protocol, queued, manual) => {
    const captureId = await start(protocol);
    expect(await clickStop(captureId)).toMatchObject({ agendaChoice: true });
    const folder = manual ? chosenFolder : plannedFolder;
    if (manual) {
        expect(
            await message({
                type: "set-recording-folder",
                captureId,
                ...folder,
            }),
        ).toEqual({ ok: true });
    }
    expect(h.session.recordingState).toMatchObject(folder);
    if (queued) offline();
    expect(await chooseStop(captureId, "none")).toEqual({ ok: true });
    expect(h.session.recordingState).toMatchObject(folder);
    expect(h.metas.get(captureId)).toMatchObject({
        agendaId: null,
        agendaExplicit: true,
        agendaOwn: false,
        ...folder,
    });
    await captureStopped(captureId);
    expect(h.setSessionAgenda).toHaveBeenCalledWith(
        expect.anything(),
        expect.any(String),
        null,
    );
    if (queued) {
        expect(h.completeSession).not.toHaveBeenCalled();
        delete h.session.recordingState;
        delete h.session.serverConnection;
        await h.listeners.alarm({ name: "upload-retry" });
    }
    expect(h.completeSession).toHaveBeenCalledWith(
        expect.anything(),
        expect.any(String),
        expect.objectContaining({
            agendaId: null,
            folderId: folder.folderId,
            endedAt: stoppedAt,
        }),
    );
    expect(h.local).toMatchObject(manual ? chosenFolder : defaultFolder);
    expect(detailCalls()).toHaveLength(1);
});

it.each([
    [1, false],
    [1, true],
    [2, false],
    [2, true],
])("keeps the protocol %i folder when No agenda is selected during capture (manual folder=%s)", async (protocol, manual) => {
    const captureId = await start(protocol);
    const folder = manual ? chosenFolder : plannedFolder;
    if (manual) {
        expect(
            await message({
                type: "set-recording-folder",
                captureId,
                ...folder,
            }),
        ).toEqual({ ok: true });
    }
    const panel = {
        ...extension,
        url: "chrome-extension://test/agenda/agenda.html?tab=7",
    };
    expect(
        await message(
            {
                type: "select-agenda",
                sessionId: h.session.recordingState.sessionId,
                tabId: meeting.id,
                agendaId: null,
            },
            panel,
        ),
    ).toMatchObject({ ok: true });
    expect(h.session.recordingState).toMatchObject({
        agendaId: null,
        ...folder,
    });
    expect(h.metas.get(captureId)).toMatchObject({ agendaId: null, ...folder });
    expect(await clickStop(captureId)).toEqual({ ok: true });
    await captureStopped(captureId);
    expect(h.completeSession).toHaveBeenCalledWith(
        expect.anything(),
        expect.any(String),
        expect.objectContaining({ agendaId: null, folderId: folder.folderId }),
    );
});

it("keeps the start folder with No agenda on a server that omits folder overrides", async () => {
    h.local.serverDefaults.recordingFolderOverride = false;
    const captureId = await start();
    expect(h.createSession.mock.calls[0][1].folderId).toBe(
        plannedFolder.folderId,
    );
    expect(await clickStop(captureId)).toMatchObject({ agendaChoice: true });
    expect(await chooseStop(captureId, "none")).toEqual({ ok: true });
    expect(h.session.recordingState).toMatchObject(plannedFolder);
    await captureStopped(captureId);
    expect(h.completeSession.mock.calls[0][2]).toHaveProperty("agendaId", null);
    expect(h.completeSession.mock.calls[0][2]).not.toHaveProperty("folderId");
});

it.each([
    [1, false, "another"],
    [1, true, "start"],
    [2, false, "start"],
    [2, true, "another"],
])("waits for a folder choice on protocol %i (queued=%s, destination=%s)", async (protocol, queued, destination) => {
    const captureId = await start(protocol);
    expect(
        await message({
            type: "set-recording-folder",
            captureId,
            ...chosenFolder,
        }),
    ).toEqual({ ok: true });
    expect(await clickStop(captureId)).toMatchObject({ agendaChoice: true });
    expect(await chooseStop(captureId, "none")).toEqual({ ok: true });
    h.completeSession.mockRejectedValueOnce(
        Object.assign(new Error("Invalid folder"), {
            status: 400,
            field: "folderId",
        }),
    );
    if (queued) offline();
    await captureStopped(captureId);
    if (queued) {
        expect(h.completeSession).not.toHaveBeenCalled();
        h.session.recordingState = {
            state: "recording",
            captureId: "other-capture",
            stopped: false,
        };
        delete h.session.serverConnection;
        await h.listeners.alarm({ name: "upload-retry" });
        expect(h.session.recordingState.captureId).toBe("other-capture");
    } else {
        await vi.waitFor(() =>
            expect(h.session.recordingState).toMatchObject({
                ...chosenFolder,
                state: "error",
                stopped: true,
                blocked: true,
                completionFolderRefused: true,
                error: "completionFolderRefused",
            }),
        );
        expect(
            await message({ type: "retry-upload", captureId }, extension),
        ).toMatchObject({ ok: false });
    }
    const refusedIntent = h.completeSession.mock.calls[0][2];
    expect(refusedIntent).toMatchObject({
        agendaId: null,
        folderId: chosenFolder.folderId,
    });
    expect(h.metas.get(captureId)).toMatchObject({
        ...chosenFolder,
        refusal: { field: "folderId" },
        blocked: true,
        completeIntent: refusedIntent,
    });
    expect(h.deleteLocalSession).not.toHaveBeenCalled();

    delete h.session.recordingState;
    vi.resetModules();
    await vi.importActual("../../../extensions/recorder/service-worker.js");
    await h.listeners.alarm({ name: "upload-retry" });
    expect(h.completeSession).toHaveBeenCalledTimes(1);
    expect(h.session.recordingState).toMatchObject({
        ...chosenFolder,
        captureId,
        completionFolderRefused: true,
        startFolderId: plannedFolder.folderId,
        startFolderLabel: plannedFolder.folderLabel,
    });
    expect(h.deleteLocalSession).not.toHaveBeenCalled();

    const folder = destination === "start" ? plannedFolder : defaultFolder;
    const from = queued
        ? { ...extension, url: "chrome-extension://test/options/options.html" }
        : extension;
    expect(
        await message(
            {
                type: "retry-completion-folder",
                captureId,
                ...(destination === "start"
                    ? { useStartFolder: true }
                    : folder),
            },
            from,
        ),
    ).toEqual({ ok: true });
    await vi.waitFor(() => expect(h.completeSession).toHaveBeenCalledTimes(2));
    expect(h.completeSession.mock.calls[1][2]).toEqual({
        ...refusedIntent,
        folderId: folder.folderId,
        agendaId: null,
    });
    expect(h.session.recordingState).toMatchObject(folder);
    expect(h.local).toMatchObject(chosenFolder);
    expect(h.deleteLocalSession).not.toHaveBeenCalled();
});

it("keeps a legacy session's start folder when another agenda is chosen", async () => {
    delete h.local.serverDefaults.recordingFolderOverride;
    const captureId = await start();
    h.request.mockResolvedValueOnce(
        response({
            ...detail,
            id: "agenda-two",
            folderPath: "Private / Review",
            folders: [{ id: "review", name: "Review", scope: "personal" }],
        }),
    );
    expect(
        await message(
            {
                type: "select-agenda",
                captureId,
                agendaId: "agenda-two",
            },
            extension,
        ),
    ).toMatchObject({ ok: true });
    expect(h.session.recordingState).toMatchObject({
        ...plannedFolder,
        agendaId: "agenda-two",
        recordingFolderOverride: false,
    });
    expect(h.metas.get(captureId)).toMatchObject(plannedFolder);
    await captureStopped(captureId);
    expect(h.completeSession.mock.calls[0][2]).toHaveProperty(
        "agendaId",
        "agenda-two",
    );
    expect(h.completeSession.mock.calls[0][2]).not.toHaveProperty("folderId");
});

it.each([
    null,
    undefined,
    plannedFolder.folderId,
])("reports sealed filing deferred only for an explicitly null session folder (%s)", async (folderId) => {
    const captureId = await start(2);
    h.completeSession.mockImplementationOnce(async () => {
        h.getSession.mockResolvedValue({
            status: "completed",
            recording_id: "saved",
            folder_id: folderId,
        });
        return { status: "completing" };
    });
    vi.useFakeTimers();
    h.listChunkIndices.mockResolvedValue([0]);
    h.listeners.message(
        { type: "recording-stopped", captureId, stoppedAt, chunkCount: 1 },
        offscreen,
        () => {},
    );
    await vi.advanceTimersByTimeAsync(0);
    expect(h.session.recordingState).toMatchObject({
        state: "completed",
        folderFilingDeferred: folderId === null,
        recordingUrl: "https://recorder.example/dashboard?recording=saved",
    });
    expect(chrome.notifications.create).toHaveBeenCalledWith(
        expect.stringContaining("completed:"),
        expect.objectContaining({
            message:
                folderId === null
                    ? expect.stringContaining("folderFilingDeferred")
                    : "recordingSentBody",
        }),
    );
    expect(h.deleteLocalSession).toHaveBeenCalledWith(captureId);
    await vi.advanceTimersByTimeAsync(3900);
});

it("keeps None when a sealed capture opens its server session after stopping and completion is retried", async () => {
    const captureId = await start(2, { bound: false });
    expect(h.session.recordingState.sessionId).toBeNull();
    expect(await clickStop(captureId)).toMatchObject({ agendaChoice: true });
    expect(await chooseStop(captureId, "none")).toEqual({ ok: true });
    await captureStopped(captureId);
    expect(h.completeSession).not.toHaveBeenCalled();
    h.completeSession.mockRejectedValueOnce(
        Object.assign(new Error("Unavailable"), { status: 503 }),
    );
    delete h.session.recordingState;
    h.metas.get(captureId).nextRetryAt = null;
    await h.listeners.alarm({ name: "upload-retry" });
    const intent = h.metas.get(captureId).completeIntent;
    expect(intent).toMatchObject({
        agendaId: null,
        folderId: plannedFolder.folderId,
    });
    h.metas.get(captureId).nextRetryAt = null;
    await h.listeners.alarm({ name: "upload-retry" });
    expect(h.completeSession).toHaveBeenCalledTimes(2);
    expect(h.completeSession.mock.calls[1][2]).toEqual(intent);
});

it.each([
    "shortcut",
    "tab close",
    "quiet",
    "leave meeting",
    "stream ended",
    "capture error",
])("keeps the link and skips the check on %s", async (condition) => {
    const captureId = await start();
    if (condition === "shortcut") await h.listeners.command("toggle-recording");
    else if (condition === "tab close") {
        h.tabs.delete(meeting.id);
        await h.listeners.tabRemoved(meeting.id);
    } else if (condition === "quiet") {
        h.session.recordingState.autoStarted = true;
        h.tabs.get(meeting.id).audible = false;
        await h.listeners.alarm({ name: `quiet:${meeting.id}` });
    } else if (condition === "leave meeting") {
        h.session.recordingState.autoStarted = true;
        const tab = { ...meeting, url: "https://example.com/" };
        h.tabs.set(tab.id, tab);
        await h.listeners.updated(tab.id, { url: tab.url }, tab);
    } else {
        h.listeners.message(
            {
                type:
                    condition === "stream ended"
                        ? "stream-ended"
                        : "capture-error",
                captureId,
            },
            offscreen,
            () => {},
        );
        await vi.waitFor(() => expect(stopCalls()).toHaveLength(1));
    }
    expect(stopCalls()).toHaveLength(1);
    expect(detailCalls()).toHaveLength(0);
    expect(h.metas.get(captureId).agendaId).toBe(agendaId);
});

it("allows a shortcut to stop while the agenda request is pending", async () => {
    const captureId = await start();
    const lookup = Promise.withResolvers();
    h.request.mockReturnValueOnce(lookup.promise);
    const stop = clickStop(captureId);
    await settle();
    expect(detailCalls()).toHaveLength(1);
    await h.listeners.command("toggle-recording");
    expect(stopCalls()).toHaveLength(1);
    lookup.resolve(response(detail));
    expect(await stop).toEqual({ ok: true });
    expect(h.metas.get(captureId).agendaId).toBe(agendaId);
});

it("ignores an old choice after the recording stops or the capture changes", async () => {
    const captureId = await start();
    expect(await clickStop(captureId)).toMatchObject({ agendaChoice: true });
    await h.listeners.command("toggle-recording");
    expect(await chooseStop(captureId, "none")).toEqual({ ok: true });
    expect(h.metas.get(captureId).agendaId).toBe(agendaId);
    h.session.recordingState = {
        ...h.session.recordingState,
        captureId: "new-capture",
        captureStopping: false,
    };
    expect(await chooseStop(captureId, "none")).toMatchObject({ ok: false });
    expect(stopCalls()).toHaveLength(1);
});

it("keeps the existing link when recovering a capture after browser close", async () => {
    const captureId = await start(2);
    h.listChunkIndices.mockResolvedValue([0]);
    delete h.session.recordingState;
    await h.listeners.alarm({ name: "upload-retry" });
    expect(h.metas.get(captureId)).toMatchObject({
        stopReason: "browser-closed",
        agendaId,
    });
    expect(h.completeSession).toHaveBeenCalledWith(
        expect.anything(),
        expect.any(String),
        expect.objectContaining({ agendaId }),
    );
    expect(detailCalls()).toHaveLength(0);
});

it("keeps the confirmed None choice when an earlier agenda switch is still loading", async () => {
    const captureId = await start();
    expect(await clickStop(captureId)).toMatchObject({ agendaChoice: true });
    const lookup = Promise.withResolvers();
    h.request.mockReturnValueOnce(lookup.promise);
    const selection = message(
        { type: "select-agenda", captureId, agendaId: "agenda-two" },
        extension,
    );
    await settle();
    expect(await chooseStop(captureId, "none")).toEqual({ ok: true });
    lookup.resolve(response({ ...detail, id: "agenda-two" }));
    expect(await selection).toMatchObject({ ok: false });
    await captureStopped(captureId);
    expect(h.completeSession).toHaveBeenCalledWith(
        expect.anything(),
        expect.any(String),
        expect.objectContaining({ agendaId: null }),
    );
});
