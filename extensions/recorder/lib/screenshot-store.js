import { sha256Hex } from "./api.js";
import { captureDir, readJson, screenshotBytes, writeCaptureStop, writeFile } from "./chunk-store.js";
import { CHUNK_ENVELOPE_OVERHEAD } from "./chunk-crypto.js";
import { screenshotHeadroom } from "./capture-storage.js";
import { MAX_SCREENSHOT_EDGE, SCREENSHOT_ID, SCREENSHOT_UNDO_MS } from "./screenshot-capability.js";
import { encryptScreenshot } from "./screenshot-crypto.js";

const shotFile = /^shot-([\da-f-]+)\.(bin|json|deleted|upload)$/i;
const name = (id, suffix) => `shot-${id}.${suffix}`;

function locked(captureId, work, options = {}) {
    return navigator.locks.request(`recorder-shots:${captureId}`, options, async (lock) =>
        lock && work(await captureDir(captureId)));
}

function validDescriptor(shot, id, limits) {
    return shot?.id === id && Number.isSafeInteger(shot.offsetMs) && shot.offsetMs >= 0 &&
        shot.offsetMs <= 2147483647 && typeof shot.capturedAt === "string" &&
        Number.isFinite(Date.parse(shot.capturedAt)) && new Date(shot.capturedAt).toISOString() === shot.capturedAt &&
        Number.isFinite(shot.committedAt) && ["image/jpeg", "image/webp"].includes(shot.mime) &&
        [shot.width, shot.height].every(edge => Number.isInteger(edge) && edge > 0 && edge <= MAX_SCREENSHOT_EDGE) &&
        Number.isSafeInteger(shot.bytes) && shot.bytes > CHUNK_ENVELOPE_OVERHEAD &&
        shot.bytes <= limits.max_screenshot_bytes + CHUNK_ENVELOPE_OVERHEAD &&
        typeof shot.hash === "string" && /^[\da-f]{64}$/.test(shot.hash);
}

function damaged(value) {
    return error => {
        if (error?.name !== "SyntaxError") throw error;
        return value;
    };
}

// Null means no committed picture. A failed read throws, because such a picture may be fine and must not be purged.
async function loadRow(dir, id, limits) {
    const record = await readJson(dir, name(id, "json")).catch(damaged(null));
    const descriptor = record?.value;
    if (!validDescriptor(descriptor, id, limits)) return null;
    const deleted = (await readJson(dir, name(id, "deleted")).catch(damaged({ value: {} })))?.value;
    const upload = (await readJson(dir, name(id, "upload")).catch(damaged(null)))?.value;
    return { ...descriptor, committedAt: Math.max(descriptor.committedAt, record.lastModified ?? 0), deleted, upload };
}

function readRow(dir, id, limits) {
    return loadRow(dir, id, limits).catch(() => null);
}

async function rows(dir, limits, unreadable = () => null) {
    const result = [];
    for await (const [file] of dir.entries()) {
        const match = shotFile.exec(file);
        if (match?.[2] !== "json" || !SCREENSHOT_ID.test(match[1])) continue;
        const row = await loadRow(dir, match[1], limits).catch(() => unreadable(match[1]));
        if (row) result.push(row);
    }
    return result.sort((a, b) => a.offsetMs - b.offsetMs || a.id.localeCompare(b.id));
}

async function remove(dir, entry) {
    await dir.removeEntry(entry).catch(error => { if (error?.name !== "NotFoundError") throw error; });
}

async function purge(dir, id) {
    for (const suffix of ["bin", "json", "upload", "deleted"]) await remove(dir, name(id, suffix));
}

async function sweep(dir, limits, retained) {
    const ids = new Set();
    for await (const [file] of dir.entries()) {
        const match = shotFile.exec(file);
        if (match && SCREENSHOT_ID.test(match[1])) ids.add(match[1]);
    }
    for (const id of ids) {
        if (retained) {
            if (!retained.has(id)) await purge(dir, id);
            continue;
        }
        const gone = await loadRow(dir, id, limits).then(row =>
            !row || (row.deleted && !(row.deleted.undoUntil > Date.now())), () => false);
        if (gone) await purge(dir, id);
    }
}

/** List only committed descriptors, with their deletion and session state. */
export function listScreenshots(captureId, limits, options) {
    return locked(captureId, dir => rows(dir, limits), options);
}

async function checkSpace(captureId, limits, bytes) {
    const available = limits.max_session_screenshot_bytes - await screenshotBytes(captureId);
    if (available < (bytes ?? 1024)) throw new Error("screenshotLimit");
    const reservation = bytes ?? Math.min(available, limits.max_screenshot_bytes + CHUNK_ENVELOPE_OVERHEAD + 1024);
    if (!(await screenshotHeadroom(reservation))) throw new Error("screenshotStorageLow");
}

/** Check storage and retained count before asking Chrome for pixels. */
export function admitScreenshot(captureId, limits, signal) {
    return locked(captureId, async dir => {
        await sweep(dir, limits);
        const current = await rows(dir, limits);
        if (current.filter(row => !row.deleted).length >= limits.max_screenshots) throw new Error("screenshotLimit");
        await checkSpace(captureId, limits);
        return current;
    }, { signal });
}

