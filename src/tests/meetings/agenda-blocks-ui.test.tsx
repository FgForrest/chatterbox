// @vitest-environment jsdom

import {
    act,
    cleanup,
    createEvent,
    fireEvent,
    render,
    screen,
    waitFor,
    within,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ConfirmDialogProvider } from "@/components/confirm-dialog";
import {
    AgendaBody,
    type AgendaVariant,
} from "@/components/meetings/agenda-body";
import * as outlineEditor from "@/components/meetings/outline-editor";
import type { MeetingDetail } from "@/components/meetings/types";
import { moveAgendaPoint } from "@/lib/meetings/point-order";
import { at, blockSuggestion, detail, point, task } from "./ui-fixtures";

const { errorToast } = vi.hoisted(() => ({ errorToast: vi.fn() }));
vi.mock("next/navigation", () => ({ useRouter: () => ({ replace: vi.fn() }) }));
vi.mock("sonner", () => ({ toast: { error: errorToast } }));
vi.mock("@/lib/events/client", () => ({ subscribeEvents: () => () => {} }));

const block = point("Release");
const outline = () =>
    detail({
        points: [
            block,
            point("Open question", { parentId: block.id, position: 0 }),
            point("Agree the date", {
                parentId: block.id,
                position: 1,
                groupKey: "discuss",
            }),
            point("Review complete", {
                parentId: block.id,
                position: 2,
                groupKey: "delivered",
            }),
        ],
        tasks: [
            task("Ship notes", "Jitka Dvořáková", {
                blockPointId: block.id,
                blockPosition: 2,
            }),
            task("Archive plans", null, {
                blockPointId: block.id,
                blockPosition: 0,
                status: "done",
            }),
            task("Sign off", null, {
                blockPointId: block.id,
                blockPosition: 1,
            }),
        ],
    });

const draft = () =>
    detail({
        suggestions: [
            blockSuggestion("second", "Rollout", {
                order: 1,
                lines: [
                    {
                        key: "review",
                        kind: "point",
                        text: "Review rollout",
                        group: "discuss",
                        sources: { itemIds: [], taskIds: [] },
                    },
                ],
            }),
            blockSuggestion("first", "Release", {
                order: 0,
                window: {
                    since: at,
                    until: "2026-11-05T10:00:00Z",
                    predecessorItemId: "previous",
                },
                lines: [
                    {
                        key: "complete",
                        kind: "point",
                        text: "Review complete",
                        group: "delivered",
                        sources: { itemIds: [], taskIds: [] },
                    },
                    { key: "task", kind: "task", taskId: "ship" },
                    {
                        key: "date",
                        kind: "point",
                        text: "Agree the date",
                        group: "discuss",
                        sources: { itemIds: [], taskIds: [] },
                    },
                ],
            }),
        ],
        suggestionTasks: [
            {
                id: "ship",
                text: "Ship notes",
                status: "open",
                assignee: { personId: "person", name: "Jitka Dvořáková" },
                dueDate: "2026-11-06",
            },
        ],
    });

function mount(data: MeetingDetail, variant: AgendaVariant = "meeting") {
    return render(
        <AgendaBody
            id="agenda"
            initial={data}
            userId="owner"
            variant={variant}
        />,
        {
            wrapper: ConfirmDialogProvider,
        },
    );
}

function draftRegion() {
    return within(screen.getByRole("region", { name: "Agenda draft" }));
}

const fetchMock = vi.fn<typeof fetch>();
beforeEach(() => {
    localStorage.clear();
    errorToast.mockReset();
    fetchMock.mockReset().mockResolvedValue(Response.json(detail()));
    vi.stubGlobal("fetch", fetchMock);
});
afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
});

