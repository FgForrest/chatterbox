import { bindAgendaTextInput } from "../generated/text.js";
import { subscribeAgenda } from "../lib/agenda-live.js";
import {
    agendaChoices,
    agendaFolder,
    agendaPanelKey,
    agendaRequest,
    canChooseRecordingAgenda,
    canMatchAgendaRoom,
    holdsTabAgenda,
    saveAgendaEdit,
    agendaRoom,
    agendaMatchScope,
    supportsAgendaRoomIds,
    supportsAgendaRooms,
    supportsAgendas,
} from "../lib/agendas.js";
import { localizeDocument, t } from "../lib/i18n.js";
import { renderLinkedText } from "../lib/linkify.js";
import { meetCode } from "../lib/meet-code.js";
import { meetingTarget } from "../lib/meeting-target.js";
import { panelRoomHeartbeat } from "../lib/agenda-rooms.js";
import { mountRoomCards } from "../lib/room-cards.js";
import { formatMeetingTime } from "../lib/meeting-time.js";

import { detectMeetingPlatform } from "../lib/platforms.js";
import { mountRecordingControls } from "../lib/recording-controls.js";
import { isConnectionError, sameConnection } from "../lib/server-connection.js";
import { getSettings } from "../lib/settings.js";

localizeDocument();
const el = (id) =>
    document.getElementById(id === "retry" ? "agenda-retry" : id);
const panelTab = new URL(location.href).searchParams.get("tab");
const panelKey = agendaPanelKey(panelTab);
let detail;
let unavailable = false;
let context = {};
let state = {};
let currentTab;
let choosing = false;
let automaticChooser = false;
let restoredContext = false;
let loading = false;
let reloadPending = false;
let rematchPending = false;
let saving = false;
let generation = 0;
let settings;
let controls;
let stopStream;
let streamId;
let streamConnected = false;
let reconciledAt = 0;
let lastEditable = false;
let textPaused = false;
let draftLost = false;
const bindings = new Map();
const fieldNodes = new Map();
const openNotes = new Set();
let panelPort;
let closed = false;
let portRetry;
let matchRetry;
let room = { data: [], restricted: false, invitations: [] };
let roomMatch;
let roomPeople = [];
let visibleRoomRecorders = [];
const heartbeat = panelRoomHeartbeat(async message => {
    const response = await chrome.runtime.sendMessage(message);
    if (response?.ok && !response.retryAfterMs && !closed) void restore(true);
    return response;
});
const roomCards = mountRoomCards(el("room-cards"), {
    defaultFolder: () => recording() ? state : (detail ? { ...settings, ...agendaFolder(detail) } : settings ?? {}),
    onError: showError,
    onRefresh: () => restore(true),
    onAccepted: async id => {
        room.invitations = [];
        if (id) await select(id);
        await restore(true);
    },
});

function renderRoom() {
    const enabled = supportsAgendaRooms(settings) && Boolean(agendaRoom(settings, currentTab?.url));
    updateRoomHeartbeat();
    const people = enabled && detail?.own && !afterStop() ? roomPeople : [];
    const restricted = enabled && !detail && !choosing && room.restricted;
    roomCards.render({ agendaId: detail?.id, people, restricted,
        invitations: enabled && !choosing ? room.invitations : [] });
    el("room-cards").hidden ||= choosing;
    el("room-cards").inert = unavailable;
    const chosen = enabled && detail ? room.data.find(row => row.id === detail.id)?.chosenBy?.filter(person => !person.self) ?? [] : [];
    el("room-chosen-by").hidden = !chosen.length || choosing;
    el("room-chosen-by").textContent = chosen.length ? t("agendaRoomChosenBy", chosen.map(person => person.name || t("unknown")).join(", ")) : "";
    el("title").hidden = enabled && !detail && !choosing && Boolean(room.invitations?.length);
    if (restricted) {
        el("title").textContent = t("agendaRoomRestricted");
        el("no-agenda-hint").hidden = true;
    }
}

function panelScope() {
    return {
        settings,
        matchScope: agendaMatchScope(settings),
        tabId: currentTab?.id,
        target: JSON.stringify(meetingTarget(currentTab?.url)),
    };
}

async function currentPanelScope(scope, { allowFormatChange = false } = {}) {
    const latest = await getSettings();
    const sameScope = allowFormatChange ? sameConnection(latest, scope.settings) : agendaMatchScope(latest) === scope.matchScope;
    return !closed && !unavailable && sameScope &&
        currentTab?.id === scope.tabId &&
        JSON.stringify(meetingTarget(currentTab?.url)) === scope.target;
}

function resetRoom() {
    room = { data: [], restricted: false, invitations: [] };
    roomPeople = [];
}

