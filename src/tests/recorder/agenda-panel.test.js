// @vitest-environment jsdom

import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { bindAgendaTextInput } from "@/lib/meetings/text-sync";
import { panelRoomHeartbeat } from "../../../extensions/recorder/lib/agenda-rooms.js";
import {
    agendaMatchScope,
    agendaPanelKey,
    agendaRoom,
    canChooseRecordingAgenda,
    canMatchAgendaRoom,
    holdsTabAgenda,
    supportsAgendaRoomIds,
    supportsAgendaRooms,
} from "../../../extensions/recorder/lib/agendas.js";
import { localizeDocument, t } from "../../../extensions/recorder/lib/i18n.js";
import { renderLinkedText } from "../../../extensions/recorder/lib/linkify.js";
import { meetCode } from "../../../extensions/recorder/lib/meet-code.js";
import { meetingTarget } from "../../../extensions/recorder/lib/meeting-target.js";
import { formatMeetingTime } from "../../../extensions/recorder/lib/meeting-time.js";
import { detectMeetingPlatform } from "../../../extensions/recorder/lib/platforms.js";

import {
    connectionError,
    isConnectionError,
    sameConnection,
} from "../../../extensions/recorder/lib/server-connection.js";

const html = readFileSync("extensions/recorder/agenda/agenda.html", "utf8");
const source = readFileSync(
    "extensions/recorder/agenda/agenda.js",
    "utf8",
).replace(/^import[\s\S]*?;\n/gm, "");
const messages = JSON.parse(
    readFileSync("extensions/recorder/_locales/en/messages.json", "utf8"),
);
let data;
let tab;
let controlOptions;
let refreshRoomRecorders;
let session;
let settings;
let request;
let onChanges;
let matches;
let subscription;
let cards;
let disconnect;
let subscribe;
const el = (id) =>
    document.getElementById(id === "retry" ? "agenda-retry" : id);
const settle = () => vi.advanceTimersByTimeAsync(0);

async function saveAgendaEdit(id, path, body, paired) {
    if (paired && !sameConnection(settings, paired))
        throw new Error("agendaUnsupported");
    return request(`/${id}${path}`, {
        method: path === "/text" ? "POST" : "PATCH",
        body: JSON.stringify(body),
    });
}

beforeEach(async () => {
    vi.useFakeTimers();
    refreshRoomRecorders = vi.fn();
    onChanges = [];
    subscription = undefined;
    disconnect = vi.fn();
    subscribe = vi.fn((_id, handlers) => {
        subscription = handlers;
        return disconnect;
    });
    document.documentElement.innerHTML = html;
    settings = { serverUrl: "https://recorder.example.com", supported: true };
    session = {
        [agendaPanelKey(7)]: { agendaIds: ["agenda-one"], tabId: 7 },
        recordingState: { state: "idle" },
    };
    tab = { id: 7, url: "https://meet.google.com/meet/abc-defg-hij" };
    data = {
        id: "agenda-one",
        meetingItemId: "meeting-one",
        title: "Acme review",
        permissions: { edit: true },
        plannedStart: "2026-10-27T09:00:00Z",
        plannedEnd: "2026-10-27T10:00:00Z",
        points: [
            {
                id: "p1",
                text: "Schedule",
                parentId: null,
                version: 2,
                discussedAt: null,
                note: null,
            },
            { id: "p2", text: "Release date", parentId: "p1", version: 0 },
        ],
        taskGroups: [
            {
                name: "Jitka Dvořáková",
                invited: true,
                tasks: [
                    {
                        id: "task-one",
                        text: "Prepare demo",
                        version: 3,
                        status: "open",
                        canEdit: false,
                        canClose: true,
                        note: "Assignee note",
                    },
                    {
                        id: "task-two",
                        text: "Review timeline",
                        version: 0,
                        status: "open",
                        canEdit: true,
                        canClose: false,
                    },
                ],
            },
            { name: "Other", invited: false, tasks: [] },
        ],
    };
    matches = vi.fn(async () => [
        { id: "agenda-one", title: "Acme review" },
        { id: "agenda-two", title: "Other review" },
    ]);
    request = vi.fn(async (_path, init) => {
        if (init) {
            const body = JSON.parse(init.body);
            if (init.method === "POST")
                data.points.push({
                    id: "p3",
                    text: body.text,
                    parentId: null,
                    version: 0,
                });
            if (init.method === "PATCH" && _path.includes("/points/")) {
                const point = data.points.find((row) =>
                    _path.endsWith(`/${row.id}`),
                );
                if ("discussed" in body)
                    point.discussedAt = body.discussed
                        ? new Date().toISOString()
                        : null;
                if ("note" in body) point.note = body.note;
                point.version += 1;
            }
            if (init.method === "PATCH" && _path.includes("/tasks/")) {
                const task = data.taskGroups
                    .flatMap((group) => group.tasks)
                    .find((row) => _path.endsWith(`/${row.id}`));
                task.status = body.status;
            }
        }
        return structuredClone(data);
    });
    vi.stubGlobal("chrome", {
        i18n: {
            getUILanguage: () => "en",
            getMessage: (key, values) => {
                let value = messages[key]?.message ?? key;
                for (const [i, item] of [values ?? ""].flat().entries())
                    value = value.replaceAll(`$${i + 1}`, item);
                return value;
            },
        },
        storage: {
            session: {
                get: vi.fn(async () => structuredClone(session)),
                set: vi.fn(async (patch) => {
                    Object.assign(session, patch);
                    for (const onChange of onChanges)
                        onChange(
                            Object.fromEntries(
                                Object.entries(patch).map(([key, newValue]) => [
                                    key,
                                    { newValue },
                                ]),
                            ),
                            "session",
                        );
                }),
            },
            onChanged: {
                addListener: (fn) => {
                    onChanges.push(fn);
                },
            },
        },
        runtime: {
            sendMessage: vi.fn(async ({ type, agendaId, edit }) =>
                type === "edit-agenda"
                    ? {
                          ok: true,
                          saved: await saveAgendaEdit(
                              agendaId,
                              edit.path,
                              edit.body,
                          ),
                      }
                    : { ok: true },
            ),
        },
        tabs: { create: vi.fn(async () => {}) },
    });
});
afterEach(async () => {
    await settle();
    vi.clearAllTimers();
    vi.useRealTimers();
    vi.unstubAllGlobals();
    document.body.replaceChildren();
});

async function start(doc = document, tabId = 7) {
    const run = new Function(
        "agendaPanelKey",
        "document",
        "location",
        "canChooseRecordingAgenda",
        "agendaRequest",
        "agendaChoices",
        "supportsAgendas",
        "localizeDocument",
        "t",
        "getSettings",
        "mountRecordingControls",
        "agendaFolder",
        "bindAgendaTextInput",
        "subscribeAgenda",
        "formatMeetingTime",
        "detectMeetingPlatform",
        "meetCode",
        "renderLinkedText",
        "panelRoomHeartbeat",
        "agendaRoom",
        "agendaMatchScope",
        "canMatchAgendaRoom",
        "meetingTarget",
        "supportsAgendaRoomIds",
        "supportsAgendaRooms",
        "mountRoomCards",
        "isConnectionError",
        "sameConnection",
        "saveAgendaEdit",
        "holdsTabAgenda",
        `return (async () => { ${source} })();`,
    );
    await run(
        agendaPanelKey,
        doc,
        {
            href: `chrome-extension://test/agenda/agenda.html${tabId == null ? "" : `?tab=${tabId}`}`,
        },
        canChooseRecordingAgenda,
        (path, init, ...options) =>
            init?.method ? request(path, init, ...options) : request(path),
        matches,
        (value) => value.supported,
        localizeDocument,
        t,
        async () => settings,
        async (_root, options) => {
            controlOptions = options;
            options.onTab(tab);
            return {
                folder: vi.fn(),
                destroy: vi.fn(),
                refreshMeeting: vi.fn(),
                refreshTab: vi.fn(),
                refreshRoomRecorders,
            };
        },
        () => ({}),
        bindAgendaTextInput,
        subscribe,
        formatMeetingTime,
        detectMeetingPlatform,
        meetCode,
        renderLinkedText,
        panelRoomHeartbeat,
        agendaRoom,
        agendaMatchScope,
        canMatchAgendaRoom,
        meetingTarget,
        supportsAgendaRoomIds,
        supportsAgendaRooms,
        () => {
            cards = { render: vi.fn(), destroy: vi.fn() };
            return cards;
        },
        isConnectionError,
        sameConnection,
        saveAgendaEdit,
        holdsTabAgenda,
    );
}

describe("#369 manual agenda panel choices", () => {
    it.each([
        [7, false, "en"],
        [7, true, "en"],
        [null, false, "en"],
        [null, true, "en"],
        [7, false, "cs"],
        [7, true, "cs"],
        [null, false, "cs"],
        [null, true, "cs"],
    ])("renders planned times and selects a missed agenda (tab %s, recording %s, %s)", async (tabId, recording, locale) => {
        vi.setSystemTime(new Date(2026, 10, 9, 12));
        const catalog = JSON.parse(
            readFileSync(
                `extensions/recorder/_locales/${locale}/messages.json`,
                "utf8",
            ),
        );
        chrome.i18n.getUILanguage = () => locale;
        chrome.i18n.getMessage = (key) => catalog[key]?.message ?? key;
        session[agendaPanelKey(tabId)] = { agendaIds: [data.id], tabId: 7 };
        if (recording)
            session.recordingState = {
                state: "recording",
                sessionId: "session-one",
                startedAt: new Date().toISOString(),
            };
        matches.mockResolvedValue([
            {
                id: "missed",
                title: "Acme review",
                state: "held",
                start: new Date(2026, 10, 8, 14).toISOString(),
                end: null,
            },
            {
                id: "today",
                title: "Acme review",
                start: new Date(2026, 10, 9, 10).toISOString(),
                end: new Date(2026, 10, 9, 11).toISOString(),
            },
            {
                id: "tomorrow",
                title: "Acme review",
                start: new Date(2026, 10, 10, 9).toISOString(),
                end: null,
            },
        ]);
        await start(document, tabId);
        el("change-agenda").click();
        await settle();
        expect(matches).toHaveBeenCalledExactlyOnceWith(
            Date.now(),
            [],
            expect.objectContaining({ onError: expect.any(Function) }),
        );
        const buttons = [
            ...el("choice-list").querySelectorAll("button:not(#none)"),
        ];
        expect(buttons.slice(-3).map((node) => node.textContent)).toEqual([
            `Acme review${catalog.agendaYesterday.message} 14:00`,
            `Acme review${catalog.agendaToday.message} 10:00–11:00`,
            `Acme review${catalog.agendaTomorrow.message} 09:00`,
        ]);
        buttons[buttons.length - 3].click();
        await settle();
        expect(chrome.runtime.sendMessage).toHaveBeenCalledWith({
            type: "select-agenda",
            agendaId: "missed",
            tabId: 7,
            sessionId: recording ? "session-one" : undefined,
        });
    });

    it.each([
        7,
        null,
    ])("passes requested agenda IDs to the picker before limiting choices (tab %s)", async (tabId) => {
        const agendaIds = ["agenda-one", "agenda-two"];
        session[agendaPanelKey(tabId)] = { agendaIds, tabId: 7 };
        await start(document, tabId);
        expect(matches).toHaveBeenCalledExactlyOnceWith(
            Date.now(),
            agendaIds,
            expect.objectContaining({ onError: expect.any(Function) }),
        );
        expect(
            [...el("choice-list").querySelectorAll("button:not(#none)")].map(
                (node) => node.textContent,
            ),
        ).toEqual(["Acme review", "Other review"]);
    });

    it("ignores choices received after a newer list has rendered", async () => {
        await start();
        let release;
        matches.mockImplementationOnce(
            () =>
                new Promise((resolve) => {
                    release = resolve;
                }),
        );
        el("change-agenda").click();
        await settle();
        matches.mockResolvedValueOnce([
            { id: "newer", title: "Newer choices" },
        ]);
        el("change-agenda").click();
        await settle();
        release([{ id: "stale", title: "Stale choices" }]);
        await settle();
        expect(el("choice-list").textContent).toContain("Newer choices");
        expect(el("choice-list").textContent).not.toContain("Stale choices");
    });

    it("shows the existing error and retry when both choice lookups fail", async () => {
        await start();
        matches.mockRejectedValueOnce(new Error("Both unavailable"));
        el("change-agenda").click();
        await settle();
        expect(el("status").textContent).toBe(messages.agendaLoadError.message);
        expect(el("retry").hidden).toBe(false);
    });

    it.each([
        "initial",
        "change",
    ])("keeps recording controls visible through %s chooser loading, failure, Retry and Cancel", async (entry) => {
        session.recordingState = {
            state: "recording",
            sessionId: "session-one",
        };
        if (entry === "initial")
            session[agendaPanelKey(7)] = {
                agendaIds: [],
                choose: true,
                tabId: 7,
            };
        let rejectChoices;
        matches.mockImplementationOnce(
            () =>
                new Promise((_resolve, reject) => {
                    rejectChoices = reject;
                }),
        );
        const opening = start();
        await settle();
        if (entry === "change") {
            await opening;
            el("change-agenda").click();
            await settle();
        }
        expect(el("choices").hidden).toBe(false);
        expect(el("recorder-controls").closest("[hidden]")).toBeNull();
        rejectChoices(new Error("Offline"));
        await opening;
        await settle();
        expect(el("agenda-error").hidden).toBe(false);
        expect(el("retry").closest("[hidden]")).toBeNull();
        expect(el("cancel-choice").closest("[hidden]")).toBeNull();
        expect(el("recorder-controls").closest("[hidden]")).toBeNull();
        el("retry").click();
        await settle();
        expect(matches).toHaveBeenCalledTimes(2);
        expect(el("agenda-error").hidden).toBe(true);
        expect(
            el("choice-list").querySelectorAll("button:not(#none)").length,
        ).toBeGreaterThan(0);
        expect(el("recorder-controls").closest("[hidden]")).toBeNull();
        el("cancel-choice").click();
        expect(el("choices").hidden).toBe(true);
        expect(el("recorder-controls").closest("[hidden]")).toBeNull();
        if (entry === "change") expect(el("agenda").hidden).toBe(false);
    });

    it("shows recording controls in a chooser and on errors while a colleague records", async () => {
        data.recordingBy = [{ name: "Acme colleague", self: false }];
        await start();
        expect(el("recorder-controls").hidden).toBe(false);
        matches.mockImplementationOnce(async (_now, _ids, { onError }) => {
            onError();
            return [];
        });
        el("change-agenda").click();
        await settle();
        expect(el("agenda-error").hidden).toBe(false);
        expect(el("recorder-controls").closest("[hidden]")).toBeNull();
        el("cancel-choice").click();
        request.mockRejectedValueOnce(new Error("Offline"));
        await vi.advanceTimersByTimeAsync(15000);
        expect(el("agenda-error").hidden).toBe(false);
        expect(el("recorder-controls").closest("[hidden]")).toBeNull();
    });
});

