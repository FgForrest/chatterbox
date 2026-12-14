import "../lib/recording-stop.js";
import { createCaptureHost, openSystemAudio } from "../lib/capture-host.js";
import { captureRefusalNotice } from "../lib/capture-refusals.js";
import { mountConnectionNotice } from "../lib/connection-notice.js";
import { PICKER_WINDOW_SIZE, RECORDER_WINDOW_WIDTH, SOURCE_SPEECH_DB, STATE } from "../lib/constants.js";
import { fitWindowToContent } from "../lib/fit-window.js";
import { localizeDocument, t } from "../lib/i18n.js";
import { formatBufferedBytes } from "../lib/pending-recordings.js";
import { isWaitingForUpload } from "../lib/upload-state.js";

import { createRecordingFolder } from "../generated/folders.js";

localizeDocument();

const requestId = new URL(location.href).searchParams.get("requestId");
const status = document.getElementById("picker-status");
const cancel = document.getElementById("picker-cancel");
const stop = document.getElementById("picker-stop");
const minimize = document.getElementById("picker-minimize");
const meters = document.getElementById("picker-meters");
const controls = document.getElementById("picker-controls");
const instruction = document.getElementById("picker-instruction");
const progress = document.getElementById("picker-progress");
const completedView = document.getElementById("picker-completed");
const micBar = document.getElementById("picker-mic-bar");
const systemBar = document.getElementById("picker-system-bar");
const silentHint = document.getElementById("picker-silent");
const refusalNote = document.getElementById("picker-refusal");
const sourceEndedCard = document.getElementById("picker-source-ended");
const sourceError = document.getElementById("picker-source-error");
const shareAgain = document.getElementById("picker-share-again");
const SILENT_HINT_MS = 20_000;
const recordingFolder = createRecordingFolder({
    container: document.getElementById("picker-folder-row"), prefix: "picker-folder",
    request: (params) => chrome.runtime.sendMessage({ type: "get-folders", ...params }),
    send: (message) => chrome.runtime.sendMessage(message), t,
});
let chooseRequestId = null;
let systemSilentSince = null;
let systemStream = null;
let recording = false;
let completed = false;
let elapsedTimer;
let finalizationTimer;
let currentState;
let unavailable = true;
const connectionNotice = mountConnectionNotice(status, {
    onConnection(connection) {
        const next = Boolean(connection && connection.state !== "ok");
        if (unavailable === next) return;
        unavailable = next;
        if (currentState) renderState(currentState);
    },
});
const recordingStop = globalThis.recorderRecordingStop.bindRecordingStop(stop, {
    t, send: (message) => chrome.runtime.sendMessage(message), primaryClass: "primary", logoSrc: "../icons/icon-48.png",
    onStopped: () => { status.textContent = t("finishing"); },
    onError: showError,
});
window.addEventListener("pagehide", () => {
    connectionNotice.destroy();
    recordingStop.destroy();
}, { once: true });

function showError(error) {
    status.textContent = error?.message ?? String(error);
    status.classList.add("error");
}

function setLevel(element, db) {
    element.style.width = `${Math.max(0, Math.min(100, (db + 60) * 1.7))}%`;
}

// A shared window, screen or wrong tab records no meeting audio: say so
// while there is still time to share the meeting tab instead.
function noteSystemLevel(db) {
    if (!recording || db > SOURCE_SPEECH_DB || currentState?.sourceEndedAt) {
        systemSilentSince = null;
        silentHint.hidden = true;
        return;
    }
    systemSilentSince ??= Date.now();
    if (Date.now() - systemSilentSince >= SILENT_HINT_MS) silentHint.hidden = false;
}

function formatElapsed(startedAt) {
    const seconds = Math.max(
        0,
        Math.floor((Date.now() - new Date(startedAt).getTime()) / 1000),
    );
    return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
}

function renderFolder() {
    if (currentState)
        recordingFolder.render(currentState, { refresh: !unavailable });
}

function renderRefusal(state) {
    const refusal = state.state === STATE.awaitingPicker ? state.captureRefusal : null;
    refusalNote.hidden = !refusal;
    refusalNote.textContent = refusal ? captureRefusalNotice(refusal) : "";
}

function renderSourceEnded(ended) {
    if (ended) silentHint.hidden = true;
    else sourceError.hidden = true;
    sourceEndedCard.hidden = !ended;
}

