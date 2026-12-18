// @vitest-environment jsdom

import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { useOrgEvents } from "@/hooks/use-org-events";
import { tabEventOrigin } from "@/lib/events/tab-origin";
import type { ClientEvent } from "@/lib/events/types";

const { listeners } = vi.hoisted(() => ({
    listeners: new Set<(event: ClientEvent) => void>(),
}));
vi.mock("@/lib/events/client", () => ({
    subscribeEvents: (listener: (event: ClientEvent) => void) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
    },
}));
afterEach(cleanup);

const recordingId = "item";
const own = tabEventOrigin();
const listed = { type: "recording", recordingId };
const tree = { type: "tree" };

it.each<[ClientEvent, object | null]>([
    [{ type: "tree" }, tree],
    [{ type: "resync" }, tree],
    [{ type: "library" }, tree],
    [{ type: "library", origin: "another-tab" }, tree],
    [{ type: "library", origin: own }, null],
    [{ type: "item", recordingId }, listed],
    [{ type: "item", recordingId, origin: "another-tab" }, listed],
    [{ type: "item", recordingId, origin: own }, null],
    [{ type: "recording", recordingId }, listed],
    // The page decides about its own change of a published item.
    [
        { type: "recording", recordingId, origin: own },
        { ...listed, origin: own },
    ],
    [{ type: "recording", recordingId, screenshots: true }, null],
    [{ type: "screenshots", recordingId }, null],
    [{ type: "processing", recordingId }, null],
    [{ type: "share" }, null],
    [{ type: "mail" }, null],
])("reads %j as %j", (event, expected) => {
    const onEvent = vi.fn();
    renderHook(() => useOrgEvents(true, onEvent));
    act(() => {
        for (const listener of listeners) listener(event);
    });
    expect(onEvent.mock.calls).toEqual(expected ? [[expected]] : []);
});
