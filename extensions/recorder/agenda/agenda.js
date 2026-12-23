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
const edits = [];
let edition = 0;
let confirmed;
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
const rows = new Map();
const shownText = new WeakMap();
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
    if (edits.length) reportWaitingEdits();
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
        if (!saved && pending) showDraftLost();
    });
}

function showDraftLost() {
    if (closed) return;
    draftLost = true;
    el("status").textContent = t("agendaDraftLost");
    el("agenda-error").hidden = false;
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

function editMessage(id, path, body, sessionId, { connection, expectedAgendaId } = {}) {
    return {
        type: "edit-agenda",
        agendaId: id,
        sessionId,
        tabId: context.tabId,
        edit: { path, body },
        ...(connection && {
            connection: { serverUrl: connection.serverUrl, connectionId: connection.connectionId },
            expectedAgendaId,
        }),
    };
}

// `made` is the server and the recording at the moment of an edit that may have waited.
async function saveEdit(id, path, body, made) {
    const newRecording = made && made.sessionId !== state.sessionId;
    if (!recording() || state.tabId !== context.tabId || newRecording)
        return saveAgendaEdit(id, path, body, made?.connection);
    const response = await chrome.runtime.sendMessage(editMessage(id, path, body, state.sessionId, made));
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

function agendaItem(agenda, { kind, id }) {
    const items = kind === "points"
        ? agenda.points
        : (agenda.taskGroups ?? []).flatMap((group) => group.tasks);
    return items.find((item) => item.id === id);
}

function itemVersion(edit) {
    const { version } = agendaItem(confirmed, edit);
    if (edit.kind !== "points") return version;
    const noted = ["text", "note"]
        .map((key) => bindings.get(`point:${edit.id}:${key}`)?.materializedVersion())
        .filter((value) => value !== undefined);
    return Math.max(version, ...noted);
}

function editBody(edit) {
    return { version: itemVersion(edit), ...edit.body };
}

function sameItem(one, other) {
    return one.kind === other.kind && one.id === other.id;
}

function editItem(kind, id, body, change) {
    const made = { connection: settings, sessionId: state.sessionId, expectedAgendaId: state.agendaId ?? null };
    const edit = { kind, id, path: `/${kind}/${encodeURIComponent(id)}`, body, change, made };
    const item = detail && agendaItem(detail, edit);
    if (unavailable || !item) return;
    if (!saving) confirmed = structuredClone(detail);
    edits.push(edit);
    edition += 1;
    Object.assign(item, change);
    render();
    reportWaitingEdits();
    if (!saving) void saveEdits();
}

// Later edits of the same item go too: they built on the refused one.
function dropEdit(edit, agendaId) {
    edits.splice(0, edits.length, ...edits.filter((other) => !sameItem(other, edit)));
    if (detail?.id !== agendaId) return;
    detail = structuredClone(confirmed);
    for (const other of edits) Object.assign(agendaItem(detail, other), other.change);
    render();
}

async function sendEdit(edit, agendaId) {
    try {
        if (unavailable || !(await flushText())) throw new Error(t("agendaFailed"));
        const saved = await saveEdit(agendaId, edit.path, editBody(edit), edit.made);
        edits.shift();
        const item = Object.assign(agendaItem(confirmed, edit), edit.change);
        if (Number.isSafeInteger(saved?.version)) item.version = saved.version;
    } catch (error) {
        dropEdit(edit, agendaId);
        if (unavailable || isConnectionError(error) || detail?.id !== agendaId) showDraftLost();
        else showError(error);
    }
}

// One by one: a second edit of an item needs the version the first one left.
async function saveEdits() {
    saving = true;
    const scope = panelScope();
    const version = generation;
    const agendaId = detail.id;
    draftLost = false;
    el("status").textContent = "";
    el("agenda-error").hidden = true;
    try {
        while (edits.length) {
            await sendEdit(edits[0], agendaId);
            reportWaitingEdits();
        }
    } finally {
        edits.length = 0;
        saving = false;
    }
    const moved = rematchPending || choosing || version !== generation || currentAgendaId() !== agendaId;
    reloadPending = rematchPending = false;
    if (moved) await restore();
    else await loadDetail(agendaId, false, scope);
}

// Chrome closes a side panel without telling its page. The worker knows what waits and sends it when the
// port breaks; an edit the server already has is refused there for its old version.
function reportWaitingEdits() {
    const first = edits.filter((edit, index) => edits.findIndex((other) => sameItem(other, edit)) === index);
    const waitingEdits = first.map((edit) =>
        editMessage(confirmed.id, edit.path, editBody(edit), edit.made.sessionId, edit.made));
    try {
        panelPort?.postMessage({ waitingEdits });
    } catch {
        // The port is being replaced; connectPanel() reports again.
    }
}

function noteIcon() {
    const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    for (const [name, value] of Object.entries({
        viewBox: "0 0 24 24", fill: "none", stroke: "currentColor", "stroke-width": "2",
        "stroke-linecap": "round", "stroke-linejoin": "round", "aria-hidden": "true",
    })) svg.setAttribute(name, value);
    for (const d of [
        "M12 3H5a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7",
        "M18.4 2.6a1 1 0 0 1 3 3l-9 9a2 2 0 0 1-.85.5l-2.87.84a.5.5 0 0 1-.62-.62l.84-2.87a2 2 0 0 1 .5-.85z",
    ]) {
        const path = document.createElementNS(svg.namespaceURI, "path");
        path.setAttribute("d", d);
        svg.append(path);
    }
    return svg;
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
    linkedText(preview, note.value);
    growNote(note);
}

// Unchanged text is left alone: a link being clicked must stay in place.
function linkedText(node, value) {
    if (shownText.get(node) !== value) {
        renderLinkedText(node, value);
        shownText.set(node, value);
    }
    return node;
}

// Touches only nodes that moved: a moved node loses its focus and a click in progress.
function place(container, nodes) {
    for (const child of [...container.children])
        if (!nodes.includes(child)) child.remove();
    nodes.forEach((node, index) => {
        if (container.children[index] !== node)
            container.insertBefore(node, container.children[index] ?? null);
    });
}

// A row stays in the page between renders, otherwise the list blinks and loses its focus.
function agendaRow(key, kind, toggle) {
    const known = rows.get(key);
    if (known?.kind === kind) return known;
    const row = {
        kind,
        root: document.createElement("div"),
        line: text("div", "", "row-line"),
        content: text("span", ""),
        meta: text("div", "", "row-meta"),
    };
    const label = text(kind === "check" ? "label" : "div", "", "check-row");
    if (kind === "check") {
        row.check = document.createElement("input");
        row.check.type = "checkbox";
        row.check.addEventListener("change", () => toggle(row.check.checked));
        label.append(row.check);
    } else label.append(kind === "bullet" ? text("span", "", "point-bullet") : statusIcon(kind));
    label.append(row.content);
    row.line.append(label, row.meta);
    rows.set(key, row);
    return row;
}

function finishRow(row, { link, nodes }) {
    place(row.meta, [row.hint, link].filter(Boolean));
    place(row.root, [row.line, ...nodes]);
    if (nodes.includes(row.note)) updateNote(row.note);
}

function renderNote(row, field, value, label, canEdit, legacySave) {
    const previous = fieldNodes.get(field);
    if (!canEdit) {
        if (bindings.has(field)) value = previous.value;
        if (!value) return { nodes: [] };
        row.outline ??= text("p", "", "hint note-readonly");
        return { nodes: [linkedText(row.outline, value)] };
    }
    if (
        !value &&
        !openNotes.has(field) &&
        !(previous && (previous.value || document.activeElement === previous))
    ) {
        if (!row.link) {
            row.link = button("agendaNoteLink", () => {
                openNotes.add(field);
                render();
                fieldNodes.get(field)?.focus();
            });
            row.link.className = "note-icon";
            row.link.title = t("agendaNoteLink");
            row.link.replaceChildren(noteIcon());
        }
        row.link.setAttribute("aria-label", t("agendaNoteFor", label));
        return { link: row.link, nodes: [] };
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
                // Removing a focused note fires this in the middle of render().
                if (note.value !== (value ?? ""))
                    queueMicrotask(() => legacySave(note.value.replace(/[\r\n]/gu, " ")));
            });
    }
    row.note = note;
    if (!row.preview) {
        const preview = text("p", "", "hint note-readonly note-editable");
        const edit = () => {
            openNotes.add(field);
            row.note.hidden = false;
            preview.hidden = true;
            row.note.focus();
            growNote(row.note);
        };
        preview.tabIndex = 0;
        preview.setAttribute("role", "group");
        preview.addEventListener("click", (event) => {
            if (!event.target.closest("a")) edit();
        });
        preview.addEventListener("keydown", (event) => {
            if (event.target === preview && ["Enter", " "].includes(event.key)) {
                event.preventDefault();
                edit();
            }
        });
        row.preview = preview;
    }
    row.preview.setAttribute("aria-label", t("agendaNoteFor", label));
    return { nodes: [note, row.preview] };
}

