import { expect, it, vi } from "vitest";
import {
    countTurnTextChars,
    DashboardRenderTiming,
} from "@/lib/dashboard/render-timing";

it("logs one line with only the allowed numeric fields", async () => {
    let now = 100;
    const clock = vi.spyOn(performance, "now").mockImplementation(() => now);
    const info = vi.spyOn(console, "info").mockImplementation(() => {});
    try {
        const timing = new DashboardRenderTiming();
        const error = new Error("stage failed");
        expect(() =>
            timing.measureSync("ownDecryptionMs", () => {
                timing.countRows("own", 2);
                timing.countVariant("own", 9, 7, 8);
                timing.countVariant("own", 3, 2, 0);
                timing.countRows("organization", 1);
                timing.countVariant("organization", 9, 7, 8);
                timing.countMail(4);
                now += 5;
                throw error;
            }),
        ).toThrow(error);

        for (const elapsed of [6, 3]) {
            await timing.measure("foldersSharesMs", async () => {
                now += elapsed;
            });
        }
        await expect(
            timing.measure("receivedLibraryMs", () =>
                timing.measure("receivedQueriesMs", async () => {
                    now += 8;
                    throw error;
                }),
            ),
        ).rejects.toBe(error);
        timing.log(true);

        expect(info.mock.calls).toEqual([
            [
                "[dashboard] render authActorMs=0.0 ownQueriesMs=0.0 reviewIdsMs=0.0 " +
                    "mailRowsMs=0.0 ownOverlaysMs=0.0 ownDecryptionMs=5.0 " +
                    "organizationLibraryMs=0.0 organizationQueriesMs=0.0 " +
                    "organizationOverlaysMs=0.0 organizationDecryptionMs=0.0 " +
                    "receivedLibraryMs=8.0 receivedQueriesMs=8.0 " +
                    "receivedOverlaysMs=0.0 receivedDecryptionMs=0.0 " +
                    "meetingsMs=0.0 foldersSharesMs=9.0 settingsPlaudMs=0.0 " +
                    "curatorMs=0.0 propAssemblyMs=0.0 totalMs=22.0 " +
                    "own_rows=2 own_variants=2 own_textChars=12 own_turnTextChars=9 own_readTextChars=8 " +
                    "organization_rows=1 organization_variants=1 organization_textChars=9 " +
                    "organization_turnTextChars=7 organization_readTextChars=8 " +
                    "received_rows=0 received_variants=0 received_textChars=0 " +
                    "received_turnTextChars=0 received_readTextChars=0 mailRows=4 failed=1",
            ],
        ]);
    } finally {
        clock.mockRestore();
        info.mockRestore();
    }
});

it("counts only string text in stored turns", () => {
    const turns = [
        { text: "hi" },
        { text: { length: "invalid" } },
        { text: { length: 40 } },
        { text: "bob" },
    ];

    expect(countTurnTextChars(turns)).toBe(5);
});

it("ignores invalid numeric inputs when logging counts", () => {
    const info = vi.spyOn(console, "info").mockImplementation(() => {});
    try {
        const timing = new DashboardRenderTiming();
        timing.countRows("received", 1);
        timing.countRows("received", Number.NaN);
        timing.countVariant("received", 6, 4, 2);
        timing.countVariant(
            "received",
            Number.POSITIVE_INFINITY,
            "invalid" as unknown as number,
            Number.NEGATIVE_INFINITY,
        );
        timing.countMail(3);
        timing.countMail(Number.NaN);
        timing.log(false);

        expect(info).toHaveBeenCalledWith(
            expect.stringContaining(
                "received_rows=1 received_variants=2 received_textChars=6 " +
                    "received_turnTextChars=4 received_readTextChars=2 mailRows=3 failed=0",
            ),
        );
    } finally {
        info.mockRestore();
    }
});
