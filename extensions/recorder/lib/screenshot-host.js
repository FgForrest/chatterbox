import { encodeScreenshot } from "./screenshot-encode.js";
import { admitScreenshot, storeScreenshot } from "./screenshot-store.js";

const MAX_LARGE_PREVIEW_BYTES = 24 * 1024 * 1024;
const MARK_MS = 250;

function requireLive(active, signal) {
    signal.throwIfAborted();
    if (!active()) throw new Error("screenshotUnavailable");
}

/** Own picture admission, the audio clock and in-memory previews for one tab host. */
export function createScreenshotHost(session, limits, isLive) {
    const { context, captureId, clientRecordingId, key } = session;
    const previews = new Map();
    let before;
    let after;
    let zero;
    let pending;
    let timer;
    function live() {
        return isLive() && session.pendingWrites < 2;
    }
    function dropDeleted(rows) {
        const now = Date.now();
        for (const row of rows) {
            if (row.deleted.undoUntil <= now) previews.delete(row.id);
        }
        const waiting = rows.filter(row => row.deleted.undoUntil > now);
        if (!waiting.length) return;
        const next = Math.min(...waiting.map(row => row.deleted.undoUntil));
        timer = setTimeout(() => dropDeleted(waiting), next - now);
    }
    function sync(rows) {
        clearTimeout(timer);
        const present = new Set(rows.map(row => row.id));
        for (const [id, picture] of previews) {
            // A picture saved after the rows were read is missing from them and keeps its previews.
            if (present.has(id)) picture.listed = true;
            else if (picture.listed) previews.delete(id);
        }
        dropDeleted(rows.filter(row => row.deleted));
    }
    return {
        beforeStart() { before = context.currentTime; },
        afterStart() { after = context.currentTime; },
        confirmStart() {
            if (context.state === "running" && Number.isFinite(before) && after >= before && context.currentTime >= after) {
                zero = (before + after) / 2;
            }
        },
        preview(ids, large) {
            return ids.map(id => {
                const picture = previews.get(id);
                return { id, dataUrl: (large ? picture?.large : null) ?? picture?.small ?? null };
            });
        },
        sync,
        stop() {
            pending?.abort();
            clearTimeout(timer);
            previews.clear();
        },
        async begin(controller) {
            if (pending) throw new Error("screenshotBusy");
            pending = controller;
            const { signal } = controller;
            signal.addEventListener("abort", () => { if (pending === controller) pending = null; }, { once: true });
            requireLive(live, signal);
            sync(await admitScreenshot(captureId, limits, signal));
            if (previews.size >= limits.max_screenshots) throw new Error("screenshotLimit");
            requireLive(live, signal);
        },
        mark(signal) {
            requireLive(live, signal);
            const offsetMs = Math.round((context.currentTime - zero) * 1000);
            if (context.state !== "running" || !Number.isSafeInteger(offsetMs) || offsetMs < 0 || offsetMs > 2147483647) {
                throw new Error("screenshotTryAgain");
            }
            return { offsetMs, at: Date.now() };
        },
        async save(frame, mark, capturedAt, signal) {
            requireLive(live, signal);
            const captured = Date.parse(capturedAt);
            if (context.state !== "running" || !Number.isFinite(captured) || captured < mark.at || captured - mark.at > MARK_MS) {
                throw new Error("screenshotTryAgain");
            }
            const { blob, width, height, small, large } = await encodeScreenshot(frame, limits.max_screenshot_bytes, signal, live);
            const shot = { id: crypto.randomUUID(), capturedAt, offsetMs: mark.offsetMs, mime: blob.type, width, height };
            const saved = await storeScreenshot({ captureId, clientRecordingId, key, limits, shot, blob, signal, isLive });
            if (isLive()) {
                previews.set(shot.id, { small, large });
                let bytes = [...previews.values()].reduce((sum, item) => sum + (item.large?.length ?? 0) * 2, 0);
                for (const item of previews.values()) {
                    if (bytes <= MAX_LARGE_PREVIEW_BYTES) break;
                    bytes -= (item.large?.length ?? 0) * 2;
                    item.large = null;
                }
            }
            return saved;
        },
    };
}
