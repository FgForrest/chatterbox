import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/posthog-server", () => ({
    captureServerException: vi.fn(),
}));

vi.mock("@/lib/auth-server", () => ({
    requireApiSession: vi.fn().mockResolvedValue({ user: { id: "user-1" } }),
}));

const { getRecordingMarkdownDocument, env, requestedView } = vi.hoisted(() => ({
    getRecordingMarkdownDocument: vi.fn(),
    env: { APP_URL: "https://app.example.test" as string | undefined },
    requestedView: { current: "private" },
}));

vi.mock("@/lib/env", () => ({ env }));

vi.mock("@/lib/export/document-sidecars", () => ({
    getRecordingMarkdownDocument,
}));

vi.mock("@/lib/sharing/access", () => ({
    recordingReadCondition: vi.fn(),
    requestedRecordingView: () => requestedView.current,
    requireRecordingView: vi.fn(async (userId: string) => ({
        ownerUserId: userId,
        contentUserId: userId,
        shared: false,
    })),
}));

import { GET } from "@/app/api/recordings/[id]/markdown/[kind]/route";

function context(kind: string) {
    return { params: Promise.resolve({ id: "rec-1", kind }) };
}

describe("recording Markdown route", () => {
    beforeEach(() => {
        vi.clearAllMocks();
        env.APP_URL = "https://app.example.test";
        requestedView.current = "private";
    });

    it("returns the portable disk-export document as an attachment", async () => {
        getRecordingMarkdownDocument.mockResolvedValue({
            filename: "Weekly_status.transcript.md",
            content: "---\nparticipants:\n  - Jane Doe\n---\n",
        });

        const response = await GET(
            new Request(
                "http://localhost/api/recordings/rec-1/markdown/transcript",
            ),
            context("transcript") as never,
        );

        expect(response.status).toBe(200);
        expect(response.headers.get("content-type")).toBe(
            "text/markdown; charset=utf-8",
        );
        expect(response.headers.get("content-disposition")).toContain(
            'filename="Weekly_status.transcript.md"',
        );
        expect(await response.text()).toContain("participants:");
        expect(getRecordingMarkdownDocument).toHaveBeenCalledWith(
            "user-1",
            "rec-1",
            "transcript",
            {
                source: undefined,
                orgPeopleOnly: false,
                // Corrections are read in the sharing state it was authorized in.
                sharedAs: false,
            },
        );
    });

    it("rejects unknown document kinds", async () => {
        const response = await GET(
            new Request("http://localhost/api/recordings/rec-1/markdown/audio"),
            context("audio") as never,
        );

        expect(response.status).toBe(404);
        expect(getRecordingMarkdownDocument).not.toHaveBeenCalled();
    });

    it.each([
        [
            "https://app.example.test",
            "private",
            "https://app.example.test/api/recordings/rec-1/screenshots/shot-3?view=private",
        ],
        [
            "https://app.example.test/",
            "org",
            "https://app.example.test/api/recordings/rec-1/screenshots/shot-3?view=org",
        ],
        [undefined, "private", undefined],
    ])("links a summary's screenshots at %s in the %s view", async (appUrl, view, link) => {
        env.APP_URL = appUrl;
        requestedView.current = view;
        getRecordingMarkdownDocument.mockResolvedValue({
            filename: "Weekly_status.summary.md",
            content: "",
            screenshots: [],
        });
        await GET(
            new Request("http://proxy/api/recordings/rec-1/markdown/summary"),
            context("summary") as never,
        );
        const options = getRecordingMarkdownDocument.mock.calls[0]?.[3];
        expect(options.screenshotLink?.({ id: "shot-3" })).toBe(link);
    });

    it("returns 404 when the requested document does not exist", async () => {
        getRecordingMarkdownDocument.mockResolvedValue(null);

        const response = await GET(
            new Request(
                "http://localhost/api/recordings/rec-1/markdown/summary",
            ),
            context("summary") as never,
        );

        expect(response.status).toBe(404);
    });
});