function renderState(state) {
    if (state.state === STATE.idle && completed) {
        window.close();
        return;
    }
    if (state.pickerRequestId !== requestId) {
        recordingStop.update(null, false);
        return;
    }
    currentState = state;
    renderRefusal(state);
    const live = state.state === STATE.recording && !state.stopped;
    recordingStop.update(state, live);
    renderSourceEnded(live && Boolean(state.sourceEndedAt));
    const sealed = state.protocol === 2;
    const local = sealed && unavailable;
    connectionNotice.update({ recording: live, starting: state.startConnectionError || state.connecting,
        sealed, stopped: state.stopped && state.state !== STATE.completed });
    const warning = document.getElementById("picker-storage-warning");
    if (warning) warning.hidden = !live || !state.localStorageWarning;
    const saved = document.getElementById("picker-local-audio");
    if (saved) {
        const uploaded = state.uploaded?.length ?? 0;
        const catchingUp = sealed && state.bufferedOffline && uploaded < (state.storedParts ?? 0);
        saved.hidden = !live || !(local || catchingUp);
        saved.textContent = local ? t("offlineSavedBytes", formatBufferedBytes(state.bufferedBytes ?? 0)) :
            catchingUp ? t("offlineSendingLive", [String(uploaded), String(state.storedParts)]) : "";
    }
    renderFolder();
    if (state.connecting) status.textContent = t("connectionConnecting", t("appNameInstrumental", t("appName")));
    else if (recording && !state.stopped) status.textContent = state.uploadNotice ?? t("recording");

    if (elapsedTimer) clearInterval(elapsedTimer);
    elapsedTimer = undefined;
    const waitingForUpload = isWaitingForUpload(state);
    if (waitingForUpload && !finalizationTimer) {
        finalizationTimer = setInterval(() => {
            void chrome.runtime.sendMessage({ type: "check-finalization", captureId: currentState.captureId }).catch(() => {});
        }, 5000);
    } else if (!waitingForUpload && finalizationTimer) {
        clearInterval(finalizationTimer);
        finalizationTimer = undefined;
    }

    if (state.state === STATE.completed) {
        completed = true;
        status.hidden = true;
        meters.hidden = true;
        controls.hidden = true;
        progress.hidden = true;
        completedView.hidden = false;
        document.getElementById("picker-completion-check").hidden = Boolean(state.partial);
        document.getElementById("picker-completion-message").textContent = t(
            state.partial ? "partialRecordingSent" : "recordingStored",
        );
        document.getElementById("picker-completion-agenda-notice").textContent = state.agendaUnavailable ? t("agendaUnavailable") : "";
        return;
    }

    if (waitingForUpload) {
        const total = Math.max(0, state.chunkCount ?? 0);
        const uploaded = Math.min(total, state.uploaded?.length ?? 0);
        const processing = state.state === STATE.finalizing;
        status.hidden = true;
        meters.hidden = true;
        controls.hidden = true;
        progress.hidden = local && !processing;
        completedView.hidden = true;
        document.getElementById("picker-progress-stage").textContent = t(
            processing ? "processingRecording" : "uploadingRecording",
        );
        document.getElementById("picker-upload").hidden = processing;
        document.getElementById("picker-processing").hidden = !processing;
        const percent = total > 0 ? Math.round((uploaded / total) * 100) : 0;
        const progressBar = document.getElementById("picker-upload-progress");
        progressBar.setAttribute("aria-valuenow", String(percent));
        progressBar.setAttribute("aria-label", t("uploadProgress"));
        document.getElementById("picker-upload-progress-fill").style.width = `${percent}%`;
        document.getElementById("picker-upload-status").textContent = t("uploadedOf", [
            String(uploaded),
            String(total),
        ]);
        if (processing) {
            const uploadedStatus = t("uploadComplete", String(total));
            document.getElementById("picker-processing-status").textContent = state.uploadNotice
                ? `${uploadedStatus} ${state.uploadNotice}`
                : uploadedStatus;
            const startedAt = state.finalizingAt ?? new Date().toISOString();
            const tick = () => {
                document.getElementById("picker-processing-elapsed").textContent = t(
                    "processingElapsed",
                    formatElapsed(startedAt),
                );
            };
            tick();
            elapsedTimer = setInterval(tick, 1000);
        }
        return;
    }

    if (state.state === STATE.error) {
        progress.hidden = true;
        completedView.hidden = true;
        status.hidden = false;
        showError(new Error(state.error ?? (state.startConnectionError ? "" : t("somethingWrong"))));
    }
}

const capture = createCaptureHost({
    onLevels: ({ micDb, systemDb }) => {
        setLevel(micBar, micDb);
        setLevel(systemBar, systemDb);
        noteSystemLevel(systemDb);
    },
    onStopped: () => {
        recording = false;
        silentHint.hidden = true;
        recordingStop.update(null, false);
        status.textContent = t("finishing");
    },
});

function stopStream(stream) {
    for (const track of stream?.getTracks() ?? []) track.stop();
}

function releaseSystemStream() {
    stopStream(systemStream);
    systemStream = null;
}

