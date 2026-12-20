import { MAX_SCREENSHOT_FRAME } from "./screenshot-capability.js";

const INVOCATION_KEY = "recorderLastScreenshot";
const PORT_PREFIX = "recorder-screenshot:";
const HOST_PATH = "offscreen/offscreen.html";
const PREPARE_MS = 300;
const HIDE_MS = 1500;
const MARK_MS = 250;

const waitingPorts = new Map();

chrome.runtime.onConnect?.addListener(port => {
    if (!port.name.startsWith(PORT_PREFIX)) return;
    const pending = waitingPorts.get(port.name.slice(PORT_PREFIX.length));
    const { sender } = port;
    // Chrome leaves documentId out of an offscreen document's sender.
    if (!pending || sender?.id !== chrome.runtime.id || sender.tab || sender.url !== pending.host.documentUrl ||
        (sender.documentId && sender.documentId !== pending.host.documentId)) return;
    pending.connect(port);
});

function bounded(promise, ms, signal) {
    let timer;
    let abort;
    return new Promise((resolve, reject) => {
        promise.then(resolve, reject);
        if (signal.aborted) {
            reject(signal.reason);
            return;
        }
        abort = () => reject(signal.reason);
        signal.addEventListener("abort", abort, { once: true });
        timer = setTimeout(() => reject(new Error("screenshotTryAgain")), ms);
    }).finally(() => {
        clearTimeout(timer);
        if (abort) signal.removeEventListener("abort", abort);
    });
}

/** Bootstrap a one-request port whose receiver is the current offscreen document. */
export async function openScreenshotHost(captureId, operation, controller) {
    const { signal } = controller;
    const url = chrome.runtime.getURL(HOST_PATH);
    const contexts = await chrome.runtime.getContexts({ contextTypes: ["OFFSCREEN_DOCUMENT"], documentUrls: [url] });
    const [host] = contexts;
    if (contexts.length !== 1 || host?.documentUrl !== url || !host.documentId) throw new Error("screenshotUnavailable");
    const requestId = crypto.randomUUID();
    let port;
    const connected = new Promise(resolve => {
        waitingPorts.set(requestId, {
            host,
            connect(candidate) {
                if (port || signal.aborted) return;
                port = candidate;
                port.onDisconnect.addListener(() => controller.abort(new Error("screenshotTryAgain")));
                resolve(port);
            },
        });
    });
    const close = () => {
        waitingPorts.delete(requestId);
        port?.disconnect();
    };
    signal.addEventListener("abort", close, { once: true });
    try {
        signal.throwIfAborted();
        const [answer] = await bounded(Promise.all([chrome.runtime.sendMessage({
            target: "offscreen", type: "screenshot-connect",
            payload: { captureId, requestId, operation },
        }), connected]), 1500, signal);
        if (!answer?.nonce) throw new Error("screenshotUnavailable");
        return {
            requestId,
            async send(type, fields = {}, ms = 1500) {
                let replyCleanup;
                const reply = new Promise(resolve => {
                    function receive(message) {
                        if (message.captureId === captureId && message.requestId === requestId && message.nonce === answer.nonce &&
                            message.replyTo === type) resolve(message);
                    }
                    port.onMessage.addListener(receive);
                    try {
                        port.postMessage({ type, ...fields, captureId, requestId, nonce: answer.nonce });
                    } catch {
                        controller.abort(new Error("screenshotTryAgain"));
                    }
                    replyCleanup = () => port.onMessage.removeListener(receive);
                });
                return bounded(reply, ms, signal).then(message => {
                    if (!message.ok) throw new Error(message.code);
                    return message;
                }).finally(() => replyCleanup());
            },
            close,
        };
    } catch (error) {
        close();
        throw error;
    }
}

async function inspectDocument(lease, release) {
    const banner = globalThis.recorderMeetingBanner;
    const restore = () => {
        if (globalThis.recorderScreenshotLease?.requestId !== lease.requestId) return;
        delete globalThis.recorderScreenshotLease;
        globalThis.recorderMeetingBanner?.releaseScreenshot?.();
    };
    if (lease && !release && lease.deadline > Date.now()) {
        globalThis.recorderScreenshotLease = lease;
        banner?.suppressScreenshot?.(lease);
        setTimeout(restore, Math.max(0, lease.deadline - Date.now()));
        if (document.getElementById("recorder-meeting-banner")) {
            await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
        }
    }
    const pill = document.getElementById("recorder-meeting-banner");
    const status = globalThis.recorderMeetingBanner?.screenshotStatus?.(pill, lease?.captureId);
    const result = {
        url: location.href, visible: document.visibilityState === "visible", mounted: Boolean(pill),
        hidden: Boolean(lease && globalThis.recorderScreenshotLease?.requestId === lease.requestId && status?.hidden),
        stopPending: status?.stopPending === true,
    };
    if (release) restore();
    return result;
}