describe("agenda side panel", () => {
    it("polls room recorder names and suppresses only the agenda names already shown", async () => {
        data.recordingBy = [
            { name: "Jitka Dvořáková", self: false },
            { name: "Robin Harper", self: false },
            { name: "Viewer", self: true },
        ];
        await start();
        expect(el("recording-by").textContent).toContain(
            "Jitka Dvořáková, Robin Harper",
        );
        controlOptions.onRoomRecorders(["Jitka Dvořáková"]);
        expect(el("recording-by").textContent).toBe(
            "Robin Harper is recording this meeting",
        );
        expect(el("colleague-recording").hidden).toBe(false);
        controlOptions.onRoomRecorders(["Jitka Dvořáková", "Robin Harper"]);
        expect(el("colleague-recording").hidden).toBe(true);
        controlOptions.onRoomRecorders([]);
        expect(el("colleague-recording").hidden).toBe(false);
        expect(refreshRoomRecorders).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(15_000);
        expect(refreshRoomRecorders).toHaveBeenCalledOnce();
    });

    it("counts top-level points and keeps parent and child ticks independent", async () => {
        data.points[0].discussedAt = "2026-10-27T09:00:00Z";
        data.points[1].discussedAt = "2026-10-27T09:00:00Z";
        data.points.push(
            { id: "p3", text: "Budget", parentId: null, version: 0 },
            { id: "p4", text: "Costs", parentId: "p3", version: 0 },
            { id: "p5", text: "Next steps", parentId: null, version: 0 },
        );
        await start();
        expect(el("point-count").textContent).toBe("Discussed 1 of 3");
        const checkboxes = () =>
            el("points").querySelectorAll('input[type="checkbox"]');
        checkboxes()[1].click();
        await settle();
        expect(el("point-count").textContent).toBe("Discussed 1 of 3");
        expect(checkboxes()[0].checked).toBe(true);
        checkboxes()[2].click();
        await settle();
        expect(el("point-count").textContent).toBe("Discussed 2 of 3");
        expect(checkboxes()[3].checked).toBe(false);
    });
    it("keeps two mounted tab panels on their own agendas for reads, edits and selection", async () => {
        const first = document.implementation.createHTMLDocument();
        const second = document.implementation.createHTMLDocument();
        first.documentElement.innerHTML = html;
        second.documentElement.innerHTML = html;
        const rows = {
            "agenda-one": structuredClone(data),
            "agenda-two": {
                ...structuredClone(data),
                id: "agenda-two",
                title: "Aurora planning",
            },
        };
        request.mockImplementation(async (path) =>
            structuredClone(rows[path.split("/")[1]]),
        );
        await start(first, 7);
        await chrome.storage.session.set({
            [agendaPanelKey(8)]: { agendaIds: ["agenda-two"], tabId: 8 },
        });
        await settle();
        await start(second, 8);
        expect(first.getElementById("title").textContent).toBe("Acme review");
        expect(second.getElementById("title").textContent).toBe(
            "Aurora planning",
        );
        for (const [doc, id] of [
            [first, "agenda-one"],
            [second, "agenda-two"],
        ]) {
            doc.querySelector("#points .note-icon").click();
            const note = doc.querySelector(
                '#points textarea[data-field="point:p1:note"]',
            );
            note.value = `Note for ${id}`;
            note.dispatchEvent(new Event("change"));
            await settle();
            expect(request).toHaveBeenCalledWith(
                `/${id}/points/p1`,
                expect.objectContaining({
                    method: "PATCH",
                    body: JSON.stringify({
                        version: 2,
                        note: `Note for ${id}`,
                    }),
                }),
            );
            doc.querySelector("#tasks input[type=checkbox]").click();
            await settle();
            expect(request).toHaveBeenCalledWith(
                `/${id}/tasks/task-one`,
                expect.objectContaining({ method: "PATCH" }),
            );
        }
        request.mockClear();
        await chrome.storage.session.set({
            [agendaPanelKey(8)]: { agendaIds: ["agenda-two"], tabId: 8 },
        });
        await settle();
        expect(request.mock.calls.map(([path]) => path)).toEqual([
            "/agenda-two",
        ]);
        first.getElementById("change-agenda").click();
        await settle();
        first.querySelector("#choice-list button").click();
        await settle();
        expect(session[agendaPanelKey(7)]).toMatchObject({
            agendaIds: ["agenda-one"],
            tabId: 7,
        });
        expect(session[agendaPanelKey(8)]).toMatchObject({
            agendaIds: ["agenda-two"],
            tabId: 8,
        });
    });
    it("reads and listens only to the fallback window context without a tab query", async () => {
        session[agendaPanelKey()] = { agendaIds: ["agenda-one"] };
        await start(document, null);
        request.mockClear();
        await chrome.storage.session.set({
            [agendaPanelKey(7)]: { agendaIds: ["agenda-two"] },
        });
        await settle();
        expect(request).not.toHaveBeenCalled();
        await chrome.storage.session.set({
            [agendaPanelKey()]: { agendaIds: ["agenda-one"] },
        });
        await settle();
        expect(request).toHaveBeenCalledExactlyOnceWith("/agenda-one");
    });
    it("shows an away outline with nested points and task status icons", async () => {
        tab.url = "https://example.com";
        data.taskGroups[0].tasks[0].agendaNote = "Agenda note";
        await start();
        expect(el("title").textContent).toBe("Acme review");
        expect(el("points").children[1].style.marginInlineStart).toBe("26px");
        expect(el("tasks").textContent).toContain("Agenda note");
        expect(el("tasks").textContent).toContain("Not invited");
        expect(el("agenda").querySelectorAll("input")).toHaveLength(0);
        expect(el("tasks").querySelectorAll("svg")).toHaveLength(2);
        expect(el("away-hint").hidden).toBe(false);
    });
    it("saves discussed ticks and notes with each point's current version", async () => {
        await start();
        const check = el("points").querySelector('input[type="checkbox"]');
        check.click();
        await settle();
        expect(request).toHaveBeenCalledWith(
            "/agenda-one/points/p1",
            expect.objectContaining({
                method: "PATCH",
                body: JSON.stringify({ version: 2, discussed: true }),
            }),
        );
        el("points").querySelector(".note-icon").click();
        const note = el("points").querySelector(
            'textarea[data-field="point:p1:note"]',
        );
        note.value = "Move to next week";
        note.dispatchEvent(new Event("change"));
        await settle();
        expect(request).toHaveBeenCalledWith(
            "/agenda-one/points/p1",
            expect.objectContaining({
                body: JSON.stringify({ version: 3, note: "Move to next week" }),
            }),
        );
        expect(
            el("points").querySelector('textarea[data-field="point:p1:note"]')
                .value,
        ).toBe("Move to next week");
    });
    it("uses done checkboxes with canClose, reopens done tasks and leaves dropped tasks read-only", async () => {
        data.taskGroups[0].tasks.push({
            id: "dropped",
            text: "Dropped task",
            status: "dropped",
            version: 1,
            canClose: true,
        });
        await start();
        const checks = () =>
            el("tasks").querySelectorAll("input[type=checkbox]");
        expect([...checks()].map((node) => node.disabled)).toEqual([
            false,
            true,
        ]);
        checks()[0].click();
        await settle();
        expect(request).toHaveBeenCalledWith(
            "/agenda-one/tasks/task-one",
            expect.objectContaining({
                body: JSON.stringify({ version: 3, status: "done" }),
            }),
        );
        expect(checks()[0].checked).toBe(true);
        checks()[0].click();
        await settle();
        expect(request).toHaveBeenCalledWith(
            "/agenda-one/tasks/task-one",
            expect.objectContaining({
                body: JSON.stringify({ version: 3, status: "open" }),
            }),
        );
        expect(el("tasks").querySelector(".dropped input")).toBeNull();
        expect(el("tasks").querySelector(".dropped svg")).not.toBeNull();
        expect(document.getElementById("quick-add")).toBeNull();
        expect(el("points").querySelectorAll("input[type=text]")).toHaveLength(
            0,
        );
    });
    it("explains a version conflict, rolls back and loads colleagues' changes", async () => {
        await start();
        request.mockRejectedValueOnce(
            Object.assign(new Error("changed"), { status: 409 }),
        );
        el("points").querySelector('input[type="checkbox"]').click();
        await settle();
        expect(el("status").textContent).toContain("Someone changed");
        expect(
            el("points").querySelector('input[type="checkbox"]').checked,
        ).toBe(false);
        data.points[0].text = "Updated schedule";
        await vi.advanceTimersByTimeAsync(15000);
        expect(el("points").textContent).toContain("Updated schedule");
    });
    it("shows recording state, switches to another agenda and can choose none", async () => {
        session.recordingState = {
            state: "recording",
            sessionId: "session-one",
            agendaId: "agenda-one",
            startedAt: new Date().toISOString(),
        };
        await start();
        expect(el("change-agenda").hidden).toBe(false);
        el("change-agenda").click();
        await settle();
        el("choice-list").querySelectorAll("button:not(#none)")[1].click();
        await settle();
        expect(chrome.runtime.sendMessage).toHaveBeenCalledWith({
            type: "select-agenda",
            agendaId: "agenda-two",
            sessionId: "session-one",
            tabId: 7,
        });
        el("change-agenda").click();
        await settle();
        el("none").click();
        await settle();
        expect(chrome.runtime.sendMessage).toHaveBeenCalledWith({
            type: "select-agenda",
            agendaId: null,
            sessionId: "session-one",
            tabId: 7,
        });
    });
    it("keeps absorbed agendas read-only", async () => {
        data.permissions.edit = false;
        await start();
        expect(document.getElementById("quick-add")).toBeNull();
        expect(
            [...el("points").querySelectorAll("input")].every(
                (node) => node.disabled,
            ),
        ).toBe(true);
        expect(el("tasks").querySelector("button")).toBeNull();
    });
    it.each([
        "en",
        "cs",
    ])("shows a successful unavailable-agenda completion without retry in %s", async (locale) => {
        const catalog = JSON.parse(
            readFileSync(
                `extensions/recorder/_locales/${locale}/messages.json`,
                "utf8",
            ),
        );
        chrome.i18n.getMessage = (key) => catalog[key]?.message ?? key;
        session.recordingState = {
            state: "completed",
            agendaUnavailable: true,
            stopped: true,
        };
        await start();
        expect(el("task-section").hidden).toBe(true);
        expect(el("recorder-controls").hidden).toBe(false);
        expect(el("agenda-error").hidden).toBe(true);
        expect(document.getElementById("attachment")).toBeNull();
    });
    it("shows unsupported status and makes no calls on a released server", async () => {
        settings.supported = false;
        await start();
        expect(el("agenda").hidden).toBe(true);
        expect(el("status").textContent).toContain(
            "does not support agendas yet",
        );
        expect(request).not.toHaveBeenCalled();
        expect(matches).not.toHaveBeenCalled();
    });
    it("hides private content after access is revoked", async () => {
        await start();
        request.mockRejectedValueOnce(
            Object.assign(new Error("forbidden"), { status: 403 }),
        );
        await vi.advanceTimersByTimeAsync(15000);
        expect(el("agenda").hidden).toBe(true);
        expect(document.getElementById("open-app")).toBeNull();
        expect(el("status").textContent).toContain("could not be loaded");
    });
    it("uses since and preserves the detail on an unchanged poll", async () => {
        data.version = 4;
        data.cursor = "4:standalone:idle";
        await start();
        request.mockResolvedValueOnce({
            unchanged: true,
            version: 4,
            cursor: data.cursor,
        });
        await vi.advanceTimersByTimeAsync(15000);
        expect(request).toHaveBeenLastCalledWith(
            "/agenda-one?since=4%3Astandalone%3Aidle",
        );
        expect(el("title").textContent).toBe("Acme review");
    });
    it("stops polling after the agenda is absorbed", async () => {
        data.recordingItemId = "recording-one";
        data.permissions.edit = false;
        await start();
        await vi.advanceTimersByTimeAsync(120000);
        expect(request).toHaveBeenCalledTimes(1);
    });
});

