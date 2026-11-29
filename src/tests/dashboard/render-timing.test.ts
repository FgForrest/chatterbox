import { expect, it, vi } from "vitest";
import { DashboardRenderTiming } from "@/lib/dashboard/render-timing";

it("logs failed stage timings and finite counts on one numeric line", async () => {
    let now = 100;
    const clock = vi.spyOn(performance, "now").mockImplementation(() => now);
    const info = vi.spyOn(console, "info").mockImplementation(() => {});
    try {
        const timing = new DashboardRenderTiming();
        const error = new Error("stage failed");
        for (const elapsed of [6, 3]) {
            await timing.measure("foldersSharesMs", () => {
                now += elapsed;
            });
        }
        await expect(
            timing.measure("receivedLibraryMs", () =>
                timing.measure("receivedQueriesMs", () => {
                    now += 8;
                    throw error;
                }),
            ),
        ).rejects.toBe(error);
        timing.countRows("received", 2);
        timing.countRows("received", Number.NaN);
        timing.countMail(4);
        timing.log(true);

        expect(info).toHaveBeenCalledExactlyOnceWith(
            expect.stringMatching(
                /^\[dashboard\] render(?: [\w]+=\d+(?:\.\d+)?)+ failed=1$/,
            ),
        );
        expect(info).toHaveBeenCalledWith(
            expect.stringContaining(
                "receivedLibraryMs=8.0 receivedQueriesMs=8.0",
            ),
        );
        expect(info).toHaveBeenCalledWith(
            expect.stringContaining(
                "totalMs=17.0 own_rows=0 organization_rows=0 received_rows=2 mailRows=4",
            ),
        );
    } finally {
        clock.mockRestore();
        info.mockRestore();
    }
});

it("counts UTF-8 props including map entries without logging their contents", () => {
    const info = vi.spyOn(console, "info").mockImplementation(() => {});
    try {
        const timing = new DashboardRenderTiming();
        const props = {
            recordings: [],
            organizationLibrary: null,
            initialMeetings: [],
            initialFolderOrganization: { folders: [], assignments: [] },
            initialInvitations: [],
            initialSettings: new Map([["Č", "ž"]]),
        };
        timing.countProps(props);
        timing.log(false);
        const serialized = JSON.stringify({
            ...props,
            initialSettings: [["Č", "ž"]],
        });
        expect(info).toHaveBeenCalledExactlyOnceWith(
            expect.stringMatching(
                new RegExp(
                    `settingsBytes=13 otherBytes=2 totalBytes=${Buffer.byteLength(serialized)} mailRows=0 failed=0$`,
                ),
            ),
        );
    } finally {
        info.mockRestore();
    }
});