function chooseDesktopMedia() {
    return new Promise((resolve, reject) => {
        try {
            chooseRequestId = chrome.desktopCapture.chooseDesktopMedia(
                ["tab", "screen", "audio"],
                async (streamId, options) => {
                    chooseRequestId = null;
                    if (chrome.runtime.lastError) {
                        reject(new Error(chrome.runtime.lastError.message ?? t("couldNotCapture")));
                        return;
                    }
                    if (!streamId) {
                        resolve(null);
                        return;
                    }
                    if (options?.canRequestAudioTrack !== true) {
                        reject(new Error(t("sourceHasNoAudio")));
                        return;
                    }
                    try {
                        const stream = await openSystemAudio(streamId);
                        if (stream.getAudioTracks().length === 0) {
                            stopStream(stream);
                            throw new Error(t("sourceHasNoAudio"));
                        }
                        resolve(stream);
                    } catch (error) {
                        reject(error);
                    }
                },
            );
        } catch (error) {
            reject(error);
        }
    });
}

async function resizeWindow(size) {
    const current = await chrome.windows.getCurrent().catch(() => null);
    if (current?.state === "normal") {
        await chrome.windows.update(current.id, size).catch(() => {});
    }
}

async function fitToRecorder() {
    document.body.classList.add("recorder-picker");
    await resizeWindow({ width: RECORDER_WINDOW_WIDTH });
    fitWindowToContent();
}

async function chooseSourceAgain() {
    shareAgain.disabled = true;
    sourceError.hidden = true;
    // Keeps fitWindowToContent from shrinking the window under Chrome's dialog.
    document.documentElement.classList.add("choosing-source");
    await resizeWindow({ width: PICKER_WINDOW_SIZE.width, height: PICKER_WINDOW_SIZE.height });
    try {
        const stream = await chooseDesktopMedia();
        if (stream && !capture.replaceSystemSource(stream)) stopStream(stream);
    } catch (error) {
        sourceError.textContent = error?.message ?? String(error);
        sourceError.hidden = false;
    } finally {
        shareAgain.disabled = false;
        document.documentElement.classList.remove("choosing-source");
        await resizeWindow({ width: RECORDER_WINDOW_WIDTH });
    }
}

async function report(type, error) {
    return chrome.runtime.sendMessage({ type, requestId, error });
}

cancel.addEventListener("click", async () => {
    if (chooseRequestId != null) {
        chrome.desktopCapture.cancelChooseDesktopMedia(chooseRequestId);
    }
    releaseSystemStream();
    await report("desktop-picker-cancelled").catch(() => {});
    window.close();
});

shareAgain.addEventListener("click", () => void chooseSourceAgain());

minimize.addEventListener("click", async () => {
    const current = await chrome.windows.getCurrent();
    await chrome.windows.update(current.id, { state: "minimized" });
});

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
    if (message?.type === "state") {
        renderState(message.state);
        return false;
    }
    if (message?.target !== "desktop-recorder" || message.requestId !== requestId) {
        return false;
    }
    if (message.type === "start") {
        capture.start({ ...message.payload, systemStream })
            .then((started) => {
                if (!started) {
                    releaseSystemStream();
                    sendResponse({ ok: false });
                    return;
                }
                recording = true;
                cancel.hidden = true;
                stop.hidden = false;
                minimize.hidden = false;
                meters.hidden = false;
                instruction.hidden = true;
                status.textContent = t("recording");
                sendResponse({ ok: true });
            })
            .catch((error) => {
                releaseSystemStream();
                showError(error);
                sendResponse({ ok: false, error: error?.message ?? String(error) });
            });
        return true;
    }
    if (message.type === "stop") {
        sendResponse({ ok: capture.stop(message.payload?.captureId) });
        return false;
    }
    if (message.type === "ping") sendResponse({ ok: true, captureId: capture.captureId() });
    return false;
});

void chrome.storage.session.get("recordingState").then(({ recordingState }) => {
    if (!currentState && recordingState?.pickerRequestId === requestId) renderRefusal(recordingState);
}).catch(() => {});

(async () => {
    try {
        if (!requestId) throw new Error(t("couldNotStart"));
        systemStream = await chooseDesktopMedia();
        if (!systemStream) {
            await report("desktop-picker-cancelled");
            window.close();
            return;
        }
        await fitToRecorder();
        status.textContent = t("startingCapture");
        const response = await report("desktop-capture-ready");
        if (response?.cancelled) {
            releaseSystemStream();
            window.close();
            return;
        }
        if (response?.connection) {
            releaseSystemStream();
            await fitToRecorder();
            return;
        }
        if (!response?.ok) throw new Error(response?.error ?? t("couldNotStart"));
    } catch (error) {
        if (!recording) releaseSystemStream();
        await report("desktop-picker-error", error?.message ?? String(error)).catch(() => {});
        showError(error);
        await fitToRecorder();
    }
})();