describe("saving ticks", () => {
    const boxes = () => [
        ...el("points").querySelectorAll('input[type="checkbox"]'),
    ];
    const look = () => ({
        links: el("agenda").querySelectorAll(".note-icon").length,
        grey: el("points").querySelectorAll("input:disabled").length,
        rows: el("agenda").querySelectorAll(".point, .task").length,
    });
    /** Compared by identity: toEqual() takes two equal copies of an element for the same one. */
    const same = (before, after) =>
        before.length === after.length &&
        before.every((node, index) => node === after[index]);
    /** A server that keeps versions and answers each save only when told to. */
    function slowServer() {
        const waiting = [];
        const saves = [];
        const read = request.getMockImplementation();
        request.mockImplementation(async (path, init) => {
            if (init?.method !== "PATCH") return read(path, init);
            const body = JSON.parse(init.body);
            saves.push([path.split("/").at(-1), body]);
            await new Promise((resolve) => waiting.push(resolve));
            const item = [
                ...data.points,
                ...data.taskGroups.flatMap((group) => group.tasks),
            ].find((row) => path.endsWith(`/${row.id}`));
            if (item.version !== body.version)
                throw Object.assign(new Error("changed"), { status: 409 });
            item.version += 1;
            if ("discussed" in body)
                item.discussedAt = body.discussed
                    ? new Date().toISOString()
                    : null;
            if ("status" in body) item.status = body.status;
            return structuredClone(item);
        });
        return {
            saves,
            answer: async () => {
                await settle();
                waiting.shift()?.();
                await settle();
            },
        };
    }

    it("changes nothing but the ticked row while a tick is being saved", async () => {
        settings.serverDefaults = { agendaText: 1 };
        data.textProtocol = 1;
        await start();
        const server = slowServer();
        const before = look();
        const ticks = boxes();
        expect(before.links).toBeGreaterThan(2);
        ticks[0].focus();
        ticks[0].click();
        for (const moment of ["saving", "saved"]) {
            expect(look(), moment).toEqual(before);
            expect(same(ticks, boxes()), moment).toBe(true);
            expect(document.activeElement, moment).toBe(ticks[0]);
            expect(ticks[0].checked, moment).toBe(true);
            expect(el("point-count").textContent).toBe("Discussed 1 of 1");
            await server.answer();
        }
        expect(server.saves).toHaveLength(1);
    });
    it("saves every tick made before the server answers, each with its item's version", async () => {
        await start();
        const server = slowServer();
        const before = look();
        boxes()[0].click();
        boxes()[1].click();
        boxes()[0].click();
        el("tasks").querySelector("input").click();
        expect(boxes().map((box) => box.checked)).toEqual([false, true]);
        expect(look()).toMatchObject({ links: before.links, grey: 0 });
        for (let i = 0; i < 4; i++) await server.answer();
        expect(server.saves).toEqual([
            ["p1", { version: 2, discussed: true }],
            ["p2", { version: 0, discussed: true }],
            ["p1", { version: 3, discussed: false }],
            ["task-one", { version: 3, status: "done" }],
        ]);
        expect(boxes().map((box) => box.checked)).toEqual([false, true]);
        expect(el("tasks").querySelector("input").checked).toBe(true);
        expect(el("agenda-error").hidden).toBe(true);
    });
    it("takes back a refused tick with the later ones on the same point and keeps the others", async () => {
        await start();
        const server = slowServer();
        data.points[0].version = 7;
        boxes()[0].click();
        boxes()[0].click();
        boxes()[0].click();
        boxes()[1].click();
        await server.answer();
        expect(boxes().map((box) => box.checked)).toEqual([false, true]);
        expect(el("status").textContent).toContain("Someone changed");
        await server.answer();
        expect(server.saves.map(([id]) => id)).toEqual(["p1", "p2"]);
        expect(boxes().map((box) => box.checked)).toEqual([false, true]);
        expect(el("agenda-error").hidden).toBe(false);
        boxes()[0].click();
        await server.answer();
        expect(server.saves.at(-1)).toEqual([
            "p1",
            { version: 7, discussed: true },
        ]);
        expect(el("agenda-error").hidden).toBe(true);
    });
    it("keeps a saved tick on the screen when the next one is refused", async () => {
        await start();
        const server = slowServer();
        data.points[0].version = 7;
        boxes()[1].click();
        boxes()[0].click();
        el("tasks").querySelector("input").click();
        await server.answer();
        await server.answer();
        expect(server.saves).toHaveLength(3);
        expect(boxes().map((box) => box.checked)).toEqual([false, true]);
        await server.answer();
        expect(el("tasks").querySelector("input").checked).toBe(true);
    });
    it("does not let an answer from before a tick undo it", async () => {
        settings.serverDefaults = { agendaLive: true };
        await start();
        const server = slowServer();
        const old = structuredClone(data);
        const { promise, resolve } = Promise.withResolvers();
        request.mockImplementationOnce(() => promise);
        const refresh = subscription.invalidate();
        await settle();
        boxes()[0].click();
        resolve(old);
        await refresh;
        await settle();
        expect(boxes()[0].checked).toBe(true);
        await server.answer();
        expect(boxes()[0].checked).toBe(true);
    });
    it("keeps the rows and the focus when a colleague's change arrives", async () => {
        settings.serverDefaults = { agendaLive: true };
        await start();
        const ticks = boxes();
        ticks[1].focus();
        data.points[0].discussedAt = "2026-10-27T09:10:00Z";
        data.points[0].text = "New schedule";
        data.points.push({ id: "p3", text: "Budget", parentId: null });
        await subscription.invalidate();
        await settle();
        expect(same(ticks, boxes().slice(0, 2))).toBe(true);
        expect(boxes().map((box) => box.checked)).toEqual([true, false, false]);
        expect(document.activeElement).toBe(ticks[1]);
        expect(el("points").textContent).toContain("New schedule");
        data.points.splice(0, 2);
        await subscription.invalidate();
        await settle();
        expect(el("points").querySelectorAll(".point")).toHaveLength(1);
    });
    it("never sends a waiting tick to a server paired in the meantime", async () => {
        await start();
        const server = slowServer();
        boxes()[0].click();
        boxes()[1].click();
        await settle();
        settings = { ...settings, serverUrl: "https://other.example.com" };
        await server.answer();
        await server.answer();
        expect(server.saves.map(([id]) => id)).toEqual(["p1"]);
    });
    it("keeps a waiting tick away from a recording started after it", async () => {
        const recording = { state: "recording", tabId: 7, agendaId: null };
        session.recordingState = { ...recording, sessionId: "session-1" };
        await start();
        const server = slowServer();
        boxes()[0].click();
        boxes()[1].click();
        await settle();
        controlOptions.onState({ ...recording, sessionId: "session-2" });
        await server.answer();
        await server.answer();
        expect(server.saves.map(([id]) => id)).toEqual(["p1", "p2"]);
        expect(
            chrome.runtime.sendMessage.mock.calls
                .filter(([message]) => message.type === "edit-agenda")
                .map(([message]) => message.sessionId),
        ).toEqual(["session-1"]);
    });
    it("reports a lost tick even when its agenda is not shown any more", async () => {
        await start();
        const read = request.getMockImplementation();
        const failures = [];
        request.mockImplementation(
            () => new Promise((_, reject) => failures.push(reject)),
        );
        await vi.advanceTimersByTimeAsync(15000);
        boxes()[0].click();
        await settle();
        const [loading, saving] = failures;
        loading(Object.assign(new Error("gone"), { status: 404 }));
        await settle();
        expect(el("title").textContent).toBe(messages.agendaNone.message);
        request.mockImplementation(read);
        saving(Object.assign(new Error("gone"), { status: 404 }));
        await settle();
        expect(el("status").textContent).toBe(messages.agendaDraftLost.message);
        expect(el("agenda-error").hidden).toBe(false);
    });
    it("tells the worker what waits, so that it can finish for a panel that is gone", async () => {
        const ports = [];
        chrome.runtime.connect = vi.fn(() => {
            const port = {
                postMessage: vi.fn(),
                disconnect: vi.fn(),
                onDisconnect: {
                    addListener: (fn) => {
                        port.break = fn;
                    },
                },
            };
            ports.push(port);
            return port;
        });
        await start();
        const server = slowServer();
        const waiting = (port = ports.at(-1)) =>
            port.postMessage.mock.lastCall[0].waitingEdits.map(
                ({ edit, ...message }) => {
                    expect(message).toEqual({
                        type: "edit-agenda",
                        agendaId: "agenda-one",
                        sessionId: undefined,
                        tabId: 7,
                        connection: {
                            serverUrl: settings.serverUrl,
                            connectionId: settings.connectionId,
                        },
                        expectedAgendaId: null,
                    });
                    return [edit.path, edit.body.version, edit.body.discussed];
                },
            );
        boxes()[0].click();
        boxes()[1].click();
        boxes()[0].click();
        // The first one is under way and may not arrive; its version tells the server whether it did.
        expect(waiting()).toEqual([
            ["/points/p1", 2, true],
            ["/points/p2", 0, true],
        ]);
        await server.answer();
        expect(waiting()).toEqual([
            ["/points/p2", 0, true],
            ["/points/p1", 3, false],
        ]);
        ports[0].postMessage.mockImplementation(() => {
            throw new Error("disconnected port");
        });
        ports[0].break();
        await server.answer();
        await vi.advanceTimersByTimeAsync(1000);
        expect(waiting(ports[1])).toEqual([["/points/p1", 3, false]]);
        await server.answer();
        expect(waiting()).toEqual([]);
        expect(server.saves).toHaveLength(3);
    });
    it("shows no other agenda while ticks of this one are being saved, then follows the room", async () => {
        settings.serverDefaults = { agendas: true, agendaRooms: 1 };
        settings.dataUseAcknowledgedAt = "now";
        settings.hasApiKey = true;
        session[agendaPanelKey(7)] = {
            tabId: 7,
            agendaIds: [],
            roomAutomatic: true,
        };
        let matched = { id: "agenda-one" };
        let match = Promise.resolve();
        chrome.runtime.sendMessage.mockImplementation(async ({ type }) => {
            if (type !== "room-agendas")
                return { ok: true, retryAfterMs: 20000 };
            await match;
            return {
                ok: true,
                data: [matched],
                restricted: false,
                invitations: [],
            };
        });
        const read = request.getMockImplementation();
        request.mockImplementation((path, init) =>
            path.endsWith("/people")
                ? Promise.resolve({ data: [] })
                : read(path, init),
        );
        await start();
        const server = slowServer();
        const { promise, resolve } = Promise.withResolvers();
        match = promise;
        await vi.advanceTimersByTimeAsync(15000);
        boxes()[0].click();
        boxes()[1].click();
        const one = data;
        data = { ...structuredClone(data), id: "agenda-two", title: "Next" };
        matched = { id: "agenda-two" };
        resolve();
        await settle();
        expect(el("title").textContent).toBe("Acme review");
        const two = data;
        data = one;
        await server.answer();
        data = two;
        data.points = structuredClone(one.points);
        await server.answer();
        expect(server.saves.map(([id]) => id)).toEqual(["p1", "p2"]);
        expect(el("title").textContent).toBe("Next");
    });
    it("does not show an answer asked for before a tick, even when it comes after the tick was saved", async () => {
        await start();
        const server = slowServer();
        const save = request.getMockImplementation();
        const answers = [];
        request.mockImplementation((path, init) => {
            if (init?.method === "PATCH" || !path.startsWith("/agenda-one"))
                return save(path, init);
            const answer = structuredClone(data);
            return new Promise((resolve) =>
                answers.push(() => resolve(answer)),
            );
        });
        await vi.advanceTimersByTimeAsync(15000);
        expect(answers).toHaveLength(1);
        boxes()[0].click();
        await settle();
        await chrome.storage.session.set({
            [agendaPanelKey(7)]: { ...session[agendaPanelKey(7)] },
        });
        await server.answer();
        expect(data.points[0].discussedAt).toBeTruthy();
        answers.shift()();
        await settle();
        expect(boxes()[0].checked).toBe(true);
        expect(answers).toHaveLength(1);
    });
    it("opens the chooser asked for during a save once the save ends", async () => {
        await start();
        const server = slowServer();
        boxes()[0].click();
        await settle();
        await chrome.storage.session.set({
            [agendaPanelKey(7)]: {
                ...session[agendaPanelKey(7)],
                choose: true,
            },
        });
        await settle();
        await server.answer();
        expect(el("choices").hidden).toBe(false);
        expect(
            el("choice-list").querySelectorAll(".agenda-option").length,
        ).toBeGreaterThan(1);
    });
    it("survives a note that saves itself while its row is being removed", async () => {
        await start();
        el("points").querySelector(".note-icon").click();
        const note = el("points").querySelector("textarea");
        note.value = "Typed before Stop";
        // Chromium fires change on a focused field that leaves the page; jsdom does not.
        const row = note.closest(".point");
        let removals = 0;
        row.remove = () => {
            removals += 1;
            if (removals === 1) note.dispatchEvent(new Event("change"));
            Element.prototype.remove.call(row);
        };
        controlOptions.onState({ state: "recording", stopped: true });
        // Twice would mean a second render in the middle of the first one, which Chromium refuses.
        expect(removals).toBe(1);
        await settle();
        expect(el("task-section").hidden).toBe(true);
        expect(el("points").querySelectorAll(".point")).toHaveLength(2);
        expect(el("points").textContent).toContain("Typed before Stop");
        expect(request).toHaveBeenCalledWith(
            "/agenda-one/points/p1",
            expect.objectContaining({
                body: JSON.stringify({ version: 2, note: "Typed before Stop" }),
            }),
        );
    });
    it("does not show ticks as saved when the connection drops before they are sent", async () => {
        await start();
        const server = slowServer();
        boxes()[0].click();
        boxes()[1].click();
        await settle();
        controlOptions.onConnection(true);
        await server.answer();
        expect(server.saves.map(([id]) => id)).toEqual(["p1"]);
        expect(
            [...el("points").querySelectorAll(".point")].map((row) =>
                row.classList.contains("discussed"),
            ),
        ).toEqual([true, false]);
        expect(el("status").textContent).toBe(messages.agendaDraftLost.message);
        expect(el("agenda-error").hidden).toBe(false);
    });
    it("shows the time and the note link beside the text, and a word only for a dropped task", async () => {
        data.points[0].discussedAt = "2026-10-27T09:10:00Z";
        data.taskGroups[0].tasks.push({
            id: "dropped",
            text: "Dropped task",
            status: "dropped",
            version: 1,
        });
        await start();
        const time = new Date(data.points[0].discussedAt).toLocaleTimeString(
            document.documentElement.lang || undefined,
            { hour: "2-digit", minute: "2-digit", hourCycle: "h23" },
        );
        const beside = [...el("agenda").querySelectorAll(".row-line")].map(
            (line) =>
                [...line.querySelectorAll(".row-meta > *")].map((node) =>
                    node.matches(".note-icon") ? node.title : node.textContent,
                ),
        );
        expect(beside).toEqual([
            [time, "Note"],
            ["00:00", "Note"],
            [],
            [],
            ["Dropped"],
        ]);
        const note = el("points").querySelector(".note-icon");
        expect(note.textContent).toBe("");
        expect(note.querySelector("svg").getAttribute("aria-hidden")).toBe(
            "true",
        );
        expect(note.getAttribute("aria-label")).toBe(
            `Note for ${data.points[0].text}`,
        );
        const times = [...el("points").querySelectorAll(".row-time")];
        expect(times[0].title).toBe(`Discussed ${time}`);
        // The second one only keeps the place free, so a tick moves nothing.
        expect(times.map((node) => node.classList.contains("unset"))).toEqual([
            false,
            true,
        ]);
    });
    it("keeps the progress in the header, which stays in view over the tasks", async () => {
        await start();
        const header = document.querySelector(".agenda-header");
        for (const id of ["title", "point-count", "point-progress"])
            expect(header.contains(el(id)), id).toBe(true);
    });
});

