export const RECORDING_SCREENSHOTS_ENABLED = false;
export const MAX_SCREENSHOTS = 100;
export const MAX_SCREENSHOT_BYTES = 3 * 1024 * 1024;
export const MAX_SESSION_SCREENSHOT_BYTES = 64 * 1024 * 1024;
export const MAX_OWNER_SCREENSHOT_BYTES = 128 * 1024 * 1024;
export const MAX_SCREENSHOT_EDGE = 2560;

export const SCREENSHOT_UPLOAD_TIMEOUT_MS = 30_000;
export const SCREENSHOT_RESERVATION_MS = 60 * 60 * 1000;

export const SCREENSHOT_LIMITS = {
    max_screenshots: MAX_SCREENSHOTS,
    max_screenshot_bytes: MAX_SCREENSHOT_BYTES,
    max_session_screenshot_bytes: MAX_SESSION_SCREENSHOT_BYTES,
};