/** Commit one encrypted image, with the descriptor as the final durable write. */
export async function storeScreenshot({ captureId, clientRecordingId, key, limits, shot, blob, signal, isLive }) {
    const body = await encryptScreenshot(key, clientRecordingId, shot, blob);
    const hash = await sha256Hex(body);
    return locked(captureId, async dir => {
        const canCommit = () => !signal.aborted && isLive();
        const stillOpen = async () => {
            const stop = (await readJson(dir, "stop.json"))?.value;
            return canCommit() && !stop?.stopRequestedAt && !stop?.stoppedAt;
        };
        const current = await rows(dir, limits);
        if (!canCommit()) throw new DOMException("Capture stopped", "AbortError");
        if (current.filter(row => !row.deleted).length >= limits.max_screenshots) throw new Error("screenshotLimit");
        await checkSpace(captureId, limits, body.size + 1024);
        let cancelledAt;
        const cancel = () => { cancelledAt = Date.now(); };
        signal.addEventListener("abort", cancel, { once: true });
        try {
            await writeFile(dir, name(shot.id, "bin"), body, true, stillOpen);
            const descriptor = { ...shot, bytes: body.size, hash, committedAt: Date.now() };
            await writeFile(dir, name(shot.id, "json"), JSON.stringify(descriptor), true, stillOpen);
            if (!canCommit()) {
                const written = await loadRow(dir, shot.id, limits).catch(() => descriptor);
                if (!written || cancelledAt == null || written.committedAt >= cancelledAt) {
                    throw new DOMException("Capture stopped", "AbortError");
                }
            }
            return descriptor;
        } catch (error) {
            await purge(dir, shot.id).catch(() => {});
            throw error;
        } finally {
            signal.removeEventListener("abort", cancel);
        }
    }, { signal });
}

/** Read the original encrypted body and verify it before transport. */
export async function screenshotBody(captureId, shot) {
    const dir = await captureDir(captureId);
    const body = await (await dir.getFileHandle(name(shot.id, "bin"))).getFile();
    if (body.size !== shot.bytes || new Uint8Array(await body.slice(0, 1).arrayBuffer())[0] !== 1 ||
        await sha256Hex(body) !== shot.hash) throw new Error("screenshotUnreadable");
    return body;
}

/** Record a transport outcome independently of the tombstone. */
export function saveScreenshotUpload(captureId, limits, shotId, upload, isCurrent) {
    return locked(captureId, async dir => {
        const row = await readRow(dir, shotId, limits);
        if (!row || !(await isCurrent())) return false;
        await writeFile(dir, name(shotId, "upload"), JSON.stringify(upload));
        if (!(await isCurrent())) {
            await remove(dir, name(shotId, "upload"));
            return false;
        }
        return true;
    });
}

/** Apply a delete or undo against one exact tombstone generation. */
export function editScreenshot(captureId, limits, id, generation, restore, isLive) {
    return locked(captureId, async dir => {
        const row = await readRow(dir, id, limits);
        if (!row || !(await isLive())) throw new Error("screenshotUnavailable");
        if (restore) {
            if (!row.deleted || row.deleted.generation !== generation || row.deleted.undoUntil <= Date.now()) {
                throw new Error("screenshotUndoExpired");
            }
            if ((await rows(dir, limits)).filter(shot => !shot.deleted).length >= limits.max_screenshots ||
                await screenshotBytes(captureId) > limits.max_session_screenshot_bytes) throw new Error("screenshotLimit");
            if (!(await isLive())) throw new Error("screenshotUnavailable");
            await remove(dir, name(id, "deleted"));
        } else if (!row.deleted) {
            await writeFile(dir, name(id, "deleted"), JSON.stringify({
                generation: crypto.randomUUID(), undoUntil: Date.now() + SCREENSHOT_UNDO_MS,
            }), true, isLive);
        }
        return rows(dir, limits);
    });
}

/** Freeze the committed kept set before purging tombstones and incomplete writes. */
export function freezeScreenshots(captureId, meta) {
    return locked(captureId, async dir => {
        const stop = (await readJson(dir, "stop.json"))?.value;
        let ids = stop?.retainedScreenshotIds;
        if (stop?.screenshotSweepComplete) return ids;
        if (!ids) {
            const cutoff = Math.min(...[meta.stopRequestedAt, meta.stoppedAt].map(Date.parse).filter(Number.isFinite));
            const kept = await rows(dir, meta.screenshotLimits, id => ({ id, offsetMs: 0, unreadable: true }));
            ids = kept.filter(row => row.unreadable ||
                (!row.deleted && (!Number.isFinite(cutoff) || row.committedAt <= cutoff))).map(row => row.id);
            ({ retainedScreenshotIds: ids } = await writeCaptureStop(captureId, { retainedScreenshotIds: ids }));
        }
        await sweep(dir, meta.screenshotLimits, new Set(ids));
        await writeCaptureStop(captureId, { screenshotSweepComplete: true });
        return ids;
    }, { ifAvailable: true });
}

/** Purge only local files for the supplied published or explicitly discarded pictures. */
export function purgeScreenshots(captureId, limits, ids, { expired = false, ifAvailable = false } = {}) {
    return locked(captureId, async dir => {
        for (const id of ids) {
            if (expired) {
                const row = await readRow(dir, id, limits);
                if (!(row?.deleted?.undoUntil <= Date.now())) continue;
            }
            await purge(dir, id);
        }
        return rows(dir, limits);
    }, { ifAvailable });
}
