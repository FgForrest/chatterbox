import { pairingRequest } from "./pairing-request-auth.js";
import { scheduleAgendaReminders } from "./agendas.js";
import { formatMeetingTime } from "./meeting-time.js";
import { claimMeetingNotification } from "./meeting-notifications.js";
import { t } from "./i18n.js";
import { isConnectionError, serverUnavailable } from "./server-connection.js";
import { getSettings } from "./settings.js";
import { meetCode } from "./meet-code.js";

export const NEXT_MEETING_KEY = "recorderNextMeeting";
export const NEXT_REFRESH = "recorder-next-refresh";
export const NEXT_START = "recorder-next-start";
export const NEXT_BADGE = "recorder-next-badge";
export const NEXT_END = "recorder-next-end";
export const NEXT_NOTICE = "meeting:";

/** New Calendar requests require explicit server support and extension consent. */
export function supportsNextMeeting(settings) {
    return Boolean(
        settings.dataUseAcknowledgedAt &&
            settings.serverUrl &&
            settings.hasApiKey &&
            settings.serverDefaults?.nextMeeting === true,
    );
}

/** Extract only validated Meet room URLs, preserving the server's authuser selection. */
export function meetingRoom(url) {
    const code = meetCode(url);
    return code ? `/${code}` : null;
}

/** Hide meeting offers when the user already has the room open. */
export function roomIsOpen(meeting, tabs) {
    const room = meetingRoom(meeting?.joinUrl);
    return Boolean(room && tabs.some((tab) => meetingRoom(tab.url) === room));
}

/** Read only the current pairing's transient Calendar cache. */
export async function cachedNextMeeting() {
    const settings = await getSettings();
    if (!supportsNextMeeting(settings)) return null;
    const cached = (await chrome.storage.session.get(NEXT_MEETING_KEY))[
        NEXT_MEETING_KEY
    ];
    return supportsNextMeeting(settings) &&
        cached?.serverUrl === settings.serverUrl &&
        cached.connectionId === settings.connectionId
        ? cached
        : null;
}

let refreshing;
/** Refresh on an alarm or page open; concurrent pages share the same request. */
export function refreshNextMeeting({ opened = false, force = false } = {}) {
    refreshing ??= refreshNow(opened, force).finally(() => {
        refreshing = undefined;
    });
    return refreshing;
}

function isNextMeetingResponse(body) {
    if (body?.data === null)
        return body.reason === undefined ||
            ["hosted", "not_configured", "not_connected", "no_calendar_scope", "calendar_unavailable"].includes(body.reason);
    const meeting = body?.data;
    return typeof meeting?.eventId === "string" && Boolean(meeting.eventId) &&
        typeof meeting.title === "string" &&
        typeof meeting.start === "string" && Number.isFinite(Date.parse(meeting.start)) &&
        typeof meeting.end === "string" && Number.isFinite(Date.parse(meeting.end)) &&
        typeof meeting.accountEmail === "string" && Boolean(meeting.accountEmail) &&
        (meeting.agendaId == null || typeof meeting.agendaId === "string") &&
        typeof meeting.joinUrl === "string" && Boolean(meetingRoom(meeting.joinUrl)) &&
        new URL(meeting.joinUrl).searchParams.get("authuser") === meeting.accountEmail;
}

async function refreshNow(opened, force) {
    const settings = await getSettings();
    if (!supportsNextMeeting(settings)) {
        await clearNextMeeting();
        return null;
    }
    const cached = await cachedNextMeeting();
    if (await serverUnavailable(settings)) return cached;
    if (!force && cached && Date.now() - cached.fetchedAt < (opened ? 60000 : 300000)) {
        await scheduleNextMeeting(cached.data);
        return cached;
    }
    let data = null;
    let reason;
    try {
        const response = await pairingRequest(
            "/api/v1/recorder/meetings/next",
            {},
            supportsNextMeeting,
            settings,
            { timeoutMs: 10000, validate: isNextMeetingResponse },
        );
        const body = await response.json();
        data = body.data;
        reason = body.reason;
    } catch (error) {
        if (isConnectionError(error)) return cached;
        reason = "calendar_unavailable";
    }
    const latest = await getSettings();
    if (
        !supportsNextMeeting(latest) ||
        latest.serverUrl !== settings.serverUrl ||
        latest.connectionId !== settings.connectionId
    )
        return null;
    const value = {
        serverUrl: settings.serverUrl,
        connectionId: settings.connectionId,
        fetchedAt: Date.now(),
        data,
        reason,
    };
    await chrome.storage.session.set({ [NEXT_MEETING_KEY]: value });
    await scheduleAgendaReminders();
    await scheduleNextMeeting(data);
    return value;
}

/** Replace stale alarms after calendar or notification settings change. */
export async function scheduleNextMeeting(meeting) {
    await Promise.all([
        chrome.alarms.clear(NEXT_START),
        chrome.alarms.clear(NEXT_END),
        chrome.alarms.clear(NEXT_BADGE),
    ]);
    if (!meeting || Date.parse(meeting.end) <= Date.now()) {
        await updateNextMeetingBadge();
        return;
    }
    const settings = await getSettings();
    if (Date.parse(meeting.start) > Date.now())
        await chrome.alarms.create(NEXT_BADGE, {
            when: Date.parse(meeting.start),
        });
    const when =
        Date.parse(meeting.start) - settings.meetingLeadMinutes * 60000;
    if (settings.meetingNotifications && when > Date.now())
        await chrome.alarms.create(NEXT_START, { when });
    else if (settings.meetingNotifications) await notifyNextMeeting();
    await chrome.alarms.create(NEXT_END, { when: Date.parse(meeting.end) });
    await updateNextMeetingBadge();
}