describe("live panel collaboration", () => {
    it("uses live invalidations with the last detail cursor and falls back to polling when down", async () => {
        settings.serverDefaults = { agendaLive: true };
        data.cursor = "4:standalone:idle";
        await start();
        expect(subscribe).toHaveBeenCalledTimes(1);
        subscription.onConnection(true);
        request.mockClear();
        await vi.advanceTimersByTimeAsync(15000);
        expect(request).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(45000);
        expect(request).toHaveBeenCalledTimes(1);
        await subscription.invalidate();
        expect(request).toHaveBeenLastCalledWith(
            "/agenda-one?since=4%3Astandalone%3Aidle",
        );
        subscription.onConnection(false);
        request.mockClear();
        await vi.advanceTimersByTimeAsync(15000);
        expect(request).toHaveBeenCalledTimes(1);
    });
    it("never starts streams or text requests without their independent flags", async () => {
        settings.serverDefaults = { agendas: true };
        data.textProtocol = 1;
        await start();
        el("points").querySelector(".note-icon").click();
        const note = el("points").querySelector(
            'textarea[data-field="point:p1:note"]',
        );
        note.focus();
        note.value = "Legacy note";
        note.dispatchEvent(new Event("change"));
        await settle();
        expect(subscribe).not.toHaveBeenCalled();
        expect(
            request.mock.calls.some(([path]) => path.includes("/text")),
        ).toBe(false);
        expect(request).toHaveBeenCalledWith(
            "/agenda-one/points/p1",
            expect.objectContaining({ method: "PATCH" }),
        );
    });
    it("keeps the colleague notice inside complete controls and stays a live checklist during capture", async () => {
        data.recordingBy = [{ name: "Jitka Dvořáková", self: false }];
        await start();
        expect(el("recording-by").textContent).toContain("Jitka Dvořáková");
        expect(el("recorder-controls").hidden).toBe(false);
        expect(el("colleague-recording").hidden).toBe(false);
        expect(
            el("colleague-recording").closest("#recorder-controls"),
        ).not.toBeNull();
        expect(document.getElementById("record-also")).toBeNull();
        session.recordingState = {
            state: "recording",
            sessionId: "session-one",
            startedAt: new Date().toISOString(),
        };
        await chrome.storage.session.set({
            recordingState: session.recordingState,
        });
        await settle();
        expect(
            el("points").querySelector("input[type=checkbox]"),
        ).not.toBeNull();
        expect(document.getElementById("prep")).toBeNull();
    });
    it("registers a tick with the worker to save it and link the agenda during recording", async () => {
        session.recordingState = {
            state: "recording",
            sessionId: "session-one",
            agendaId: null,
            tabId: 7,
            startedAt: new Date().toISOString(),
        };
        await start();
        el("points").querySelector("input[type=checkbox]").click();
        await settle();
        expect(chrome.runtime.sendMessage).toHaveBeenCalledWith({
            type: "edit-agenda",
            agendaId: "agenda-one",
            sessionId: "session-one",
            tabId: 7,
            edit: { path: "/points/p1", body: { version: 2, discussed: true } },
            connection: {
                serverUrl: settings.serverUrl,
                connectionId: settings.connectionId,
            },
            expectedAgendaId: null,
        });
    });
    it("shows the live note when Stop makes the agenda read-only during a save", async () => {
        session.recordingState = {
            state: "recording",
            sessionId: "session-one",
            tabId: 7,
        };
        settings.serverDefaults = { agendaText: 1 };
        data.textProtocol = 1;
        data.points[0].note = "Saved note";
        const doc = new Y.Doc();
        const ytext = doc.getText("text");
        ytext.insert(0, "Saved note");
        const response = () => ({
            field: "point:p1:note",
            update: Buffer.from(Y.encodeStateAsUpdate(doc)).toString("base64"),
            stateVector: Buffer.from(Y.encodeStateVector(doc)).toString(
                "base64",
            ),
            version: 1,
        });
        const { promise: savingNote, resolve: finishSave } =
            Promise.withResolvers();
        const save = vi.fn(async (body) => {
            await savingNote;
            Y.applyUpdate(doc, Buffer.from(JSON.parse(body).update, "base64"));
            return response();
        });
        request.mockImplementation(async (path, init) => {
            if (path.endsWith("/text")) return save(init.body);
            if (path.includes("/text?")) return response();
            return structuredClone(data);
        });
        try {
            await start();
            el("points").querySelector(".note-editable").click();
            const note = el("points").querySelector("textarea");
            await settle();
            expect(note.readOnly).toBe(false);
            note.value = "Updated note";
            note.dispatchEvent(new Event("input"));
            await vi.advanceTimersByTimeAsync(250);
            expect(save).toHaveBeenCalledOnce();
            expect(ytext.toString()).toBe("Saved note");

            await chrome.storage.session.set({
                recordingState: { ...session.recordingState, stopped: true },
            });

            expect(el("points").querySelector("textarea")).toBeNull();
            expect(
                el("points").querySelector(".note-readonly").textContent,
            ).toBe("Updated note");
        } finally {
            finishSave();
            await settle();
            doc.destroy();
        }
    });
    it("reuses the shared CRDT binding, keeps a focused textarea/caret, and flushes its materialized version before ticking", async () => {
        settings.serverDefaults = { agendaLive: true, agendaText: 1 };
        data.textProtocol = 1;
        data.cursor = "4:standalone:idle";
        const doc = new Y.Doc();
        const ytext = doc.getText("text");
        ytext.insert(0, "Initial");
        let materialized = 2;
        const base = request.getMockImplementation();
        const response = (field) => ({
            field,
            update: Buffer.from(Y.encodeStateAsUpdate(doc)).toString("base64"),
            stateVector: Buffer.from(Y.encodeStateVector(doc)).toString(
                "base64",
            ),
            version: 9,
            materializedVersion: materialized,
        });
        request.mockImplementation(async (path, init) => {
            if (path.includes("/text?"))
                return response(
                    new URL(path, "https://example.com").searchParams.get(
                        "field",
                    ),
                );
            if (path.endsWith("/text") && init?.method === "POST") {
                const input = JSON.parse(init.body);
                Y.applyUpdate(doc, Buffer.from(input.update, "base64"));
                materialized++;
                data.points[0].note = ytext.toString();
                data.points[0].version = materialized;
                return response(input.field);
            }
            return base(path, init);
        });
        await start();
        el("points").querySelector(".note-icon").click();
        const note = el("points").querySelector(
            'textarea[data-field="point:p1:note"]',
        );
        note.focus();
        await settle();
        expect(note.value).toBe("Initial");
        note.setSelectionRange(3, 3);
        ytext.insert(0, "Remote ");
        await subscription.invalidate();
        await settle();
        expect(
            el("points").querySelector('textarea[data-field="point:p1:note"]'),
        ).toBe(note);
        expect(document.activeElement).toBe(note);
        expect(note.value).toBe("Remote Initial");
        expect(note.selectionStart).toBe(10);
        const remote = ytext.toString();
        ytext.delete(0, ytext.length);
        data.points[0].note = "";
        await subscription.invalidate();
        await settle();
        expect(
            el("points").querySelector('textarea[data-field="point:p1:note"]'),
        ).toBe(note);
        expect(document.activeElement).toBe(note);
        expect(note.value).toBe("");
        ytext.insert(0, remote);
        data.points[0].note = remote;
        await subscription.invalidate();
        await settle();
        note.value += " local";
        note.dispatchEvent(new Event("input"));
        el("points").querySelector("input[type=checkbox]").click();
        await settle();
        const mutation = request.mock.calls.find(
            ([path, init]) =>
                path === "/agenda-one/points/p1" && init?.method === "PATCH",
        );
        expect(JSON.parse(mutation[1].body).version).toBe(3);
        expect(ytext.toString()).toBe("Remote Initial local");
        expect(
            request.mock.calls.findIndex(([path]) => path.endsWith("/text")),
        ).toBeLessThan(request.mock.calls.indexOf(mutation));
        doc.destroy();
    });
});