async function refreshRoom(scope, rematch = true) {
    const { tabId, matchScope } = scope;
    const key = JSON.stringify([tabId, scope.target, matchScope]);
    const hasCachedMatch = roomMatch?.room === room && roomMatch.key === key;
    if (matchRetry && !hasCachedMatch) return false;
    if (!canMatchAgendaRoom(scope.settings, currentTab?.url)) {
        resetRoom();
        return currentPanelScope(scope);
    }
    if (!matchRetry && (rematch || !hasCachedMatch)) {
        const result = await chrome.runtime.sendMessage({ type: "room-agendas", tabId, matchScope, tabTarget: scope.target });
        if (result?.staleMatch || !await currentPanelScope(scope)) return false;
        if (result?.retryAfterMs > 0) {
            clearTimeout(matchRetry?.timer);
            matchRetry = { settings: scope.settings, until: Date.now() + result.retryAfterMs };
            matchRetry.timer = setTimeout(() => { if (!closed) void restore(true); }, result.retryAfterMs);
            return false;
        }
        if (!result?.ok) throw new Error(t("agendaFailed"));
        room = result;
        roomMatch = { room, key };
    } else if (!await currentPanelScope(scope)) return false;
    const selected = room.data?.length === 1 ? room.data[0] : null;
    const explicitChoice = context.explicitNone ||
        (["join", "panel"].includes(context.agendaSource) && context.agendaIds?.length === 1);
    const held = explicitChoice || recordingAgendaId() ? null : heldAgendaId();
    if (held) {
        context.agendaIds = [held];
        context.choose = false;
    } else if ((!choosing || automaticChooser) && !explicitChoice && (!currentAgendaId() || context.roomAutomatic) && !recordingAgendaId()) {
        context.agendaIds = selected ? [selected.id] : [];
        context.agendaSource = "automatic";
        context.matchScope = matchScope;
        context.choose = !selected && room.data?.length > 1;
        context.roomAutomatic = true;
        choosing = context.choose;
        automaticChooser = choosing;
    }
    return true;
}

async function refreshRoomPeople(id, scope) {
    if (!supportsAgendaRooms(scope.settings) || !agendaRoom(scope.settings, currentTab?.url) || !id) {
        roomPeople = [];
        return;
    }
    try {
        const response = await agendaRequest(`/${encodeURIComponent(id)}/people`, {}, undefined, scope.settings);
        if (!await currentPanelScope(scope) || currentAgendaId() !== id) return;
        roomPeople = response.data ?? [];
    } catch (error) {
        if (!await currentPanelScope(scope)) return;
        if (![403, 404].includes(error?.status)) throw error;
        roomPeople = [];
    }
}

function connectPanel() {
    if (closed || !chrome.runtime.connect) return;
    panelPort = chrome.runtime.connect({ name: "agenda-panel" });
    panelPort.onDisconnect.addListener(() => {
        if (!closed) portRetry = setTimeout(connectPanel, 1000);
    });
}
connectPanel();

function clearStream() {
    stopStream?.();
    stopStream = undefined;
    streamId = undefined;
    streamConnected = false;
}

function destroyBinding(binding) {
    const pending = binding.hasPendingChanges();
    void binding.destroy()?.then((saved) => {
        if (saved || !pending || closed) return;
        draftLost = true;
        el("status").textContent = t("agendaDraftLost");
        el("agenda-error").hidden = false;
    });
}

function hasPendingDraft() {
    return [...bindings.values()].some((binding) => binding.hasPendingChanges());
}

function clearLive() {
    clearStream();
    for (const binding of bindings.values()) destroyBinding(binding);
    bindings.clear();
    fieldNodes.clear();
    textPaused = false;
}

function syncText(retryRefusal = false) {
    return Promise.all(
        Array.from(bindings.values(), (binding) => binding.resync({ retryRefusal }).catch(showError)),
    );
}

async function flushText() {
    return (
        await Promise.all(
            Array.from(bindings.values(), (binding) => binding.flush()),
        )
    ).every(Boolean);
}

async function saveEdit(id, path, body) {
    if (!recording() || state.tabId !== context.tabId) return saveAgendaEdit(id, path, body);
    const response = await chrome.runtime.sendMessage({
        type: "edit-agenda",
        agendaId: id,
        sessionId: state.sessionId,
        tabId: context.tabId,
        edit: { path, body },
    });
    if (!response?.ok) throw Object.assign(new Error(t("agendaFailed")), {
        kind: response?.kind,
        status: response?.status,
    });
    if (response.linkError) showError();
    return response.saved;
}

function bindField(input, field, value) {
    input.dataset.field = field;
    input.autocomplete = "off";
    input.setAttribute("data-1p-ignore", "true");
    input.setAttribute("data-lpignore", "true");
    const previous = fieldNodes.get(field);
    const protocol =
        settings?.serverDefaults?.agendaText === 1 && detail.textProtocol === 1;
    if (
        previous &&
        !input.disabled &&
        (bindings.has(field) || document.activeElement === previous)
    ) {
        previous.hidden = input.hidden;
        previous.disabled = input.disabled;
        return previous;
    }
    if (previous) {
        if (bindings.has(field)) destroyBinding(bindings.get(field));
        bindings.delete(field);
    }
    fieldNodes.set(field, input);
    input.value = value ?? "";
    if (protocol && !input.disabled) {
        const id = detail.id;
        const binding = bindAgendaTextInput(
            input,
            field,
            {
                get: (key) =>
                    agendaRequest(
                        `/${encodeURIComponent(id)}/text?field=${encodeURIComponent(key)}`,
                    ),
                send: (body) => saveEdit(id, "/text", body),
            },
            {
                onValue: (value) => {
                    input.value = value;
                    updateNote(input);
                },
                onError: () => showError(),
            },
        );
        bindings.set(field, binding);
    }
    return input;
}

function text(tag, value, className) {
    const node = document.createElement(tag);
    node.textContent = value;
    if (className) node.className = className;
    return node;
}

