import { CHANNEL_LAYOUT_MIXED } from "../lib/constants.js";
import { createCaptureHost } from "../lib/capture-host.js";
import { SCREENSHOT_ID } from "../lib/screenshot-capability.js";

const capture = createCaptureHost();

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
    if (!message || message.target !== "offscreen") return false;
    if (message.type === "screenshot-connect") {
        if (sender.id !== chrome.runtime.id || sender.tab || sender.documentId ||
            sender.url !== chrome.runtime.getURL("service-worker.js")) return false;
        const { captureId, requestId, operation } = message.payload ?? {};
        const shots = capture.screenshots(captureId);
        if (!shots || !SCREENSHOT_ID.test(requestId) || !["take", "small", "large", "sync"].includes(operation)) {
            sendResponse({ ok: false });
            return false;
        }
        const nonce = crypto.randomUUID();
        const port = chrome.runtime.connect({ name: `recorder-screenshot:${requestId}` });
        const controller = new AbortController();
        // Longer than the limits of all steps of one picture together (14.5 s), so the slow step fails by its own limit.
        const timeout = setTimeout(() => { controller.abort(); port.disconnect(); }, 20000);
        port.onDisconnect.addListener(() => { clearTimeout(timeout); controller.abort(); });
        let next = operation === "take" ? "admit" : operation;
        let mark;
        port.onMessage.addListener(async message => {
            if (message.captureId !== captureId || message.requestId !== requestId || message.nonce !== nonce ||
                message.type !== next || controller.signal.aborted || capture.screenshots(captureId) !== shots) return;
            const type = next;
            next = null;
            const respond = fields => {
                if (!controller.signal.aborted) port.postMessage({ captureId, requestId, nonce, replyTo: type, ...fields });
            };
            try {
                if (type === "admit") {
                    await shots.begin(controller);
                    next = "mark";
                    respond({ ok: true });
                } else if (type === "mark") {
                    mark = shots.mark(controller.signal);
                    next = "frame";
                    respond({ ok: true, at: mark.at });
                } else if (type === "frame") {
                    const saving = shots.save(message.frame, mark, message.capturedAt, controller.signal);
                    message.frame = null;
                    const shot = await saving;
                    respond({ ok: true, type: "screenshot-ready", shot });
                } else if (type === "sync") {
                    if (!Array.isArray(message.rows) || message.rows.length > 200) return;
                    shots.sync(message.rows);
                    respond({ ok: true });
                } else {
                    if (!Array.isArray(message.ids) || message.ids.length > (type === "large" ? 1 : 8) ||
                        !message.ids.every(id => typeof id === "string" && SCREENSHOT_ID.test(id))) return;
                    respond({ ok: true, previews: shots.preview(message.ids, type === "large") });
                }
            } catch (error) {
                const code = error?.name === "QuotaExceededError" ? "screenshotStorageLow" : error?.message;
                respond({ ok: false, code: /^screenshot[A-Za-z]+$/.test(code) ? code : "screenshotTryAgain" });
            }
        });
        sendResponse({ nonce });
        return false;
    }
    if (message.type === "start") {
        capture.start(message.payload)
            .then((started) => sendResponse({ ok: started }))
            .catch((error) =>
                sendResponse({ ok: false, error: error?.message ?? String(error) }),
            );
        return true;
    }
    if (message.type === "stop") {
        sendResponse({ ok: capture.stop(message.payload?.captureId) });
        return false;
    }
    if (message.type === "ping") {
        sendResponse({ ok: true, captureId: capture.captureId(), recording: capture.isCapturing() });
        return false;
    }
    return false;
});

chrome.runtime.sendMessage({
    type: "offscreen-ready",
    channelLayout: CHANNEL_LAYOUT_MIXED,
}).catch(() => {});