it.each([
    "cs",
    "en",
])("uses the extension UI language in the panel header: %s", async (locale) => {
    chrome.i18n.getUILanguage = () => locale;
    data.plannedStart = "2026-11-08T18:34:00Z";
    data.plannedEnd = "2026-11-08T19:17:00Z";
    await start();
    expect(el("time").textContent).toBe(
        locale === "cs" ? "8. 11. 18:34–19:17" : "11/8 18:34–19:17",
    );
});

it("reconciles an attached agenda even while its stream remains connected", async () => {
    settings.serverDefaults = { agendaLive: true };
    data.recordingItemId = "recording-one";
    data.cursor = "4:recording:idle";
    await start();
    subscription.onConnection(true);
    request.mockClear();
    await vi.advanceTimersByTimeAsync(59999);
    expect(request).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(request).toHaveBeenCalledExactlyOnceWith(
        "/agenda-one?since=4%3Arecording%3Aidle",
    );
});

it("#386 changes from the away outline to a checklist and back without editing point titles", async () => {
    tab.url = "https://example.com";
    await start();
    expect(el("points").querySelector("input[type=checkbox]")).toBeNull();
    controlOptions.onTab({
        ...tab,
        url: "https://meet.google.com/meet/abc-defg-hij",
    });
    expect(el("points").querySelector("input[type=checkbox]")).not.toBeNull();
    expect(el("points").querySelector("input[type=text]")).toBeNull();
    expect(el("points").querySelector(".note-icon").title).toBe("Note");
    controlOptions.onState({
        state: "recording",
        sessionId: "one",
        stopped: true,
        uploaded: [0],
        chunkCount: 2,
    });
    expect(el("points").querySelectorAll("input")).toHaveLength(0);
    expect(el("tasks").hidden).toBe(true);
    expect(el("task-count").textContent).toBe("Done 0 of 2");
});

it("#386 mounts recording controls even if the agenda detail fails, and Retry recovers it", async () => {
    request.mockRejectedValueOnce(new Error("offline"));
    await start();
    expect(controlOptions.variant).toBe("panel");
    expect(el("recorder-controls").hidden).toBe(false);
    expect(el("agenda-error").hidden).toBe(false);
    expect(el("status").textContent).toBe(messages.agendaLoadError.message);
    el("retry").click();
    await settle();
    expect(el("agenda-error").hidden).toBe(true);
    expect(el("agenda").hidden).toBe(false);
});

it("#386 shows non-empty point and task notes without a Note click", async () => {
    settings.serverDefaults = { agendaText: 1 };
    data.points[0].note = "Point note";
    data.taskGroups[0].tasks[0].agendaNote = "Task note";
    await start();
    const note = el("points").querySelector(
        'textarea[data-field="point:p1:note"]',
    );
    expect(note.value).toBe("Point note");
    expect(note.hidden).toBe(true);
    const preview = el("points").querySelector(".note-readonly");
    expect(preview.textContent).toBe("Point note");
    expect(preview.hidden).toBe(false);
    expect(el("tasks").querySelector(".note-readonly").textContent).toBe(
        "Task note",
    );
    expect(el("tasks").querySelector(".note-readonly").hidden).toBe(false);
});

it("shows a partial choice lookup failure without claiming there are no agendas", async () => {
    await start();
    matches.mockImplementationOnce(async (_now, _ids, { onError }) => {
        onError();
        return [];
    });
    el("change-agenda").click();
    await settle();
    expect(el("agenda-error").hidden).toBe(false);
    expect(el("choice-list").textContent).not.toContain(
        messages.agendaEmpty.message,
    );
});

it("keeps Cancel from reopening an initial empty chooser on the next poll", async () => {
    session[agendaPanelKey(7)] = { agendaIds: [], choose: true, tabId: 7 };
    await start();
    expect(el("choices").hidden).toBe(false);
    el("cancel-choice").click();
    expect(el("choices").hidden).toBe(true);
    expect(el("recorder-controls").hidden).toBe(false);
    await vi.advanceTimersByTimeAsync(15000);
    expect(el("choices").hidden).toBe(true);
});

describe("#403 inline Agenda section", () => {
    it.each([
        false,
        true,
    ])("shows No agenda when nothing is chosen (explicit %s)", async (explicitNone) => {
        session[agendaPanelKey(7)] = { agendaIds: [], tabId: 7, explicitNone };
        await start();
        expect(el("title").textContent).toBe("No agenda");
        expect(el("title").tagName).toBe("H2");
        expect(el("no-agenda-hint").hidden).toBe(false);
        expect(el("change-agenda").textContent).toBe("Choose agenda");
        expect(el("choices").hidden).toBe(true);
        expect(el("recorder-controls").nextElementSibling).toBe(
            el("agenda-section"),
        );
        expect(el("agenda-section").contains(el("agenda-error"))).toBe(true);
        expect(matches).not.toHaveBeenCalled();
    });
    it.each([
        false,
        true,
    ])("marks No agenda Selected in the framed chooser (explicit %s)", async (explicitNone) => {
        session[agendaPanelKey(7)] = { agendaIds: [], tabId: 7, explicitNone };
        await start();
        el("change-agenda").click();
        await settle();
        expect(el("title").textContent).toBe("Choose agenda");
        expect(el("choice-list").lastElementChild).toBe(el("none"));
        expect(el("none").getAttribute("aria-checked")).toBe("true");
        expect(el("none").querySelector(".selected-label").textContent).toBe(
            "Selected",
        );
        expect(el("none").querySelector(".choice-radio")).not.toBeNull();
        el("none").click();
        await settle();
        expect(el("choices").hidden).toBe(true);
        expect(el("title").textContent).toBe("No agenda");
        expect(session[agendaPanelKey(7)].explicitNone).toBe(true);
    });
    it("keeps the current agenda selected and Cancel restores it without sending a choice", async () => {
        await start();
        el("change-agenda").click();
        await settle();
        expect(el("title").textContent).toBe("Change agenda");
        const selected = el("choice-list").querySelector(
            '[aria-checked="true"]',
        );
        expect(selected.textContent).toContain("Acme review");
        expect(selected.textContent).toContain("Selected");
        expect(el("none").getAttribute("aria-checked")).toBe("false");
        el("cancel-choice").click();
        expect(el("title").textContent).toBe("Acme review");
        expect(el("choices").hidden).toBe(true);
        expect(el("agenda").hidden).toBe(false);
        expect(chrome.runtime.sendMessage).not.toHaveBeenCalledWith(
            expect.objectContaining({ type: "select-agenda" }),
        );
        expect(chrome.storage.session.set).not.toHaveBeenCalled();
    });
    it("restores the recording's selected agenda when its chooser opens from the popup", async () => {
        session[agendaPanelKey(7)] = { agendaIds: [], tabId: 7, choose: true };
        session.recordingState = {
            state: "recording",
            sessionId: "session-one",
            tabId: 7,
            agendaId: "agenda-one",
        };
        await start();
        expect(el("title").textContent).toBe("Change agenda");
        expect(
            el("choice-list").querySelector('[aria-checked="true"]')
                .textContent,
        ).toContain("Acme review");
        expect(el("none").getAttribute("aria-checked")).toBe("false");
        el("cancel-choice").click();
        expect(el("title").textContent).toBe("Acme review");
        await chrome.storage.session.set({ recordingState: { state: "idle" } });
        await vi.advanceTimersByTimeAsync(15000);
        expect(el("title").textContent).toBe("Acme review");
        expect(chrome.runtime.sendMessage).not.toHaveBeenCalledWith(
            expect.objectContaining({ type: "select-agenda" }),
        );
    });
    it("hides tasks after Stop even when the agenda was already read-only", async () => {
        data.permissions.edit = false;
        await start();
        controlOptions.onState({
            state: "recording",
            sessionId: "session-one",
        });
        expect(el("task-section").hidden).toBe(false);
        controlOptions.onState({
            state: "recording",
            sessionId: "session-one",
            stopped: true,
        });
        expect(el("task-section").hidden).toBe(true);
        expect(el("after-hint").hidden).toBe(false);
        expect(el("points").querySelector(".status-icon")).not.toBeNull();
        controlOptions.onState({ state: "idle" });
        expect(el("task-section").hidden).toBe(false);
        expect(el("after-hint").hidden).toBe(true);
    });
    it("keeps the next meeting's agenda editable while the previous recording shows its notice about left-out screenshots", async () => {
        await start();
        const state = { state: "completed", stopped: true, tabId: null };
        const screenshots = { outcome: { omitted: { screenshotStalled: 1 } } };
        controlOptions.onState(state);
        expect(el("task-section").hidden).toBe(true);
        controlOptions.onState({ ...state, screenshots, tabId: 7 });
        expect(el("task-section").hidden).toBe(true);
        controlOptions.onState({ ...state, screenshots });
        expect(el("task-section").hidden).toBe(false);
        expect(el("after-hint").hidden).toBe(true);
        expect(el("change-agenda").hidden).toBe(false);
        expect(el("points").querySelector("input[type=checkbox]")).not.toBe(
            null,
        );
    });
    it("shows the empty window inside the list above No agenda", async () => {
        session[agendaPanelKey(7)] = { agendaIds: [], tabId: 7 };
        matches.mockResolvedValue([]);
        await start();
        el("change-agenda").click();
        await settle();
        expect(el("choice-list").firstElementChild.textContent).toBe(
            messages.agendaEmpty.message,
        );
        expect(el("choice-list").firstElementChild.nextElementSibling).toBe(
            el("none"),
        );
        expect(el("choice-list").textContent).toContain("24 hours");
        el("cancel-choice").click();
        expect(el("title").textContent).toBe("No agenda");
        expect(el("no-agenda-hint").hidden).toBe(false);
    });
    it("ignores a list arriving after Cancel", async () => {
        await start();
        let release;
        matches.mockImplementationOnce(
            () =>
                new Promise((resolve) => {
                    release = resolve;
                }),
        );
        el("change-agenda").click();
        await settle();
        el("cancel-choice").click();
        release([{ id: "late", title: "Late choice" }]);
        await settle();
        expect(el("title").textContent).toBe("Acme review");
        expect(el("choices").hidden).toBe(true);
        expect(el("choice-list").textContent).not.toContain("Late choice");
    });
    it("collapses immediately after selecting an agenda row without an Apply button", async () => {
        await start();
        el("change-agenda").click();
        await settle();
        el("choice-list").querySelector("button").click();
        await settle();
        expect(el("choices").hidden).toBe(true);
        expect(session[agendaPanelKey(7)]).toMatchObject({
            agendaIds: ["agenda-one"],
            choose: false,
            explicitNone: false,
        });
        expect(el("agenda").hidden).toBe(false);
        expect(el("cancel-choice").hidden).toBe(true);
    });
    it("keeps the presence notice visible while choosing and hides it during capture", async () => {
        data.recordingBy = [{ name: "Jitka Dvořáková", self: false }];
        await start();
        expect(controlOptions.idleNotice).toBe(el("colleague-recording"));
        el("change-agenda").click();
        await settle();
        expect(el("colleague-recording").hidden).toBe(false);
        expect(el("recorder-controls").hidden).toBe(false);
        controlOptions.onState({ state: "recording", sessionId: "one" });
        expect(el("colleague-recording").hidden).toBe(true);
    });
});