function button(key, action, disabled = false) {
    const node = text("button", t(key));
    node.type = "button";
    node.disabled = disabled;
    node.addEventListener("click", action);
    return node;
}

function showError(error, load = false) {
    if (isConnectionError(error) || unavailable || draftLost) return;
    el("status").textContent =
        error?.status === 409
            ? t("agendaConflict")
            : t(load ? "agendaLoadError" : "agendaFailed");
    el("agenda-error").hidden = false;
    renderRecording();
}

function recording() {
    return state.state === "recording" && !state.stopped;
}
function updateRecordingState(next) {
    const wasAfterStop = afterStop();
    state = next;
    if (editable() !== lastEditable || afterStop() !== wasAfterStop) render();
    renderRecording();
}
function afterStop() {
    // A notice about left-out screenshots outlives its recording and belongs to no tab.
    if (state.state === "completed" && state.tabId === null && state.screenshots?.outcome) return false;
    return Boolean(
        state.stopped || ["finalizing", "completed"].includes(state.state),
    );
}
function onMeeting() {
    const url = currentTab?.url;
    if (context.roomCode && meetCode(url) !== context.roomCode) return false;
    return Boolean(detectMeetingPlatform(url)) || (supportsAgendaRoomIds(settings) && Boolean(agendaRoom(settings, url)));
}
function editable() {
    return Boolean(
        detail?.permissions.edit &&
            !unavailable &&
            !afterStop() &&
            (recording() || onMeeting()),
    );
}

async function mutate(path, body, optimistic) {
    if (saving || unavailable) return;
    const scope = panelScope();
    if (!(await flushText())) {
        showError();
        return;
    }
    const pointId = /^\/points\/([^/]+)$/.exec(path)?.[1];
    if (pointId) {
        const versions = ["text", "note"]
            .map((key) =>
                bindings
                    .get(`point:${decodeURIComponent(pointId)}:${key}`)
                    ?.materializedVersion(),
            )
            .filter((value) => value !== undefined);
        if (versions.length) body.version = Math.max(body.version, ...versions);
    }
    saving = true;
    const agendaId = detail.id;
    const version = generation;
    const previous = structuredClone(detail);
    optimistic();
    render();
    try {
        el("status").textContent = "";
        el("agenda-error").hidden = true;
        await saveEdit(agendaId, path, body);
    } catch (error) {
        if (version !== generation) return;
        detail = previous;
        showError(error);
    } finally {
        saving = false;
        if (version === generation) await loadDetail(agendaId, false, scope);
        else void restore();
    }
}

function statusIcon(status) {
    const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    svg.setAttribute("viewBox", "0 0 24 24");
    svg.setAttribute("class", `status-icon ${status}`);
    svg.setAttribute("fill", "none");
    svg.setAttribute("stroke", "currentColor");
    svg.setAttribute("stroke-width", "2");
    svg.setAttribute("role", "img");
    svg.setAttribute(
        "aria-label",
        t(
            status === "discussed"
                ? "agendaDiscussed"
                : status === "done"
                  ? "agendaDone"
                  : status === "dropped"
                    ? "agendaDropped"
                    : "agendaOpen",
        ),
    );
    const path = document.createElementNS(svg.namespaceURI, "path");
    path.setAttribute(
        "d",
        status === "discussed"
            ? "M20 6 9 17l-5-5"
            : "M21 12a9 9 0 1 1-18 0 9 9 0 0 1 18 0Z",
    );
    svg.append(path);
    if (["done", "dropped"].includes(status)) {
        const mark = document.createElementNS(svg.namespaceURI, "path");
        mark.setAttribute(
            "d",
            status === "done" ? "m8 12 3 3 5-6" : "m8 8 8 8M16 8l-8 8",
        );
        svg.append(mark);
    }
    return svg;
}

function growNote(note) {
    if (note.hidden) return;
    note.style.height = "auto";
    note.style.height = `${note.scrollHeight + note.offsetHeight - note.clientHeight}px`;
}

function updateNote(note) {
    const preview = note.nextElementSibling;
    if (!preview) return;
    const focused = document.activeElement === note;
    note.hidden = !focused && !openNotes.has(note.dataset.field);
    preview.hidden = !note.hidden;
    renderLinkedText(preview, note.value);
    growNote(note);
}

