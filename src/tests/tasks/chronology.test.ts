import { describe, expect, it } from "vitest";
import {
    fieldProposalIsLater,
    plausibleQuotedStatementTime,
} from "@/lib/tasks/chronology";

const ITEM_AT = new Date("2026-10-08T11:00:00.000Z");

describe("task chronology", () => {
    it("uses only a plausible claimed date for a quoted part", () => {
        const stated = (claimedAt: Date | null) =>
            plausibleQuotedStatementTime(ITEM_AT, claimedAt);
        expect(stated(null)).toEqual(ITEM_AT);
        expect(stated(new Date("2026-10-09T09:00:00.000Z"))).toEqual(ITEM_AT);
        expect(stated(new Date("not a date"))).toEqual(ITEM_AT);
        expect(stated(new Date("2026-10-07T09:00:00.000Z"))).toEqual(
            new Date("2026-10-07T09:00:00.000Z"),
        );
    });

    it("offers a field change only after that field's effective time", () => {
        const statement = new Date("2026-10-08T09:00:00.000Z");
        expect(fieldProposalIsLater(statement, null)).toBe(true);
        expect(
            fieldProposalIsLater(
                statement,
                new Date("2026-10-08T08:00:00.000Z"),
            ),
        ).toBe(true);
        expect(fieldProposalIsLater(statement, new Date(statement))).toBe(
            false,
        );
        expect(
            fieldProposalIsLater(
                statement,
                new Date("2026-10-08T10:00:00.000Z"),
            ),
        ).toBe(false);
    });
});
