// Thin client for Chatterbox's recording-session API.
//
// Every call carries the recorder API key as a Bearer token and targets the
// paired server URL. Errors surface the server's JSON envelope message when
// there is one.

import { connectionError, reportConnection } from "./server-connection.js";
import { SCREENSHOT_ID } from "./screenshot-capability.js";

function retryAfterSeconds(response) {
    const value = response.headers.get("Retry-After");
    if (!value) return null;
    const seconds = Number(value);
    const fromDate = (Date.parse(value) - Date.now()) / 1000;
    if (Number.isFinite(seconds)) return seconds;
    return Number.isFinite(fromDate) ? Math.max(0, fromDate) : null;
}

function responseError(response, body) {
    const error = !response.ok && typeof body?.error === "string" && typeof body.code === "string"
        ? Object.assign(new Error(body.error), {
            kind: "server",
            status: response.status,
            code: body.code,
            field: typeof body.field === "string" ? body.field :
                typeof body.details?.field === "string" ? body.details.field : null,
            ...(response.status === 422 && body.code === "SCREENSHOTS_MISSING" &&
                Array.isArray(body.details?.missing) && body.details.missing.length <= 100 &&
                body.details.missing.every(id => typeof id === "string" && SCREENSHOT_ID.test(id))
                ? { missing: body.details.missing } : {}),
        })
        : connectionError("foreign-response", { httpStatus: response.status });
    const retryAfter = retryAfterSeconds(response);
    if (retryAfter !== null) error.retryAfterSeconds = retryAfter;
    return error;
}

function isObject(body) {
    return body !== null && typeof body === "object" && !Array.isArray(body);
}

function hasSessionStatus(body) {
    return ["open", "completing", "completed", "failed", "aborted"].includes(body?.status);
}

function isValidTruncation(value) {
    return value == null || (Number.isSafeInteger(value) && value >= 0);
}

function isSessionResponse(body, sessionId) {
    return hasSessionStatus(body) && body.id === sessionId &&
        (body.recording_id === null ||
            (typeof body.recording_id === "string" && Boolean(body.recording_id.trim())) ||
            (body.status !== "completed" && body.recording_id === undefined)) &&
        (body.job_id == null || (typeof body.job_id === "string" && Boolean(body.job_id.trim()))) &&
        isValidTruncation(body.truncated_at_chunk) &&
        (body.received_chunks === undefined ||
            (Array.isArray(body.received_chunks) && body.received_chunks.every(index => Number.isSafeInteger(index) && index >= 0)));
}

/**
 * @param {{serverUrl: string, apiKey: string, connectionId?: string|null}} auth
 * @param {string} path
 * @param {RequestInit} [init]
 * @param {number} [timeoutMs]
 * @param {{connectTimeoutOnly?: boolean, allowEmpty?: boolean, timeoutMs?: number, validate?: (body: unknown) => boolean, observe?: boolean, unavailableStatuses?: number[]}} [options]
 */
export async function request(auth, path, init = {}, timeoutMs = 30_000, options = {}) {
    const { connectTimeoutOnly = false, allowEmpty = false, validate, observe = true, unavailableStatuses = [] } = options;
    timeoutMs = options.timeoutMs ?? timeoutMs;
    const headers = new Headers(init.headers ?? {});
    headers.set("Authorization", `Bearer ${auth.apiKey}`);
    const controller = new AbortController();
    const timeout = controller.signal;
    const signal = init.signal ? AbortSignal.any([init.signal, timeout]) : timeout;
    const timer = setTimeout(() => controller.abort(new DOMException("Request timed out", "TimeoutError")), timeoutMs);
    let abort;
    async function fetchResponse() {
        signal.throwIfAborted();
        const response = await fetch(`${auth.serverUrl}${path}`, {
            ...init,
            headers,
            signal,
        });
        signal.throwIfAborted();
        if (unavailableStatuses.includes(response.status)) {
            throw Object.assign(new Error("Sealed recording endpoint unavailable"), { kind: "capability", status: response.status });
        }
        if (response.ok && connectTimeoutOnly) {
            if (!response.body || !response.headers.get("content-type")?.includes("text/event-stream")) {
                throw responseError(response);
            }
        } else if (!(response.ok && allowEmpty && response.status === 204)) {
            let body;
            try {
                body = await response.json();
                signal.throwIfAborted();
            } catch (error) {
                if (signal.aborted || error instanceof TypeError || error?.name === "AbortError") throw error;
                if (response.ok) throw responseError(response);
            }
            if (!response.ok || (validate && !validate(body))) throw responseError(response, body);
            response.json = async () => body;
        }
        return response;
    }
    try {
        const response = await new Promise((resolve, reject) => {
            abort = () => reject(signal.reason);
            signal.addEventListener("abort", abort, { once: true });
            fetchResponse().then(resolve, reject);
        });
        clearTimeout(timer);
        if (observe) await reportConnection(auth, null, { config: path === "/api/v1/recorder/config" });
        return response;
    } catch (error) {
        if (signal.aborted) {
            if (!timeout.aborted || signal.reason !== timeout.reason) {
                if (signal.reason?.name === "AbortError") throw signal.reason;
                throw new DOMException("Request aborted", "AbortError");
            }
            error = connectionError("timeout", { timeoutMs });
        } else if (error instanceof TypeError || error?.name === "AbortError") {
            error = connectionError("network");
        }
        if (observe) await reportConnection(auth, error, { config: path === "/api/v1/recorder/config" });
        throw error;
    } finally {
        clearTimeout(timer);
        signal.removeEventListener("abort", abort);
    }
}