describe("#403 room states in the panel", () => {
    function enable() {
        settings.serverDefaults = { agendas: true, agendaRooms: 1 };
        settings.dataUseAcknowledgedAt = "now";
        settings.hasApiKey = true;
    }
    it("discards a room response when the negotiated format changes in flight", async () => {
        enable();
        settings.serverDefaults.agendaRoomIds = 1;
        session[agendaPanelKey(7)] = { agendaIds: [], tabId: 7 };
        chrome.runtime.sendMessage.mockImplementation(async (message) => {
            if (message.type !== "room-agendas")
                return { ok: true, retryAfterMs: 20000 };
            settings = {
                ...settings,
                serverDefaults: {
                    ...settings.serverDefaults,
                    agendaRoomIds: 0,
                },
            };
            return {
                ok: true,
                data: [{ id: "stale-agenda", roomBound: true }],
            };
        });
        await start();
        expect(request).not.toHaveBeenCalledWith("/stale-agenda");
        expect(controlOptions.agendaChoice()).toEqual({});
    });
    it("aborts restore before loading the old selection after a stale match", async () => {
        enable();
        chrome.runtime.sendMessage.mockImplementation(async ({ type }) => {
            if (type === "room-agendas") {
                settings = { ...settings, connectionId: "new-pairing" };
                return { ok: true, staleMatch: true, data: [] };
            }
            return { ok: true };
        });
        await start();
        expect(request).not.toHaveBeenCalled();
        expect(el("agenda").hidden).toBe(true);
    });

    it("discards detail when the pairing changes during the load", async () => {
        enable();
        chrome.runtime.sendMessage.mockImplementation(async ({ type }) =>
            type === "room-agendas"
                ? { ok: true, data: [] }
                : { ok: true, retryAfterMs: 60000 },
        );
        request.mockImplementationOnce(async () => {
            settings = { ...settings, connectionId: "new-pairing" };
            return structuredClone(data);
        });
        await start();
        expect(el("agenda").hidden).toBe(true);
    });

    it("backs off all room polls until Retry-After elapses", async () => {
        enable();
        session[agendaPanelKey(7)].agendaIds = [];
        let polls = 0;
        chrome.runtime.sendMessage.mockImplementation(async ({ type }) => {
            if (type !== "room-agendas") return { ok: true };
            polls++;
            return { ok: false, retryAfterMs: 45000 };
        });
        await start();
        await vi.advanceTimersByTimeAsync(44999);
        expect(polls).toBe(1);
        await vi.advanceTimersByTimeAsync(1);
        expect(polls).toBe(2);
    });

    it("renders a live agenda update during room-match backoff", async () => {
        enable();
        settings.serverDefaults.agendaLive = true;
        session[agendaPanelKey(7)] = { tabId: 7, agendaIds: [] };
        data.cursor = "4:standalone:idle";
        let roomMatches = 0;
        chrome.runtime.sendMessage.mockImplementation(async ({ type }) => {
            if (type !== "room-agendas")
                return { ok: true, retryAfterMs: 60_000 };
            roomMatches++;
            if (roomMatches === 2) return { ok: false, retryAfterMs: 40_000 };
            return { ok: true, data: [{ id: "agenda-one" }] };
        });

        await start();
        expect(el("title").textContent).toBe("Acme review");
        expect(roomMatches).toBe(1);
        await vi.advanceTimersByTimeAsync(15_000);
        expect(roomMatches).toBe(2);

        data.title = "Updated Acme review";
        await subscription.invalidate();
        expect(el("title").textContent).toBe("Updated Acme review");
        expect(request).toHaveBeenCalledWith(
            "/agenda-one?since=4%3Astandalone%3Aidle",
        );

        await vi.advanceTimersByTimeAsync(15_000);
        expect(roomMatches).toBe(2);
        request.mockClear();
        controlOptions.onTab({
            ...tab,
            url: "https://meet.google.com/aaa-bbbb-ccc",
        });
        await vi.advanceTimersByTimeAsync(24_999);
        expect(request).not.toHaveBeenCalled();
        expect(roomMatches).toBe(2);
        await vi.advanceTimersByTimeAsync(1);
        expect(roomMatches).toBe(3);
    });

    it("passes the current room result to the automatic chooser on each poll", async () => {
        enable();
        session[agendaPanelKey(7)].agendaIds = [];
        const rows = [{ id: "agenda-one" }, { id: "agenda-two" }];
        chrome.runtime.sendMessage.mockImplementation(async ({ type }) =>
            type === "room-agendas"
                ? { ok: true, data: rows }
                : { ok: true, retryAfterMs: 60000 },
        );
        await start();
        await vi.advanceTimersByTimeAsync(30000);
        expect(matches).toHaveBeenCalledTimes(3);
        for (const [, , options] of matches.mock.calls)
            expect(options.roomMatches).toEqual(rows);
    });
    it.each([
        ["stored", "one by one"],
        ["stored", "in a burst"],
        ["automatic", "one by one"],
        ["automatic", "in a burst"],
    ])("reloads the %s agenda on live changes arriving %s without matching the room again", async (selection, delivery) => {
        enable();
        settings.serverDefaults.agendaLive = true;
        data.cursor = "4:standalone:idle";
        if (selection === "automatic")
            session[agendaPanelKey(7)] = {
                tabId: 7,
                agendaIds: [],
                choose: false,
                roomAutomatic: true,
                agendaSource: "automatic",
            };
        let roomMatches = 0;
        chrome.runtime.sendMessage.mockImplementation(async ({ type }) => {
            if (type !== "room-agendas")
                return { ok: true, retryAfterMs: 60000 };
            roomMatches++;
            return {
                ok: true,
                data: [{ id: "agenda-one", roomBound: true }],
                restricted: false,
                invitations: [],
            };
        });
        await start();
        expect(roomMatches).toBe(1);
        expect(el("title").textContent).toBe("Acme review");
        request.mockClear();
        data.title = "Updated Acme review";

        if (delivery === "one by one")
            for (let change = 0; change < 20; change++)
                await subscription.invalidate();
        else
            await Promise.all(
                Array.from({ length: 20 }, () => subscription.invalidate()),
            );
        await settle();

        expect(roomMatches).toBe(1);
        expect(request).toHaveBeenCalledWith(
            "/agenda-one?since=4%3Astandalone%3Aidle",
        );
        expect(el("title").textContent).toBe("Updated Acme review");
        expect(controlOptions.agendaChoice()).toEqual({
            agendaId: "agenda-one",
        });
    });
    it.each([
        "https://acme.webex.com/wbxmjs/joinservice/sites/acme/meeting/download/abc123",
        "https://teams.microsoft.com/_#/call/abc",
        "https://zoom.us/j/01234567890",
    ])("keeps the agenda editable in a meeting on %s on a canonical-room server", async (url) => {
        enable();
        settings.serverDefaults.agendaRoomIds = 1;
        tab.url = url;

        await start();

        expect(
            el("points").querySelector("input[type=checkbox]"),
        ).not.toBeNull();
        expect(el("away-hint").hidden).toBe(true);
    });
    it("refreshes and sends presence in the Zoom room on a canonical-room server", async () => {
        enable();
        settings.serverDefaults.agendaRoomIds = 1;
        tab.url = "https://zoom.us/j/01234567890?pwd=example";
        chrome.runtime.sendMessage.mockImplementation(async (message) =>
            message.type === "room-agendas"
                ? { ok: true, data: [{ id: "agenda-one", roomBound: true }] }
                : { ok: true },
        );
        await start();
        expect(chrome.runtime.sendMessage).toHaveBeenCalledWith({
            type: "room-agendas",
            tabId: 7,
            matchScope: agendaMatchScope(settings),
            tabTarget: JSON.stringify(meetingTarget(tab.url)),
        });
        expect(chrome.runtime.sendMessage).toHaveBeenCalledWith({
            type: "room-presence",
            tabId: 7,
            roomCode: "zoom:01234567890",
            agendaId: null,
        });
        expect(el("title").textContent).toBe(data.title);
        await vi.advanceTimersByTimeAsync(60000);
        expect(
            chrome.runtime.sendMessage.mock.calls.filter(
                ([message]) => message.type === "room-presence",
            ),
        ).toHaveLength(2);
    });
    it("shows only the restricted heading when a room has no visible agenda", async () => {
        enable();
        session[agendaPanelKey(7)] = { tabId: 7, agendaIds: [], choose: false };
        chrome.runtime.sendMessage.mockImplementation(async (message) =>
            message.type === "room-agendas"
                ? { ok: true, data: [], restricted: true, invitations: [] }
                : { ok: true, retryAfterMs: 20000 },
        );
        await start();
        expect(el("title").textContent).toBe("Agenda is not shared with you");
        expect(el("no-agenda-hint").hidden).toBe(true);
        expect(el("recorder-controls").hidden).toBe(false);
        expect(request).not.toHaveBeenCalled();
        expect(cards.render).toHaveBeenLastCalledWith(
            expect.objectContaining({
                restricted: true,
                people: [],
                invitations: [],
            }),
        );
    });
    it("passes room invitations to the card without looking up the restricted agenda", async () => {
        enable();
        session[agendaPanelKey(7)] = { tabId: 7, agendaIds: [], choose: false };
        const invitation = {
            id: "share",
            agendaId: "hidden",
            title: "Acme planning",
            version: 0,
        };
        chrome.runtime.sendMessage.mockImplementation(async (message) =>
            message.type === "room-agendas"
                ? {
                      ok: true,
                      data: [],
                      restricted: true,
                      invitations: [invitation],
                  }
                : { ok: true, retryAfterMs: 20000 },
        );
        await start();
        expect(cards.render).toHaveBeenLastCalledWith(
            expect.objectContaining({ invitations: [invitation] }),
        );
        expect(request).not.toHaveBeenCalled();
        expect(el("title").hidden).toBe(true);
        expect(el("no-agenda-hint").hidden).toBe(true);
    });
    it("names a live room agenda's chooser and follows its automatic selection on polling", async () => {
        enable();
        data.own = false;
        session[agendaPanelKey(7)] = {
            tabId: 7,
            agendaIds: [],
            choose: false,
            roomAutomatic: true,
        };
        let id = "agenda-one";
        chrome.runtime.sendMessage.mockImplementation(async (message) =>
            message.type === "room-agendas"
                ? {
                      ok: true,
                      data: [
                          {
                              id,
                              chosenBy: [{ name: "Alex Rowan", self: false }],
                          },
                      ],
                      restricted: false,
                      invitations: [],
                  }
                : { ok: true, retryAfterMs: 20000 },
        );
        const base = request.getMockImplementation();
        request.mockImplementation((path, init) =>
            path.endsWith("/people")
                ? Promise.reject(
                      Object.assign(new Error("owner only"), { status: 404 }),
                  )
                : base(path, init),
        );
        await start();
        expect(el("room-chosen-by").textContent).toBe(
            "Chosen by Alex Rowan, who is recording this meeting",
        );
        id = data.id = "agenda-two";
        data.title = "Next planning";
        await vi.advanceTimersByTimeAsync(15000);
        expect(el("title").textContent).toBe("Next planning");
        expect(request).toHaveBeenCalledWith("/agenda-two");
    });
});