describe.each([
    "meeting",
    "live",
    "recording",
] as const)("agenda blocks in %s", (variant) => {
    it("renders numbered blocks and nonfocusable groups in order", () => {
        mount(outline(), variant);
        const groups = screen.getAllByRole("group", {
            name: /^(Delivered|Missing|To discuss)$/,
        });
        expect(
            groups.map((group) => group.querySelector("p")?.textContent),
        ).toEqual(["Delivered", "Missing", "To discuss"]);
        for (const group of groups) {
            expect(group.getAttribute("aria-labelledby")).toBeTruthy();
            expect(group.hasAttribute("tabindex")).toBe(false);
            expect(group.querySelector("p")?.hasAttribute("tabindex")).toBe(
                false,
            );
        }
        expect(within(groups[0]).getByText("Archive plans")).toBeTruthy();
        expect(
            within(groups[0]).getByRole("checkbox", { name: "Done" }),
        ).toHaveProperty("checked", true);
        expect(
            within(groups[1])
                .getAllByRole("listitem")
                .map((row) => row.textContent),
        ).toEqual([
            expect.stringContaining("Sign off"),
            expect.stringContaining("Ship notes"),
        ]);
        expect(
            within(groups[2])
                .getAllByRole("group")
                .map((row) => row.getAttribute("aria-label")),
        ).toEqual(["Agree the date", "Open question"]);
        expect(
            within(screen.getByRole("group", { name: "Release" })).getByText(
                "1.",
            ),
        ).toBeTruthy();
        expect(
            screen.getByRole("button", { name: "Expand tasks by person" }),
        ).toHaveProperty("ariaExpanded", "false");
        expect(screen.getByText(/^3 tasks · 1 done/)).toBeTruthy();
        const headings = screen
            .getAllByRole("heading")
            .map((node) => node.textContent);
        expect(
            headings.filter((title) =>
                /Discussion points|Tasks by person/.test(title ?? ""),
            ),
        ).toEqual(["Discussion points", "Tasks by person"]);
    });

    it("numbers every root in outline order when a block has grouped points", () => {
        const data = outline();
        const manualPoints = [
            point("Review minutes"),
            point("Confirm budget", { position: 4 }),
            point("Set milestones", { position: 8 }),
        ];
        mount(
            detail({
                points: [
                    ...data.points.map((entry) =>
                        entry.id === block.id
                            ? { ...entry, position: 12 }
                            : entry,
                    ),
                    ...manualPoints,
                ],
            }),
            variant,
        );
        for (const [index, root] of [...manualPoints, block].entries())
            expect(
                within(
                    screen.getByRole("group", { name: root.text }),
                ).getByText(`${index + 1}.`),
            ).toBeTruthy();
        for (const child of data.points.filter((entry) => entry.parentId))
            expect(
                within(
                    screen.getByRole("group", { name: child.text }),
                ).queryByText(/^\d+\.$/),
            ).toBeNull();
    });

    it("leaves all roots unnumbered when there are no blocks", () => {
        mount(
            detail({
                points: [
                    point("Review minutes"),
                    point("Confirm budget", { position: 4 }),
                ],
            }),
            variant,
        );
        expect(screen.queryAllByText(/^\d+\.$/)).toHaveLength(0);
    });
});

it("keeps a manual outline and expanded task review in their existing order", () => {
    mount(
        detail({
            points: [block, point("Manual child", { parentId: block.id })],
            tasks: [task("Unplaced task", null)],
        }),
    );
    expect(
        screen.queryByRole("group", {
            name: /^(Delivered|Missing|To discuss)$/,
        }),
    ).toBeNull();
    expect(screen.queryByText("1.")).toBeNull();
    expect(
        screen
            .getAllByRole("textbox", { name: "Discussion point" })
            .map((field) => (field as HTMLTextAreaElement).value),
    ).toEqual(["Release", "Manual child"]);
    expect(
        screen.getByRole("button", { name: "Collapse tasks by person" }),
    ).toHaveProperty("ariaExpanded", "true");
    expect(
        screen
            .getAllByRole("heading", { level: 2 })
            .map((node) => node.textContent),
    ).toEqual(["1 · Tasks by person", "2 · Discussion points"]);
});