/**
 * Open a session.
 * @param {{serverUrl: string, apiKey: string}} auth
 * @param {Object} body
 */
export async function createSession(auth, body) {
    const response = await request(auth, "/api/v1/recording-sessions", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
    }, undefined, { validate: (body) => typeof body?.id === "string" && Boolean(body.id) && isObject(body.encryption) });
    return response.json();
}

/** Open or replay a session for an already-sealed capture. */
export async function createSealedSession(auth, body, signal) {
    const response = await request(auth, "/api/v1/recording-sessions/sealed", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
        signal,
    }, undefined, {
        unavailableStatuses: [404, 405],
        validate: (result) => typeof result?.id === "string" && Boolean(result.id.trim()) &&
            isSessionResponse(result, result.id) &&
            result.encryption?.protocol === 2 && result.encryption.kid === body.encryption.kid,
    });
    return response.json();
}

/** Read recent sessions owned by the recorder credential. */
export async function listRecordingSessions(auth) {
    const response = await request(auth, "/api/v1/recording-sessions?limit=100", undefined, undefined, {
        validate: (body) => Array.isArray(body?.data) && body.data.every((row) =>
            typeof row?.id === "string" && hasSessionStatus(row)),
    });
    return (await response.json()).data;
}

/**
 * Upload one chunk. Idempotent server-side by (session, index, hash).
 * @param {{serverUrl: string, apiKey: string}} auth
 * @param {string} sessionId
 * @param {number} index
 * @param {Blob} blob
 * @param {string} sha256 hex digest of the blob bytes
 * @param {AbortSignal} [signal]
 */
export async function uploadChunk(auth, sessionId, index, blob, sha256, signal) {
    await request(
        auth,
        `/api/v1/recording-sessions/${sessionId}/chunks/${index}`,
        {
            method: "PUT",
            headers: {
                "Content-Type": "application/octet-stream",
                "X-Chunk-SHA256": sha256,
            },
            body: blob,
            signal,
        },
        120_000,
        { allowEmpty: true, validate: (body) => body?.index === index },
    );
}

/** Stage the immutable encrypted picture. The acknowledgement must match its ID. */
export async function uploadScreenshot(auth, sessionId, shot, body, signal) {
    await request(auth, `/api/v1/recording-sessions/${encodeURIComponent(sessionId)}/screenshots/${shot.id}`, {
        method: "PUT",
        headers: {
            "Content-Type": "application/octet-stream",
            "X-Screenshot-Offset-Ms": String(shot.offsetMs),
            "X-Screenshot-Captured-At": shot.capturedAt,
            "X-Screenshot-Type": shot.mime,
            "X-Screenshot-SHA256": shot.hash,
        },
        body,
        redirect: "error",
        signal,
    }, 60_000, { observe: false, validate: result => result?.id === shot.id });
}

/**
 * @param {{serverUrl: string, apiKey: string}} auth
 * @param {string} sessionId
 */
export async function getSession(auth, sessionId, signal, { observe = true } = {}) {
    const response = await request(
        auth,
        `/api/v1/recording-sessions/${sessionId}`,
        signal ? { signal } : undefined,
        undefined,
        { observe, validate: (body) => isSessionResponse(body, sessionId) },
    );
    return response.json();
}

/** Replace an expired or failed upload session for the same encrypted capture. */
export async function recoverSession(auth, sessionId) {
    const response = await request(
        auth,
        `/api/v1/recording-sessions/${sessionId}/recover`,
        { method: "POST" },
        undefined,
        { validate: (body) => hasSessionStatus(body) && typeof body.id === "string" && Boolean(body.id) },
    );
    return response.json();
}

/**
 * @param {{serverUrl: string, apiKey: string}} auth
 * @param {string} sessionId
 * @param {{chunkCount: number, endedAt: string, stopReason: string, folderId?: string|null}} body
 */
export async function completeSession(auth, sessionId, body) {
    const response = await request(
        auth,
        `/api/v1/recording-sessions/${sessionId}/complete`,
        {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(body),
        },
        undefined,
        // Released servers answer with the session; a bare {job_id} keeps the pre-0.9.10 client contract.
        { observe: !body.screenshots, validate: (body) => isSessionResponse(body, sessionId) ||
            (body?.id === undefined && body?.status === undefined &&
                typeof body?.job_id === "string" && Boolean(body.job_id.trim()) &&
                isValidTruncation(body.truncated_at_chunk)) },
    );
    return response.json();
}

/**
 * @param {{serverUrl: string, apiKey: string}} auth
 * @param {string} sessionId
 */
