// @vitest-environment jsdom
import {
    act,
    render as baseRender,
    cleanup,
    fireEvent,
    screen,
    waitFor,
} from "@testing-library/react";
import type { TranslationValues } from "use-intl";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { ConfirmDialogProvider } from "@/components/confirm-dialog";
import {
    AgendaBody,
    type AgendaVariant,
} from "@/components/meetings/agenda-body";
import { MeetingRow } from "@/components/meetings/meeting-row";
import type { MeetingDetail } from "@/components/meetings/types";
import type { ErrorCode } from "@/lib/errors";
import { translatedSourceMessage } from "@/lib/i18n/messages";
import {
    agendaTextBase64,
    agendaTextBytes,
    createAgendaTextDoc,
    materializeAgendaText,
} from "@/lib/meetings/text-model";
import { at, detail, point, row, task } from "./ui-fixtures";

const { toastError, replace } = vi.hoisted(() => ({
    toastError: vi.fn(),
    replace: vi.fn(),
}));
vi.mock("next/navigation", () => ({ useRouter: () => ({ replace }) }));
vi.mock("next-intl", () => ({
    useExtracted: () => (text: string, values?: TranslationValues) =>
        translatedSourceMessage("en", text, values),
    useLocale: () => "en",
    useFormatter: () => ({
        dateTime: (value: Date) => value.toISOString().slice(0, 16),
        number: String,
    }),
}));
vi.mock("sonner", () => ({ toast: { error: toastError, success: vi.fn() } }));
let server: MeetingDetail;
function render(ui: Parameters<typeof baseRender>[0]) {
    return baseRender(ui, { wrapper: ConfirmDialogProvider });
}
const fetchMock = vi.fn();
beforeEach(() => {
    vi.stubGlobal(
        "ResizeObserver",
        class {
            observe() {}
            unobserve() {}
            disconnect() {}
        },
    );
    Element.prototype.scrollIntoView = vi.fn();
    window.localStorage.clear();
    server = detail();
    vi.stubGlobal("fetch", fetchMock);
    fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
        if (init?.method === "PATCH") {
            const body = JSON.parse(String(init.body));
            if (url.includes("/api/tasks/"))
                server = {
                    ...server,
                    version: server.version + 1,
                    tasks: server.tasks.map((entry) => ({
                        ...entry,
                        status: body.status ?? entry.status,
                    })),
                };
            else if (url.includes("/points/"))
                server = {
                    ...server,
                    version: server.version + 1,
                    points: server.points.map((entry) =>
                        entry.id ===
                        decodeURIComponent(url.split("/").at(-1) ?? "")
                            ? {
                                  ...entry,
                                  ...(body.discussed !== undefined
                                      ? {
                                            discussedAt: body.discussed
                                                ? at
                                                : null,
                                        }
                                      : {}),
                                  ...(body.note !== undefined
                                      ? { note: body.note }
                                      : {}),
                                  version: entry.version + 1,
                              }
                            : entry,
                    ),
                };
            else
                server = {
                    ...server,
                    state: body.state ?? server.state,
                    version: server.version + 1,
                };
            return Response.json({ success: true });
        }
        if (url.endsWith("/suggestions"))
            return Response.json(
                {
                    error: "Agenda suggestions are not available yet",
                    code: "CONFLICT",
                },
                { status: 409 },
            );
        return Response.json(server);
    });
});
afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    vi.clearAllMocks();
});

it.each([
    ["planned", "Preparing"],
    ["live", "In progress"],
    ["held", "Agenda without recording"],
] as const)("renders the %s row state and opens the agenda", (state, label) => {
    const onSelect = vi.fn();
    render(
        <MeetingRow meeting={row({ state })} selected onSelect={onSelect} />,
    );
    expect(screen.getByText(label)).toBeTruthy();
    fireEvent.click(screen.getByRole("button"));
    expect(onSelect).toHaveBeenCalledWith("agenda");
    expect(screen.getByRole("button").getAttribute("aria-pressed")).toBe(
        "true",
    );
});

it.each([
    "planned",
    "live",
    "held",
] as const)("labels an absorbed %s row as recorded and opens its meeting link", (state) => {
    const onSelect = vi.fn();
    render(
        <MeetingRow
            meeting={row({
                state,
                recordingItemId: "recording",
                liveStartedAt: at,
            })}
            selected={false}
            onSelect={onSelect}
        />,
    );
    expect(screen.getByText("Recorded")).toBeTruthy();
    for (const label of [
        "Preparing",
        "In progress",
        "Agenda without recording",
    ])
        expect(screen.queryByText(label)).toBeNull();
    fireEvent.click(screen.getByRole("button"));
    expect(onSelect).toHaveBeenCalledWith("agenda");
});