function appendNote(row, meta, field, value, label, canEdit, legacySave) {
    const previous = fieldNodes.get(field);
    if (!canEdit) {
        if (bindings.has(field)) value = previous.value;
        if (value)
            row.append(
                renderLinkedText(text("p", "", "hint note-readonly"), value),
            );
        return;
    }
    if (
        !value &&
        !openNotes.has(field) &&
        !(previous && (previous.value || document.activeElement === previous))
    ) {
        const link = button("agendaNoteLink", () => {
            openNotes.add(field);
            render();
            fieldNodes.get(field)?.focus();
        });
        link.className = "link";
        meta.append(link);
        return;
    }
    const input = document.createElement("textarea");
    input.rows = 1;
    input.wrap = "soft";
    input.className = "agenda-note";
    input.maxLength = 2000;
    input.placeholder = t("agendaNote");
    input.setAttribute("aria-label", t("agendaNoteFor", label));
    input.addEventListener("input", () => {
        const start = input.selectionStart;
        const end = input.selectionEnd;
        const direction = input.selectionDirection;
        const normalized = input.value.replace(/[\r\n]/gu, " ");
        if (input.value !== normalized) {
            input.value = normalized;
            input.setSelectionRange(start, end, direction);
        }
        growNote(input);
    });
    const note = bindField(input, field, value);
    if (note === input) {
        note.addEventListener("keydown", (event) => {
            if (event.key === "Enter" && !event.isComposing) {
                event.preventDefault();
                note.blur();
            }
        });
        note.addEventListener("focus", () => {
            openNotes.add(field);
            updateNote(note);
        });
        note.addEventListener("blur", () =>
            queueMicrotask(() => {
                if (!note.isConnected || document.activeElement === note)
                    return;
                openNotes.delete(field);
                if (!note.value) render();
                else updateNote(note);
            }),
        );
        if (!bindings.has(field) && legacySave)
            note.addEventListener("change", () => {
                if (note.value !== (value ?? ""))
                    legacySave(note.value.replace(/[\r\n]/gu, " "));
            });
    }
    const preview = text("p", "", "hint note-readonly note-editable");
    preview.tabIndex = 0;
    preview.setAttribute("role", "group");
    preview.setAttribute("aria-label", t("agendaNoteFor", label));
    function edit() {
        openNotes.add(field);
        note.hidden = false;
        preview.hidden = true;
        note.focus();
        growNote(note);
    }
    preview.addEventListener("click", (event) => {
        if (!event.target.closest("a")) edit();
    });
    preview.addEventListener("keydown", (event) => {
        if (event.target === preview && ["Enter", " "].includes(event.key)) {
            event.preventDefault();
            edit();
        }
    });
    row.append(note, preview);
    updateNote(note);
}

function renderPoint(point, depth = 0) {
    const row = document.createElement("div");
    row.className = `point${point.discussedAt ? " discussed" : ""}`;
    row.style.marginInlineStart = `${depth * 26}px`;
    const label = text(editable() ? "label" : "div", "", "check-row");
    if (editable()) {
        const check = document.createElement("input");
        check.type = "checkbox";
        check.checked = Boolean(point.discussedAt);
        check.disabled = saving;
        check.setAttribute("aria-label", t("agendaDiscussed"));
        check.addEventListener(
            "change",
            () =>
                void mutate(
                    `/points/${encodeURIComponent(point.id)}`,
                    { version: point.version, discussed: check.checked },
                    () => {
                        point.discussedAt = check.checked
                            ? new Date().toISOString()
                            : null;
                    },
                ),
        );
        label.append(check);
    } else if (afterStop())
        label.append(statusIcon(point.discussedAt ? "discussed" : "open"));
    else label.append(text("span", "", "point-bullet"));
    label.append(renderLinkedText(text("span", ""), point.text));
    row.append(label);
    const meta = text("div", "", "point-meta");
    row.append(meta);
    if (point.discussedAt && (editable() || afterStop()))
        meta.append(
            text(
                "span",
                t(
                    "agendaDiscussedAt",
                    new Date(point.discussedAt).toLocaleTimeString(
                        document.documentElement.lang || undefined,
                        { hour: "2-digit", minute: "2-digit" },
                    ),
                ),
            ),
        );
    appendNote(
        row,
        meta,
        `point:${point.id}:note`,
        point.note,
        point.text,
        editable() && !saving,
        (value) =>
            void mutate(
                `/points/${encodeURIComponent(point.id)}`,
                { version: point.version, note: value || null },
                () => {
                    point.note = value;
                },
            ),
    );
    el("points").append(row);
    for (const child of detail.points.filter(
        (entry) => entry.parentId === point.id,
    ))
        renderPoint(child, depth + 1);
}

