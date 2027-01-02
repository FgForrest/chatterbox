import { describe, expect, it } from "vitest";
import type { AgendaDraftInput } from "@/lib/meetings/agenda-draft-input";
import {
    agendaDraftOutput,
    normalizeAgendaDraft,
} from "@/lib/meetings/agenda-draft-output";

it("drops only Delivered lines sourced entirely from task rows in the same block", () => {
    const since = "2026-10-19T10:00:00Z";
    const until = "2026-11-03T10:00:00Z";
    const input: AgendaDraftInput = {
        meeting: {
            title: "Release planning",
            plannedStart: until,
            folder: "Release",
            recurring: false,
        },
        window: { since, until, basis: "fixed_30_days" },
        previousMeeting: null,
        folderItems: [
            {
                itemId: "mail",
                title: "Results",
                date: since,
                kind: "mail",
                durationMinutes: 0,
                summary: "The release candidate passed the checks.",
            },
        ],
        tasks: ["check", "review", "sign-off"].map((id) => ({
            id,
            text: id,
            assignee: null,
            status: "done",
            statusSince: since,
            created: since,
            due: null,
            overdue: false,
            sourceItemId: null,
            sourceDate: null,
        })),
        currentPoints: [],
        dismissed: [],
    };

    const [block] = normalizeAgendaDraft(
        {
            blocks: [
                {
                    title: "Release candidate",
                    taskIds: ["check", "review"],
                    delivered: [
                        {
                            text: "Checks and review finished",
                            itemIds: [],
                            taskIds: ["check", "review"],
                        },
                        {
                            text: "The candidate passed the checks",
                            itemIds: ["mail"],
                            taskIds: ["check"],
                        },
                        {
                            text: "The candidate was signed off after review",
                            itemIds: [],
                            taskIds: ["review", "sign-off"],
                        },
                    ],
                    discuss: [
                        {
                            text: "Decide which checks to automate",
                            itemIds: [],
                            taskIds: ["check"],
                        },
                    ],
                },
            ],
        },
        input,
        { points: [], blockPointIds: new Set(), dismissed: [] },
        { since, until, predecessorItemId: null },
        null,
        { itemIds: [], taskIds: [] },
    );

    expect(block.payload.lines).toMatchObject([
        {
            kind: "point",
            group: "delivered",
            text: "The candidate passed the checks",
            sources: { itemIds: ["mail"], taskIds: ["check"] },
        },
        {
            kind: "point",
            group: "delivered",
            text: "The candidate was signed off after review",
            sources: { itemIds: [], taskIds: ["review", "sign-off"] },
        },
        { kind: "task", taskId: "check" },
        { kind: "task", taskId: "review" },
        {
            kind: "point",
            group: "discuss",
            text: "Decide which checks to automate",
            sources: { itemIds: [], taskIds: ["check"] },
        },
    ]);
});

