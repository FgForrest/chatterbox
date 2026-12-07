// @vitest-environment jsdom

import {
    act,
    cleanup,
    fireEvent,
    render,
    screen,
    within,
} from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { MergeTaskPicker } from "@/components/tasks/merge-task-picker";
import { TaskRequestError } from "@/components/tasks/task-api";
import type {
    MergeCandidatePage,
    MergeCandidateView,
} from "@/lib/tasks/proposals";

vi.mock("next-intl", () => ({
    useExtracted: () => (text: string, values?: { query: string }) =>
        values ? text.replace("{query}", values.query) : text,
}));

beforeEach(() => {
    vi.useFakeTimers();
});

afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    vi.useRealTimers();
});

async function advanceTimers(ms: number) {
    await act(async () => vi.advanceTimersByTimeAsync(ms));
}

function candidate(
    id: string,
    text: string,
    group: MergeCandidateView["group"],
): MergeCandidateView {
    return {
        id,
        text,
        group,
        version: 0,
        dueDate: null,
        duePhrase: null,
        assignee: null,
        homeItem: null,
    };
}

function page(
    candidates: MergeCandidateView[],
    nextOffset: number | null = null,
) {
    return Response.json({
        candidates,
        nextOffset,
    } satisfies MergeCandidatePage);
}

function picker(onMerge = vi.fn(async () => true)) {
    render(
        <MergeTaskPicker
            itemId="item"
            sourceTaskId="proposal"
            onMerge={onMerge}
        />,
    );
    fireEvent.click(
        screen.getByRole("button", { name: "Merge into another task" }),
    );
    return screen.getByRole("combobox");
}

it("starts both searches together and appends similar options without moving the active lexical option", async () => {
    let finishLexical: (response: Response) => void = () => {};
    let finishSimilar: (response: Response) => void = () => {};
    const lexical = new Promise<Response>((resolve) => {
        finishLexical = resolve;
    });
    const similar = new Promise<Response>((resolve) => {
        finishSimilar = resolve;
    });
    const fetch = vi.fn(async (url: string) => {
        const params = new URL(url, "https://example.test").searchParams;
        if (!params.get("q")) return page([]);
        return params.has("similar") ? similar : lexical;
    });
    vi.stubGlobal("fetch", fetch);
    const merge = vi.fn(async () => true);
    const search = picker(merge);
    fireEvent.change(search, { target: { value: "dock" } });
    await advanceTimers(249);
    expect(fetch).not.toHaveBeenCalled();
    await advanceTimers(1);
    expect(
        fetch.mock.calls.filter(([url]) => url.includes("q=dock")),
    ).toHaveLength(2);

    await act(async () =>
        finishLexical(
            page([
                candidate("folder", "Inspect dock", "folder"),
                candidate("other", "Clean dock", "other"),
            ]),
        ),
    );
    const list = within(screen.getByRole("listbox"));
    const options = list.getAllByRole("option");
    expect(options).toHaveLength(2);
    const folder = list.getByRole("group", { name: "In this folder" });
    expect(within(folder).getAllByRole("option")).toEqual([options[0]]);
    const outside = list.getByRole("group", { name: "Outside this folder" });
    expect(outside.getAttribute("aria-labelledby")).toBe(
        list.getByText("Outside this folder").id,
    );
    expect(within(outside).getAllByRole("option")).toEqual([options[1]]);
    expect(list.queryByText("Similar tasks")).toBeNull();

    fireEvent.keyDown(search, { key: "ArrowDown" });
    expect(search.getAttribute("aria-activedescendant")).toBe(options[1]?.id);

    await act(async () =>
        finishSimilar(
            page([candidate("similar", "Check the mooring", "similar")]),
        ),
    );
    expect(list.getAllByRole("option").slice(0, 2)).toEqual(options);
    const similarGroup = list.getByRole("group", {
        name: "Similar tasks",
        description: "These don't contain “dock”",
    });
    expect(similarGroup.getAttribute("aria-labelledby")).toBe(
        list.getByText("Similar tasks").id,
    );
    expect(
        within(similarGroup).getByRole("option", {
            name: /Check the mooring/u,
        }),
    ).toBeTruthy();
    expect(search.getAttribute("aria-activedescendant")).toBe(options[1]?.id);

    fireEvent.keyDown(search, { key: "ArrowDown" });
    fireEvent.keyDown(search, { key: "Enter" });
    expect(list.getByRole("option", { selected: true }).textContent).toContain(
        "Check the mooring",
    );
    await act(async () =>
        fireEvent.click(screen.getByRole("button", { name: "Merge task" })),
    );
    expect(merge).toHaveBeenCalledWith("similar", undefined);
});