async function probe(tabId, lease, documentId, release = false) {
    const [result] = await chrome.scripting.executeScript({
        target: documentId ? { tabId, documentIds: [documentId] } : { tabId, frameIds: [0] },
        world: "ISOLATED",
        func: inspectDocument, args: [lease, release],
    });
    return result;
}

/** Resolve the recorded tab while it is the one shown in its window. An open popup takes the window's focus, so focus says nothing. */
export async function visibleScreenshotTab(tabId, windowId) {
    const tab = await chrome.tabs.get(tabId).catch(() => null);
    if (!tab?.active || (windowId != null && windowId !== tab.windowId) ||
        !/^https?:\/\//.test(tab.url ?? "")) throw new Error("screenshotWrongTab");
    const window = await chrome.windows.get(tab.windowId).catch(() => null);
    if (!window || window.state === "minimized") throw new Error("screenshotWrongTab");
    return tab;
}

/** Prove a pill sender still owns the tab's top-level document. */
export async function currentScreenshotDocument(tab, documentId) {
    const result = await probe(tab.id, null).catch(() => null);
    return result?.documentId === documentId && result?.frameId === 0 && result.result?.url === tab.url;
}

function permissionError(error) {
    return /activeTab|permission|cannot access|not been invoked/i.test(error?.message ?? "");
}

/** Obtain one frame after successful pill exclusion, then prove its document again. */
export async function takeScreenshotFrame({ captureId, tab, senderDocumentId, host, validate, signal }) {
    const last = (await chrome.storage.session.get(INVOCATION_KEY))[INVOCATION_KEY];
    if (Date.now() - last < 800) throw new Error("screenshotBusy");
    const lease = { captureId, requestId: host.requestId, deadline: Date.now() + HIDE_MS };
    let documentId;
    let released = false;
    const prepareStarted = Date.now();
    try {
        let start;
        try {
            start = await bounded(probe(tab.id, lease, senderDocumentId), PREPARE_MS, signal);
        } catch (error) {
            if (permissionError(error)) throw new Error("screenshotNeedsInvoke");
            throw error;
        }
        documentId = start?.documentId;
        if (start?.frameId !== 0 || !documentId || (senderDocumentId && senderDocumentId !== documentId) ||
            !start.result?.visible || start.result.url !== tab.url) throw new Error("screenshotWrongTab");
        if (start.result.stopPending) throw new Error("screenshotStopPending");
        if (start.result.mounted && (start.result.hidden !== true || Date.now() - prepareStarted > PREPARE_MS)) {
            throw new Error("screenshotTryAgain");
        }
        await validate(tab);
        const reservedAt = Date.now();
        await chrome.storage.session.set({ [INVOCATION_KEY]: reservedAt + MARK_MS });
        const mark = await host.send("mark", {}, MARK_MS);
        const dispatchedAt = Date.now();
        const capturedAt = new Date(dispatchedAt).toISOString();
        signal.throwIfAborted();
        if (!Number.isFinite(mark.at) || dispatchedAt < mark.at ||
            dispatchedAt >= lease.deadline || dispatchedAt - mark.at > MARK_MS ||
            dispatchedAt > reservedAt + MARK_MS) throw new Error("screenshotTryAgain");
        let frame;
        try {
            const result = chrome.tabs.captureVisibleTab(tab.windowId, { format: "jpeg", quality: 92 });
            const persisted = chrome.storage.session.set({ [INVOCATION_KEY]: dispatchedAt });
            frame = await bounded(Promise.all([result, persisted]), lease.deadline - Date.now(), signal).then(([image]) => image);
        } catch (error) {
            if (permissionError(error)) throw new Error("screenshotNeedsInvoke");
            throw error;
        }
        if (typeof frame !== "string" || frame.length > MAX_SCREENSHOT_FRAME) {
            throw new Error("screenshotImageLimit");
        }
        const end = await bounded(probe(tab.id, lease, undefined, true), Math.max(0, lease.deadline - Date.now()), signal);
        released = end?.frameId === 0 && end.documentId === documentId;
        await validate(tab);
        if (!released || !end.result?.visible ||
            end.result.url !== tab.url || Date.now() >= lease.deadline) throw new Error("screenshotWrongTab");
        if (end.result.stopPending) throw new Error("screenshotStopPending");
        if (end.result.mounted && end.result.hidden !== true) throw new Error("screenshotTryAgain");
        return { frame, capturedAt, mounted: end.result.mounted === true };
    } finally {
        if (!released) await bounded(probe(tab.id, lease, documentId ?? senderDocumentId, true), PREPARE_MS, signal).catch(() => {});
    }
}