describe("#403 selection provenance", () => {
    function enable() {
        settings.serverDefaults = { agendas: true, agendaRooms: 1 };
        settings.dataUseAcknowledgedAt = "now";
        settings.hasApiKey = true;
    }
    it("preserves a panel selection inherited from an automatic context across format changes", async () => {
        enable();
        settings.serverDefaults.agendaRoomIds = 1;
        session[agendaPanelKey(7)] = {
            tabId: 7,
            agendaIds: ["agenda-one"],
            agendaSource: "panel",
            roomAutomatic: false,
            matchScope: agendaMatchScope(settings),
        };
        chrome.runtime.sendMessage.mockImplementation(async ({ type }) =>
            type === "room-agendas"
                ? { ok: true, data: [{ id: "agenda-two" }] }
                : { ok: true, retryAfterMs: 60000 },
        );
        await start();
        chrome.runtime.sendMessage.mockClear();
        const oldValue = settings.serverDefaults;
        const newValue = { ...oldValue, agendaRoomIds: 0 };
        settings = { ...settings, serverDefaults: newValue };
        for (const change of onChanges)
            change({ serverDefaults: { oldValue, newValue } }, "local");
        await settle();
        expect(controlOptions.agendaChoice()).toEqual({
            agendaId: "agenda-one",
        });
        const beats = chrome.runtime.sendMessage.mock.calls
            .map(([message]) => message)
            .filter(({ type }) => type === "room-presence");
        expect(beats.map(({ agendaId }) => agendaId)).toEqual(["agenda-one"]);
    });

    it("never publishes an agenda filled by a match when only an old panel source remains", async () => {
        enable();
        session[agendaPanelKey(7)] = {
            tabId: 7,
            agendaIds: [],
            agendaSource: "panel",
        };
        chrome.runtime.sendMessage.mockImplementation(async ({ type }) =>
            type === "room-agendas"
                ? { ok: true, data: [{ id: "agenda-one" }] }
                : { ok: true, retryAfterMs: 60000 },
        );
        await start();
        expect(chrome.runtime.sendMessage).toHaveBeenCalledWith(
            expect.objectContaining({ type: "room-presence", agendaId: null }),
        );
    });
    it("clears the Join selection before the first heartbeat in the new room", async () => {
        enable();
        settings.serverDefaults.agendaRoomIds = 1;
        session[agendaPanelKey(7)] = {
            tabId: 7,
            agendaIds: ["agenda-one"],
            agendaSource: "join",
            roomCode: "abc-defg-hij",
        };
        chrome.runtime.sendMessage.mockImplementation(async (message) =>
            message.type === "room-agendas"
                ? { ok: true, data: [] }
                : { ok: true, retryAfterMs: 20000 },
        );
        await start();
        expect(controlOptions.agendaChoice()).toEqual({
            agendaId: "agenda-one",
        });
        controlOptions.onTab({ id: 7, url: "https://zoom.us/j/123456789" });
        await vi.advanceTimersByTimeAsync(0);
        const zoomBeats = chrome.runtime.sendMessage.mock.calls
            .map(([message]) => message)
            .filter(
                (message) =>
                    message.type === "room-presence" &&
                    message.roomCode === "zoom:123456789",
            );
        expect(zoomBeats.length).toBeGreaterThan(0);
        expect(zoomBeats.every((message) => message.agendaId === null)).toBe(
            true,
        );
        expect(controlOptions.agendaChoice()).toEqual({});
    });
    it.each([
        { rows: [] },
        { rows: [{ id: "agenda-two" }] },
    ])("keeps an explicit Join selection when the room returns $rows", async ({
        rows,
    }) => {
        enable();
        session[agendaPanelKey(7)] = {
            tabId: 7,
            agendaIds: ["agenda-one"],
            agendaSource: "join",
            roomAutomatic: false,
        };
        chrome.runtime.sendMessage.mockImplementation(async (message) =>
            message.type === "room-agendas"
                ? { ok: true, data: rows, restricted: false, invitations: [] }
                : { ok: true, retryAfterMs: 20000 },
        );
        await start();
        await vi.advanceTimersByTimeAsync(60000);
        expect(controlOptions.agendaChoice()).toEqual({
            agendaId: "agenda-one",
        });
        expect(request).toHaveBeenCalledWith("/agenda-one");
        expect(request).not.toHaveBeenCalledWith("/agenda-two");
        expect(chrome.runtime.sendMessage).toHaveBeenCalledWith(
            expect.objectContaining({
                type: "room-presence",
                agendaId: "agenda-one",
            }),
        );
    });
    it("keeps the current recording's agenda ahead of automatic room matching", async () => {
        enable();
        session[agendaPanelKey(7)] = {
            tabId: 7,
            agendaIds: ["agenda-two"],
            roomAutomatic: true,
            agendaSource: "automatic",
        };
        session.recordingState = {
            state: "recording",
            tabId: 7,
            sessionId: "capture",
            agendaId: "agenda-one",
        };
        chrome.runtime.sendMessage.mockImplementation(async (message) =>
            message.type === "room-agendas"
                ? {
                      ok: true,
                      data: [{ id: "agenda-two" }],
                      restricted: false,
                      invitations: [],
                  }
                : { ok: true, retryAfterMs: 20000 },
        );
        await start();
        expect(controlOptions.agendaChoice()).toEqual({
            agendaId: "agenda-one",
        });
        expect(request).not.toHaveBeenCalledWith("/agenda-two");
    });
    it("does not reuse stale detail as the selection when an automatic match opens the chooser", async () => {
        enable();
        session[agendaPanelKey(7)] = {
            tabId: 7,
            agendaIds: ["agenda-one"],
            roomAutomatic: true,
        };
        let rows = [{ id: "agenda-one" }];
        chrome.runtime.sendMessage.mockImplementation(async (message) =>
            message.type === "room-agendas"
                ? { ok: true, data: rows, restricted: false, invitations: [] }
                : { ok: true, retryAfterMs: 20000 },
        );
        await start();
        rows = [{ id: "agenda-one" }, { id: "agenda-two" }];
        await vi.advanceTimersByTimeAsync(15000);
        expect(el("choices").hidden).toBe(false);
        expect(el("none").getAttribute("aria-checked")).toBe("true");
        expect(controlOptions.agendaChoice()).toEqual({});
        expect(
            chrome.runtime.sendMessage.mock.calls
                .filter(([message]) => message.type === "room-presence")
                .every(([message]) => message.agendaId === null),
        ).toBe(true);
    });
    it("two panels follow A through throttled A+B matches to B without rebinding A beyond the presence TTL", async () => {
        enable();
        const recorder = document.implementation.createHTMLDocument("Recorder");
        recorder.documentElement.innerHTML = html;
        session[agendaPanelKey(7)] = {
            tabId: 7,
            agendaIds: ["agenda-one"],
            agendaSource: "panel",
        };
        session[agendaPanelKey(8)] = {
            tabId: 8,
            agendaIds: [],
            roomAutomatic: true,
            agendaSource: "automatic",
            choose: false,
        };
        let liveAgenda = "agenda-one";
        const presence = new Map();
        chrome.runtime.sendMessage.mockImplementation(async (message) => {
            if (message.type === "room-presence") {
                const previous = presence.get(message.tabId);
                const retryAfterMs = previous
                    ? 20000 - (Date.now() - previous.at)
                    : 0;
                if (retryAfterMs > 0) return { ok: true, retryAfterMs };
                presence.set(message.tabId, {
                    agendaId: message.agendaId,
                    at: Date.now(),
                });
                return { ok: true, retryAfterMs: 0 };
            }
            if (message.type === "select-agenda") liveAgenda = message.agendaId;
            if (message.type === "room-agendas") {
                const ids = new Set(
                    [
                        liveAgenda,
                        ...[...presence.values()]
                            .filter((row) => Date.now() - row.at < 180000)
                            .map((row) => row.agendaId),
                    ].filter(Boolean),
                );
                return {
                    ok: true,
                    data: [...ids].map((id) => ({ id })),
                    restricted: false,
                    invitations: [],
                };
            }
            return { ok: true };
        });
        request.mockImplementation(async (path) => ({
            ...structuredClone(data),
            id: path.split("/")[1],
            title: path.includes("agenda-two")
                ? "Next planning"
                : "Acme review",
        }));
        await start(recorder, 7);
        tab = { ...tab, id: 8 };
        await start(document, 8);
        expect(el("title").textContent).toBe("Acme review");
        expect(presence.get(8).agendaId).toBeNull();
        recorder.getElementById("change-agenda").click();
        await settle();
        const next = [...recorder.querySelectorAll(".agenda-option")].find(
            (node) => node.textContent.includes("Other review"),
        );
        next.click();
        await settle();
        expect(presence.get(7).agendaId).toBe("agenda-one");
        expect(liveAgenda).toBe("agenda-two");
        await vi.advanceTimersByTimeAsync(15000);
        expect(el("choices").hidden).toBe(false);
        expect(el("choice-list").textContent).toContain("Other review");
        expect(presence.get(7).agendaId).toBe("agenda-one");
        await vi.advanceTimersByTimeAsync(5000);
        expect(presence.get(7).agendaId).toBe("agenda-two");
        await vi.advanceTimersByTimeAsync(10000);
        expect(el("title").textContent).toBe("Next planning");
        expect(el("choices").hidden).toBe(true);
        for (const interval of [180000, 300000]) {
            await vi.advanceTimersByTimeAsync(interval);
            expect(el("title").textContent).toBe("Next planning");
            expect(el("choices").hidden).toBe(true);
            expect(presence.get(8).agendaId).toBeNull();
            expect(presence.get(7).agendaId).toBe("agenda-two");
        }
        expect(
            chrome.runtime.sendMessage.mock.calls
                .filter(
                    ([message]) =>
                        message.type === "room-presence" && message.tabId === 8,
                )
                .every(([message]) => message.agendaId === null),
        ).toBe(true);
    });
    it.each([
        false,
        true,
    ])("keeps reconciling an automatic chooser until a singleton matches (initial %s)", async (initial) => {
        enable();
        session[agendaPanelKey(7)] = {
            tabId: 7,
            agendaIds: initial ? ["agenda-one", "agenda-two"] : ["agenda-one"],
            choose: initial,
            roomAutomatic: true,
            agendaSource: "automatic",
        };
        let rows = initial
            ? [{ id: "agenda-one" }, { id: "agenda-two" }]
            : [{ id: "agenda-one" }];
        chrome.runtime.sendMessage.mockImplementation(async (message) =>
            message.type === "room-agendas"
                ? { ok: true, data: rows, restricted: false, invitations: [] }
                : { ok: true, retryAfterMs: 20000 },
        );
        request.mockImplementation(async (path) => ({
            ...structuredClone(data),
            id: path.split("/")[1],
            title: path.includes("agenda-two")
                ? "Next planning"
                : "Acme review",
        }));
        await start();
        rows = [{ id: "agenda-one" }, { id: "agenda-two" }];
        await vi.advanceTimersByTimeAsync(15000);
        expect(el("choices").hidden).toBe(false);
        rows = [{ id: "agenda-two" }];
        await vi.advanceTimersByTimeAsync(8 * 60000);
        expect(el("choices").hidden).toBe(true);
        expect(el("title").textContent).toBe("Next planning");
        expect(request).toHaveBeenCalledWith("/agenda-two");
        expect(
            chrome.runtime.sendMessage.mock.calls
                .filter(([message]) => message.type === "room-presence")
                .every(([message]) => message.agendaId === null),
        ).toBe(true);
    });
    it.each([
        "manual chooser",
        "explicit selection",
    ])("preserves a %s when automatic room matches change", async (mode) => {
        enable();
        session[agendaPanelKey(7)] = {
            tabId: 7,
            agendaIds: ["agenda-one"],
            roomAutomatic: true,
            agendaSource: "automatic",
        };
        let rows = [{ id: "agenda-one" }];
        chrome.runtime.sendMessage.mockImplementation(async (message) =>
            message.type === "room-agendas"
                ? { ok: true, data: rows, restricted: false, invitations: [] }
                : { ok: true, retryAfterMs: 20000 },
        );
        await start();
        el("change-agenda").click();
        await settle();
        if (mode === "explicit selection") {
            el("choice-list").querySelector("button").click();
            await settle();
        }
        rows = [{ id: "agenda-two" }];
        await vi.advanceTimersByTimeAsync(8 * 60000);
        expect(el("choices").hidden).toBe(mode === "explicit selection");
        expect(request).not.toHaveBeenCalledWith("/agenda-two");
        if (mode === "explicit selection")
            expect(el("title").textContent).toBe("Acme review");
    });
});