describe.each([
    "meeting",
    "live",
    "recording",
] as const)("shared agenda body: %s", (variant: AgendaVariant) => {
    async function mount(overrides: Partial<MeetingDetail> = {}) {
        server = detail({
            state: variant === "live" ? "live" : "planned",
            liveStartedAt: variant === "live" ? at : null,
            ...(variant === "recording"
                ? {
                      recordingItemId: "recording",
                      permissions: { view: true, edit: false, manage: false },
                  }
                : {}),
            invitees: [{ name: "Jitka Dvořáková" }, { name: "Dana Nováková" }],
            tasks: [
                task("Other task", "Alex Example"),
                task("Unassigned task", null),
                task("Invited task", "Jitka Dvořáková", {
                    note: "Assignee update",
                }),
            ],
            points: [point("Discuss this")],
            ...overrides,
        });
        const view = render(
            <AgendaBody
                id="agenda"
                variant={variant}
                initial={server}
                userId="owner"
            />,
        );
        await act(async () => {});
        return view;
    }
    it("links point text, point notes, task text and both kinds of task notes", async () => {
        await mount({
            points: [
                point("p", {
                    text: "Point https://example.com/point",
                    note: "Point note www.example.com/point-note",
                }),
            ],
            tasks: [
                task("t", null, {
                    text: "Task http://example.com/task",
                    note: "Task note https://example.com/task-note",
                    agendaNote: "Meeting note https://example.com/meeting-note",
                }),
            ],
        });
        for (const path of [
            "point",
            "point-note",
            "task",
            "task-note",
            "meeting-note",
        ]) {
            const link = screen.getByRole<HTMLAnchorElement>("link", {
                name: `example.com/${path}`,
            });
            expect(link.target).toBe("_blank");
            expect(link.rel).toBe("noopener noreferrer");
        }
        expect(
            fetchMock.mock.calls.some(
                ([, init]) =>
                    init?.method === "PATCH" || init?.method === "POST",
            ),
        ).toBe(false);
    });
    it("counts only top-level points and their own discussed state", async () => {
        await mount({
            points: [
                point("First", { discussedAt: at }),
                point("Second", { position: 1 }),
                point("Second child", {
                    parentId: "Second",
                    discussedAt: at,
                }),
                point("Another child", { parentId: "Second", position: 1 }),
                point("Third", { position: 2 }),
            ],
        });
        if (variant === "recording") {
            const section = screen
                .getByRole("heading", { name: "2 · Discussion points" })
                .closest("section");
            expect(section?.querySelector("footer")).toBeNull();
            expect(section?.querySelector("[data-workflow-widget]")).toBeNull();
            expect(screen.getByLabelText("Discussed: First")).toHaveProperty(
                "checked",
                true,
            );
            expect(screen.getByLabelText("Discussed: Second")).toHaveProperty(
                "checked",
                false,
            );
        } else {
            const widget = screen
                .getByRole("heading", { name: "2 · Discussion points" })
                .closest("[data-workflow-widget]");
            expect(widget?.querySelector("header h2")?.textContent).toBe(
                "2 · Discussion points",
            );
            expect(widget?.querySelector("footer")?.textContent).toContain(
                variant === "meeting" ? "3 points" : "1 of 3 discussed",
            );
        }
        if (variant === "live") {
            expect(
                screen
                    .getByRole("progressbar", { name: "Discussed 1 of 3" })
                    .getAttribute("aria-valuenow"),
            ).toBe("33");
            expect(screen.queryByText(/tasks? changed$/)).toBeNull();
            expect(
                screen
                    .getByText("0 changed during the meeting")
                    .closest("footer"),
            ).toBeTruthy();
        }
    });
    it("groups invitees first, other assignees next and unassigned last; shows taskless invitees", async () => {
        await mount();
        const headings = screen
            .getAllByRole("heading", { level: 3 })
            .filter(
                (element) =>
                    !["1 · Tasks by person", "2 · Discussion points"].includes(
                        element.textContent ?? "",
                    ),
            );
        const names = headings.map((element) => element.textContent);
        expect(names[0]).toContain("Jitka Dvořáková");
        expect(names[1]).toContain("Alex Example");
        expect(headings[1].parentElement?.textContent).toContain("Not invited");
        expect(names[2]).toContain("No assignee");
        expect(
            screen.getByText("Invitees without tasks: Dana Nováková"),
        ).toBeTruthy();
        expect(screen.getByText("Assignee update")).toBeTruthy();
    });
    it.each([
        ["2026-11-03T11:00:00.000Z", at, "Status editor", "2026-11-03T11:00"],
        [at, "2026-11-03T11:00:00.000Z", "Agenda editor", "2026-11-03T11:00"],
        [at, at, "Agenda editor", "2026-11-03T10:00"],
        [at, undefined, "Status editor", "2026-11-03T10:00"],
        [null, at, "Agenda editor", "2026-11-03T10:00"],
        [null, undefined, null, null],
    ])("attributes the latest task change with its matching actor and timestamp (%s, %s)", async (statusChangedAt, agendaUpdatedAt, name, time) => {
        await mount({
            authors: [
                { id: "status-editor", name: "Status editor" },
                { id: "agenda-editor", name: "Agenda editor" },
            ],
            tasks: [
                task("Follow up", null, {
                    statusChangedAt: statusChangedAt ?? null,
                    statusChangedByUserId: "status-editor",
                    agendaUpdatedAt: agendaUpdatedAt ?? undefined,
                    agendaUpdatedByUserId: "agenda-editor",
                }),
            ],
        });
        if (name && variant !== "live")
            expect(
                screen.getByText(`Changed by ${name} at ${time}`),
            ).toBeTruthy();
        else expect(screen.queryByText(/^Changed by /)).toBeNull();
    });
    it("keeps read-only controls out of the recording variant and offers correct live/preparation actions", async () => {
        await mount();
        if (variant === "recording") {
            expect(
                screen.queryByRole("button", { name: "Start meeting" }),
            ).toBeNull();
            expect(
                screen.queryByRole("button", { name: /Remove .* from agenda/ }),
            ).toBeNull();
            expect(screen.queryByLabelText("Discussion point")).toBeNull();
            expect(
                screen.getByLabelText("Discussed: Discuss this"),
            ).toHaveProperty("disabled", true);
        } else if (variant === "live") {
            expect(
                screen.getByRole("button", { name: "End meeting" }),
            ).toBeTruthy();
            await act(async () =>
                fireEvent.click(
                    screen.getByLabelText("Discussed: Discuss this"),
                ),
            );
            await waitFor(() =>
                expect(
                    screen.getByLabelText("Discussed: Discuss this"),
                ).toHaveProperty("checked", true),
            );
            expect(fetchMock).toHaveBeenCalledWith(
                expect.stringContaining("/points/Discuss%20this"),
                expect.objectContaining({
                    method: "PATCH",
                    body: expect.stringContaining('"discussed":true'),
                }),
            );
        } else {
            await act(async () =>
                fireEvent.click(
                    screen.getByRole("button", { name: "Start meeting" }),
                ),
            );
            await waitFor(() =>
                expect(
                    screen.getByRole("button", { name: "End meeting" }),
                ).toBeTruthy(),
            );
        }
    });
    it("uses the checkbox and the existing task route to complete live tasks", async () => {
        await mount();
        expect(screen.queryByRole("button", { name: "Done" })).toBeNull();
        expect(
            screen.queryByRole("button", { name: "Add older tasks…" }) !== null,
        ).toBe(variant === "meeting");
        expect(
            screen.queryByText("Older unfinished tasks in these folders"),
        ).toBeNull();
        if (variant !== "live") return;
        await act(async () =>
            fireEvent.click(
                screen.getAllByRole("checkbox", { name: "Done" })[0],
            ),
        );
        expect(fetchMock).toHaveBeenCalledWith(
            expect.stringContaining("/api/tasks/"),
            expect.objectContaining({
                method: "PATCH",
                body: expect.stringContaining('"status":"done"'),
            }),
        );
        expect(screen.queryByRole("textbox", { name: "Note" })).toBeNull();
    });
    it.each([
        "planned",
        "live",
        "held",
    ] as const)("shows an unpublished recording notice and a read-only %s agenda", async (state) => {
        await mount({
            state,
            recordingItemId: "recording",
            attachedRecording: { visible: false },
            redirectTo: null,
            permissions: { view: true, edit: false, manage: false },
            aiSuggestions: { available: false, reason: null },
        });
        expect(
            screen.getByText(
                "This agenda went with the recording. You'll see the recording once its author shares it.",
            ),
        ).toBeTruthy();
        expect(screen.getByText("Discuss this")).toBeTruthy();
        expect(screen.getByLabelText("Discussed: Discuss this")).toHaveProperty(
            "disabled",
            true,
        );
        for (const name of [
            "Start meeting",
            "End meeting",
            "Draft agenda",
            "Attach recording…",
            "Done",
        ])
            expect(screen.queryByRole("button", { name })).toBeNull();
        expect(screen.queryByLabelText("Discussion point")).toBeNull();
        expect(
            screen.queryByText(/The meeting ended without a recording/),
        ).toBeNull();
        expect(replace).not.toHaveBeenCalled();
    });
    it("opens a visible recording through the server redirect", async () => {
        await mount({
            recordingItemId: "recording",
            attachedRecording: { visible: true },
            redirectTo: "/dashboard?recording=recording&view=org",
            permissions: { view: true, edit: false, manage: false },
        });
        if (variant === "recording") expect(replace).not.toHaveBeenCalled();
        else
            expect(replace).toHaveBeenCalledWith(
                "/dashboard?recording=recording&view=org",
            );
        expect(
            screen.queryByText(/This agenda went with the recording/),
        ).toBeNull();
        expect(
            screen.queryByRole("button", { name: "Draft agenda" }),
        ).toBeNull();
    });
});
it("keeps live parent and child checkboxes independent of the top-level counters", async () => {
    server = detail({
        state: "live",
        liveStartedAt: at,
        points: [
            point("First"),
            point("Second", { position: 1 }),
            point("Child", { parentId: "Second" }),
            point("Sibling", { parentId: "Second", position: 1 }),
            point("Third", { position: 2 }),
        ],
    });
    render(
        <AgendaBody
            id="agenda"
            variant="live"
            initial={server}
            userId="owner"
        />,
    );
    for (const [name, discussed] of [
        ["Child", 0],
        ["Second", 1],
        ["Second", 0],
    ] as const) {
        await act(async () =>
            fireEvent.click(screen.getByLabelText(`Discussed: ${name}`)),
        );
        expect(
            screen.getByText(`${discussed} of 3 discussed`).closest("footer"),
        ).toBeTruthy();
        expect(
            screen
                .getByRole("progressbar", {
                    name: `Discussed ${discussed} of 3`,
                })
                .getAttribute("aria-valuenow"),
        ).toBe(discussed ? "33" : "0");
        expect(screen.getByLabelText("Discussed: Child")).toHaveProperty(
            "checked",
            true,
        );
        expect(screen.getByLabelText("Discussed: Sibling")).toHaveProperty(
            "checked",
            false,
        );
    }
});
it("offers the live checklist and append, then restores structural controls after ending", async () => {
    server = detail({
        state: "live",
        liveStartedAt: at,
        points: [
            point("Discussed topic", { discussedAt: at }),
            point("Upcoming topic", { position: 4 }),
        ],
        tasks: [
            task("Grouped", null, { canFollow: true }),
            task("Placed", null, {
                blockPointId: "Upcoming topic",
                blockPosition: 0,
            }),
            task("Removed", null, { removedAt: at }),
        ],
    });
    const fetch = fetchMock.getMockImplementation();
    fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
        if (url.endsWith("/points") && init?.method === "POST") {
            const added = point("Raised today", {
                position: 5,
                origin: "live",
            });
            server = {
                ...server,
                points: [...server.points, added],
                version: server.version + 1,
            };
            return Response.json(added);
        }
        return fetch?.(url, init);
    });
    const { container } = render(
        <AgendaBody
            id="agenda"
            variant="live"
            initial={server}
            userId="owner"
        />,
    );
    fireEvent.click(
        screen.getByRole("button", { name: "Expand tasks by person" }),
    );
    const lockedControls = [
        "Drag point",
        "Move point up",
        "Move point down",
        "Indent point",
        "Outdent point",
        "Remove point",
        "Drag task",
        "Move task up",
        "Move task down",
        "Drag tasks: No assignee",
        "Remove Grouped from agenda",
        "Block task actions for Placed",
        "Restore",
        "Drop",
        "Change task source",
        "Agenda settings",
        "Draft agenda",
        "Add older tasks…",
        "Follow",
    ];
    expect(
        screen.queryByRole("textbox", { name: "Discussion point" }),
    ).toBeNull();
    for (const name of lockedControls)
        expect(screen.queryByRole("button", { name })).toBeNull();
    expect(container.querySelector("[draggable=true]")).toBeNull();
    expect(
        screen
            .getByRole("group", { name: "Upcoming topic" })
            .hasAttribute("tabindex"),
    ).toBe(false);
    expect(screen.getByLabelText("Discussed: Discussed topic")).toHaveProperty(
        "checked",
        true,
    );
    expect(screen.queryByRole("textbox", { name: "Point note" })).toBeNull();
    expect(
        screen.getAllByRole("button", { name: /^Add a note to / }),
    ).toHaveLength(2);
    expect(screen.getAllByRole("checkbox", { name: "Done" })).toHaveLength(3);
    expect(
        screen.getAllByRole("button", { name: "Meeting note" }),
    ).toHaveLength(3);
    expect(screen.getByText("Discussed 1 of 2")).toBeTruthy();
    expect(
        screen
            .getByRole("progressbar", { name: "Discussed 1 of 2" })
            .getAttribute("aria-valuenow"),
    ).toBe("50");

    fireEvent.click(screen.getByRole("button", { name: "Add a point…" }));
    const draft = screen.getByRole("textbox", { name: "New discussion point" });
    expect(fireEvent.keyDown(draft, { key: "Tab" })).toBe(true);
    expect(fireEvent.keyDown(draft, { key: "Tab", shiftKey: true })).toBe(true);
    fireEvent.change(draft, { target: { value: "Raised today" } });
    await act(async () => fireEvent.keyDown(draft, { key: "Enter" }));
    expect(fetchMock).toHaveBeenCalledWith(
        "/api/meetings/agenda/points",
        expect.objectContaining({
            method: "POST",
            body: JSON.stringify({ text: "Raised today" }),
        }),
    );
    expect(screen.getByText("Added during the meeting")).toBeTruthy();
    expect(
        screen
            .getByRole("progressbar", { name: "Discussed 1 of 3" })
            .getAttribute("aria-valuenow"),
    ).toBe("33");

    await act(async () =>
        fireEvent.click(screen.getByRole("button", { name: "End meeting" })),
    );
    expect(screen.queryByRole("progressbar")).toBeNull();
    expect(
        screen.getAllByRole("textbox", { name: "Discussion point" }),
    ).toHaveLength(3);
    for (const name of lockedControls)
        expect(screen.getAllByRole("button", { name }).length).toBeGreaterThan(
            0,
        );
});

