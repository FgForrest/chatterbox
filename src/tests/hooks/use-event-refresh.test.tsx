// @vitest-environment jsdom

import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useEventRefresh } from "@/hooks/use-event-refresh";

function show(state: "visible" | "hidden") {
    vi.spyOn(document, "visibilityState", "get").mockReturnValue(state);
    act(() => {
        document.dispatchEvent(new Event("visibilitychange"));
    });
}
const advance = (ms: number) => act(() => vi.advanceTimersByTime(ms));

describe("page refreshes for live events", () => {
    const refreshNow = vi.fn();
    beforeEach(() => {
        vi.useFakeTimers();
        refreshNow.mockClear();
    });
    afterEach(() => {
        cleanup();
        vi.restoreAllMocks();
        vi.useRealTimers();
    });
    const mount = () => renderHook(() => useEventRefresh(refreshNow));

    it("makes one refresh of a burst", () => {
        const { result } = mount();
        act(() => result.current.scheduleRefresh());
        advance(200);
        act(() => result.current.scheduleRefresh());
        advance(299);
        expect(refreshNow).not.toHaveBeenCalled();
        advance(1);
        expect(refreshNow).toHaveBeenCalledOnce();
    });

    it("lets an immediate refresh cover the events before it, not the ones after it", () => {
        const { result } = mount();
        act(() => result.current.scheduleRefresh());
        act(() => result.current.refresh());
        advance(1_000);
        expect(refreshNow).toHaveBeenCalledOnce();
        act(() => result.current.scheduleRefresh());
        advance(300);
        expect(refreshNow).toHaveBeenCalledTimes(2);
    });

    it("refreshes every few seconds while events keep coming, and once after the last", () => {
        const { result } = mount();
        for (let event = 0; event < 20; event++) {
            act(() => result.current.scheduleRefresh());
            advance(500);
        }
        // At 0.3, 5.3 and 10.3 seconds; the last one covers the events since.
        expect(refreshNow).toHaveBeenCalledTimes(2);
        advance(300);
        expect(refreshNow).toHaveBeenCalledTimes(3);
        advance(60_000);
        expect(refreshNow).toHaveBeenCalledTimes(3);
    });

    it("does not let events that follow each other closely put the refresh off", () => {
        const { result } = mount();
        for (let event = 0; event < 30; event++) {
            act(() => result.current.scheduleRefresh());
            advance(200);
        }
        // At 1 and 6 seconds.
        expect(refreshNow).toHaveBeenCalledTimes(2);
    });

    it.each([
        "before",
        "after",
    ])("waits for a tab hidden %s the event and refreshes once on return", (when) => {
        const { result } = mount();
        if (when === "before") show("hidden");
        act(() => result.current.scheduleRefresh());
        if (when === "after") show("hidden");
        act(() => result.current.scheduleRefresh());
        advance(60_000);
        expect(refreshNow).not.toHaveBeenCalled();
        show("visible");
        advance(300);
        expect(refreshNow).toHaveBeenCalledOnce();
        show("hidden");
        show("visible");
        advance(300);
        expect(refreshNow).toHaveBeenCalledOnce();
    });

    it("keeps a due refresh when the page renders with a new callback", () => {
        const latest = vi.fn();
        const { result, rerender } = renderHook(
            ({ now }) => useEventRefresh(now),
            { initialProps: { now: refreshNow as () => void } },
        );
        act(() => result.current.scheduleRefresh());
        rerender({ now: latest });
        advance(300);
        expect(refreshNow).not.toHaveBeenCalled();
        expect(latest).toHaveBeenCalledOnce();
    });

    it("stops with the page", () => {
        const { result, unmount } = mount();
        act(() => result.current.scheduleRefresh());
        unmount();
        advance(1_000);
        expect(refreshNow).not.toHaveBeenCalled();
    });
});