it("remembers the choice to expand Tasks by person", () => {
    const view = mount(outline());
    fireEvent.click(
        screen.getByRole("button", { name: "Expand tasks by person" }),
    );
    expect(
        screen.getByRole("button", { name: "Collapse tasks by person" }),
    ).toBeTruthy();
    view.unmount();
    mount(outline());
    expect(
        screen.getByRole("button", { name: "Collapse tasks by person" }),
    ).toBeTruthy();
});

it.each([
    ["unplaced tasks", () => detail({ tasks: [task("Unplaced task", null)] })],
    ["placed tasks", outline],
] as const)("shows and focuses the draft above the outline with %s", async (_layout, initial) => {
    const data = initial();
    let finish: (reply: Response) => void = () => {};
    fetchMock.mockImplementation(
        () =>
            new Promise<Response>((resolve) => {
                finish = resolve;
            }),
    );
    mount(data);

    const trigger = screen.getByRole("button", { name: "Draft agenda" });
    const points = trigger.closest("[data-workflow-widget]");
    if (!(points instanceof HTMLElement))
        throw new Error("Missing points section");
    expect(screen.queryByRole("region", { name: "Agenda draft" })).toBeNull();
    await act(async () => fireEvent.click(trigger));
    const preview = within(points).getByRole("region", {
        name: "Agenda draft",
    });
    expect(
        preview.nextElementSibling?.contains(
            within(points).getByDisplayValue(data.points[0].text),
        ),
    ).toBe(true);
    const heading = within(preview).getByRole("heading", {
        name: "Agenda draft",
    });
    expect(document.activeElement).toBe(heading);
    expect(preview.getAttribute("aria-busy")).toBe("true");

    await act(async () =>
        finish(
            Response.json({
                agenda: { ...data, suggestions: draft().suggestions },
            }),
        ),
    );
    expect(
        within(preview).getByRole("heading", { name: /Rollout/ }),
    ).toBeTruthy();
    expect(document.activeElement).toBe(heading);
    expect(preview.getAttribute("aria-busy")).toBe("false");
    expect(
        screen
            .getByText("The agenda draft is ready.")
            .getAttribute("aria-live"),
    ).toBe("polite");
});

it("moves a task from Missing to Delivered immediately with its versioned completion", async () => {
    const data = outline();
    let finish: (reply: Response) => void = () => {};
    fetchMock.mockImplementation(async (_url, init) => {
        if (init?.method === "PATCH")
            return new Promise<Response>((resolve) => {
                finish = resolve;
            });
        return Response.json({
            ...data,
            tasks: data.tasks.map((entry) =>
                entry.id === "Sign off"
                    ? { ...entry, status: "done", version: 1 }
                    : entry,
            ),
        });
    });
    mount(data);
    const missing = screen.getByRole("group", { name: "Missing" });
    const row = within(missing).getByText("Sign off").closest("li");
    if (!row) throw new Error("Missing task row");
    await act(async () =>
        fireEvent.click(within(row).getByRole("checkbox", { name: "Done" })),
    );
    expect(within(missing).queryByText("Sign off")).toBeNull();
    const delivered = within(screen.getByRole("group", { name: "Delivered" }));
    expect(delivered.getByText("Sign off")).toBeTruthy();
    expect(delivered.getByRole("textbox", { name: "Note" })).toBeTruthy();
    expect(fetchMock).toHaveBeenCalledWith(
        "/api/tasks/Sign%20off",
        expect.objectContaining({
            method: "PATCH",
            body: JSON.stringify({ status: "done", version: 0 }),
        }),
    );
    await act(async () => finish(Response.json({ success: true })));
    expect(delivered.getAllByRole("checkbox", { name: "Done" })).toHaveLength(
        2,
    );
});

