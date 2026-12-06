import { expect, it } from "vitest";
import type { AgendaDraftInput } from "@/lib/meetings/agenda-draft-input";
import { normalizeAgendaDraft } from "@/lib/meetings/agenda-draft-output";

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
        [],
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
