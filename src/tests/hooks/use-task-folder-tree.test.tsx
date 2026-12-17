// @vitest-environment jsdom

import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { useTaskFolderTree } from "@/hooks/use-task-folder-tree";
import type { OrgClientEvent } from "@/lib/events/types";

const mocks = vi.hoisted(() => ({
    event: null as ((event: OrgClientEvent) => void) | null,
}));

vi.mock("@/hooks/use-org-events", () => ({
    useOrgEvents: (_: boolean, listener: (event: OrgClientEvent) => void) => {
        mocks.event = listener;
    },
}));

afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
});

it("reads the folders again when the tree changes, not when a recording does", async () => {
    const fetchMock = vi.fn(async () =>
        Response.json({ folders: [], assignments: [] }),
    );
    vi.stubGlobal("fetch", fetchMock);
    renderHook(() => useTaskFolderTree());
    await waitFor(() => expect(fetchMock).toHaveBeenCalledOnce());
    await act(async () =>
        mocks.event?.({ type: "recording", recordingId: "recording-1" }),
    );
    expect(fetchMock).toHaveBeenCalledOnce();
    await act(async () => mocks.event?.({ type: "tree" }));
    expect(fetchMock).toHaveBeenCalledTimes(2);
});