it.each([
    ["meeting", "preparation"],
    ["recording", "read-only"],
] as const)("shows a dropped placed task under Missing in the %s (%s) view", (variant, _view) => {
    mount(
        detail({
            points: [block],
            tasks: [
                task("Ship notes", null, {
                    status: "dropped",
                    blockPointId: block.id,
                    blockPosition: 0,
                }),
            ],
        }),
        variant,
    );
    const missing = within(screen.getByRole("group", { name: "Missing" }));
    expect(missing.getByText("Ship notes")).toBeTruthy();
    expect(missing.getByText("Dropped")).toBeTruthy();
    expect(Boolean(missing.queryByRole("button", { name: "Restore" }))).toBe(
        variant === "meeting",
    );
});

it("unplaces a task from its row menu and preserves its membership and note", async () => {
    const data = outline();
    const tasks = data.tasks.map((entry) =>
        entry.id === "Sign off"
            ? { ...entry, agendaNote: "Keep the note" }
            : entry,
    );
    fetchMock.mockImplementation(async (_url, init) => {
        if (init?.method === "PATCH") return Response.json({ success: true });
        return Response.json({
            ...data,
            tasks: tasks.map((entry) =>
                entry.id === "Sign off"
                    ? { ...entry, blockPointId: null }
                    : entry,
            ),
        });
    });
    mount({ ...data, tasks });
    fireEvent.keyDown(
        screen.getByRole("button", { name: "Block task actions for Sign off" }),
        { key: "Enter" },
    );
    await act(async () =>
        fireEvent.click(
            await screen.findByRole("menuitem", { name: "Remove from block" }),
        ),
    );
    expect(fetchMock).toHaveBeenCalledWith(
        "/api/meetings/agenda/tasks/Sign%20off",
        expect.objectContaining({
            method: "PATCH",
            body: JSON.stringify({ blockPointId: null }),
        }),
    );
    expect(
        within(screen.getByRole("group", { name: "Missing" })).queryByText(
            "Sign off",
        ),
    ).toBeNull();
    fireEvent.click(
        screen.getByRole("button", { name: "Expand tasks by person" }),
    );
    expect(screen.getByText("Sign off")).toBeTruthy();
    expect(screen.getByText("Keep the note")).toBeTruthy();
});

it("navigates between points across tasks and headings and keeps the group on Enter", async () => {
    const data = outline();
    const added = point("Another delivery", {
        parentId: block.id,
        groupKey: "delivered",
        position: 4,
    });
    fetchMock.mockImplementation(async (_url, init) =>
        init?.method === "POST"
            ? Response.json(added)
            : Response.json({ ...data, points: [...data.points, added] }),
    );
    mount(data);
    const delivered = screen.getByDisplayValue(
        "Review complete",
    ) as HTMLTextAreaElement;
    delivered.focus();
    delivered.setSelectionRange(delivered.value.length, delivered.value.length);
    fireEvent.keyDown(delivered, { key: "ArrowDown" });
    expect(document.activeElement).toBe(
        screen.getByDisplayValue("Agree the date"),
    );
    fireEvent.keyDown(document.activeElement as Element, { key: "ArrowUp" });
    expect(document.activeElement).toBe(delivered);
    fireEvent.keyDown(delivered, { key: "Enter" });
    const editor = within(
        screen.getByRole("group", { name: "Delivered" }),
    ).getByRole("textbox", { name: "New discussion point" });
    fireEvent.change(editor, { target: { value: added.text } });
    await act(async () => fireEvent.keyDown(editor, { key: "Enter" }));
    expect(fetchMock).toHaveBeenCalledWith(
        "/api/meetings/agenda/points",
        expect.objectContaining({
            method: "POST",
            body: JSON.stringify({
                text: added.text,
                parentId: block.id,
                position: 3,
                origin: "manual",
                groupKey: "delivered",
            }),
        }),
    );
    expect(
        within(
            screen.getByRole("group", { name: "Delivered" }),
        ).getByDisplayValue(added.text),
    ).toBeTruthy();
});

