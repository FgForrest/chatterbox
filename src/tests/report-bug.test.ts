import { describe, expect, it } from "vitest";
import { buildReportBugUrl } from "@/lib/report-bug";

function query(url: string): URLSearchParams {
    return new URL(url).searchParams;
}

describe("buildReportBugUrl", () => {
    it("opens a blank issue with the report as title and body", () => {
        const params = query(
            buildReportBugUrl({
                errorId: "err-1",
                page: "/dashboard",
                name: "Chatterbox",
            }),
        );

        expect(params.has("template")).toBe(false);
        expect(params.get("title")).toBe("Chatterbox bug report (err-1)");
        expect(params.get("body")).toContain("Error id: `err-1`");
        expect(params.get("body")).toContain("Page: `/dashboard`");
    });

    it("uses the product name it is given", () => {
        const params = query(buildReportBugUrl({ name: "Klepna" }));

        expect(params.get("title")).toBe("Klepna bug report");
    });
});