function render() {
    if (choosing || !detail) return;
    const canEdit = editable();
    lastEditable = canEdit;
    el("agenda").hidden = false;
    el("choices").hidden = true;
    el("no-agenda-hint").hidden = true;
    el("title").textContent = detail.title;
    el("time").textContent = detail.plannedStart
        ? formatMeetingTime(detail.plannedStart, detail.plannedEnd)
        : "";
    el("away-hint").hidden = !unavailable && (recording() || onMeeting() || afterStop());
    const scroll = {
        top: document.scrollingElement?.scrollTop ?? 0,
        left: document.scrollingElement?.scrollLeft ?? 0,
    };
    const active = document.activeElement;
    const selection = active?.matches("input[type=text],textarea")
        ? [
              active.selectionStart,
              active.selectionEnd,
              active.selectionDirection,
          ]
        : null;
    el("points").replaceChildren();
    const top = detail.points.filter((point) => !point.parentId);
    const done = top.filter((point) => point.discussedAt).length;
    el("point-count").textContent = t("agendaProgress", [
        String(done),
        String(top.length),
    ]);
    const percent = top.length ? Math.round((done / top.length) * 100) : 0;
    el("point-progress").hidden = !canEdit;
    el("point-progress").setAttribute("aria-valuenow", String(percent));
    el("point-progress").setAttribute("aria-label", t("agendaPoints"));
    el("point-progress").firstElementChild.style.width = `${percent}%`;
    for (const point of top) renderPoint(point);
    el("task-section").hidden = afterStop();
    el("tasks").hidden = afterStop();
    el("after-hint").hidden = !afterStop();
    el("tasks").replaceChildren();
    const tasks = (detail.taskGroups ?? []).flatMap((group) => group.tasks);
    el("task-count").textContent = t("agendaTaskProgress", [
        String(tasks.filter((task) => task.status === "done").length),
        String(tasks.length),
    ]);
    for (const group of detail.taskGroups ?? []) {
        el("tasks").append(
            text(
                "p",
                (group.name || t("agendaUnassigned")) +
                    (group.name && !group.invited
                        ? ` · ${t("agendaNotInvited")}`
                        : ""),
                "group",
            ),
        );
        if (!group.tasks.length)
            el("tasks").append(text("p", t("agendaNoTasks"), "hint"));
        for (const task of group.tasks) {
            const row = text("div", "", `task ${task.status}`);
            const label = text(
                canEdit && task.status !== "dropped" ? "label" : "div",
                "",
                "check-row",
            );
            if (canEdit && task.status !== "dropped") {
                const check = document.createElement("input");
                check.type = "checkbox";
                check.checked = task.status === "done";
                check.disabled = saving || !task.canClose;
                check.setAttribute("aria-label", t("agendaDone"));
                check.addEventListener("change", () => {
                    const status = check.checked ? "done" : "open";
                    void mutate(
                        `/tasks/${encodeURIComponent(task.id)}`,
                        { version: task.version, status },
                        () => {
                            task.status = status;
                        },
                    );
                });
                label.append(check);
            } else label.append(statusIcon(task.status));
            label.append(renderLinkedText(text("span", ""), task.text));
            row.append(label);
            const meta = text("div", "", "task-meta");
            meta.append(
                text(
                    "span",
                    t(
                        task.status === "done"
                            ? "agendaDone"
                            : task.status === "dropped"
                              ? "agendaDropped"
                              : "agendaOpen",
                    ),
                ),
            );
            row.append(meta);
            appendNote(
                row,
                meta,
                `task:${task.id}:note`,
                task.agendaNote,
                task.text,
                canEdit &&
                    !saving &&
                    settings?.serverDefaults?.agendaText === 1 &&
                    detail.textProtocol === 1,
            );
            el("tasks").append(row);
        }
    }
    for (const [field, node] of fieldNodes)
        if (!el("agenda").contains(node) && !bindings.get(field)?.hasPendingChanges()) {
            if (bindings.has(field)) destroyBinding(bindings.get(field));
            bindings.delete(field);
            fieldNodes.delete(field);
        }
    if (active && el("agenda").contains(active)) {
        active.focus({ preventScroll: true });
        if (selection) active.setSelectionRange(...selection);
    }
    for (const note of fieldNodes.values()) growNote(note);
    if (document.scrollingElement) {
        document.scrollingElement.scrollTop = scroll.top;
        document.scrollingElement.scrollLeft = scroll.left;
    }
    controls?.folder(agendaFolder(detail));
    void controls?.refreshMeeting();
    renderRecording();
    renderRoom();
}

function renderNone() {
    el("agenda").hidden = el("choices").hidden = true;
    el("no-agenda-hint").hidden = false;
    el("title").textContent = t("agendaNone");
    el("time").textContent = "";
    renderRecording();
    renderRoom();
}

function recordingAgendaId() {
    return state.sessionId && state.tabId === context.tabId && state.state !== "idle"
        ? state.agendaId : null;
}

function currentAgendaId() {
    if (context.explicitNone) return null;
    if (["join", "panel"].includes(context.agendaSource) && context.agendaIds?.length === 1)
        return context.agendaIds[0];
    if (recordingAgendaId()) return recordingAgendaId();
    if (context.agendaIds?.length === 1) return context.agendaIds[0];
    return !choosing && context.choose && !context.roomAutomatic ? detail?.id : null;
}

function heldAgendaId() {
    if (choosing || !holdsTabAgenda(state, currentTab?.id, currentTab?.url)) return null;
    return detail?.id ?? currentAgendaId();
}

function presenceAgendaId() {
    return !choosing && ["join", "panel"].includes(context.agendaSource) ? currentAgendaId() : null;
}

function updateRoomHeartbeat() {
    heartbeat.update(unavailable ? {} : settings ?? {}, currentTab, presenceAgendaId(), context.agendaSource);
}

function clearJoinSelection() {
    context = { ...context, roomCode: undefined, agendaIds: [], agendaSource: undefined, choose: false };
    choosing = automaticChooser = false;
}

function hasAgendaChoice() {
    return Boolean(detail || currentAgendaId());
}

function renderRecording() {
    const colleagues = (detail?.recordingBy ?? []).filter(
        (person) => !person.self && !visibleRoomRecorders.includes(person.name?.trim()),
    );
    el("colleague-recording").hidden =
        !colleagues.length || recording() || afterStop();
    el("recording-by").textContent = t(
        "meetingRecordingBy",
        colleagues.map((person) => person.name || t("unknown")).join(", "),
    );
    el("change-agenda").textContent = t(
        hasAgendaChoice() ? "agendaChange" : "agendaChoose",
    );
    el("change-agenda").disabled = unavailable;
    el("choices").inert = unavailable;
    el("change-agenda").hidden =
        choosing ||
        !(settings && supportsAgendas(settings)) ||
        (afterStop() && !canChooseRecordingAgenda(state));
    el("cancel-choice").hidden = !choosing;
}

