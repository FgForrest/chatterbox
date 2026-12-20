import { pairingRequest } from "./pairing-request-auth.js";
import { t } from "./i18n.js";
import { pickerWindowBounds } from "./picker-window.js";
import { serverUnavailable } from "./server-connection.js";
import { getSettings } from "./settings.js";
import { formatMeetingTime } from "./meeting-time.js";
import { claimMeetingNotification } from "./meeting-notifications.js";
import { meetCode } from "./meet-code.js";
import { meetingRoom } from "./meeting-room.js";
import { sameMeetingTarget } from "./meeting-target.js";

export const AGENDA_ALARM_PREFIX = "agenda:";
export const AGENDA_CACHE_KEY = "recorderAgendas";
export const AGENDA_PANEL_KEY = "recorderAgendaPanel";
export const AGENDA_SELECTION_KEY = "recorderAgendaSelection";
/** Error code of a canonical match the server did not acknowledge; the worker then falls back to the legacy format for that pairing. */
export const ROOM_MATCH_UNACKNOWLEDGED = "room-match-unacknowledged";

/** Storage context for a tab or the fallback window. */
export function agendaPanelKey(tabId) {
    return `${AGENDA_PANEL_KEY}:${tabId ?? "window"}`;
}

/** Whether the paired server explicitly supports recorder agendas. */
export function supportsAgendas(settings) {
    return Boolean(
        settings?.dataUseAcknowledgedAt &&
            settings.hasApiKey &&
            settings.serverUrl &&
            settings.serverDefaults?.agendas === true,
    );
}

/** Room features are opt-in for each paired server. */
export function supportsAgendaRooms(settings) {
    return supportsAgendas(settings) && settings.serverDefaults?.agendaRooms === 1;
}

/** Canonical rooms require their own capability alongside the legacy room feature. */
export function supportsAgendaRoomIds(settings) {
    return supportsAgendaRooms(settings) && settings.serverDefaults.agendaRoomIds === 1 &&
        settings.serverDefaults.agendaRoomProbeAt == null;
}

/** The meeting identity used by the agenda panel and the worker. */
export function agendaRoom(settings, url) {
    return supportsAgendaRoomIds(settings) ? meetingRoom(url) : meetCode(url);
}

/** Whether this tab can match a room or recover canonical matching after a rollback. */
export function canMatchAgendaRoom(settings, url) {
    return supportsAgendaRooms(settings) && Boolean(
        agendaRoom(settings, url) || (settings.serverDefaults.agendaRoomProbeAt != null && meetingRoom(url)),
    );
}

function agendaMatchFormat(settings) {
    if (supportsAgendaRoomIds(settings)) return "room";
    if (supportsAgendaRooms(settings)) return "meetCode";
    if (supportsAgendas(settings)) return "time";
    return null;
}

/** The pairing and negotiated format of an agenda match. */
export function agendaMatchScope(settings) {
    return JSON.stringify([settings?.serverUrl, settings?.connectionId, agendaMatchFormat(settings)]);
}

function supportsAgendaPath(settings, path) {
    return supportsAgendas(settings) && (!/\/text(?:\?|$)/.test(path) || settings.serverDefaults?.agendaText === 1) && (!/\/(?:presence|people|invitations)(?:\/|\?|$)/.test(path) || settings.serverDefaults?.agendaRooms === 1);
}

function isOptionalDate(value) {
    return value == null || (typeof value === "string" && Number.isFinite(Date.parse(value)));
}

function isAgendaList(body) {
    return Array.isArray(body?.data) && body.data.every(row =>
        typeof row?.id === "string" && Boolean(row.id) &&
        typeof row.title === "string" && row.start !== undefined &&
        isOptionalDate(row.start) && isOptionalDate(row.end) &&
        (row.timeSet === undefined || typeof row.timeSet === "boolean") &&
        (row.roomBound === undefined || typeof row.roomBound === "boolean") &&
        (row.chosenBy === undefined || (Array.isArray(row.chosenBy) &&
            row.chosenBy.every(person => person && typeof person.self === "boolean"))));
}