it.each([
    "plain root",
    "another block",
])("drops a grouped point under %s as an ungrouped child before the server responds", async (target) => {
    const destination = point("Rollout", { position: 1 });
    const child = point("Review complete", {
        parentId: block.id,
        groupKey: "delivered",
    });
    const existing = point("Open question", { parentId: destination.id });
    const delivered = point("Notes complete", {
        parentId: destination.id,
        position: 1,
        groupKey: "delivered",
    });
    const isBlock = target === "another block";
    const data = detail({
        points: [
            block,
            child,
            destination,
            existing,
            ...(isBlock ? [delivered] : []),
        ],
    });
    const expected = {
        parentId: destination.id,
        siblingIndex: 0,
        version: child.version,
    };
    let finish: (reply: Response) => void = () => {};
    fetchMock.mockImplementation(
        () =>
            new Promise<Response>((resolve) => {
                finish = resolve;
            }),
    );
    mount(data);

    const root = within(screen.getByRole("group", { name: destination.text }));
    expect(root.getByText("2.")).toBeTruthy();
    const source = within(screen.getByRole("group", { name: child.text }));
    const targetRow = screen.getByRole("group", { name: existing.text });
    const dataTransfer = { effectAllowed: "", setData: vi.fn() };
    fireEvent.dragStart(source.getByRole("button", { name: "Drag point" }), {
        dataTransfer,
    });
    const drop = createEvent.drop(targetRow, { dataTransfer });
    Object.defineProperties(drop, {
        clientX: { value: 20 },
        clientY: { value: 0 },
    });
    try {
        await act(async () => fireEvent(targetRow, drop));
        expect.soft(fetchMock).toHaveBeenCalledWith(
            "/api/meetings/agenda/points/Review%20complete",
            expect.objectContaining({
                method: "PATCH",
                body: JSON.stringify(expected),
            }),
        );
        const moved = screen.getByRole("group", { name: child.text });
        expect(moved.style.paddingLeft).toBe("20px");
        if (isBlock) {
            expect.soft(screen.queryByText("Point 4 of 5")).toBeTruthy();
            const discuss = within(
                screen.getByRole("group", {
                    name: "To discuss",
                }),
            );
            expect(
                discuss
                    .getAllByRole("group")
                    .map((row) => row.getAttribute("aria-label")),
            ).toEqual([child.text, existing.text]);
        } else {
            expect(root.queryByText("2.")).toBeNull();
            expect(
                screen.queryByRole("group", {
                    name: /^(Delivered|To discuss)$/,
                }),
            ).toBeNull();
        }
    } finally {
        const points = moveAgendaPoint(
            data.points,
            child.id,
            expected.parentId,
            expected.siblingIndex,
        )?.map((entry) =>
            entry.id === child.id ? { ...entry, groupKey: null } : entry,
        );
        await act(async () =>
            finish(Response.json({ agenda: { ...data, points } })),
        );
    }
});

it("indents under the preceding visible point and keeps focus when the point leaves its group", async () => {
    let data = outline();
    fetchMock.mockImplementation(async (_url, init) => {
        if (init?.method !== "PATCH") return Response.json(data);
        const { parentId, siblingIndex } = JSON.parse(String(init.body));
        const moved = moveAgendaPoint(
            data.points,
            "Agree the date",
            parentId,
            siblingIndex,
        );
        if (!moved) throw new Error("Missing move");
        data = { ...data, points: moved };
        return Response.json({ success: true });
    });
    mount(data);
    const field = screen.getByDisplayValue(
        "Agree the date",
    ) as HTMLTextAreaElement;
    field.focus();
    field.setSelectionRange(4, 4);
    await act(async () => fireEvent.keyDown(field, { key: "Tab" }));
    expect(fetchMock).toHaveBeenCalledWith(
        "/api/meetings/agenda/points/Agree%20the%20date",
        expect.objectContaining({
            method: "PATCH",
            body: JSON.stringify({
                parentId: "Review complete",
                siblingIndex: 0,
                version: 0,
            }),
        }),
    );
    const indented = within(
        screen.getByRole("group", { name: "Delivered" }),
    ).getByDisplayValue("Agree the date");
    expect(document.activeElement).toBe(indented);
    expect(indented).toHaveProperty("selectionStart", 4);
});

