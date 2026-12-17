// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ClientEvent } from "@/lib/events/types";

class Stream {
    static latest: Stream;
    static opened = 0;
    readyState = 0;
    onopen: (() => void) | null = null;
    onerror: (() => void) | null = null;
    onmessage: ((message: { data: string }) => void) | null = null;
    close = vi.fn();
    constructor() {
        Stream.latest = this;
        Stream.opened++;
    }
    /** The browser gave up, as it does after an error page. */
    giveUp() {
        this.readyState = 2;
        this.onerror?.();
    }
    send(frame: object) {
        this.onmessage?.({ data: JSON.stringify(frame) });
    }
    hello(build?: string) {
        this.onopen?.();
        this.send({ type: "hello", ...(build && { build }) });
    }
}

function show(state: "visible" | "hidden") {
    vi.spyOn(document, "visibilityState", "get").mockReturnValue(state);
    document.dispatchEvent(new Event("visibilitychange"));
}

describe("a tab's event stream", () => {
    let events: ClientEvent[];
    let stop: () => void;
    let builds: typeof import("@/lib/events/server-build");
    const resyncs = () => events.filter(({ type }) => type === "resync").length;

    beforeEach(async () => {
        vi.resetModules();
        vi.useFakeTimers();
        vi.stubGlobal("EventSource", Stream);
        vi.spyOn(performance, "now").mockReturnValue(500);
        events = [];
        Stream.opened = 0;
        const client = await import("@/lib/events/client");
        builds = await import("@/lib/events/server-build");
        stop = client.subscribeEvents((event) => events.push(event));
    });
    afterEach(() => {
        stop();
        vi.restoreAllMocks();
        vi.unstubAllGlobals();
        vi.useRealTimers();
    });

    it("asks for nothing after the first greeting and once after a lost connection", () => {
        Stream.latest.hello("one");
        vi.advanceTimersByTime(5_000);
        expect(events).toEqual([]);
        Stream.latest.onerror?.();
        Stream.latest.onerror?.();
        Stream.latest.hello("one");
        vi.advanceTimersByTime(2_000);
        expect(resyncs()).toBe(1);
    });

    it("opens the stream again when the browser gave up, at growing intervals, and then catches up", () => {
        vi.spyOn(Math, "random").mockReturnValue(0);
        Stream.latest.hello("one");
        Stream.latest.giveUp();
        vi.advanceTimersByTime(999);
        expect(Stream.opened).toBe(1);
        vi.advanceTimersByTime(1);
        expect(Stream.opened).toBe(2);
        Stream.latest.giveUp();
        vi.advanceTimersByTime(1_999);
        expect(Stream.opened).toBe(2);
        vi.advanceTimersByTime(1);
        expect(Stream.opened).toBe(3);
        Stream.latest.hello("one");
        vi.advanceTimersByTime(1);
        expect(resyncs()).toBe(1);
        Stream.latest.giveUp();
        vi.advanceTimersByTime(1_000);
        expect(Stream.opened).toBe(4);
    });

    it("stops trying when nothing follows the stream any more", () => {
        Stream.latest.giveUp();
        stop();
        vi.advanceTimersByTime(600_000);
        expect(Stream.opened).toBe(1);
    });

    it("reads everything at most once a minute when a proxy keeps cutting the stream", () => {
        Stream.latest.hello("one");
        for (let cut = 0; cut < 10; cut++) {
            Stream.latest.onerror?.();
            Stream.latest.hello("one");
            vi.advanceTimersByTime(12_000);
        }
        expect(resyncs()).toBe(2);
        vi.advanceTimersByTime(62_000);
        expect(resyncs()).toBe(3);
    });

    it("catches up when the stream starts long after the page", () => {
        vi.mocked(performance.now).mockReturnValue(60_000);
        Stream.latest.hello("one");
        vi.advanceTimersByTime(2_000);
        expect(resyncs()).toBe(1);
    });

    it("makes one catch-up of several reports and lets a hidden tab wait", () => {
        Stream.latest.hello("one");
        show("hidden");
        Stream.latest.send({ type: "resync" });
        Stream.latest.send({ type: "resync" });
        vi.advanceTimersByTime(60_000);
        expect(resyncs()).toBe(0);
        show("visible");
        vi.advanceTimersByTime(2_000);
        expect(resyncs()).toBe(1);
        show("visible");
        vi.advanceTimersByTime(120_000);
        expect(resyncs()).toBe(1);
    });

    it("keeps delivering changes while it waits to catch up", () => {
        Stream.latest.hello("one");
        Stream.latest.send({ type: "resync" });
        Stream.latest.send({ type: "tree" });
        expect(events).toEqual([{ type: "tree" }]);
    });

    it("reports a new build, skips the catch-up, and withdraws the report when an old server answers", () => {
        const changes: (string | null)[] = [];
        const unwatch = builds.watchServerBuild("one", (next) =>
            changes.push(next),
        );
        Stream.latest.hello("one");
        Stream.latest.onerror?.();
        Stream.latest.hello("two");
        vi.advanceTimersByTime(2_000);
        expect(changes).toEqual([null, "two"]);
        expect(resyncs()).toBe(0);
        Stream.latest.hello("one");
        expect(changes).toEqual([null, "two", null]);
        unwatch();
    });

    it("knows when a page refresh may load the whole page", () => {
        builds.watchServerBuild("one", () => {});
        expect(builds.refreshMayReload()).toBe(false);
        Stream.latest.onerror?.();
        expect(builds.refreshMayReload()).toBe(false);
        Stream.latest.hello("one");
        expect(builds.refreshMayReload()).toBe(false);
        Stream.latest.onerror?.();
        expect(builds.refreshMayReload()).toBe(true);
        Stream.latest.hello("one");
        expect(builds.refreshMayReload()).toBe(false);
        Stream.latest.hello("two");
        expect(builds.refreshMayReload()).toBe(true);
    });
});