function isAgendaMatch(body) {
    return isAgendaList(body) &&
        (body.restricted === undefined || typeof body.restricted === "boolean") &&
        (body.invitations === undefined || (Array.isArray(body.invitations) &&
            body.invitations.every(invitation => typeof invitation?.id === "string" &&
                typeof invitation.agendaId === "string" && typeof invitation.title === "string" &&
                Number.isSafeInteger(invitation.version))));
}

function agendaResponseValidator(path) {
    const [route, query] = path.split("?");
    if (!route) return isAgendaList;
    if (route === "/match") return isAgendaMatch;
    const edited = /^\/[^/]+\/(points|tasks)\/([^/]+)$/.exec(route);
    if (edited) {
        const [, kind, itemId] = edited;
        return body => body?.id === decodeURIComponent(itemId) ||
            (kind === "points" && body?.success === true);
    }
    const id = /^\/([^/]+)$/.exec(route)?.[1];
    if (id && route !== "/presence") {
        return body => (body?.unchanged === true && new URLSearchParams(query).has("since") &&
                Number.isSafeInteger(body.version)) ||
            (body?.id === decodeURIComponent(id) && typeof body.title === "string" &&
                typeof body.permissions?.edit === "boolean");
    }
}

/**
 * Save a panel edit using the same agenda routes inside and outside a capture. With `settings`, only
 * to the server paired in them: an edit that waited must not reach one paired since.
 */