it("keeps a task unplaced in the optimistic outline when its demoted block returns to the root", async () => {
    const parent = point("Parent");
    const child = point("Moved block", { position: 1 });
    const data = detail({
        points: [parent, child],
        tasks: [
            task("Ship notes", null, {
                blockPointId: child.id,
                agendaNote: "Keep the note",
            }),
        ],
    });
    fetchMock.mockImplementation(async (_url, init) => {
        if (init?.method === "PATCH") return Response.json({ success: true });
        throw new Error("Agenda refresh unavailable");
    });
    mount(data);
    await act(async () =>
        fireEvent.keyDown(screen.getByDisplayValue(child.text), { key: "Tab" }),
    );
    await act(async () =>
        fireEvent.keyDown(screen.getByDisplayValue(child.text), {
            key: "Tab",
            shiftKey: true,
        }),
    );
    expect(
        fetchMock.mock.calls.filter(([, init]) => init?.method === "PATCH"),
    ).toHaveLength(2);
    expect(
        screen.queryByRole("button", {
            name: "Block task actions for Ship notes",
        }),
    ).toBeNull();
    const tasks = screen.queryByRole("button", {
        name: "Expand tasks by person",
    });
    if (tasks) fireEvent.click(tasks);
    expect(screen.getByText("Ship notes")).toBeTruthy();
    expect(screen.getByText("Keep the note")).toBeTruthy();
});

it("clears task placements when their block is deleted before the server responds", async () => {
    const otherBlock = point("Rollout", { position: 1 });
    const placed = task("Ship notes", null, {
        blockPointId: block.id,
        blockPosition: 2,
        agendaNote: "Keep the note",
    });
    const unaffected = task("Confirm rollout", null, {
        blockPointId: otherBlock.id,
        blockPosition: 0,
    });
    const data = detail({
        points: [block, otherBlock],
        tasks: [placed, unaffected],
    });
    let finish: (reply: Response) => void = () => {};
    fetchMock.mockImplementation(
        () =>
            new Promise<Response>((resolve) => {
                finish = resolve;
            }),
    );
    const editor = vi.spyOn(outlineEditor, "OutlineEditor");
    try {
        mount(data);
        const root = within(screen.getByRole("group", { name: block.text }));
        await act(async () =>
            fireEvent.click(root.getByRole("button", { name: "Remove point" })),
        );
        expect(fetchMock).toHaveBeenCalledWith(
            "/api/meetings/agenda/points/Release?version=0&mergeUp=false",
            expect.objectContaining({ method: "DELETE" }),
        );
        expect(screen.queryByRole("group", { name: block.text })).toBeNull();
        const optimistic = editor.mock.lastCall?.[0].detail;
        expect(optimistic?.tasks).toEqual([
            { ...placed, blockPointId: null, blockPosition: null },
            unaffected,
        ]);
    } finally {
        editor.mockRestore();
        await act(async () =>
            finish(
                Response.json({
                    agenda: {
                        ...data,
                        points: [otherBlock],
                        tasks: [
                            {
                                ...placed,
                                blockPointId: null,
                                blockPosition: null,
                            },
                            unaffected,
                        ],
                    },
                }),
            ),
        );
    }
});

it("renders the draft preview without a source window line when the window is omitted", () => {
    const data = draft();
    const { block: original, ...suggestion } = data.suggestions[1];
    if (!original) throw new Error("Missing draft block");
    const { window: _window, ...block } = original;
    data.suggestions[1] = { ...suggestion, block };
    mount(data);
    expect(
        draftRegion().getByRole("heading", { name: /Release/ }),
    ).toBeTruthy();
    expect(draftRegion().queryByText(/^From /)).toBeNull();
});

