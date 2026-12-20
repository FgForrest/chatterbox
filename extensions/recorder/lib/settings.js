// Typed accessors over chrome.storage.local for extension settings, plus the
// merge of server-pushed defaults with the user's own choices.

import {
    DEFAULT_AUTO_STOP_QUIET_SECONDS,
    DEFAULT_CHANNEL_MODE,
    DEFAULT_NOTICE_TEXT,
    DEFAULT_SCREENSHOT_NOTICE_TEXT,
    DEFAULT_PLATFORM_MODE,
    PLATFORM_MODES,
    PROMPT_PLATFORMS,
    STORAGE_KEYS,
} from "./constants.js";
import { PLATFORM_IDS } from "./platforms.js";
import { t } from "./i18n.js";

/**
 * @typedef {Object} ServerDefaults
 * @property {number} encryptedRecordingProtocol
 * @property {boolean} agendas
 * @property {boolean} nextMeeting
 * @property {0|1} [roomRecorders]
 * @property {0|1} [screenshots]
 * @property {string} [accountId]
 * @property {boolean} recordingFolderOverride
 * @property {string[]} autoRecordPlatforms
 * @property {number} autoStopQuietSeconds
 * @property {string} noticeText
 * @property {boolean} noticeTextIsDefault
 * @property {boolean} lockDefaults
 * @property {string} fetchedAt
 */

/**
 * @typedef {Object} RecorderSettings
 * @property {string} serverUrl
 * @property {string|null} connectionId
 * @property {boolean} hasApiKey
 * @property {string} microphoneId
 * @property {boolean} micReminderDismissed
 * @property {boolean} microphoneSetupSkipped
 * @property {string|null} noticeText         user override, null = server/default
 * @property {"mixed"|"split"} channelMode
 * @property {Record<string, "off"|"prompt"|"auto">} platformModes
 * @property {ServerDefaults|null} serverDefaults
 * @property {boolean} agendaReminders
 * @property {boolean} meetingNotifications
 * @property {number} meetingLeadMinutes
 * @property {boolean} agendaBanner
 * @property {boolean} nudgeEnabled
 * @property {number|null} autoStopQuietSeconds
 * @property {string|null} autoModeAcknowledgedAt
 * @property {string|null} dataUseAcknowledgedAt
 * @property {string|null} folderId
 * @property {"personal"|"org"|null} folderScope
 * @property {string|null} folderLabel
 */

/** @returns {Promise<RecorderSettings>} */
export async function getSettings() {
    const raw = await chrome.storage.local.get(Object.values(STORAGE_KEYS));
    return {
        serverUrl: (raw[STORAGE_KEYS.serverUrl] ?? "").replace(/\/+$/, ""),
        hasApiKey: Boolean(raw[STORAGE_KEYS.encryptedApiKey]),
        connectionId: raw[STORAGE_KEYS.encryptedApiKey]?.nonce?.join?.(".") ?? null,
        microphoneId: raw[STORAGE_KEYS.microphoneId] ?? "",
        micReminderDismissed: raw[STORAGE_KEYS.micReminderDismissed] === true,
        microphoneSetupSkipped: raw[STORAGE_KEYS.microphoneSetupSkipped] === true,
        noticeText: raw[STORAGE_KEYS.noticeText] ?? null,
        channelMode: raw[STORAGE_KEYS.channelMode] ?? DEFAULT_CHANNEL_MODE,
        platformModes: raw[STORAGE_KEYS.platformModes] ?? {},
        serverDefaults: raw[STORAGE_KEYS.serverDefaults] ?? null,
        nudgeEnabled: raw[STORAGE_KEYS.nudgeEnabled] ?? true,
        agendaReminders: raw[STORAGE_KEYS.agendaReminders] !== false,
        meetingNotifications: raw[STORAGE_KEYS.meetingNotifications] ?? (raw[STORAGE_KEYS.agendaReminders] !== false),
        meetingLeadMinutes: [0, 1, 2, 5, 10].includes(raw[STORAGE_KEYS.meetingLeadMinutes]) ? raw[STORAGE_KEYS.meetingLeadMinutes] : 0,
        agendaBanner: raw[STORAGE_KEYS.agendaBanner] !== false,
        autoStopQuietSeconds: raw[STORAGE_KEYS.autoStopQuietSeconds] ?? null,
        autoModeAcknowledgedAt: raw[STORAGE_KEYS.autoModeAcknowledgedAt] ?? null,
        dataUseAcknowledgedAt: raw[STORAGE_KEYS.dataUseAcknowledgedAt] ?? null,
        folderId: raw[STORAGE_KEYS.folderId] ?? null,
        folderLabel: raw[STORAGE_KEYS.folderLabel] ?? null,
        folderScope: ["personal", "org"].includes(raw[STORAGE_KEYS.folderScope]) ? raw[STORAGE_KEYS.folderScope] : null,
    };
}