it("keeps the owner's direct-task audience label and only the status control while live", () => {
    server = detail({
        state: "live",
        liveStartedAt: at,
        tasks: [
            task("Follow up", "Dana Nováková", {
                source: "direct",
                recordingId: null,
                assignedBy: "Owner Example",
                canEdit: true,
                canClose: true,
            }),
        ],
    });
    render(<AgendaBody id="agenda" initial={server} userId="owner" />);

    expect(
        screen.getByRole("img", { name: "You and Dana Nováková" }),
    ).toBeTruthy();
    expect(screen.queryByText("From Owner Example")).toBeNull();
    expect(screen.getByRole("checkbox", { name: "Done" })).toHaveProperty(
        "disabled",
        false,
    );
    expect(screen.queryByRole("textbox", { name: "Task" })).toBeNull();
    expect(screen.queryByLabelText("Assigned to Dana Nováková")).toBeNull();
    expect(screen.queryByLabelText("Due date")).toBeNull();
    expect(screen.queryByRole("button", { name: "Drop" })).toBeNull();
});

it.each([
    "remove",
    "collaborative rename",
] as const)("reconciles a live refusal of a stale %s with a toast and the server point text", async (action) => {
    server = detail({
        points: [point("Original")],
        ...(action === "collaborative rename" ? { textProtocol: 1 } : {}),
    });
    const doc = createAgendaTextDoc("Original");
    const seed = {
        field: "point:Original:text",
        update: agendaTextBase64(Y.encodeStateAsUpdate(doc)),
        stateVector: agendaTextBase64(Y.encodeStateVector(doc)),
        version: 0,
    };
    doc.destroy();
    fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
        if (init?.method === "DELETE" || init?.method === "POST") {
            server = {
                ...server,
                state: "live",
                liveStartedAt: at,
                version: 1,
                points: [point("Original", { text: "Server point" })],
            };
            return Response.json(
                { code: "AGENDA_MEETING_LIVE", error: "End the meeting first" },
                { status: 409 },
            );
        }
        return Response.json(url.includes("/text?") ? seed : server);
    });
    render(<AgendaBody id="agenda" initial={server} userId="owner" />);
    if (action === "remove") {
        fireEvent.click(screen.getByRole("button", { name: "Remove point" }));
    } else {
        const editor = screen.getByRole("textbox", {
            name: "Discussion point",
        });
        act(() => editor.focus());
        await waitFor(() => expect(editor).toHaveProperty("readOnly", false));
        fireEvent.input(editor, { target: { value: "Unsaved rename" } });
        act(() => editor.blur());
    }
    expect(await screen.findByText("Server point")).toBeTruthy();
    expect(screen.queryByText("Unsaved rename")).toBeNull();
    expect(
        screen.queryByRole("textbox", { name: "Discussion point" }),
    ).toBeNull();
    expect(screen.queryByText(/^Someone else changed this agenda/)).toBeNull();
    expect(toastError).toHaveBeenCalledExactlyOnceWith(
        "The meeting is in progress. End it to change the agenda structure.",
        { id: "agenda-live:agenda" },
    );
});
it("shows the server's unavailable AI suggestions error as a toast", async () => {
    render(<AgendaBody id="agenda" initial={server} userId="owner" />);
    await act(async () => {});
    expect(screen.getByRole("button", { name: "Draft agenda" })).toHaveProperty(
        "disabled",
        false,
    );
    await act(async () =>
        fireEvent.click(screen.getByRole("button", { name: "Draft agenda" })),
    );
    expect(toastError).toHaveBeenCalledWith(
        "Someone else changed this agenda. Your input is kept. Review their changes and try again.",
    );
});
it.each([
    [
        "CONFLICT",
        "Choose a default processing profile before running this step",
        "Choose a default processing profile to draft the agenda.",
    ],
    [
        "CONFLICT",
        "The profile pin is disabled",
        "The selected agenda provider is disabled. Enable it or update the processing profile.",
    ],
    [
        "AI_PROVIDER_NOT_CONFIGURED",
        "No AI provider configured",
        "Configure an Agenda provider and its default model to draft the agenda.",
    ],
    [
        "FORBIDDEN",
        "Provider access denied",
        "Your Organization access does not permit using the selected agenda provider.",
    ],
    [
        "NOT_FOUND",
        "Folder not found",
        "The agenda folder or selected agenda provider is unavailable. Check the folder and processing profile.",
    ],
    [
        "INVALID_INPUT",
        "Provider cannot run summary",
        "Choose a chat provider for Agenda in the processing profile.",
    ],
] as const)("disables suggestions with visible localized help for %s: %s", async (errorCode, reason, help) => {
    server = detail({
        aiSuggestions: {
            available: false,
            reason,
            errorCode: errorCode as ErrorCode,
        },
    });
    render(<AgendaBody id="agenda" initial={server} userId="owner" />);
    await act(async () => {});
    const button = screen.getByRole("button", { name: "Draft agenda" });
    expect(button).toHaveProperty("disabled", true);
    const helper = screen.getByText(help);
    expect(helper.hidden).toBe(false);
    expect(button.getAttribute("aria-describedby")).toBe(helper.id);
    fireEvent.click(button);
    expect(
        fetchMock.mock.calls.some(([url]) =>
            String(url).endsWith("/suggestions"),
        ),
    ).toBe(false);
});
it("does not let a non-manager start or end a meeting", async () => {
    server = detail({ permissions: { view: true, edit: true, manage: false } });
    render(<AgendaBody id="agenda" initial={server} userId="other" />);
    await act(async () => {});
    expect(screen.queryByRole("button", { name: "Start meeting" })).toBeNull();
});