export function saveAgendaEdit(id, path, body, settings) {
    const text = path === "/text";
    if (!text && !/^\/(?:points|tasks)\/[^/?#]+$/.test(path)) throw new Error(t("agendaFailed"));
    const isTextAnswer = (result) => result?.field === body.field &&
        typeof result.update === "string" && typeof result.stateVector === "string" &&
        Number.isSafeInteger(result.version);
    return agendaRequest(`/${encodeURIComponent(id)}${path}`, {
        method: text ? "POST" : "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
    }, { pairingOnly: true, ...(text && { validate: isTextAnswer }) }, settings);
}

/**
 * Call an agenda route only after capability detection. `expectedRoomSettings` pins the call to
 * that pairing and match scope: the answer rejects with `agendaUnsupported` when either differs
 * once it arrives; `pairingOnly` leaves the match scope out. People lookups add `?roomIds=1` on
 * canonical-room servers.
 */
export async function agendaRequest(path = "", init = {}, { pairingOnly = false, ...options } = {}, expectedRoomSettings) {
    const settings = expectedRoomSettings ?? await getSettings();
    const supported = (value) => supportsAgendaPath(value, path) &&
        (!expectedRoomSettings || pairingOnly || agendaMatchScope(value) === agendaMatchScope(expectedRoomSettings));
    if (!supported(settings)) throw new Error(t("agendaUnsupported"));
    const peoplePath = /^\/[^/]+\/people$/.test(path) && supportsAgendaRoomIds(settings)
        ? `${path}?roomIds=1` : path;
    const response = await pairingRequest(
        `/api/v1/recorder/agendas${peoplePath}`,
        init,
        supported,
        settings,
        { validate: agendaResponseValidator(path), ...options },
    );
    const body = await response.json();
    const current = await getSettings();
    if (
        !supported(current) ||
        current.serverUrl !== settings.serverUrl ||
        current.connectionId !== settings.connectionId
    )
        throw new Error(t("agendaUnsupported"));
    return body;
}

/** Agendas currently running or starting within fifteen minutes. */
export function currentAgendas(rows, now = Date.now()) {
    return rows.filter((row) => {
        const start = Date.parse(row.start);
        const end = row.end ? Date.parse(row.end) : start + 2 * 3600000;
        return (
            Number.isFinite(start) &&
            start <= now + 15 * 60000 &&
            end > now
        );
    });
}

/** Match server-side using the paired server's room format. */
export async function matchAgendas(tabUrl, now = Date.now(), init = {}) {
    return (await matchAgendaRoom(tabUrl, now, init)).data;
}

/**
 * Additive room metadata is consumed only when this server advertised support. `expectedSettings`
 * pins the match to that pairing and scope. A canonical request whose answer lacks
 * `matchedBy: "room"` or echoes another `room` rejects with `code: ROOM_MATCH_UNACKNOWLEDGED`.
 */
export async function matchAgendaRoom(tabUrl, now = Date.now(), init = {}, { probeCanonical = false, ...options } = {}, expectedSettings) {
    const settings = expectedSettings ?? await getSettings();
    if (!supportsAgendas(settings)) return { data: [], restricted: false, invitations: [] };
    const query = new URLSearchParams({ at: new Date(now).toISOString() });
    const url = tabUrl ? new URL(tabUrl) : null;
    const useCanonical = probeCanonical || supportsAgendaRoomIds(settings);
    const identity = url ? (useCanonical ? meetingRoom(url) : meetCode(url)) : null;
    const canonical = useCanonical && Boolean(identity);
    if (identity) query.set(canonical ? "room" : "meetCode", identity);
    else if (url?.hostname === "meet.google.com") return { data: [], restricted: false, invitations: [] };
    const body = await agendaRequest(`/match?${query}`, { ...init, cache: "no-store" }, options, settings);
    if (canonical && (body.matchedBy !== "room" || body.room !== identity))
        throw Object.assign(new Error(t("agendaFailed")), { code: ROOM_MATCH_UNACKNOWLEDGED });
    const rooms = supportsAgendaRooms(settings) && Boolean(identity);
    const data = body.data;
    return {
        data: rooms ? data.filter(row => row.roomBound === true || currentAgendas([row], now).length) : currentAgendas(data, now),
        restricted: rooms && body.restricted === true,
        invitations: rooms && Array.isArray(body.invitations) ? body.invitations : [],
    };
}

/** Offer nearby manual choices alongside every current automatic time match. */
export async function agendaChoices(now = Date.now(), agendaIds = [], { onError = () => {}, roomMatches, settings } = {}) {
    if (!supportsAgendas(settings ?? await getSettings())) return [];
    const query = new URLSearchParams({
        from: new Date(now - 86400000).toISOString(),
        to: new Date(now + 86400000).toISOString(),
    });
    const [matched, listed] = await Promise.allSettled([
        roomMatches ?? matchAgendaRoom(undefined, now, {}, undefined, settings).then(({ data }) => data),
        agendaRequest(`?${query}`, {}, undefined, settings),
    ]);
    if (matched.status === "rejected" && listed.status === "rejected")
        throw matched.reason;
    if (matched.status === "rejected" || listed.status === "rejected") onError();
    const rows = new Map();
    for (const row of [
        ...(matched.status === "fulfilled" ? matched.value : []),
        ...(listed.status === "fulfilled" && Array.isArray(listed.value.data)
            ? listed.value.data.filter((row) => row.timeSet)
            : []),
    ]) rows.set(row.id, row);
    const ids = new Set(agendaIds);
    return [...rows.values()]
        .filter((agenda) => !ids.size || ids.has(agenda.id))
        .map((agenda) => {
            const start = Date.parse(agenda.start);
            const end = agenda.end ? Date.parse(agenda.end) : start + 2 * 3600000;
            return { agenda, start, distance: Math.max(0, start - now, now - end) };
        })
        .filter((row) => Number.isFinite(row.distance))
        .sort((a, b) => a.distance - b.distance ||
            Number(b.agenda.own === true) - Number(a.agenda.own === true) ||
            a.start - b.start || a.agenda.id.localeCompare(b.agenda.id))
        .slice(0, 10)
        .map((row) => row.agenda);
}

/** Clear cached agenda content, pending choices and reminder alarms. */
export async function clearAgendas() {
    const stored = await chrome.storage.session.get(null);
    const keys = [
        AGENDA_CACHE_KEY,
        AGENDA_PANEL_KEY,
        AGENDA_SELECTION_KEY,
        ...Object.keys(stored).filter((key) => key.startsWith("agenda-route:") || key.startsWith("agenda-match:") || key.startsWith("meeting-tab:") || key.startsWith(`${AGENDA_PANEL_KEY}:`)),
    ];
    for (const alarm of (await chrome.alarms?.getAll?.()) ?? [])
        if (alarm.name.startsWith("meeting-tab-end:")) await chrome.alarms.clear(alarm.name);
    await chrome.storage.session.remove(keys);
    await clearAgendaReminders();
}

/** Remove only agenda alarms and notifications, preserving recording choices. */
export async function clearAgendaReminders() {
    const alarms = (await chrome.alarms?.getAll?.()) ?? [];
    await Promise.all(
        alarms
            .filter((alarm) => alarm.name.startsWith(AGENDA_ALARM_PREFIX))
            .map((alarm) => chrome.alarms.clear(alarm.name)),
    );
    const notifications = (await chrome.notifications?.getAll?.()) ?? {};
    await Promise.all(
        Object.keys(notifications)
            .filter((id) => id.startsWith(AGENDA_ALARM_PREFIX))
            .map((id) => chrome.notifications.clear(id)),
    );
}

/** Refresh the next day's agendas with the recorder configuration. */
let refreshing;
export function refreshAgendas(options = {}) {
    refreshing ??= refreshAgendasNow(options).finally(() => { refreshing = undefined; });
    return refreshing;
}

async function refreshAgendasNow({ force = false } = {}) {
    const settings = await getSettings();
    if (!supportsAgendas(settings)) {
        await clearAgendas();
        return;
    }
    if (await serverUnavailable(settings)) return;
    const now = Date.now();
    const cached = (await chrome.storage.session.get(AGENDA_CACHE_KEY))[AGENDA_CACHE_KEY];
    if (!force && cached?.serverUrl === settings.serverUrl && cached.connectionId === settings.connectionId && now - cached.fetchedAt < 30 * 60000) return;
    const query = new URLSearchParams({
        from: new Date(now).toISOString(),
        to: new Date(now + 86400000).toISOString(),
    });
    const identity = (await chrome.storage.local.get("encryptedApiKey"))
        .encryptedApiKey;
    const body = await agendaRequest(`?${query}`, {}, { timeoutMs: 5000 });
    const latest = await getSettings();
    if (
        !supportsAgendas(latest) ||
        latest.serverUrl !== settings.serverUrl ||
        latest.connectionId !== settings.connectionId ||
        JSON.stringify(
            (await chrome.storage.local.get("encryptedApiKey")).encryptedApiKey,
        ) !== JSON.stringify(identity)
    )
        return;
    const agendas = body.data.filter(
        (row) => row.timeSet,
    );
    await chrome.storage.session.set({
        [AGENDA_CACHE_KEY]: {
            serverUrl: settings.serverUrl,
            connectionId: settings.connectionId,
            agendas,
            fetchedAt: now,
        },
    });
    await scheduleAgendaReminders();
}

async function calendarReplacement(settings, agenda) {
    const cached = (await chrome.storage.session.get("recorderNextMeeting")).recorderNextMeeting;
    return settings.serverDefaults?.nextMeeting === true && cached?.serverUrl === settings.serverUrl && cached.connectionId === settings.connectionId && !cached.reason && cached.data?.agendaId === agenda.id && Date.parse(cached.data.start) === Date.parse(agenda.start);
}

/** Reconcile fallback alarms against only the Calendar occurrence that replaces them. */
export async function scheduleAgendaReminders() {
    const settings = await getSettings();
    if (!supportsAgendas(settings) || !settings.meetingNotifications) {
        await clearAgendaReminders();
        return;
    }
    const cached = (await chrome.storage.session.get(AGENDA_CACHE_KEY))[AGENDA_CACHE_KEY];
    if (cached?.serverUrl !== settings.serverUrl || cached.connectionId !== settings.connectionId) return;
    const agendas = [];
    for (const agenda of cached.agendas) {
        if (!await calendarReplacement(settings, agenda)) agendas.push(agenda);
    }
    const now = Date.now();
    const desired = new Map(agendas.map((agenda) => [
        `${AGENDA_ALARM_PREFIX}${agenda.id}`,
        Date.parse(agenda.start) - settings.meetingLeadMinutes * 60000,
    ]));
    for (const alarm of (await chrome.alarms?.getAll?.()) ?? []) {
        if (
            alarm.name.startsWith(AGENDA_ALARM_PREFIX) &&
            (!desired.has(alarm.name) || desired.get(alarm.name) !== alarm.scheduledTime)
        )
            await chrome.alarms.clear(alarm.name);
    }
    for (const id of Object.keys((await chrome.notifications?.getAll?.()) ?? {}))
        if (id.startsWith(AGENDA_ALARM_PREFIX) && !desired.has(id)) await chrome.notifications.clear(id);
    for (const agenda of agendas) {
        const when = Date.parse(agenda.start) - settings.meetingLeadMinutes * 60000;
        const existing = await chrome.alarms?.get?.(`${AGENDA_ALARM_PREFIX}${agenda.id}`);
        if (when > now && existing?.scheduledTime !== when)
            await chrome.alarms.create(`${AGENDA_ALARM_PREFIX}${agenda.id}`, {
                when,
            });
        else if (when <= now && Date.parse(agenda.start) + 60000 > now)
            await chrome.alarms.create(`${AGENDA_ALARM_PREFIX}${agenda.id}`, { when: now + 1 });
    }
}

/** Show a reminder only while the current pairing and settings still allow it. */
export async function remindAgenda(id) {
    const settings = await getSettings();
    if (!supportsAgendas(settings) || !settings.meetingNotifications) return;
    const cached = (await chrome.storage.session.get(AGENDA_CACHE_KEY))[
        AGENDA_CACHE_KEY
    ];
    const agenda =
        cached?.serverUrl === settings.serverUrl &&
        cached.connectionId === settings.connectionId
            ? cached.agendas.find((row) => row.id === id)
            : null;
    if (!agenda || Date.parse(agenda.start) + 60000 < Date.now()) return;
    if (Date.parse(agenda.start) - settings.meetingLeadMinutes * 60000 > Date.now() || await calendarReplacement(settings, agenda)) return;
    if (!await claimMeetingNotification(settings, agenda)) return;
    const time = formatMeetingTime(agenda.start, agenda.end);
    await chrome.notifications.create(`${AGENDA_ALARM_PREFIX}${id}`, {
        type: "basic",
        iconUrl: "icons/icon-128.png",
        title: t("agendaReminderTitle", [agenda.title, time]),
        message: t("agendaCounts", [
            String(agenda.counts?.points ?? 0),
            String(agenda.counts?.tasks ?? 0),
        ]),
        buttons: [
            { title: t("agendaShow") },
            { title: t("dismiss") },
        ],
    });
}

function panelSelection(context, agendaIds) {
    return context.selection ?? { agendaIds, choose: agendaIds.length !== 1, tabId: context.matchTabId ?? context.tabId };
}

/**
 * Open from the original user gesture; use the same page in a window on refusal. A
 * `context.selection` is stored as the panel context in place of one derived from `agendaIds`.
 */
export function openAgendaPanel(context = {}, agendaIds = []) {
    const key = agendaPanelKey(context.tabId);
    const panelContext = panelSelection(context, agendaIds);
    let opened;
    let enabled;
    try {
        if (context.tabId != null) {
            enabled = chrome.sidePanel.setOptions({
                tabId: context.tabId,
                path: `agenda/agenda.html?tab=${context.tabId}`,
                enabled: true,
            });
        }
        // Keep both Chrome calls in the gesture's synchronous stack.
        const panel = chrome.sidePanel.open(
            context.tabId != null
                ? { tabId: context.tabId }
                : {
                      windowId:
                          context.windowId ?? chrome.windows.WINDOW_ID_CURRENT,
                  },
        );
        opened = Promise.all([enabled, panel]);
    } catch (error) {
        opened = Promise.all([enabled, Promise.reject(error)]);
    }
    return Promise.resolve(opened)
        .then(async () => {
            await chrome.storage.session.set({ [key]: panelContext });
            return key;
        })
        .catch(async () => {
            return openAgendaWindow(context, agendaIds);
        });
}

/** Show the agenda in a separate window after Chrome refuses a side panel, storing `context.selection` as given. */
export async function openAgendaWindow(context = {}, agendaIds = [], key = agendaPanelKey()) {
    await chrome.storage.session.set({ [key]: panelSelection(context, agendaIds) });
    const anchor = await chrome.windows
        .getLastFocused({ windowTypes: ["normal"] })
        .catch(() => null);
    const bounds = pickerWindowBounds(anchor);
    const width = 430;
    const height = 640;
    await chrome.windows.create({
        url: chrome.runtime.getURL(`agenda/agenda.html${key === agendaPanelKey(context.tabId) && context.tabId != null ? `?tab=${context.tabId}` : ""}`),
        type: "popup",
        focused: true,
        width,
        height,
        ...(bounds.left != null
            ? {
                  left:
                      bounds.left +
                      Math.round((bounds.width - width) / 2),
                  top:
                      bounds.top +
                      Math.round((bounds.height - height) / 2),
              }
            : {}),
    });
    return key;
}

/** Completion remains unchanged on servers that do not advertise agendas. */
export function agendaCompletion(settings, state) {
    return supportsAgendas(settings) && state.agendaExplicit === true
        ? { agendaId: state.agendaId ?? null }
        : {};
}

/** Map the first agenda folder to the existing recorder folder selection. */
export function agendaFolder(agenda) {
    const folder = agenda?.folders?.[0];
    return folder
        ? { folderId: folder.id, folderLabel: agenda.folderPath || folder.name, folderScope: folder.scope ?? null }
        : {};
}

/** Allow correcting an agenda before completion, including a refused completion retry. */
export function canChooseRecordingAgenda(state) {
    return Boolean(
        state.sessionId &&
            ((state.state === "recording" && !state.stopped) ||
                (state.state === "error" && state.stopped && !state.jobId && !state.serverCompleting)),
    );
}

/** Whether `state` records `tabId` or finalizes that recording. */
export function recordsTab(state, tabId) {
    return tabId != null && state?.tabId === tabId && ["recording", "finalizing"].includes(state.state);
}

/**
 * Whether a recording of `tabId` holds the agenda shown for the tab past its Calendar end and later
 * room matches, linked to the recording or not: the tab at `url` is still in the meeting the capture
 * started in, and the user has not chosen No agenda for the recording.
 */
export function holdsTabAgenda(state, tabId, url) {
    return recordsTab(state, tabId) && !(state.agendaExplicit === true && !state.agendaId) &&
        (!state.meetingTarget || sameMeetingTarget(state.meetingTarget, url));
}

/** Apply first-edit selection without replacing an owned recording agenda. */
export function shouldLinkEditedAgenda(state, agenda) {
    return state.state === "recording" &&
        !state.stopped &&
        agenda?.permissions?.edit === true &&
        (
            (!state.agendaId && state.agendaExplicit !== true) ||
            (Boolean(state.agendaId) &&
                state.agendaId !== agenda.id &&
                state.agendaOwn !== true &&
                agenda.own === true)
        );
}