function clockTime(value) {
    if (!value) return "";
    return new Date(value).toLocaleTimeString(document.documentElement.lang || undefined, {
        hour: "2-digit", minute: "2-digit", hourCycle: "h23",
    });
}

function pointKind(point) {
    if (editable()) return "check";
    if (!afterStop()) return "bullet";
    return point.discussedAt ? "discussed" : "open";
}

function renderPoint(point, depth = 0) {
    const row = agendaRow(`point:${point.id}`, pointKind(point), (checked) =>
        editItem("points", point.id, { discussed: checked }, {
            discussedAt: checked ? new Date().toISOString() : null,
        }));
    row.root.className = `point${point.discussedAt ? " discussed" : ""}`;
    row.root.style.marginInlineStart = `${depth * 26}px`;
    if (row.check) {
        row.check.checked = Boolean(point.discussedAt);
        row.check.setAttribute("aria-label", t("agendaDiscussed"));
    }
    linkedText(row.content, point.text);
    if (["check", "discussed"].includes(row.kind)) {
        const time = clockTime(point.discussedAt);
        row.hint ??= text("span", "");
        // The place of the time is kept, so that a tick cannot rewrap the text and move the rows below.
        row.hint.className = `row-time${time ? "" : " unset"}`;
        row.hint.textContent = time || "00:00";
        row.hint.title = time && t("agendaDiscussedAt", time);
    }
    finishRow(row, renderNote(
        row,
        `point:${point.id}:note`,
        point.note,
        point.text,
        editable(),
        (value) => editItem("points", point.id, { note: value || null }, { note: value }),
    ));
    return [
        row.root,
        ...detail.points
            .filter((entry) => entry.parentId === point.id)
            .flatMap((child) => renderPoint(child, depth + 1)),
    ];
}