it("adds a point when randomUUID is unavailable on an HTTP installation", async () => {
    vi.stubGlobal("crypto", {
        getRandomValues: globalThis.crypto.getRandomValues.bind(
            globalThis.crypto,
        ),
    });
    fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
        if (url.endsWith("/points") && init?.method === "POST") {
            const body = JSON.parse(String(init.body));
            server = {
                ...server,
                version: server.version + 1,
                points: [...server.points, point(body.text)],
            };
            return Response.json(server.points.at(-1));
        }
        return Response.json(server);
    });
    render(<AgendaBody id="agenda" initial={server} userId="owner" />);
    fireEvent.click(screen.getByRole("button", { name: "Add a point…" }));
    const input = screen.getByLabelText("New discussion point");
    fireEvent.change(input, { target: { value: "Review migration dates" } });
    await act(async () => fireEvent.keyDown(input, { key: "Enter" }));
    expect(screen.getByDisplayValue("Review migration dates")).toHaveProperty(
        "value",
        "Review migration dates",
    );
    expect(toastError).not.toHaveBeenCalled();
});

it("offers one task source per recording across personal and Organization views", () => {
    const recording = {
        id: "source",
        filename: "Previous meeting",
        duration: 60000,
        filesize: 0,
        startTime: at,
        deviceSn: "test",
    };
    render(
        <AgendaBody
            id="agenda"
            initial={server}
            recordings={[recording, { ...recording, view: "org" }]}
        />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Change task source" }));
    expect(
        screen.getAllByRole("option", { name: /Previous meeting/ }),
    ).toHaveLength(1);
});

it("translates the numbered task review heading into Czech", () => {
    expect(translatedSourceMessage("cs-CZ", "1 · Tasks by person")).toBe(
        "1 · Úkoly podle lidí",
    );
});

it.each([
    [1, 1, "1 úkol · 1 hotový"],
    [3, 2, "3 úkoly · 2 hotové"],
    [5, 0, "5 úkolů · 0 hotových"],
])("uses Czech count forms for %s tasks and %s done", (count, done, expected) => {
    expect(
        `${translatedSourceMessage("cs-CZ", "{count, plural, one {# task} other {# tasks}}", { count })} · ${translatedSourceMessage("cs-CZ", "{count, number} done", { count: done })}`,
    ).toBe(expected);
});

it.each([
    [1, "1 bod", "1 pozvaný", "1 nahrávka ve složce"],
    [3, "3 body", "3 pozvaní", "3 nahrávky ve složce"],
    [5, "5 bodů", "5 pozvaných", "5 nahrávek ve složce"],
])("uses Czech forms in all meeting counts for %s", (count, points, invitees, recordings) => {
    expect(
        translatedSourceMessage(
            "cs-CZ",
            "{count, plural, one {# point} other {# points}}",
            { count },
        ),
    ).toBe(points);
    expect(
        translatedSourceMessage(
            "cs-CZ",
            "{count, plural, one {# invitee} other {# invitees}}",
            { count },
        ),
    ).toBe(invitees);
    expect(
        translatedSourceMessage(
            "cs-CZ",
            "{count, plural, one {# recording in this folder} other {# recordings in this folder}}",
            { count },
        ),
    ).toBe(recordings);
});

it("keeps other task rows editable while one save waits", async () => {
    let finish: (response: Response) => void = () => {};
    server = detail({ tasks: [task("First", null), task("Second", null)] });
    fetchMock.mockImplementation((_url: string, init?: RequestInit) =>
        init?.method === "PATCH"
            ? new Promise<Response>((resolve) => {
                  finish = resolve;
              })
            : Promise.resolve(Response.json(server)),
    );
    render(<AgendaBody id="agenda" initial={server} userId="owner" />);
    fireEvent.click(
        screen.getByRole("button", { name: "Remove First from agenda" }),
    );
    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
    expect(
        screen
            .getByText("Second")
            .closest("li")
            ?.querySelector("input[type=checkbox]")
            ?.getAttribute("disabled"),
    ).toBeNull();
    expect(
        screen.getByRole("button", { name: "Remove Second from agenda" }),
    ).toHaveProperty("disabled", false);
    await act(async () => finish(Response.json({ success: true })));
});
it.each([
    [1, 0, "1 task · 0 done"],
    [2, 1, "2 tasks · 1 done"],
])("uses English task plurals for %s", (count, done, expected) => {
    expect(
        `${translatedSourceMessage("en", "{count, plural, one {# task} other {# tasks}}", { count })} · ${translatedSourceMessage("en", "{count, number} done", { count: done })}`,
    ).toBe(expected);
});
it("keeps a hidden absorbed agenda read-only when its recording id is redacted", async () => {
    server = detail({
        recordingItemId: null,
        attachedRecording: { visible: false },
        state: "held",
        permissions: { view: true, edit: false, manage: false },
    });
    render(<AgendaBody id="agenda" initial={server} userId="other" />);
    expect(screen.getByText("Recorded")).toBeTruthy();
    expect(
        screen.queryByText(/The meeting ended without a recording/),
    ).toBeNull();
});

it("shows agenda badges and the labelled meeting note outside hover tools, with icon actions", async () => {
    server = detail({
        liveStartedAt: at,
        tasks: [
            task("Follow up", null, {
                agendaOrigin: "older",
                statusChangedAt: at,
                agendaNote: "Meeting update",
            }),
        ],
    });
    render(<AgendaBody id="agenda" initial={server} userId="owner" />);
    for (const label of ["Older", "Changed during the meeting"]) {
        const badge = screen.getByText(label);
        expect(badge.closest(".task-row-hover-actions")).toBeNull();
        expect(badge.closest(".task-row-pills")).toBeTruthy();
        expect(badge.querySelector("svg")).toBeTruthy();
    }
    expect(
        screen.getByText("Meeting update").closest(".task-row-pills"),
    ).toBeNull();
    expect(screen.getByText("Meeting note")).toBeTruthy();
    for (const label of ["Meeting note", "Remove Follow up from agenda"]) {
        const button = screen.getByRole("button", { name: label });
        expect(button.textContent).toBe("");
        expect(button.querySelector("svg")).toBeTruthy();
    }
    expect(
        screen
            .getByRole("button", { name: "Meeting note" })
            .closest(".task-row-hover-actions"),
    ).toBeTruthy();
    const remove = screen.getByRole("button", {
        name: "Remove Follow up from agenda",
    });
    expect(remove.closest(".task-row-actions")).toBeNull();
    expect(remove.closest("li")?.lastElementChild?.contains(remove)).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "Meeting note" }));
    const editor = screen.getByRole("textbox", {
        name: "Meeting note for Follow up",
    });
    expect(document.activeElement).toBe(editor);
    expect(editor.closest(".task-row-pills")).toBeNull();
    const height = vi
        .spyOn(HTMLTextAreaElement.prototype, "scrollHeight", "get")
        .mockReturnValue(144);
    fireEvent.change(editor, { target: { value: "  Updated\r\nnote  " } });
    expect(editor).toHaveProperty("value", "  Updated note  ");
    expect(editor.style.height).toBe("144px");
    height.mockRestore();
    await act(async () =>
        fireEvent.click(screen.getByRole("button", { name: "Save" })),
    );
    expect(fetchMock).toHaveBeenCalledWith(
        "/api/meetings/agenda/tasks/Follow%20up",
        expect.objectContaining({
            method: "PATCH",
            body: JSON.stringify({ note: "Updated note" }),
        }),
    );
    expect(
        screen.queryByRole("textbox", { name: "Meeting note for Follow up" }),
    ).toBeNull();
});

