import { t } from "./i18n.js";

/** Local storage key of the recent refusals Options shows. */
export const CAPTURE_REFUSALS_KEY = "captureRefusals";
/** How many refusals the browser keeps; older ones drop off. */
export const CAPTURE_REFUSAL_LIMIT = 10;

const MESSAGE_LIMIT = 300;
const INVOKED_PREFIX = "capture-invoked:";
const LOADED_PREFIX = "capture-loaded:";
const STOPPED_PREFIX = "capture-stopped:";

/** Classify Chrome's refusal text; unknown wording is "other" and keeps its text. */
export function captureRefusalCause(message) {
    if (/not been invoked/i.test(message ?? "")) return "not-invoked";
    if (/active stream/i.test(message ?? "")) return "active-stream";
    return "other";
}

/** Session keys holding one tab's invocation, page load and capture stop times. */
export function captureTabKeys(tabId) {
    return [INVOKED_PREFIX, LOADED_PREFIX, STOPPED_PREFIX].map((prefix) => `${prefix}${tabId}`);
}

/** Remember that the user invoked the extension on a tab, by toolbar, shortcut or popup. */
export function noteCaptureInvocation(tabId, via, now = Date.now()) {
    if (!Number.isInteger(tabId)) return Promise.resolve();
    return chrome.storage.session.set({ [`${INVOKED_PREFIX}${tabId}`]: { via, at: now } });
}

/** Remember that a tab started loading a page. */
export function noteTabLoaded(tabId, now = Date.now()) {
    if (!Number.isInteger(tabId)) return Promise.resolve();
    return chrome.storage.session.set({ [`${LOADED_PREFIX}${tabId}`]: now });
}

/** Remember that a capture of a tab stopped. */
export function noteTabCaptureStopped(tabId, now = Date.now()) {
    if (!Number.isInteger(tabId)) return Promise.resolve();
    return chrome.storage.session.set({ [`${STOPPED_PREFIX}${tabId}`]: now });
}

/** Forget a closed tab's notes. */
export function forgetCaptureTab(tabId) {
    return chrome.storage.session.remove(captureTabKeys(tabId));
}

function secondsBefore(now, at) {
    return Number.isFinite(at) ? Math.max(0, Math.round((now - at) / 1000)) : null;
}

function browserVersion() {
    return /Chrome\/([\d.]+)/.exec(globalThis.navigator?.userAgent ?? "")?.[1] ?? null;
}

/**
 * Build one stored refusal. It holds no page address, room, title, server or account: only
 * Chrome's text, how the start was made and when the tab was last invoked, loaded or captured.
 */
export function captureRefusalEntry({ message, source = null, platform = null, offscreenOpen = false }, notes = {}, now = Date.now()) {
    const text = String(message ?? "").slice(0, MESSAGE_LIMIT);
    const invoked = notes.invoked;
    return {
        at: new Date(now).toISOString(),
        cause: captureRefusalCause(text),
        message: text,
        source,
        platform,
        invokedVia: invoked?.via ?? null,
        invokedSecondsBefore: secondsBefore(now, invoked?.at),
        loadedSinceInvocation: invoked ? Number.isFinite(notes.loaded) && notes.loaded >= invoked.at : null,
        lastCaptureSecondsBefore: secondsBefore(now, notes.stopped),
        offscreenOpen: offscreenOpen === true,
        extensionVersion: globalThis.chrome?.runtime?.getManifest?.().version ?? null,
        browserVersion: browserVersion(),
    };
}

/** Append an entry and keep only the newest refusals. */
export function appendCaptureRefusal(list, entry) {
    return [...(Array.isArray(list) ? list : []), entry].slice(-CAPTURE_REFUSAL_LIMIT);
}

let refusalWrites = Promise.resolve();

/** Store Chrome's refusal of a direct tab capture with what the tab's notes say about it. */
export function recordCaptureRefusal({ tabId, ...input }, now = Date.now()) {
    const write = refusalWrites.catch(() => {}).then(async () => {
        const [invoked, loaded, stopped] = captureTabKeys(tabId);
        const notes = await chrome.storage.session.get([invoked, loaded, stopped]);
        const entry = captureRefusalEntry(input, { invoked: notes[invoked], loaded: notes[loaded], stopped: notes[stopped] }, now);
        const stored = (await chrome.storage.local.get(CAPTURE_REFUSALS_KEY))[CAPTURE_REFUSALS_KEY];
        await chrome.storage.local.set({ [CAPTURE_REFUSALS_KEY]: appendCaptureRefusal(stored, entry) });
        return entry;
    });
    refusalWrites = write;
    return write;
}

/** The stored refusals, oldest first. */
export async function readCaptureRefusals() {
    const stored = (await chrome.storage.local.get(CAPTURE_REFUSALS_KEY))[CAPTURE_REFUSALS_KEY];
    return Array.isArray(stored) ? stored : [];
}

/** Remove every stored refusal. */
export function clearCaptureRefusals() {
    return chrome.storage.local.remove(CAPTURE_REFUSALS_KEY);
}

const MEANINGS = {
    "not-invoked": "captureRefusedNotInvoked",
    "active-stream": "captureRefusedActiveStream",
};

/** One sentence with Chrome's own text and, for known causes, what it means. */
export function captureRefusalNotice({ cause, message }) {
    const meaning = MEANINGS[cause] ? t(MEANINGS[cause]) : null;
    return [t("captureRefused", message || t("unknown")), meaning].filter(Boolean).join(" ");
}

const SOURCES = {
    popup: "captureFromPopup",
    panel: "captureFromPanel",
    toolbar: "captureFromToolbar",
    shortcut: "captureFromShortcut",
};

const INVOCATIONS = {
    popup: "captureInvokedPopup",
    toolbar: "captureInvokedToolbar",
    shortcut: "captureInvokedShortcut",
};

/** The context of a stored refusal as short localized phrases. */
export function captureRefusalDetails(entry) {
    const invoked = INVOCATIONS[entry.invokedVia];
    return [
        SOURCES[entry.source] ? t(SOURCES[entry.source]) : null,
        invoked ? t(invoked, String(entry.invokedSecondsBefore ?? 0)) : t("captureNotInvoked"),
        entry.loadedSinceInvocation ? t("captureLoadedSince") : null,
        entry.lastCaptureSecondsBefore != null ? t("captureStoppedBefore", String(entry.lastCaptureSecondsBefore)) : null,
        entry.offscreenOpen ? t("captureOffscreenOpen") : null,
        t("captureVersions", [entry.browserVersion ?? t("unknown"), entry.extensionVersion ?? t("unknown")]),
    ].filter(Boolean);
}