async function flushRetainedText() {
    const retained = textPaused || hasPendingDraft();
    if (!retained) return true;
    const retryRefusal = textPaused;
    if (retryRefusal) {
        for (const binding of bindings.values()) binding.setPaused(false);
    }
    await syncText(retryRefusal);
    if (unavailable) return false;
    if (hasPendingDraft()) {
        const wasChoosing = choosing;
        choosing = false;
        render();
        choosing = wasChoosing;
        showError();
        return false;
    }
    textPaused = false;
    if (el("status").textContent === t("agendaFailed")) el("agenda-error").hidden = true;
    return true;
}

async function loadDetail(id, poll, scope) {
    if (unavailable) return;
    const version = ++generation;
    const switching = detail?.id && detail.id !== id;
    if (switching && (!(await flushRetainedText()) || version !== generation)) return;
    try {
        if (!await currentPanelScope(scope) || version !== generation) return;
        const since =
            poll && detail?.id === id
                ? (detail.cursor ?? detail.version)
                : undefined;
        const next = await agendaRequest(
            `/${encodeURIComponent(id)}${since !== undefined ? `?since=${encodeURIComponent(since)}` : ""}`,
            {}, undefined, scope.settings,
        );
        const resumingText = textPaused;
        if (resumingText && !(await flushRetainedText())) return;
        if (!await currentPanelScope(scope) || version !== generation) return;
        reconciledAt = Date.now();
        if (switching) {
            clearLive();
            openNotes.clear();
        }
        if (!next.unchanged) detail = next;
        if (el("status").textContent === t("agendaLoadError"))
            el("agenda-error").hidden = true;
        render();
        if (!resumingText) await syncText();
        if (settings?.serverDefaults?.agendaLive === true && streamId !== id &&
            await currentPanelScope(scope) && version === generation) {
            stopStream?.();
            streamId = id;
            stopStream = subscribeAgenda(id, {
                invalidate: () => restore(true, { rematch: false }),
                onConnection: (connected) => {
                    streamConnected = connected;
                },
            });
        }
    } catch (error) {
        if (!await currentPanelScope(scope) || version !== generation) return;
        if ([401, 403, 404].includes(error?.status)) {
            clearLive();
            detail = null;
            el("agenda").hidden = true;
            el("title").textContent = t("agendaNone");
            el("time").textContent = "";
        }
        showError(error, true);
    }
}

async function select(agendaId) {
    if (unavailable) return;
    const scope = panelScope();
    if (!(await flushText())) {
        showError();
        return;
    }
    const response = await chrome.runtime.sendMessage({
        type: "select-agenda",
        agendaId,
        sessionId: canChooseRecordingAgenda(state)
            ? state.sessionId
            : undefined,
        tabId: context.tabId,
    });
    if (!await currentPanelScope(scope, { allowFormatChange: true })) return;
    if (!response?.ok) {
        showError();
        return;
    }
    choosing = false;
    automaticChooser = false;
    await chrome.storage.session.set({
        [panelKey]: {
            ...context,
            agendaIds: agendaId ? [agendaId] : [],
            choose: false,
            explicitNone: !agendaId,
            error: false,
            roomAutomatic: false,
            matchScope: undefined,
            selectionPairing: { serverUrl: scope.settings.serverUrl, connectionId: scope.settings.connectionId },
            agendaSource: "panel",
        },
    });
}

function choiceRow(id, title, hint, selected) {
    const choice = button("agendaShow", () => void select(id).catch(showError));
    choice.className = "agenda-option";
    if (id === null) choice.id = "none";
    choice.setAttribute("role", "radio");
    choice.setAttribute("aria-checked", String(selected));
    choice.classList.toggle("selected", selected);
    const radio = text("span", "", "choice-radio");
    radio.setAttribute("aria-hidden", "true");
    const label = text("span", "", "choice-text");
    label.append(text("strong", title));
    if (hint) label.append(text("span", hint, "hint"));
    choice.replaceChildren(radio, label);
    if (selected)
        choice.append(text("span", t("agendaSelected"), "selected-label"));
    return choice;
}

async function choices(scope = panelScope()) {
    const version = ++generation;
    choosing = true;
    el("agenda").hidden = el("no-agenda-hint").hidden = true;
    el("choices").hidden = false;
    el("title").textContent = t(
        hasAgendaChoice() ? "agendaChange" : "agendaChoose",
    );
    el("time").textContent = "";
    el("choice-list").replaceChildren();
    renderRecording();
    renderRoom();
    const now = Date.now();
    let incomplete = false;
    const rows = await agendaChoices(
        now,
        context.choose || context.agendaIds?.length > 1
            ? (context.agendaIds ?? [])
            : [],
        {
            roomMatches: automaticChooser ? room.data : undefined,
            settings: scope.settings,
            onError: () => {
                incomplete = true;
                if (version === generation) showError(undefined, true);
            },
        },
    );
    if (!await currentPanelScope(scope) || version !== generation) return;
    if (detail && !rows.some((row) => row.id === detail.id))
        rows.unshift({
            id: detail.id,
            title: detail.title,
            start: detail.plannedStart,
            end: detail.plannedEnd,
        });
    for (const agenda of rows)
        el("choice-list").append(
            choiceRow(
                agenda.id,
                agenda.title,
                agenda.start
                    ? formatMeetingTime(agenda.start, agenda.end, now)
                    : "",
                agenda.id === currentAgendaId(),
            ),
        );
    if (!rows.length && !incomplete)
        el("choice-list").append(
            text("p", t("agendaEmpty"), "choice-empty hint"),
        );
    el("choice-list").append(
        choiceRow(
            null,
            t("agendaNone"),
            t("agendaNoneChoiceHint"),
            !currentAgendaId(),
        ),
    );
}

