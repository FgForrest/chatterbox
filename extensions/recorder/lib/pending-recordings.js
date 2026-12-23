import { listChunkIndices, readChunk, screenshotBytes } from "./chunk-store.js";
import { t } from "./i18n.js";
import { canLeaveScreenshotsOut, screenshotHoldOf } from "./screenshot-upload.js";
import { sealedRefusalMessage } from "./sealed-recording.js";
import { folderRefusalMessage } from "./upload-state.js";

const day = 24 * 60 * 60 * 1000;

/** Display the measured size of locally retained ciphertext in decimal units. */
export function formatBufferedBytes(bytes) {
    const mb = bytes / 1_000_000;
    return `${new Intl.NumberFormat(undefined, { maximumFractionDigits: mb < 10 ? 1 : 0 }).format(mb)} MB`;
}

/** Resolve a pending recording's state against the currently paired account. */
export function pendingRecordingStatus(meta, settings, unavailable, now = Date.now()) {
    const origin = settings.serverUrl ? new URL(settings.serverUrl).origin : null;
    const other = !settings.hasApiKey || (meta.pairing
        ? meta.pairing.serverOrigin !== origin ||
            (Boolean(meta.pairing.accountId) && meta.pairing.accountId !== settings.serverDefaults?.accountId)
        : meta.serverUrl !== settings.serverUrl);
    const uploaded = meta.uploadedParts ?? 0;
    const total = meta.chunkCount ?? (meta.verifiedPrefix ?? -1) + 1;
    const days = Math.floor((now - Date.parse(meta.startedAt)) / day);
    if (meta.audioPublished) return { other, days: null, title: t("screenshotLocalOnly"), local: false, reason: null };
    const hold = other || meta.refusal || meta.blocked || unavailable ? null : screenshotHoldOf(meta);
    return {
        other,
        hold,
        leaveOut: Boolean(hold && canLeaveScreenshotsOut(hold)),
        days: days >= 7 ? days : null,
        title: other ? t("offlineOtherConnection") : meta.refusal?.field === "folderId" ? folderRefusalMessage(meta) :
            meta.refusal ? t("offlineRefused") :
            hold && (hold.count || hold.reasons.length) ? screenshotHoldText(hold) :
            meta.serverSessionId && !meta.blocked && !unavailable ? t("offlineSending", [String(uploaded), String(total)]) :
                t(meta.protocol === 2 ? "offlineWaiting" : "pendingEncryptedRecording"),
        reason: !other && meta.refusal && meta.refusal.field !== "folderId" ? sealedRefusalMessage(meta.refusal) : null,
        local: !other && (unavailable || !meta.serverSessionId) && !meta.refusal,
    };
}

/** Say what a stopped recording waits for, and why its pictures do not get through. */
export function screenshotHoldText({ count, reasons }) {
    if (!reasons.length) return count === 1 ? t("screenshotSendingOne") : t("screenshotsSending", String(count));
    return [count ? t("screenshotsHeld", String(count)) : "", ...reasons.map(reason => t(reason))].filter(Boolean).join(" ");
}

/** Describe pictures left out of a published recording. */
export function screenshotOutcomeText(outcome) {
    if (!outcome) return "";
    const details = Object.entries(outcome.omitted ?? {})
        .map(([reason, count]) => t("screenshotsOmitted", [String(count), t(reason)]));
    if (outcome.unverified && !details.length) details.push(t("screenshotUnverified"));
    if (outcome.dropped > 0) details.push(t("screenshotsPastEnd", String(outcome.dropped)));
    return details.join(" ");
}

/** Use the host-reported size of a cleanly stopped buffer; measure older, interrupted or failed ones through OPFS. */
export async function pendingRecordingBytes(id, meta) {
    const pictureBytes = meta.screenshotLimits ? await screenshotBytes(id) : 0;
    if (meta.audioPublished) return pictureBytes;
    if (Number.isSafeInteger(meta.bufferedBytes) && !["browser-closed", "error"].includes(meta.stopReason)) return meta.bufferedBytes + pictureBytes;
    let total = pictureBytes;
    for (const index of await listChunkIndices(id, true)) total += (await readChunk(id, index)).size;
    return total;
}