it("keeps meeting notes visible to viewers without offering edits or older tasks", () => {
    server = detail({
        permissions: { view: true, edit: false, manage: false },
        tasks: [task("Follow up", null, { agendaNote: "Meeting update" })],
    });
    render(<AgendaBody id="agenda" initial={server} userId="viewer" />);
    expect(screen.getByText("Meeting update")).toBeTruthy();
    for (const name of [
        "Meeting note",
        "Remove Follow up from agenda",
        "Add older tasks…",
    ])
        expect(screen.queryByRole("button", { name })).toBeNull();
});

it("does not complete tasks in live mode without agenda editing permission", () => {
    server = detail({
        state: "live",
        permissions: { view: true, edit: false, manage: false },
        tasks: [task("Follow up", null)],
    });
    render(<AgendaBody id="agenda" initial={server} userId="viewer" />);
    expect(screen.getByRole("checkbox", { name: "Done" })).toHaveProperty(
        "disabled",
        true,
    );
    expect(screen.queryByRole("img", { name: "Open" })).toBeNull();
});

it("keeps a live task on one line and edits its meeting note behind the pencil", async () => {
    server = detail({
        state: "live",
        liveStartedAt: at,
        tasks: [
            task("Follow up", null, {
                agendaOrigin: "older",
                statusChangedAt: at,
                dueDate: "2026-11-20",
            }),
            task("Later", null),
        ],
    });
    render(<AgendaBody id="agenda" initial={server} userId="owner" />);
    for (const label of ["Older", "Changed during the meeting", "No date"])
        expect(screen.queryByText(label)).toBeNull();
    const row = screen.getByText("Follow up").closest("li");
    expect(
        row?.querySelector(".task-row-pills, .task-row-hover-actions"),
    ).toBeNull();
    const [pencil, other] = screen.getAllByRole("button", {
        name: "Meeting note",
    });
    expect(row?.contains(pencil)).toBe(true);
    expect(
        screen.queryByRole("textbox", { name: "Meeting note for Follow up" }),
    ).toBeNull();
    fireEvent.click(pencil);
    const editor = screen.getByRole("textbox", {
        name: "Meeting note for Follow up",
    });
    expect(document.activeElement).toBe(editor);
    expect(pencil.classList.contains("invisible")).toBe(true);
    fireEvent.change(editor, { target: { value: "Ask\nthe vendor" } });
    expect(editor).toHaveProperty("value", "Ask the vendor");
    await act(async () => fireEvent.keyDown(editor, { key: "Enter" }));
    expect(document.activeElement).not.toBe(editor);
    expect(fetchMock).toHaveBeenCalledWith(
        "/api/meetings/agenda/tasks/Follow%20up",
        expect.objectContaining({
            method: "PATCH",
            body: JSON.stringify({ note: "Ask the vendor" }),
        }),
    );

    fireEvent.click(other);
    const empty = screen.getByRole("textbox", {
        name: "Meeting note for Later",
    });
    await act(async () => empty.blur());
    expect(
        screen.queryByRole("textbox", { name: "Meeting note for Later" }),
    ).toBeNull();
    expect(other.classList.contains("invisible")).toBe(false);
    expect(
        fetchMock.mock.calls.filter(([url]) =>
            String(url).endsWith("/tasks/Later"),
        ),
    ).toHaveLength(0);
});