async function restore(poll = false, { rematch = true } = {}) {
    if (unavailable) return;
    if (loading || saving) {
        reloadPending = true;
        rematchPending ||= rematch;
        return;
    }
    loading = true;
    try {
        const latest = await getSettings();
        if (agendaMatchScope(latest) !== agendaMatchScope(settings)) resetRoom();
        settings = latest;
        if (matchRetry && (!sameConnection(matchRetry.settings, settings) || Date.now() >= matchRetry.until)) {
            clearTimeout(matchRetry.timer);
            matchRetry = undefined;
        }
        if (!supportsAgendas(settings)) {
            generation += 1;
            clearLive();
            detail = null;
            el("agenda").hidden = el("choices").hidden = true;
            el("status").textContent = t("agendaUnsupported");
            el("agenda-error").hidden = false;
            renderRoom();
            return;
        }
        const stored = await chrome.storage.session.get([
            panelKey,
            "recordingState",
        ]);
        context = stored[panelKey] ?? {};
        state = stored.recordingState ?? {};
        const scope = panelScope();
        if (!await currentPanelScope(scope)) return;
        if (context.agendaSource === "join" && currentTab) {
            const code = meetCode(currentTab.url);
            if (!code || (context.roomCode && context.roomCode !== code)) clearJoinSelection();
        }
        const [serverUrl, connectionId] = context.matchScope ? JSON.parse(context.matchScope) : [];
        const selectedPairing = context.selectionPairing ?? (context.matchScope
            ? { serverUrl, connectionId: connectionId ?? null }
            : null);
        const staleSelection = context.agendaSource === "panel" && selectedPairing &&
            (selectedPairing.serverUrl !== settings.serverUrl ||
                (selectedPairing.connectionId ?? null) !== (settings.connectionId ?? null));
        const staleMatch = context.agendaSource !== "panel" && context.matchScope && context.matchScope !== scope.matchScope;
        if (staleSelection || staleMatch) {
            context = { ...context, agendaIds: [], agendaSource: undefined, choose: false, explicitNone: false };
            choosing = automaticChooser = false;
        }
        if (context.error) {
            showError(undefined, true);
            return;
        }
        if (!restoredContext) {
            choosing = context.choose === true || context.agendaIds?.length > 1;
            automaticChooser = choosing && context.roomAutomatic === true;
            restoredContext = true;
        }
        if (!await refreshRoom(scope, rematch)) return;
        const agendaId = currentAgendaId();
        if (choosing) {
            if (!(await flushRetainedText()) || !await currentPanelScope(scope)) return;
            if (agendaId && detail?.id !== agendaId) await loadDetail(agendaId, false, scope);
            if (await currentPanelScope(scope)) await choices(scope);
        } else if (agendaId) {
            await Promise.all([loadDetail(agendaId, poll, scope), refreshRoomPeople(agendaId, scope)]);
            if (await currentPanelScope(scope)) renderRoom();
        }
        else {
            if (!(await flushRetainedText()) || !await currentPanelScope(scope)) return;
            clearLive();
            detail = null;
            controls?.folder(settings);
            renderNone();
        }
    } catch (error) {
        showError(error, true);
    } finally {
        loading = false;
        if (reloadPending && !saving) {
            const pendingRematch = rematchPending;
            reloadPending = rematchPending = false;
            void restore(true, { rematch: pendingRematch });
        }
    }
}