it("prechecks each draft line and adds one block with the selected subset", async () => {
    const data = draft();
    const saved = {
        ...data,
        suggestions: [data.suggestions[0]],
        points: [
            block,
            point("Review complete", {
                parentId: block.id,
                groupKey: "delivered",
            }),
        ],
        tasks: [
            task("Ship notes", "Jitka Dvořáková", { blockPointId: block.id }),
        ],
    };
    let finish: (reply: Response) => void = () => {};
    fetchMock.mockImplementation(async (_url, init) => {
        if (init?.method === "PATCH")
            return new Promise<Response>((resolve) => {
                finish = resolve;
            });
        return Response.json(saved);
    });
    mount(data);
    const preview = draftRegion();
    expect(
        preview
            .getAllByRole("article")
            .map((card) => card.querySelector("h4")?.textContent),
    ).toEqual(["1.Release", "2.Rollout"]);
    expect(
        preview.getByText(
            /From Nov.*3.* to Nov.*5.*follows the meeting of Nov.*3/,
        ),
    ).toBeTruthy();
    expect(preview.getByText("Jitka Dvořáková")).toBeTruthy();
    for (const checkbox of preview.getAllByRole("checkbox"))
        expect(checkbox).toHaveProperty("checked", true);
    const first = within(preview.getAllByRole("article")[0]);
    fireEvent.click(first.getByRole("checkbox", { name: "Agree the date" }));
    await act(async () =>
        fireEvent.click(first.getByRole("button", { name: "Add block" })),
    );
    expect(fetchMock).toHaveBeenCalledWith(
        "/api/meetings/agenda/suggestions/first",
        expect.objectContaining({
            method: "PATCH",
            body: JSON.stringify({
                state: "added",
                lineKeys: ["complete", "task"],
            }),
        }),
    );
    expect(preview.queryByRole("heading", { name: /Release/ })).toBeNull();
    expect(
        screen.getByText("Review complete").closest("[role=group]")
            ?.textContent,
    ).toContain("Delivered");
    expect(screen.queryByText("Agree the date")).toBeNull();
    await act(async () => finish(Response.json({ agenda: saved })));
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(document.getElementById("point-Release")).toBeTruthy();
    expect(screen.getByDisplayValue("Review complete")).toBeTruthy();
});

it("sends Add all in one request, including an empty selection for a title-only block", async () => {
    const data = draft();
    fetchMock.mockResolvedValue(
        Response.json({ agenda: { ...data, suggestions: [] } }),
    );
    mount(data);
    const preview = draftRegion();
    fireEvent.click(preview.getByRole("checkbox", { name: "Agree the date" }));
    fireEvent.click(preview.getByRole("checkbox", { name: "Review rollout" }));
    await act(async () =>
        fireEvent.click(preview.getByRole("button", { name: "Add all" })),
    );
    const writes = fetchMock.mock.calls.filter(
        ([, init]) => init?.method !== "GET",
    );
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(writes).toEqual([
        [
            "/api/meetings/agenda/suggestions/accept-all",
            expect.objectContaining({
                method: "POST",
                body: JSON.stringify({
                    blocks: [
                        { id: "first", lineKeys: ["complete", "task"] },
                        { id: "second", lineKeys: [] },
                    ],
                }),
            }),
        ],
    ]);
});

it("dismisses a draft block without adding any points", async () => {
    const data = draft();
    fetchMock.mockResolvedValue(
        Response.json({ ...data, suggestions: [data.suggestions[0]] }),
    );
    mount(data);
    await act(async () =>
        fireEvent.click(
            within(draftRegion().getAllByRole("article")[0]).getByRole(
                "button",
                { name: "Dismiss" },
            ),
        ),
    );
    expect(fetchMock).toHaveBeenCalledWith(
        "/api/meetings/agenda/suggestions/first",
        expect.objectContaining({
            method: "PATCH",
            body: JSON.stringify({ state: "dismissed" }),
        }),
    );
    expect(draftRegion().getAllByRole("article")).toHaveLength(1);
    expect(screen.queryByDisplayValue("Release")).toBeNull();
});