it("keeps similar tasks behind all lexical pages and does not request another embedding on Show more", async () => {
    const fetch = vi.fn(async (url: string) => {
        const params = new URL(url, "https://example.test").searchParams;
        if (!params.get("q")) return page([]);
        if (params.has("similar"))
            return page([candidate("similar", "Check the mooring", "similar")]);
        if (params.get("id") === "outside")
            return page([candidate("outside", "Outside dock", "folder")]);
        return Response.json({
            candidates: Array.from({ length: 20 }, (_, i) =>
                candidate(`dock-${i}`, `Dock task ${i}`, "folder"),
            ),
            nextOffset: 20,
            remaining: [{ id: "outside", group: "other" }],
        } satisfies MergeCandidatePage);
    });
    vi.stubGlobal("fetch", fetch);
    const search = picker();
    fireEvent.change(search, { target: { value: "dock" } });
    await advanceTimers(250);
    const more = screen.getByRole("button", { name: "Show more tasks" });
    expect(screen.queryByText("Similar tasks")).toBeNull();
    await act(async () => fireEvent.click(more));
    expect(screen.getByText("Check the mooring")).toBeTruthy();
    const options = screen.getAllByRole("option");
    expect(options).toHaveLength(22);
    expect(options[20]?.textContent).toContain("Outside dock");
    expect(
        within(
            screen.getByRole("group", { name: "Outside this folder" }),
        ).getAllByRole("option"),
    ).toEqual([options[20]]);
    expect(options[21]?.textContent).toContain("Check the mooring");
    expect(
        fetch.mock.calls.filter(([url]) => url.includes("similar=1")),
    ).toHaveLength(1);
});

it("aborts both phases of an outdated search", async () => {
    const fetch = vi.fn(async (url: string, init?: RequestInit) => {
        if (!url.includes("q=dock")) return page([]);
        return new Promise<Response>((resolve) => {
            init?.signal?.addEventListener(
                "abort",
                () =>
                    resolve(
                        page([candidate("stale", "Stale dock", "similar")]),
                    ),
                { once: true },
            );
        });
    });
    vi.stubGlobal("fetch", fetch);
    const search = picker();
    fireEvent.change(search, { target: { value: "dock" } });
    await advanceTimers(250);
    expect(
        fetch.mock.calls.filter(([url]) => url.includes("q=dock")),
    ).toHaveLength(2);
    fireEvent.change(search, { target: { value: "warehouse" } });
    await advanceTimers(250);
    expect(screen.getByText("No matching open tasks")).toBeTruthy();
    expect(
        fetch.mock.calls
            .filter(([url]) => url.includes("q=dock"))
            .every(([, init]) => init?.signal?.aborted),
    ).toBe(true);
    expect(screen.queryByText("Stale dock")).toBeNull();
});

it("asks for confirmation only when a proposal target can expose its source", async () => {
    const fetch = vi.fn(async () =>
        page([
            {
                ...candidate("target", "Review dock hardware", "folder"),
                requiresDisclosureConfirmation: true,
            },
        ]),
    );
    vi.stubGlobal("fetch", fetch);
    const merge = vi.fn(async () => true);
    picker(merge);
    await advanceTimers(0);
    fireEvent.click(
        screen.getByRole("option", { name: /Review dock hardware/u }),
    );
    const submit = screen.getByRole<HTMLButtonElement>("button", {
        name: "Merge task",
    });
    expect(submit.disabled).toBe(true);
    fireEvent.click(
        screen.getByRole("checkbox", { name: /Merging may reveal/u }),
    );
    expect(submit.disabled).toBe(false);
    await act(async () => fireEvent.click(submit));
    expect(merge).toHaveBeenCalledWith("target", {
        confirmProposalDisclosure: true,
    });
});

