import { sha256Hex } from "./api.js";

const REFUSED_RETRY_MS = 60000;
const MAX_RETRY_MS = 15 * 60000;
const MAX_OFFLINE_RETRY_MS = 30000;
const TROUBLED_ATTEMPTS = 6;
const TROUBLED_WAIT_MS = 5 * 60000;

/** Identify an unavailable route before interpreting generic connection errors. */
export function screenshotEndpointMissing(error) {
    return error?.code === "SCREENSHOTS_DISABLED" || [404, 405].includes(error?.httpStatus);
}

/** Return why the server refused this picture, as a message that can be shown to the user. */
export function screenshotRefusal(error) {
    if (error?.status === 413 || error?.httpStatus === 413) return "screenshotQuota";
    if (error?.kind !== "server") return null;
    const { status } = error;
    if (status === 415) return "screenshotFormat";
    if (status === 410) return "screenshotKeyExpired";
    if ([400, 422].includes(status)) return "screenshotRejected";
    return null;
}

/** Check that a repair list is a nonempty, duplicate-free subset of the offered manifest. */
export function missingScreenshots(error, ids) {
    const missing = error?.missing;
    if (!Array.isArray(missing) || !missing.length || new Set(missing).size !== missing.length ||
        !missing.every(id => ids.includes(id))) return null;
    return missing;
}

/** Return staging evidence for this session and its current repair round. */
export function shotUploadState(meta, row) {
    const current = row.upload?.sessionId === meta.serverSessionId ? row.upload : null;
    const repair = meta.screenshotRepair?.sessionId === meta.serverSessionId && meta.screenshotRepair.ids.includes(row.id)
        ? meta.screenshotRepair : null;
    return repair && current?.round !== repair.round ? null : current;
}

/**
 * Describe one failed attempt and when the next one is due. A refusal waits longer, a lost connection never long.
 * Attempts add up when the cause changes, but time spent offline alone never makes the server wait for minutes.
 */
export function nextScreenshotRetry(previous, { reason = null, reached, retryAfterMs = 0, now = Date.now() }) {
    const before = previous?.status === "retry" ? previous.attempt : 0;
    const attempt = (reached && !previous?.reached ? Math.min(before, TROUBLED_ATTEMPTS - 1) : before) + 1;
    const backoff = 1000 * 2 ** Math.min(attempt - 1, 10) * (0.75 + Math.random() / 2);
    const delay = Math.min(reached ? MAX_RETRY_MS : MAX_OFFLINE_RETRY_MS, Math.max(reason ? REFUSED_RETRY_MS : 0, backoff));
    return {
        status: "retry", attempt, reached, failedAt: now,
        at: Math.min(8.64e15, now + Math.max(retryAfterMs, delay)), ...(reason ? { reason } : {}),
    };
}

/** When a failed picture may be sent again. The person's own retry does not wait for the backoff. */
export function screenshotRetryAt(meta, upload) {
    return upload?.status === "retry" && !(meta.screenshotRetryRequestedAt >= upload.failedAt) ? upload.at : 0;
}

/** Why this unsent picture needs the person, or null while it is only on its way. */
export function screenshotTrouble(meta, row) {
    const upload = shotUploadState(meta, row);
    const { ids, round, failedAt } = meta.screenshotRepair ?? {};
    if (!upload) return round > 1 && ids.includes(row.id) && !(meta.screenshotRetryRequestedAt >= failedAt) ? "screenshotMissing" : null;
    if (!screenshotRetryAt(meta, upload)) return null;
    const stuck = upload.reached && (upload.attempt >= TROUBLED_ATTEMPTS || upload.at - upload.failedAt > TROUBLED_WAIT_MS);
    return upload.reason ?? (stuck ? "screenshotNotSent" : null);
}

/** What a stopped recording still waits for, or null when its pictures do not hold it. */
export function screenshotHoldOf(meta) {
    return meta.stoppedAt && !meta.completeIntent && !meta.completeDispatched && !meta.audioPublished
        ? meta.screenshotHold ?? null : null;
}

/** The person can leave pictures out once they are named, or once the hold says that the list cannot be read. */
export function canLeaveScreenshotsOut(hold) {
    return hold.ids.length > 0 || hold.reasons.length > 0;
}

/** Canonical digest of the immutable Complete manifest. */
export function screenshotManifestDigest(ids) {
    return sha256Hex(new Blob([JSON.stringify([...new Set(ids)].sort())]));
}

/** Check the final receipt against the exact session and offered manifest. */
export function finalScreenshotReceipt(remote, manifest) {
    const receipt = remote.screenshots;
    if (!manifest || remote.status !== "completed" || !remote.recording_id ||
        remote.id !== manifest.sessionId || receipt?.digest !== manifest.digest || receipt.accepted !== manifest.ids.length ||
        ![receipt.attached, receipt.dropped].every(count => Number.isSafeInteger(count) && count >= 0) ||
        receipt.attached + receipt.dropped !== receipt.accepted) return null;
    return { attached: receipt.attached, dropped: receipt.dropped };
}