it("removes a stale optimistic block and refreshes the draft without a cursor", async () => {
    const data = draft();
    fetchMock
        .mockResolvedValueOnce(
            Response.json(
                { code: "STALE_AGENDA_SUGGESTION", error: "Source changed" },
                { status: 409 },
            ),
        )
        .mockResolvedValue(
            Response.json({ ...data, suggestions: [data.suggestions[0]] }),
        );
    mount(data);
    fireEvent.click(
        within(draftRegion().getAllByRole("article")[0]).getByRole("button", {
            name: "Add block",
        }),
    );
    await waitFor(() =>
        expect(errorToast).toHaveBeenCalledWith(
            "This suggestion is no longer available. Suggestions have been refreshed.",
        ),
    );
    expect(fetchMock).toHaveBeenLastCalledWith(
        "/api/meetings/agenda",
        expect.objectContaining({ method: "GET" }),
    );
    expect(draftRegion().getAllByRole("article")).toHaveLength(1);
    expect(screen.queryByText("Release")).toBeNull();
    expect(screen.queryByRole("alert")).toBeNull();
});

describe("existing points in the draft", () => {
    const data = () => {
        const budget = point("Budget", { position: 1, authorUserId: "owner" });
        const testing = point("Testing", {
            position: 2,
            authorUserId: "other",
        });
        const line = (key: string) => ({
            key,
            kind: "point" as const,
            text: key,
            group: "discuss" as const,
            sources: { itemIds: [], taskIds: [] },
        });
        return detail({
            points: [point("Holidays"), budget, testing],
            suggestions: [
                blockSuggestion("budget", "Budget", {
                    order: 0,
                    rootPointId: budget.id,
                    lines: [line("Raise it")],
                }),
                blockSuggestion("release", "Release", {
                    order: 1,
                    pointIds: [testing.id],
                    lines: [line("Migration")],
                }),
            ],
        });
    };
    const body = () =>
        JSON.parse(String(fetchMock.mock.calls.at(-1)?.[1]?.body));

    const names = [
        "Holidays",
        "Budget",
        "Raise it",
        "Release",
        "Migration",
        "Testing",
    ];
    const outlineTexts = () =>
        screen
            .getAllByRole("group")
            .map((row) => row.getAttribute("aria-label") ?? "")
            .filter((label) => names.includes(label));

    it("arranges them by default and shows the result at once", async () => {
        fetchMock.mockImplementation(() => new Promise(() => {}));
        mount(data());
        const preview = draftRegion();
        expect(
            preview.getByRole("checkbox", {
                name: "Arrange existing points too",
            }),
        ).toHaveProperty("checked", true);
        expect(
            preview.getByText("Stays at the top unchanged: Holidays"),
        ).toBeTruthy();
        expect(preview.getByText("Your point")).toBeTruthy();
        expect(preview.getByText("Already on the agenda")).toBeTruthy();
        await act(async () =>
            fireEvent.click(preview.getByRole("button", { name: "Add all" })),
        );
        expect(body()).toEqual({
            blocks: [
                { id: "budget", lineKeys: ["Raise it"], pointIds: [] },
                {
                    id: "release",
                    lineKeys: ["Migration"],
                    pointIds: ["Testing"],
                },
            ],
            arrange: true,
        });
        expect(outlineTexts()).toEqual([
            "Holidays",
            "Budget",
            "Raise it",
            "Release",
            "Migration",
            "Testing",
        ]);
    });

    it("leaves them where they are when switched off", async () => {
        fetchMock.mockImplementation(() => new Promise(() => {}));
        mount(data());
        const preview = draftRegion();
        fireEvent.click(
            preview.getByRole("checkbox", {
                name: "Arrange existing points too",
            }),
        );
        expect(preview.queryByText("Testing")).toBeNull();
        await act(async () =>
            fireEvent.click(preview.getByRole("button", { name: "Add all" })),
        );
        expect(body()).toEqual({
            blocks: [
                { id: "budget", lineKeys: ["Raise it"] },
                { id: "release", lineKeys: ["Migration"] },
            ],
        });
        expect(outlineTexts()).toEqual([
            "Holidays",
            "Budget",
            "Raise it",
            "Testing",
            "Release",
            "Migration",
        ]);
    });
});