describe("a recording keeps its agenda past the Calendar end", () => {
    let rows;
    function enable() {
        settings.serverDefaults = { agendas: true, agendaRooms: 1 };
        settings.dataUseAcknowledgedAt = "now";
        settings.hasApiKey = true;
        chrome.runtime.sendMessage.mockImplementation(async (message) =>
            message.type === "room-agendas"
                ? { ok: true, data: rows, restricted: false, invitations: [] }
                : { ok: true, retryAfterMs: 20000 },
        );
    }
    function automatic(agendaIds) {
        session[agendaPanelKey(7)] = {
            tabId: 7,
            agendaIds,
            choose: false,
            roomAutomatic: true,
            agendaSource: "automatic",
        };
    }
    function record(state = "recording") {
        session.recordingState = {
            state,
            tabId: 7,
            agendaId: null,
            meetingTarget: meetingTarget(tab.url),
        };
    }
    function changeRecording(state) {
        session.recordingState = { ...session.recordingState, state };
        for (const onChange of onChanges)
            onChange(
                { recordingState: { newValue: session.recordingState } },
                "session",
            );
    }

    it.each([
        ["matched while the panel was open", []],
        ["of a panel reopened from the toolbar", ["agenda-one"]],
    ])("keeps the agenda %s when the room match empties and then moves to the next meeting", async (_label, agendaIds) => {
        enable();
        automatic(agendaIds);
        record();
        rows = agendaIds.length ? [] : [{ id: "agenda-one" }];
        await start();
        expect(el("title").textContent).toBe("Acme review");
        rows = [];
        await vi.advanceTimersByTimeAsync(15000);
        expect(el("title").textContent).toBe("Acme review");
        expect(el("agenda").hidden).toBe(false);
        rows = [{ id: "agenda-two" }];
        await vi.advanceTimersByTimeAsync(60000);
        expect(el("title").textContent).toBe("Acme review");
        expect(request).not.toHaveBeenCalledWith("/agenda-two");
        expect(controlOptions.agendaChoice()).toEqual({
            agendaId: "agenda-one",
        });
    });

    it("keeps the agenda through finalizing and releases it to room matching when the recording ends", async () => {
        enable();
        automatic([]);
        record();
        rows = [{ id: "agenda-one" }];
        await start();
        rows = [];
        changeRecording("finalizing");
        await vi.advanceTimersByTimeAsync(15000);
        expect(el("title").textContent).toBe("Acme review");
        changeRecording("idle");
        await vi.advanceTimersByTimeAsync(15000);
        expect(el("title").textContent).toBe(t("agendaNone"));
    });

    it("releases the agenda when the recorded tab moves to another room", async () => {
        enable();
        automatic(["agenda-one"]);
        record();
        rows = [{ id: "agenda-one" }];
        await start();
        expect(el("title").textContent).toBe("Acme review");
        rows = [];
        controlOptions.onTab({
            ...tab,
            url: "https://meet.google.com/xyz-abcd-efg",
        });
        await vi.advanceTimersByTimeAsync(15000);
        expect(el("title").textContent).toBe(t("agendaNone"));
    });

    it.each([
        ["another tab's recording", { tabId: 9 }],
        ["a recording with No agenda chosen", { agendaExplicit: true }],
    ])("does not hold the agenda of %s", async (_label, patch) => {
        enable();
        automatic([]);
        record();
        Object.assign(session.recordingState, patch);
        rows = [{ id: "agenda-one" }];
        await start();
        rows = [];
        await vi.advanceTimersByTimeAsync(15000);
        expect(el("title").textContent).toBe(t("agendaNone"));
    });
});

it("keeps the last agenda readable offline and reconnects its stream on recovery", async () => {
    settings.serverDefaults = { agendaLive: true };
    await start();
    expect(el("points").querySelector("input[type=checkbox]")).not.toBeNull();
    expect(subscribe).toHaveBeenCalledTimes(1);
    controlOptions.onConnection(true);
    expect(disconnect).toHaveBeenCalledTimes(1);
    expect(el("agenda").hidden).toBe(false);
    expect(el("points").textContent).toContain("Schedule");
    expect(el("points").querySelector("input[type=checkbox]")).toBeNull();
    expect(el("change-agenda").disabled).toBe(true);
    expect(el("away-hint").textContent).toBe(t("agendaConnectionReadOnly"));
    const calls = request.mock.calls.length;
    await vi.advanceTimersByTimeAsync(15_000);
    expect(request).toHaveBeenCalledTimes(calls);
    data.title = "Acme review updated";
    controlOptions.onConnection(false);
    await settle();
    expect(el("title").textContent).toBe("Acme review updated");
    expect(el("points").querySelector("input[type=checkbox]")).not.toBeNull();
    expect(subscribe).toHaveBeenCalledTimes(2);
});

it.each([
    true,
    false,
])("keeps an unsent collaborative note offline (access restored: %s)", async (allowed) => {
    settings.serverDefaults = { agendaText: 1 };
    data.textProtocol = 1;
    const doc = new Y.Doc();
    const ytext = doc.getText("text");
    const response = {
        field: "point:p1:note",
        get update() {
            return Buffer.from(Y.encodeStateAsUpdate(doc)).toString("base64");
        },
        get stateVector() {
            return Buffer.from(Y.encodeStateVector(doc)).toString("base64");
        },
        version: 1,
    };
    let online = true;
    let fail = false;
    const base = request.getMockImplementation();
    const send = vi.fn((body) => {
        if (!online) throw connectionError("network");
        Y.applyUpdate(doc, Buffer.from(JSON.parse(body).update, "base64"));
        data.points[0].note = ytext.toString();
        return response;
    });
    request.mockImplementation(async (path, init) => {
        if (fail)
            throw Object.assign(new Error("Forbidden"), {
                kind: "server",
                status: 403,
            });
        if (path.endsWith("/text")) return send(init.body);
        if (path.includes("/text?")) return response;
        return base(path, init);
    });
    await start();
    el("points").querySelector(".note-icon").click();
    const note = el("points").querySelector(
        'textarea[data-field="point:p1:note"]',
    );
    await settle();
    note.value = "Keep this draft";
    note.dispatchEvent(new Event("input"));
    online = false;
    await vi.advanceTimersByTimeAsync(250);
    expect(send).toHaveBeenCalledTimes(1);
    controlOptions.onConnection(true);
    expect(el("points").querySelector("textarea")).toBeNull();
    expect(el("points").textContent).toContain("Keep this draft");
    expect(el("away-hint").textContent).toBe(t("agendaDraftWaiting"));
    await vi.advanceTimersByTimeAsync(30_000);
    expect(send).toHaveBeenCalledTimes(1);

    online = true;
    fail = !allowed;
    controlOptions.onConnection(false);
    await settle();
    if (allowed) {
        expect(send).toHaveBeenCalledTimes(2);
        expect(ytext.toString()).toBe("Keep this draft");
        expect(el("points").textContent).toContain("Keep this draft");
    } else {
        expect(send).toHaveBeenCalledTimes(1);
        expect(el("agenda").hidden).toBe(true);
        expect(el("agenda-error").hidden).toBe(false);
        expect(el("status").textContent).toBe(t("agendaDraftLost"));
    }
    doc.destroy();
});

it.each([
    false,
    true,
])("flushes the old agenda draft before following a new automatic match (transient failure: %s)", async (transientFailure) => {
    settings.serverDefaults = { agendas: true, agendaText: 1, agendaRooms: 1 };
    settings.dataUseAcknowledgedAt = "now";
    settings.hasApiKey = true;
    data.textProtocol = 1;
    session[agendaPanelKey(7)].roomAutomatic = true;
    let matchId = "agenda-one";
    chrome.runtime.sendMessage.mockImplementation(async ({ type }) =>
        type === "room-agendas"
            ? {
                  ok: true,
                  data: [{ id: matchId }],
                  restricted: false,
                  invitations: [],
              }
            : { ok: true, retryAfterMs: 30_000 },
    );
    const doc = new Y.Doc();
    const state = () => ({
        field: "point:p1:note",
        update: Buffer.from(Y.encodeStateAsUpdate(doc)).toString("base64"),
        stateVector: Buffer.from(Y.encodeStateVector(doc)).toString("base64"),
        version: 1,
    });
    let refuse = transientFailure;
    const persistDraft = vi.fn((body) => {
        if (refuse)
            throw Object.assign(new Error("Try again"), { status: 503 });
        Y.applyUpdate(doc, Buffer.from(JSON.parse(body).update, "base64"));
        return state();
    });
    request.mockImplementation(async (path, init) => {
        if (path.startsWith("/agenda-two"))
            return {
                ...structuredClone(data),
                id: "agenda-two",
                title: "Next planning",
            };
        if (path.endsWith("/text")) return persistDraft(init.body);
        if (path.includes("/text?")) return state();
        return structuredClone(data);
    });
    try {
        await start();
        el("points").querySelector(".note-icon").click();
        await settle();
        const note = el("points").querySelector("textarea");
        note.value = "Save this to the first agenda";
        note.dispatchEvent(new Event("input"));
        controlOptions.onConnection(true);
        await settle();
        matchId = "agenda-two";
        controlOptions.onConnection(false);
        await settle();
        if (transientFailure) {
            expect(el("title").textContent).toBe("Acme review");
            expect(el("points").textContent).toContain(
                "Save this to the first agenda",
            );
            expect(el("status").textContent).not.toBe(t("agendaDraftLost"));
            refuse = false;
            el("retry").click();
            await settle();
        }
        expect(doc.getText("text").toString()).toBe(
            "Save this to the first agenda",
        );
        expect(el("title").textContent).toBe("Next planning");
        expect(el("agenda-error").hidden).toBe(true);
        expect(
            request.mock.calls.findIndex(
                ([path]) => path === "/agenda-one/text",
            ),
        ).toBeLessThan(
            request.mock.calls.findIndex(([path]) => path === "/agenda-two"),
        );
    } finally {
        doc.destroy();
    }
});
