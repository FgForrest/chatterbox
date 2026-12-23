const MAX_SCREENSHOTS = 100;
const MAX_SCREENSHOT_BYTES = 3 * 1024 * 1024;
const MAX_SESSION_SCREENSHOT_BYTES = 64 * 1024 * 1024;

export const MAX_SCREENSHOT_EDGE = 2560;
export const SCREENSHOT_UNDO_MS = 8000;
export const MAX_SCREENSHOT_FRAME = 24 * 1024 * 1024;
export const SCREENSHOT_ID = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;

function limit(value, ceiling) {
    return Number.isSafeInteger(value) && value > 0 ? Math.min(value, ceiling) : ceiling;
}

/** Negotiate the exact version and hard bounds supported by this client. */
export function screenshotCapability(version, limits) {
    if (version !== 1) return null;
    return {
        max_screenshots: limit(limits?.max_screenshots, MAX_SCREENSHOTS),
        max_screenshot_bytes: limit(limits?.max_screenshot_bytes, MAX_SCREENSHOT_BYTES),
        max_session_screenshot_bytes: limit(limits?.max_session_screenshot_bytes, MAX_SESSION_SCREENSHOT_BYTES),
    };
}