it("saves a collaborative live task note and leaves no editor open when the meeting ends", async () => {
    server = detail({
        state: "live",
        liveStartedAt: at,
        textProtocol: 1,
        tasks: [task("Follow up", null)],
    });
    const note = createAgendaTextDoc("");
    let version = 0;
    const state = (vector?: string) => ({
        field: "task:Follow up:note",
        update: agendaTextBase64(
            vector
                ? Y.encodeStateAsUpdate(note, agendaTextBytes(vector))
                : Y.encodeStateAsUpdate(note),
        ),
        stateVector: agendaTextBase64(Y.encodeStateVector(note)),
        version,
    });
    const agendaRequest = fetchMock.getMockImplementation();
    fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
        if (url.includes("/text?")) return Response.json(state());
        if (url.endsWith("/text")) {
            const body = JSON.parse(String(init?.body));
            Y.applyUpdate(note, agendaTextBytes(body.update));
            version++;
            return Response.json(state(body.stateVector));
        }
        return agendaRequest?.(url, init);
    });
    render(<AgendaBody id="agenda" initial={server} userId="owner" />);
    fireEvent.click(screen.getByRole("button", { name: "Meeting note" }));
    const editor = screen.getByRole("textbox", {
        name: "Meeting note for Follow up",
    });
    expect(document.activeElement).toBe(editor);
    await waitFor(() => expect(editor).toHaveProperty("readOnly", false));
    fireEvent.input(editor, { target: { value: "Ask the vendor" } });
    await act(async () => fireEvent.keyDown(editor, { key: "Enter" }));
    await waitFor(() =>
        expect(materializeAgendaText(note, false)).toBe("Ask the vendor"),
    );
    expect(
        fetchMock.mock.calls.filter(([url]) =>
            String(url).includes("/tasks/Follow%20up"),
        ),
    ).toHaveLength(0);
    await act(async () =>
        fireEvent.click(screen.getByRole("button", { name: "End meeting" })),
    );
    expect(await screen.findByText("Agenda without recording")).toBeTruthy();
    expect(
        screen.queryByRole("textbox", { name: "Meeting note for Follow up" }),
    ).toBeNull();
    expect(screen.queryByRole("button", { name: "Save" })).toBeNull();
    expect(document.activeElement).toBe(document.body);
    note.destroy();
});