export async function abortSession(auth, sessionId, signal, { capture = false } = {}) {
    const response = await request(auth, `/api/v1/recording-sessions/${sessionId}${capture ? "?capture=1" : ""}`, {
        method: "DELETE",
        signal,
    }, undefined, { validate: (body) => body?.success === true &&
        (body.id === undefined || body.id === sessionId) });
    if (!capture) return;
    const body = await response.json();
    if (body.capture_discarded !== true) {
        throw Object.assign(new Error("Sealed capture cancellation unavailable"), { kind: "capability" });
    }
    return body.capture_outcome;
}

/**
 * Server-pushed recorder defaults (auto platforms, quiet period, notice).
 * @param {{serverUrl: string, apiKey: string}} auth
 */
export async function getRecorderConfig(auth, { observe = true, timeoutMs } = {}) {
    const response = await request(auth, "/api/v1/recorder/config", { cache: "no-store" }, undefined, {
        observe,
        timeoutMs,
        validate: (body) => typeof body?.encrypted_recording_protocol === "number" &&
            (!("features" in body) || isObject(body.features)) &&
            (!("defaults" in body) || isObject(body.defaults)),
    });
    return response.json();
}

/** Map the recorder-folder response to safe, stable picker options. */
export function mapRecorderFolders(body) {
    if (!body || !Array.isArray(body.data)) return [];
    return body.data
        .filter(
            (folder) =>
                folder &&
                typeof folder.id === "string" &&
                typeof folder.name === "string" &&
                typeof folder.path === "string" &&
                (folder.scope === "personal" || folder.scope === "org"),
        )
        .map((folder) => ({ ...folder, label: folder.path }));
}

function folderSearchText(value) {
    return value.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase();
}

/**
 * Search folders the paired recorder key holder may file into, in server rank
 * order. A server without search answers with every folder, so the matching
 * rule and the 20-result cap are applied here too.
 */
export async function searchRecorderFolders(auth, q) {
    const response = await request(
        auth,
        `/api/v1/recorder/folders?q=${encodeURIComponent(q.trim())}`,
    );
    const words = folderSearchText(q.trim()).split(/\s+/u);
    return mapRecorderFolders(await response.json())
        .filter((folder) => {
            const path = folderSearchText(folder.path);
            return words.every((word) => path.includes(word));
        })
        .slice(0, 20);
}

/**
 * Resolve the remembered folder's current path; unavailable folders return
 * 404. A server without lookup answers with every folder, so only the
 * requested one is kept.
 */
export async function getRecorderFolder(auth, id) {
    const response = await request(
        auth,
        `/api/v1/recorder/folders?id=${encodeURIComponent(id)}`,
    );
    return mapRecorderFolders(await response.json()).filter(
        (folder) => folder.id === id,
    );
}

/** Retire older keys issued to the same installation after pairing succeeds. */
export async function confirmPairing(auth, installationId) {
    await request(auth, "/api/v1/recorder/confirm-pairing", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ installationId }),
    }, undefined, { validate: (body) => body?.success === true });
}

/** Compute the lowercase hex SHA-256 of a Blob's bytes. */
export async function sha256Hex(blob) {
    const buffer = await blob.arrayBuffer();
    const digest = await crypto.subtle.digest("SHA-256", buffer);
    return [...new Uint8Array(digest)]
        .map((byte) => byte.toString(16).padStart(2, "0"))
        .join("");
}

/** List fileable folders using the released endpoint, without a search-result cap. */
export async function listRecorderFolders(auth) {
    return mapRecorderFolders(await (await request(auth, "/api/v1/recorder/folders")).json());
}

/** Announce recording presence independently from the completion choice. */
export async function setSessionAgenda(auth, sessionId, agendaId) {
    return (await request(auth, `/api/v1/recording-sessions/${encodeURIComponent(sessionId)}`, {
        method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ agendaId }),
    }, undefined, { validate: hasSessionStatus })).json();
}

/** Read the display names and their shared lease expiry for one canonical meeting room. */
export async function lookupRoomRecorders(auth, room) {
    const response = await postRoomPresence(auth, "/api/v1/recorder/rooms/recorders", { room },
        body => Array.isArray(body?.data) && body.data.every(row => typeof row?.name === "string"));
    const { data, freshForMs } = await response.json();
    const fresh = Number.isFinite(freshForMs) && freshForMs > 0;
    return { names: fresh ? data.map(({ name }) => name) : [], freshForMs: fresh ? freshForMs : 0 };
}

/** Renew, clear, or end a capture's lease without affecting connection notices. */
export async function postRecordingLease(auth, sessionId, revision, room) {
    const path = `/api/v1/recording-sessions/${encodeURIComponent(sessionId)}/lease`;
    const ending = room === undefined;
    await postRoomPresence(auth, ending ? `${path}/end` : path,
        ending ? { revision } : { revision, room }, body => body?.success === true);
}

function postRoomPresence(auth, path, body, validate) {
    return request(auth, path, {
        method: "POST",
        redirect: "error",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
    }, 5_000, { validate, observe: false });
}