it("shows unfiled results as plain options and refills the ordered ids after replay", async () => {
    const fetch = vi.fn(async (url: string) => {
        const params = new URL(url, "https://example.test").searchParams;
        if (params.get("id") === "second")
            return page([candidate("second", "Second task", "folder")]);
        if (params.get("after") === "stale")
            return page([
                candidate("first", "First task", "other"),
                candidate("fourth", "Fourth task", "other"),
            ]);
        return Response.json({
            candidates: [candidate("first", "First task", "other")],
            hasFolderScope: false,
            nextOffset: 1,
            remaining: [
                { id: "second", group: "other" },
                { id: "stale", group: "other" },
            ],
            nextWindowOffset: 3,
        } satisfies MergeCandidatePage);
    });
    vi.stubGlobal("fetch", fetch);
    picker();
    await advanceTimers(0);
    const more = screen.getByRole("button", { name: "Show more tasks" });
    await act(async () => fireEvent.click(more));
    const list = within(screen.getByRole("listbox"));
    expect(list.getAllByRole("option")).toHaveLength(2);
    expect(list.queryByText("Outside this folder")).toBeNull();
    expect(list.queryByRole("group")).toBeNull();
    expect(fetch.mock.calls[1]?.[0]).toContain("id=second");
    expect(fetch.mock.calls[1]?.[0]).toContain("id=stale");
    await act(async () => fireEvent.click(more));
    const refill = new URL(
        fetch.mock.calls[2]?.[0] ?? "",
        "https://example.test",
    );
    expect(refill.searchParams.get("offset")).toBe("3");
    expect(refill.searchParams.get("after")).toBe("stale");
    expect(refill.searchParams.has("id")).toBe(false);
    expect(list.getAllByRole("option").map((row) => row.textContent)).toEqual([
        expect.stringContaining("First task"),
        expect.stringContaining("Second task"),
        expect.stringContaining("Fourth task"),
    ]);
    expect(
        screen.queryByRole("button", { name: "Show more tasks" }),
    ).toBeNull();
});

it.each([
    [
        "confirmPrivateToShared",
        /remaining task will see the moved text and note/u,
    ],
    ["confirmProposalDisclosure", /Merging may reveal/u],
] as const)("recovers a disclosure refusal by asking for %s", async (field, label) => {
    vi.stubGlobal(
        "fetch",
        vi.fn(async () =>
            page([candidate("target", "Review dock hardware", "folder")]),
        ),
    );
    const merge = vi
        .fn(async () => true)
        .mockRejectedValueOnce(
            new TaskRequestError(
                "Merge confirmation required",
                false,
                403,
                field,
            ),
        );
    picker(merge);
    await advanceTimers(0);
    fireEvent.click(
        screen.getByRole("option", { name: /Review dock hardware/u }),
    );
    const submit = screen.getByRole<HTMLButtonElement>("button", {
        name: "Merge task",
    });
    expect(screen.queryByRole("checkbox")).toBeNull();
    await act(async () => fireEvent.click(submit));
    expect(submit.disabled).toBe(true);
    fireEvent.click(screen.getByRole("checkbox", { name: label }));
    await act(async () => fireEvent.click(submit));
    expect(merge).toHaveBeenLastCalledWith("target", { [field]: true });
});

it("offers a retry when the merge result cannot be loaded, and enables Merge once it loads", async () => {
    let previews = 0;
    const fetch = vi.fn(async (url: string) => {
        const params = new URL(url, "https://example.test").searchParams;
        if (params.has("target")) {
            previews++;
            if (previews === 1)
                return Response.json(
                    { error: "Unavailable", code: "INTERNAL_ERROR" },
                    { status: 503 },
                );
            return Response.json({
                keepId: "target",
                mergeId: "proposal",
                keepVersion: 4,
                mergeVersion: 2,
                text: "Review dock hardware",
                note: null,
                dueDate: null,
                privateToShared: false,
            });
        }
        return page([candidate("target", "Review dock hardware", "folder")]);
    });
    vi.stubGlobal("fetch", fetch);
    const merge = vi.fn(async () => true);
    render(
        <MergeTaskPicker
            itemId={null}
            sourceTaskId="proposal"
            taskVersion={2}
            onMerge={merge}
        />,
    );
    fireEvent.click(
        screen.getByRole("button", { name: "Merge into another task" }),
    );
    await advanceTimers(0);
    await act(async () =>
        fireEvent.click(
            screen.getByRole("option", { name: /Review dock hardware/u }),
        ),
    );
    const submit = screen.getByRole<HTMLButtonElement>("button", {
        name: "Merge task",
    });
    expect(screen.getByRole("alert").textContent).toContain(
        "Could not load the merge result.",
    );
    expect(submit.disabled).toBe(true);

    await act(async () =>
        fireEvent.click(screen.getByRole("button", { name: "Try again" })),
    );
    expect(previews).toBe(2);
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.getByText("Result")).toBeTruthy();
    expect(submit.disabled).toBe(false);
    await act(async () => fireEvent.click(submit));
    expect(merge).toHaveBeenCalledWith("target", {
        sourceVersion: 2,
        targetVersion: 4,
        confirmPrivateToShared: false,
    });
});
