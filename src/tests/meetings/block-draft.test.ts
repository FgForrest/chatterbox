import { describe, expect, it } from "vitest";
import {
    blockDraftPayloadSchema,
    blockDraftSources,
} from "@/lib/meetings/block-draft";

const point = {
    key: "first",
    kind: "point" as const,
    group: "delivered" as const,
    text: "  Delivered designs  ",
    sources: { itemIds: ["recording", "recording"], taskIds: ["task"] },
};
const task = { key: "second", kind: "task" as const, taskId: "task" };
const payload = { v: 1, order: 0, lines: [point, task] };

describe("block draft payload", () => {
    it("trims text and combines sources without duplicate IDs", () => {
        const draft = blockDraftPayloadSchema.parse(payload);
        expect(draft.lines[0]).toMatchObject({ text: "Delivered designs" });
        expect(blockDraftSources(draft.lines)).toEqual({
            itemIds: ["recording"],
            taskIds: ["task"],
        });
        expect(blockDraftSources([task])).toEqual({
            itemIds: [],
            taskIds: ["task"],
        });
    });

    it.each([
        "",
        "  ",
        "First\nSecond",
        "First\u2028Second",
        "a".repeat(2001),
    ])("rejects invalid line text", (text) => {
        expect(
            blockDraftPayloadSchema.safeParse({
                ...payload,
                lines: [{ ...point, text }],
            }).success,
        ).toBe(false);
    });

    it("requires unique keys and a single placement per task within a block", () => {
        for (const lines of [
            [point, { ...task, key: point.key }],
            [task, { ...task, key: "other" }],
        ])
            expect(
                blockDraftPayloadSchema.safeParse({ ...payload, lines })
                    .success,
            ).toBe(false);
    });

    it("rejects unsupported versions", () => {
        expect(
            blockDraftPayloadSchema.safeParse({ ...payload, v: 2 }).success,
        ).toBe(false);
    });
});