el("change-agenda").addEventListener("click", async () => {
    if (!(await flushText())) {
        showError();
        return;
    }
    automaticChooser = false;
    void choices().catch((error) => showError(error, true));
});
el("cancel-choice").addEventListener("click", () => {
    generation += 1;
    choosing = false;
    automaticChooser = false;
    context.choose = false;
    el("choices").hidden = true;
    el("agenda-error").hidden = true;
    if (detail) render();
    else if (context.agendaIds?.length === 1) void restore();
    else renderNone();
});
el("choice-list").addEventListener("keydown", (event) => {
    const keys = [
        "ArrowDown", "ArrowRight", "ArrowUp", "ArrowLeft", "Home", "End",
    ];
    if (!keys.includes(event.key)) return;
    const rows = [...el("choice-list").querySelectorAll('[role="radio"]')];
    const index = rows.indexOf(document.activeElement);
    if (index < 0) return;
    event.preventDefault();
    const direction = ["ArrowDown", "ArrowRight"].includes(event.key) ? 1 : -1;
    const next = event.key === "Home"
        ? 0
        : event.key === "End"
          ? rows.length - 1
          : (index + direction + rows.length) % rows.length;
    rows[next].focus();
});
el("retry").addEventListener("click", async () => {
    try {
        draftLost = false;
        el("agenda-error").hidden = true;
        if (context.error) {
            const matchScope = agendaMatchScope(settings);
            const result = await chrome.runtime.sendMessage({
                type: "match-agendas",
                tabId: context.tabId,
            });
            if (agendaMatchScope(await getSettings()) !== matchScope) return;
            if (!result?.ok) {
                showError(undefined, true);
                return;
            }
            const selected =
                result.selectedAgenda ??
                (result.agendas?.length === 1 ? result.agendas[0] : null);
            await chrome.storage.session.set({
                [panelKey]: {
                    ...context,
                    matchScope,
                    error: false,
                    agendaIds: selected ? [selected.id] : [],
                    agendaSource: "automatic",
                    choose: !selected,
                },
            });
        } else {
            if (hasPendingDraft() && !unavailable) {
                await syncText(true);
            }
            await restore();
        }
    } catch (error) {
        showError(error, true);
    }
});
chrome.storage.onChanged.addListener((changes, area) => {
    if (area === "local" && changes.serverDefaults) {
        const { oldValue, newValue } = changes.serverDefaults;
        if (oldValue?.agendaText !== newValue?.agendaText) clearLive();
        else if (oldValue?.agendaLive !== newValue?.agendaLive) clearStream();
    }
    if (area === "session" && changes.recordingState)
        updateRecordingState(changes.recordingState.newValue ?? {});
    if (
        area === "local" &&
        (changes.serverUrl ||
            changes.encryptedApiKey ||
            changes.dataUseAcknowledgedAt ||
            (changes.serverDefaults &&
                changes.serverDefaults.newValue?.agendas !== true))
    ) {
        generation += 1;
        for (const binding of bindings.values()) binding.setPaused(true);
        clearLive();
        detail = null;
        el("agenda").hidden = el("choices").hidden = true;
    }
    if (
        (area === "session" && changes[panelKey]) ||
        (area === "local" &&
            (changes.serverDefaults ||
                changes.serverUrl ||
                changes.encryptedApiKey ||
                changes.dataUseAcknowledgedAt))
    ) {
        if (area === "session") {
            choosing = changes[panelKey].newValue?.choose === true;
            automaticChooser = choosing && changes[panelKey].newValue?.roomAutomatic === true;
        }
        void restore().then(() => controls?.refreshTab());
    }
});
setInterval(() => {
    void controls?.refreshRoomRecorders();
    if (
        unavailable ||
        saving ||
        loading ||
        (choosing && !automaticChooser) ||
        (detail?.recordingItemId &&
            settings?.serverDefaults?.agendaLive !== true) ||
        (streamConnected && Date.now() - reconciledAt < 60000 && !supportsAgendaRooms(settings)) ||
        (settings?.serverDefaults?.agendaText !== 1 &&
            document.activeElement?.matches('input[type="text"],textarea'))
    )
        return;
    void restore(true);
}, 15000);
controls = await mountRecordingControls(el("recorder-controls"), {
    variant: "panel",
    idleNotice: el("colleague-recording"),
    tabId: () =>
        context.tabId ?? (panelTab === null ? undefined : Number(panelTab)),
    agendaChoice: () =>
        context.explicitNone
            ? { agendaId: null }
            : detail?.permissions.edit && currentAgendaId() === detail.id
              ? { agendaId: detail.id }
              : {},
    onTab: (tab) => {
        const roomId = agendaRoom(settings, tab?.url);
        const changedRoom = currentTab && (currentTab.id !== tab?.id ||
            JSON.stringify(meetingTarget(currentTab.url)) !== JSON.stringify(meetingTarget(tab?.url)));
        currentTab = tab;
        if (settings) {
            if (changedRoom) {
                generation += 1;
                if (!hasPendingDraft()) clearLive();
                resetRoom();
                const joined = context.agendaSource === "join";
                if (joined) clearJoinSelection();
                if (joined || context.roomAutomatic) {
                    context.agendaIds = [];
                    if (!hasPendingDraft()) {
                        detail = null;
                        renderNone();
                    }
                }
            }
            updateRoomHeartbeat();
            if (!roomId) resetRoom();
        }
        render();
        if (changedRoom) void restore(true);
    },
    onState: updateRecordingState,
    onRoomRecorders: (names) => {
        visibleRoomRecorders = names;
        renderRecording();
    },
    onConnection: (disconnected) => {
        if (unavailable === disconnected) return;
        unavailable = disconnected;
        if (unavailable) {
            generation++;
            clearStream();
            textPaused = true;
            for (const binding of bindings.values()) binding.setPaused(true);
            if (!draftLost) el("agenda-error").hidden = true;
            el("away-hint").textContent = t(
                hasPendingDraft() ? "agendaDraftWaiting" : "agendaConnectionReadOnly",
            );
            if (detail) {
                choosing = false;
                render();
            }
            el("away-hint").hidden = !detail;
            renderRecording();
            renderRoom();
        } else {
            el("away-hint").textContent = t("agendaReadOnlyHint");
            void (async () => {
                if (context.error) el("retry").click();
                else await restore();
            })();
        }
    },
    beforeAction: async () => {
        if (!(await flushText())) showError();
    },
});
await restore();
if (detail) controls.folder(agendaFolder(detail));
renderRecording();
function resizeNotes() {
    for (const note of fieldNodes.values()) growNote(note);
}
window.addEventListener("resize", resizeNotes);
function warnPendingDraft(event) {
    if (!hasPendingDraft()) return;
    event.preventDefault();
    event.returnValue = true;
}
window.addEventListener("beforeunload", warnPendingDraft);
window.addEventListener("pagehide", () => {
    closed = true;
    clearTimeout(portRetry);
    clearTimeout(matchRetry?.timer);
    window.removeEventListener("resize", resizeNotes);
    window.removeEventListener("beforeunload", warnPendingDraft);
    clearLive();
    controls?.destroy();
    panelPort?.disconnect();
    heartbeat.stop();
    roomCards.destroy();
});
