// @vitest-environment jsdom

import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { PersonShareDialog } from "@/components/sharing/person-sharing";
import { act, cleanup, render, screen } from "@/tests/test-library";

vi.mock("@/lib/events/client", () => ({ subscribeEvents: () => () => {} }));

const loads = vi.fn();

beforeEach(() => {
    loads.mockReset();
    vi.stubGlobal(
        "fetch",
        vi.fn(async (input: RequestInfo | URL) => {
            if (String(input) !== "/api/items/item-1/shares")
                return Response.json({});
            loads();
            // A reload loop stops here, so the test fails instead of hanging.
            if (loads.mock.calls.length > 5)
                return new Promise<Response>(() => {});
            return Response.json({ shares: [], folderAudience: [] });
        }),
    );
});

afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
});

it("loads an open share dialog once when translations are not compiled", async () => {
    render(
        <PersonShareDialog
            itemId="item-1"
            title="Interview"
            kind="audio"
            open
            onOpenChange={() => {}}
        />,
    );
    expect(
        await screen.findByRole("dialog", { name: "Share recording" }),
    ).toBeTruthy();
    await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 50));
    });
    expect(loads).toHaveBeenCalledTimes(1);
});
