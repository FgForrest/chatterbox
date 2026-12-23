// @vitest-environment jsdom

import { act, cleanup, render } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BuildWatcher } from "@/components/build-watcher";
import { noteConnectionLost, noteGreeting } from "@/lib/events/server-build";
import { startWork } from "@/lib/work-in-progress";

const mocks = vi.hoisted(() => ({
    reload: vi.fn(),
    unsubscribe: vi.fn(),
    subscribe: vi.fn(),
    toast: Object.assign(vi.fn(), { dismiss: vi.fn() }),
}));
vi.mock("@/lib/reload-page", () => ({ reloadPage: mocks.reload }));
vi.mock("@/lib/events/client", () => ({ subscribeEvents: mocks.subscribe }));
vi.mock("sonner", () => ({ toast: mocks.toast }));
vi.mock("next-intl", () => ({ useExtracted: () => (text: string) => text }));

const greet = (build: string) => act(() => void noteGreeting(build));
const wait = (ms: number) => act(() => vi.advanceTimersByTime(ms));
const notice = () => mocks.toast.mock.calls.at(-1)?.[0];

describe("a page and the build of its server", () => {
    beforeEach(() => {
        vi.useFakeTimers();
        vi.clearAllMocks();
        sessionStorage.clear();
        mocks.subscribe.mockReturnValue(mocks.unsubscribe);
        noteGreeting("one");
    });
    afterEach(() => {
        cleanup();
        document.body.innerHTML = "";
        vi.useRealTimers();
    });

    it("keeps a stream open and leaves a page of the same build alone", () => {
        render(<BuildWatcher build="one" />);
        expect(mocks.subscribe).toHaveBeenCalledOnce();
        greet("one");
        wait(60_000);
        expect(mocks.reload).not.toHaveBeenCalled();
        expect(mocks.toast).not.toHaveBeenCalled();
    });

    it("loads an idle page again, also when the page is already the older one", () => {
        noteGreeting("two");
        render(<BuildWatcher build="one" />);
        wait(5_000);
        expect(mocks.reload).toHaveBeenCalledOnce();
        expect(mocks.toast).not.toHaveBeenCalled();
    });

    it("says so and waits while something is in progress", () => {
        render(<BuildWatcher build="one" />);
        const endWork = startWork();
        greet("two");
        wait(30_000);
        expect(mocks.reload).not.toHaveBeenCalled();
        expect(mocks.toast).toHaveBeenCalledOnce();
        expect(notice()).toContain("reloads by itself");
        endWork();
        wait(2_000);
        expect(mocks.reload).toHaveBeenCalledOnce();
    });

    it("lets the person reload from the notice", () => {
        render(<BuildWatcher build="one" />);
        const endWork = startWork();
        greet("two");
        wait(5_000);
        const click = { preventDefault: vi.fn() };
        mocks.toast.mock.calls[0][1].action.onClick(click);
        expect(mocks.reload).toHaveBeenCalledOnce();
        // Sonner would take the notice away, also when the person decides to stay.
        expect(click.preventDefault).toHaveBeenCalledOnce();
        endWork();
    });

    it("withdraws the notice when a server of the page's build answers again", () => {
        render(<BuildWatcher build="one" />);
        const endWork = startWork();
        greet("two");
        wait(5_000);
        greet("one");
        expect(mocks.toast.dismiss).toHaveBeenCalledOnce();
        endWork();
        wait(60_000);
        expect(mocks.reload).not.toHaveBeenCalled();
    });

    it("stops reloading when it keeps landing on the old build and asks instead", () => {
        for (let attempt = 1; attempt <= 2; attempt++) {
            render(<BuildWatcher build="one" />);
            greet("two");
            wait(5_000);
            expect(mocks.reload).toHaveBeenCalledTimes(attempt);
            cleanup();
            noteGreeting("one");
        }
        render(<BuildWatcher build="one" />);
        greet("two");
        wait(60_000);
        expect(mocks.reload).toHaveBeenCalledTimes(2);
        expect(notice()).toBe("A new version is available.");
        cleanup();
        wait(30 * 60_000);
        render(<BuildWatcher build="one" />);
        greet("two");
        wait(5_000);
        expect(mocks.reload).toHaveBeenCalledTimes(3);
    });

    it("does not bounce between two builds that answer by turns", () => {
        const builds = ["one", "two"];
        for (let load = 0; load < 8; load++) {
            render(<BuildWatcher build={builds[load % 2]} />);
            greet(builds[(load + 1) % 2]);
            wait(5_000);
            cleanup();
        }
        expect(mocks.reload).toHaveBeenCalledTimes(2);
    });

    it.each([
        "is blocked",
        "holds something else",
    ])("only asks when the tab's storage %s, because it cannot count its reloads", (problem) => {
        if (problem === "is blocked")
            vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
                throw new Error("blocked");
            });
        else sessionStorage.setItem("chatterbox:build-reloads", "{not json");
        render(<BuildWatcher build="one" />);
        greet("two");
        wait(60_000);
        expect(mocks.reload).not.toHaveBeenCalled();
        expect(notice()).toBe("A new version is available.");
        vi.restoreAllMocks();
    });

    it("does not promise to reload by itself when the limit is reached during work", () => {
        sessionStorage.setItem(
            "chatterbox:build-reloads",
            JSON.stringify([Date.now(), Date.now()]),
        );
        render(<BuildWatcher build="one" />);
        const endWork = startWork();
        greet("two");
        wait(5_000);
        expect(notice()).toBe("A new version is available.");
        endWork();
        wait(60_000);
        expect(mocks.reload).not.toHaveBeenCalled();
    });

    it.each([
        [-1, 0],
        [0, 1],
    ])("forgets a reload after exactly 30 minutes (%s ms: %s reloads)", (offset, times) => {
        vi.spyOn(Math, "random").mockReturnValue(0);
        const then = Date.now();
        sessionStorage.setItem(
            "chatterbox:build-reloads",
            JSON.stringify([then, then]),
        );
        wait(30 * 60_000 + offset);
        render(<BuildWatcher build="one" />);
        greet("two");
        wait(0);
        expect(mocks.reload).toHaveBeenCalledTimes(times);
        vi.restoreAllMocks();
    });

    it("gives its connection up while the page is hidden", () => {
        const visibility = vi.spyOn(document, "visibilityState", "get");
        const turn = (state: "visible" | "hidden") => {
            visibility.mockReturnValue(state);
            act(
                () =>
                    void document.dispatchEvent(new Event("visibilitychange")),
            );
        };
        visibility.mockReturnValue("visible");
        render(<BuildWatcher build="one" />);
        turn("hidden");
        expect(mocks.unsubscribe).toHaveBeenCalledOnce();
        turn("visible");
        expect(mocks.subscribe).toHaveBeenCalledTimes(2);
        visibility.mockRestore();
    });

    it("asks before leaving only when unsaved work and a possible reload meet", () => {
        render(<BuildWatcher build="one" />);
        const leaving = () => {
            const event = new Event("beforeunload", { cancelable: true });
            window.dispatchEvent(event);
            return event.defaultPrevented;
        };
        const endWork = startWork();
        expect(leaving()).toBe(false);
        noteConnectionLost();
        expect(leaving()).toBe(true);
        endWork();
        expect(leaving()).toBe(false);
    });

    it("has nothing to compare in development", () => {
        render(<BuildWatcher build={null} />);
        greet("two");
        wait(60_000);
        expect(mocks.reload).not.toHaveBeenCalled();
    });
});