describe("existing points in a draft", () => {
    const since = "2026-10-19T10:00:00Z";
    const until = "2026-11-03T10:00:00Z";
    const at = (id: string, parentId: string | null = null, text = id) => ({
        id,
        parentId,
        position: 0,
        text,
    });
    const line = { text: "Agree the terms", itemIds: ["item"], taskIds: [] };
    const blank = { delivered: [], taskIds: [], discuss: [] };

    function normalize(
        blocks: unknown[],
        points: (ReturnType<typeof at> & { groupKey?: string })[],
        { supplied = points, blockPointIds = [] as string[] } = {},
    ) {
        const output = agendaDraftOutput.parse({ blocks });
        return normalizeAgendaDraft(
            output,
            {
                meeting: {
                    title: "Planning",
                    plannedStart: until,
                    folder: "",
                    recurring: false,
                },
                window: { since, until, basis: "fixed_30_days" },
                previousMeeting: null,
                folderItems: [
                    {
                        itemId: "item",
                        title: "Call",
                        date: since,
                        kind: "audio",
                        durationMinutes: 5,
                        summary: "Terms are open.",
                    },
                ],
                tasks: [],
                currentPoints: supplied
                    .filter((point) => !point.parentId)
                    .map(({ id, text }) => ({ id, text, children: [] })),
                dismissed: [],
            },
            {
                points,
                blockPointIds: new Set(blockPointIds),
                dismissed: [],
            },
            { since, until, predecessorItemId: null },
            null,
            { itemIds: [], taskIds: [] },
        ).map(({ title, payload }) => ({
            title,
            rootPointId: payload.rootPointId,
            pointIds: payload.pointIds,
            lines: payload.lines.length,
        }));
    }

    it("accepts an answer without the point fields", () => {
        expect(
            normalize([{ title: "Terms", ...blank, discuss: [line] }], []),
        ).toEqual([
            {
                title: "Terms",
                rootPointId: undefined,
                pointIds: undefined,
                lines: 1,
            },
        ]);
    });

    it("keeps a block on the existing point it names, by id or by title", () => {
        const points = [at("a", null, "Budget"), at("b", null, "Release")];
        expect(
            normalize(
                [
                    {
                        title: "Reworded",
                        pointId: "b",
                        ...blank,
                        discuss: [line],
                    },
                    {
                        title: " budget ",
                        pointId: null,
                        ...blank,
                        discuss: [line],
                    },
                ],
                points,
            ),
        ).toMatchObject([
            { title: null, rootPointId: "b", lines: 1 },
            { title: null, rootPointId: "a", lines: 1 },
        ]);
    });

    it("drops unknown, repeated, nested, too deep and block points", () => {
        const points = [
            at("plain"),
            at("parent"),
            at("child", "parent"),
            at("deep"),
            at("deep-1", "deep"),
            at("deep-2", "deep-1"),
            at("grouped"),
            { ...at("grouped-1", "grouped"), groupKey: "discuss" },
            at("with-task"),
            at("root"),
            at("late"),
        ];
        expect(
            normalize(
                [
                    {
                        title: "Topic",
                        pointIds: [
                            "plain",
                            "plain",
                            "unknown",
                            "parent",
                            "child",
                            "deep",
                            "grouped",
                            "with-task",
                            "root",
                            "late",
                        ],
                        ...blank,
                    },
                    {
                        title: "x",
                        pointId: "root",
                        pointIds: ["plain"],
                        ...blank,
                    },
                ],
                points,
                {
                    supplied: points.filter((point) => point.id !== "late"),
                    blockPointIds: ["with-task"],
                },
            ),
        ).toMatchObject([
            { title: "Topic", pointIds: ["plain", "parent"], lines: 0 },
        ]);
    });

    it("leaves out an existing point that gains nothing", () => {
        expect(
            normalize([{ title: "a", pointId: "a", ...blank }], [at("a")]),
        ).toEqual([]);
    });

    it("records the sources of the points a new title may quote", () => {
        const from = (itemId: string) => ({
            sources: { itemIds: [itemId], taskIds: [] },
        });
        const points = [
            { ...at("a"), ...from("mail-a") },
            { ...at("a-1", "a"), ...from("mail-b") },
            { ...at("b"), ...from("mail-c") },
        ];
        const draft = (block: object) =>
            normalizeAgendaDraft(
                agendaDraftOutput.parse({ blocks: [{ ...blank, ...block }] }),
                {
                    meeting: {
                        title: "",
                        plannedStart: null,
                        folder: "",
                        recurring: false,
                    },
                    window: { since, until, basis: "fixed_30_days" },
                    previousMeeting: null,
                    folderItems: [],
                    tasks: [],
                    currentPoints: points.map(({ id, text }) => ({
                        id,
                        text,
                        children: [],
                    })),
                    dismissed: [],
                },
                { points, blockPointIds: new Set(), dismissed: [] },
                { since, until, predecessorItemId: null },
                null,
                { itemIds: [], taskIds: [] },
            )[0];
        expect(draft({ title: "New", pointIds: ["a"] }).titleSources).toEqual({
            itemIds: ["mail-a", "mail-b"],
            taskIds: [],
        });
        expect(
            draft({ title: "b", pointId: "b", pointIds: ["a"] }).titleSources,
        ).toBeUndefined();
    });
});