/** @param {Partial<RecorderSettings>} patch */
export async function saveSettings(patch) {
    const mapped = {};
    for (const [key, value] of Object.entries(patch)) {
        if (key in STORAGE_KEYS) mapped[STORAGE_KEYS[key]] = value;
    }
    await chrome.storage.local.set(mapped);
}

/** Whether pairing (server URL + key) is complete. */
export async function isPaired() {
    const { serverUrl, hasApiKey } = await getSettings();
    return Boolean(serverUrl && hasApiKey);
}

/** @param {RecorderSettings} settings */
export function effectiveNoticeText(settings) {
    const screenshots = settings.serverDefaults?.screenshots === 1;
    const key = screenshots ? "noticeDefaultScreenshots" : "noticeDefault";
    const fallback = screenshots ? DEFAULT_SCREENSHOT_NOTICE_TEXT : DEFAULT_NOTICE_TEXT;
    const localized = t(key);
    const server = settings.serverDefaults;
    const notice = screenshots || server?.noticeTextIsDefault
        ? customNoticeText(settings) : settings.noticeText || server?.noticeText;
    return notice || (localized === key ? fallback : localized);
}

/** Popup and panel show only notices explicitly supplied by the user or operator. */
export function customNoticeText(settings) {
    if (settings.noticeText) return settings.noticeText;
    const server = settings.serverDefaults;
    if (!server?.noticeText || server.noticeTextIsDefault === true) return "";
    if (server.noticeTextIsDefault === false) return server.noticeText;
    const defaults = [DEFAULT_NOTICE_TEXT, DEFAULT_SCREENSHOT_NOTICE_TEXT, ...["Chatterbox", "Riffado", "Klepna"].flatMap(
        (name) => ["", " and may include screenshots"].map(
            (pictures) => `Meetings I record with ${name} are transcribed and summarized${pictures}. I will inform the other participants before recording.`,
        ),
    )];
    return defaults.includes(server.noticeText) ? "" : server.noticeText;
}

/** @param {RecorderSettings} settings */
export function effectiveQuietSeconds(settings) {
    return (
        settings.autoStopQuietSeconds ??
        settings.serverDefaults?.autoStopQuietSeconds ??
        DEFAULT_AUTO_STOP_QUIET_SECONDS
    );
}

/**
 * The mode that applies to each platform, and where it came from.
 *
 * Precedence: a locked server default beats everything; otherwise the user's
 * choice beats the server default, which beats the platform's initial mode.
 *
 * @param {RecorderSettings} settings
 * @returns {Record<string, {mode: "off"|"prompt"|"auto", source: "locked"|"user"|"server"|"default"}>}
 */
export function effectivePlatformModes(settings) {
    const server = settings.serverDefaults;
    const serverAuto = new Set(server?.autoRecordPlatforms ?? []);
    const result = {};
    for (const id of PLATFORM_IDS) {
        const userMode = settings.platformModes[id];
        if (server?.lockDefaults && serverAuto.has(id)) {
            result[id] = { mode: "auto", source: "locked" };
        } else if (userMode && PLATFORM_MODES.includes(userMode)) {
            result[id] = { mode: userMode, source: "user" };
        } else if (serverAuto.has(id)) {
            result[id] = { mode: "auto", source: "server" };
        } else {
            result[id] = { mode: PROMPT_PLATFORMS.includes(id) ? "prompt" : DEFAULT_PLATFORM_MODE, source: "default" };
        }
    }
    return result;
}

/** @param {RecorderSettings} settings */
export function anyPlatformAuto(settings) {
    return Object.values(effectivePlatformModes(settings)).some(
        (entry) => entry.mode === "auto",
    );
}
