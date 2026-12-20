import { sha256Hex } from "./api.js";

export const SCREENSHOT_STALL_MS = 120000;
const SCREENSHOT_RETRY_AFTER_MAX_MS = 10 * 60000;

/** Identify an unavailable route before interpreting generic connection errors. */
export function screenshotEndpointMissing(error) {
    return error?.code === "SCREENSHOTS_DISABLED" || [404, 405].includes(error?.httpStatus);
}

/** Return a permanent picture-only refusal that can be shown to the user. */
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

/** Return staging evidence for this session and its current repair attempt. */
export function shotUploadState(meta, row) {
    const current = row.upload?.sessionId === meta.serverSessionId ? row.upload : null;
    if (meta.screenshotRejected?.sessionId === meta.serverSessionId && meta.screenshotRejected.ids.includes(row.id)) {
        return { status: "failed", reason: "screenshotMissing" };
    }
    const repair = meta.screenshotRepair?.sessionId === meta.serverSessionId && meta.screenshotRepair.ids.includes(row.id);
    return repair && !current?.repaired ? null : current;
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

/** Pause the persisted clock for periods when a request cannot make progress. */
export function screenshotWaitClock(wait, { now = Date.now(), paused = false, retryAfter = 0, progress = false } = {}) {
    if (progress) wait = null;
    const deadline =
        wait?.pausedAt != null ? wait.deadline + Math.max(0, now - wait.pausedAt) : wait?.deadline ?? now + SCREENSHOT_STALL_MS;
    const previousExclusion = Math.max(now, wait?.excludedUntil ?? 0);
    const used = wait?.retryAfterUsed ?? 0;
    const extra = Math.min(Math.max(0, now + retryAfter - previousExclusion), SCREENSHOT_RETRY_AFTER_MAX_MS - used);
    const excludedUntil = previousExclusion + extra;
    return {
        deadline: deadline + extra,
        pausedAt: paused ? Math.max(now, excludedUntil) : null,
        excludedUntil,
        retryAfterUsed: used + extra,
        progressAt: wait?.progressAt ?? now,
        sleepGraceUsed: wait?.sleepGraceUsed ?? false,
    };
}