it("shows a live meeting note to viewers as text without a pencil", () => {
    server = detail({
        state: "live",
        liveStartedAt: at,
        permissions: { view: true, edit: false, manage: false },
        tasks: [task("Follow up", null, { agendaNote: "Meeting update" })],
    });
    render(<AgendaBody id="agenda" initial={server} userId="viewer" />);
    expect(screen.getByText("Meeting update")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Meeting note" })).toBeNull();
    expect(
        screen.queryByRole("textbox", { name: "Meeting note for Follow up" }),
    ).toBeNull();
});

it("names the meeting in the live bar only while its header is scrolled away", () => {
    let report: IntersectionObserverCallback = () => {};
    const observe = vi.fn();
    vi.stubGlobal(
        "IntersectionObserver",
        class {
            constructor(callback: IntersectionObserverCallback) {
                report = callback;
            }
            observe = observe;
            disconnect() {}
        },
    );
    server = detail({ state: "live", liveStartedAt: at });
    render(<AgendaBody id="agenda" initial={server} userId="owner" />);
    const progress = screen.getByRole("progressbar", {
        name: /^Discussed \d+ of \d+$/,
    });
    const bar = progress.closest(".sticky");
    expect(bar?.textContent).not.toContain("Acme planning");
    expect(observe).toHaveBeenCalledOnce();
    const scroll = (isIntersecting: boolean, top: number) =>
        act(() =>
            report(
                [
                    {
                        isIntersecting,
                        boundingClientRect: { top },
                    } as IntersectionObserverEntry,
                ],
                {} as IntersectionObserver,
            ),
        );
    scroll(false, 900);
    expect(bar?.textContent).not.toContain("Acme planning");
    scroll(false, -40);
    expect(bar?.textContent).toContain("Acme planning");
    expect(
        screen.getByRole("progressbar", { name: /^Discussed \d+ of \d+$/ }),
    ).toBe(progress);
    scroll(true, 10);
    expect(bar?.textContent).not.toContain("Acme planning");
});
