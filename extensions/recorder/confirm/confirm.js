import "../lib/recording-stop.js";
import { STATE } from "../lib/constants.js";
import { fitWindowToContent } from "../lib/fit-window.js";
import { localizeDocument, t } from "../lib/i18n.js";

localizeDocument();

const captureId = new URL(location.href).searchParams.get("captureId");
const stop = document.getElementById("confirm-stop");
const status = document.getElementById("confirm-status");
const close = document.getElementById("confirm-close");
let closing = false;

function closeWindow() {
    if (closing) return;
    closing = true;
    window.close();
}

function live(state) {
    return (state?.captureId ?? state?.bufferId ?? state?.sessionId) === captureId &&
        !state.stopped && !state.captureStopping && state.state !== STATE.idle;
}

const recordingStop = globalThis.recorderRecordingStop.bindRecordingStop(stop, {
    t,
    send: (message) => chrome.runtime.sendMessage(message),
    primaryClass: "danger",
    logoSrc: "../icons/icon-48.png",
    persistent: true,
    onStopped: closeWindow,
    onCancel: closeWindow,
    onError(error) {
        status.textContent = error?.message ?? t("somethingWrong");
        status.hidden = false;
        close.hidden = false;
        close.focus();
    },
});

function render(state) {
    if (!live(state)) {
        closeWindow();
        return;
    }
    recordingStop.update(state, true);
}

chrome.runtime.onMessage.addListener((message) => {
    if (message?.type === "state") render(message.state);
});
document.addEventListener("keydown", (event) => {
    if (event.key === "Escape") closeWindow();
});
close.addEventListener("click", closeWindow);
fitWindowToContent();

const response = await chrome.runtime.sendMessage({ type: "get-state" }).catch(() => null);
render(response?.state);
if (!closing) recordingStop.request({ askConfirm: true });
