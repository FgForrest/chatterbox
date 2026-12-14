import { STOP_CONFIRM_KEY, STOP_CONFIRM_WINDOW_SIZE } from "./constants.js";
import { pickerWindowBounds } from "./picker-window.js";

export const STOP_CONFIRM_PAGE = "confirm/confirm.html";

let opening = Promise.resolve();

async function storedConfirm() {
    return (await chrome.storage.session.get(STOP_CONFIRM_KEY))[STOP_CONFIRM_KEY] ?? null;
}

/** Whether a stop confirmation window is open for capture `captureId`. */
export async function hasStopConfirm(captureId) {
    const stored = await storedConfirm();
    return stored?.captureId === captureId && stored.windowId != null;
}

/**
 * Ask in a window centered over the browser window in use whether to stop
 * capture `captureId`. An open confirmation for the same capture comes to the
 * front instead, so pressing the shortcut again never stops the recording.
 */
export function openStopConfirm(captureId) {
    const work = opening.catch(() => {}).then(async () => {
        const stored = await storedConfirm();
        if (stored?.windowId != null) {
            if (stored.captureId === captureId &&
                await chrome.windows.update(stored.windowId, { focused: true }).catch(() => null)) return;
            await chrome.windows.remove(stored.windowId).catch(() => {});
            await chrome.storage.session.remove(STOP_CONFIRM_KEY);
        }
        const anchor = await chrome.windows.getLastFocused({ windowTypes: ["normal"] }).catch(() => null);
        const url = new URL(chrome.runtime.getURL(STOP_CONFIRM_PAGE));
        url.searchParams.set("captureId", captureId);
        const window = await chrome.windows.create({
            url: url.href,
            type: "popup",
            focused: true,
            ...pickerWindowBounds(anchor, STOP_CONFIRM_WINDOW_SIZE),
        });
        if (window?.id != null) {
            await chrome.storage.session.set({ [STOP_CONFIRM_KEY]: { captureId, windowId: window.id } });
        }
    });
    opening = work;
    return work;
}

/** Forget the confirmation once its window `windowId` has closed. */
export async function stopConfirmClosed(windowId) {
    if ((await storedConfirm())?.windowId === windowId) await chrome.storage.session.remove(STOP_CONFIRM_KEY);
}
