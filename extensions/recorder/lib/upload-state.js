import { STATE } from "./constants.js";
import { t } from "./i18n.js";

/** Whether the capture can send a folder choice with completion. */
export function canOverrideRecordingFolder(capture, settings) {
    return capture.protocol === 2 || (capture.recordingFolderOverride === true &&
        settings.serverDefaults?.recordingFolderOverride === true);
}

/** The folder originally shown for the capture. */
export function startRecordingFolder(capture) {
    return {
        folderId: capture.startFolderId ?? null,
        folderLabel: capture.startFolderLabel ?? null,
        folderScope: capture.startFolderScope ?? null,
    };
}

/** Display a saved folder path or the explicit unfiled choice. */
export function recordingFolderLabel({ folderId, folderLabel }) {
    return folderId ? folderLabel || t("savedFolder") : t("fileLater");
}

/** Explain why a stopped recording is waiting for a folder. */
export function folderRefusalMessage(capture) {
    return t("completionFolderRefused", recordingFolderLabel(capture));
}

/** Whether a stopped recording is waiting for upload or server processing. */
export function isWaitingForUpload(state) {
    return state.state === STATE.finalizing || (state.state === STATE.recording && state.stopped);
}

export function canPumpUploads(state) {
    return Boolean(
        state.sessionId &&
            !state.blocked && !state.reconcilePending &&
            (state.state === STATE.recording ||
                 (state.state === STATE.finalizing && !state.serverCompleting && !state.jobId) ||
                (state.state === STATE.error && state.stopped)),
    );
}