function renderTask(task) {
    const checkable = editable() && task.status !== "dropped";
    const row = agendaRow(`task:${task.id}`, checkable ? "check" : task.status, (checked) => {
        const status = checked ? "done" : "open";
        editItem("tasks", task.id, { status }, { status });
    });
    row.root.className = `task ${task.status}`;
    if (row.check) {
        row.check.checked = task.status === "done";
        row.check.disabled = !task.canClose;
        row.check.setAttribute("aria-label", t("agendaDone"));
    }
    linkedText(row.content, task.text);
    if (row.kind === "dropped") row.hint ??= text("span", t("agendaDropped"));
    finishRow(row, renderNote(
        row,
        `task:${task.id}:note`,
        task.agendaNote,
        task.text,
        editable() && settings?.serverDefaults?.agendaText === 1 && detail.textProtocol === 1,
    ));
    return row.root;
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
    place(el("points"), top.flatMap((point) => renderPoint(point)));
    el("task-section").hidden = afterStop();
    el("tasks").hidden = afterStop();
    el("after-hint").hidden = !afterStop();
    const tasks = (detail.taskGroups ?? []).flatMap((group) => group.tasks);
    el("task-count").textContent = t("agendaTaskProgress", [
        String(tasks.filter((task) => task.status === "done").length),
        String(tasks.length),
    ]);
    place(el("tasks"), (detail.taskGroups ?? []).flatMap((group) => [
        text(
            "p",
            (group.name || t("agendaUnassigned")) +
                (group.name && !group.invited
                    ? ` · ${t("agendaNotInvited")}`
                    : ""),
            "group",
        ),
        ...(group.tasks.length
            ? group.tasks.map(renderTask)
            : [text("p", t("agendaNoTasks"), "hint")]),
    ]));
    for (const [key, row] of rows)
        if (!el("agenda").contains(row.root)) rows.delete(key);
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
    const started = edition;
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
        // It would undo an edit on the screen or show another agenda; saveEdits() loads again when it ends.
        if (saving || started !== edition) return;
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