/** Show one Calendar notification per occurrence, never initiating capture. */
export function notifyNextMeeting() {
    const work = notifying.catch(() => {}).then(notifyNextMeetingNow);
    notifying = work;
    return work;
}

let notifying = Promise.resolve();
async function notifyNextMeetingNow() {
    const settings = await getSettings();
    const meeting = (await cachedNextMeeting())?.data;
    if (
        !settings.meetingNotifications ||
        !meeting ||
        Date.parse(meeting.end) <= Date.now()
    )
        return;
    const due = Date.parse(meeting.start) - settings.meetingLeadMinutes * 60000;
    if (due > Date.now()) return;
    if (!await claimMeetingNotification(settings, meeting)) return;
    if (roomIsOpen(meeting, await chrome.tabs.query({}))) return;
    const id = `${NEXT_NOTICE}${encodeURIComponent(meeting.eventId)}`;
    await chrome.storage.session.set({
        [id]: {
            ...meeting,
            serverUrl: settings.serverUrl,
            connectionId: settings.connectionId,
        },
    });
    await chrome.notifications.create(id, {
        type: "basic",
        iconUrl: "icons/icon-128.png",
        title: meeting.title,
        message: t(
            "nextMeetingStarts",
            formatMeetingTime(meeting.start, meeting.end),
        ),
        buttons: [
            { title: t("joinMeet") },
            ...(meeting.agendaId ? [{ title: t("agendaShow") }] : []),
        ],
    });
}

/** Resolve notification destinations against the current pairing. */
export async function notificationMeeting(id) {
    const settings = await getSettings();
    const meeting = (await chrome.storage.session.get(id))[id];
    return supportsNextMeeting(settings) &&
        meeting?.serverUrl === settings.serverUrl &&
        meeting.connectionId === settings.connectionId &&
        meetingRoom(meeting.joinUrl) &&
        Date.parse(meeting.end) > Date.now()
        ? meeting
        : null;
}

/** Whether sound is being recorded right now: from the start until Stop, not while the rest uploads. */
export function isRecordingNow(state) {
    return state?.state === "recording" && !state.stopped;
}

let badgeUpdates = Promise.resolve();
/**
 * REC has priority; Calendar supplies only an ongoing 'now' badge. The recorded tab's own badge
 * belongs to the worker. One update at a time, so an older one cannot bring REC back after Stop.
 */
export function updateNextMeetingBadge() {
    badgeUpdates = badgeUpdates.catch(() => {}).then(paintNextMeetingBadge);
    return badgeUpdates;
}

async function paintNextMeetingBadge() {
    const meeting = (await cachedNextMeeting())?.data;
    const { recordingState: state, recorderNextBadge: previous = [] } =
        await chrome.storage.session.get(["recordingState", "recorderNextBadge"]);
    const recording = isRecordingNow(state);
    const running =
        meeting &&
        Date.parse(meeting.start) <= Date.now() &&
        Date.parse(meeting.end) > Date.now();
    if (!recording && !running && !previous.length) return;
    const tabs = await chrome.tabs.query({});
    let text = "";
    if (recording) text = "REC";
    else if (running && !roomIsOpen(meeting, tabs)) text = t("meetingNow");
    const color = recording ? "#dd3333" : "#23766e";
    await chrome.action.setBadgeText({ text });
    if (text) await chrome.action.setBadgeBackgroundColor({ color });
    const ownTab = ["recording", "finalizing"].includes(state?.state) ? state.tabId : null;
    for (const { id: tabId } of tabs) {
        if (tabId === ownTab || !(text || previous.includes(tabId))) continue;
        // A tab closed meanwhile must not keep the others from their badge.
        await chrome.action.setBadgeText({ tabId, text }).catch(() => {});
        if (text) await chrome.action.setBadgeBackgroundColor({ tabId, color }).catch(() => {});
    }
    await chrome.storage.session.set({
        recorderNextBadge: text ? tabs.map((tab) => tab.id) : [],
    });
}

/** Remove transient Calendar data when consent or the pairing disappears. */
export async function clearNextMeeting() {
    const stored = await chrome.storage.session.get(null);
    if (stored.recorderNextBadge?.length) {
        await chrome.action.setBadgeText({ text: "" });
        for (const tabId of stored.recorderNextBadge)
            await chrome.action
                .setBadgeText({
                    tabId,
                    text:
                        ["recording", "finalizing"].includes(
                            stored.recordingState?.state,
                        ) && stored.recordingState.tabId === tabId
                            ? "REC"
                            : "",
                })
                .catch(() => {});
        await chrome.storage.session.remove("recorderNextBadge");
    }
    await chrome.storage.session.remove([
        NEXT_MEETING_KEY,
        ...Object.keys(stored).filter((key) => key.startsWith(NEXT_NOTICE)),
    ]);
    await Promise.all([
        chrome.alarms.clear(NEXT_START),
        chrome.alarms.clear(NEXT_END),
        chrome.alarms.clear(NEXT_BADGE),
    ]);
    for (const id of Object.keys((await chrome.notifications.getAll?.()) ?? {}))
        if (id.startsWith(NEXT_NOTICE)) await chrome.notifications.clear(id);
    await updateNextMeetingBadge();
}
