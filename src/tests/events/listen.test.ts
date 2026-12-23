import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ listen: vi.fn() }));
vi.mock("@/db", () => ({ sqlClient: { listen: mocks.listen } }));

import { createEventChannel } from "@/lib/events/listen";

describe("an event channel", () => {
    let receive: (payload: string) => void;
    let onListen: () => void;
    beforeEach(() => {
        mocks.listen
            .mockReset()
            .mockImplementation(
                async (
                    _,
                    payload: typeof receive,
                    listening: typeof onListen,
                ) => {
                    receive = payload;
                    onListen = listening;
                },
            );
    });
    afterEach(() => vi.restoreAllMocks());
    const settled = async (promise: Promise<void>) => {
        let done = false;
        void promise.then(() => {
            done = true;
        });
        await new Promise((resolve) => setImmediate(resolve));
        return done;
    };

    it("is ready when notifications arrive and reports only a connection that came back", async () => {
        const channel = createEventChannel("demo", () => {});
        const restored = vi.fn();
        const stop = channel.onRestored(restored);
        expect(await settled(channel.ready())).toBe(false);
        onListen();
        expect(await settled(channel.ready())).toBe(true);
        expect(restored).not.toHaveBeenCalled();
        onListen();
        expect(restored).toHaveBeenCalledOnce();
        stop();
        onListen();
        expect(restored).toHaveBeenCalledOnce();
    });

    it("leaves a failed first attempt to the driver instead of listening twice", async () => {
        const error = vi.spyOn(console, "error").mockImplementation(() => {});
        mocks.listen.mockImplementation(
            (_, payload: typeof receive, listening: typeof onListen) => {
                receive = payload;
                onListen = listening;
                return Promise.reject(new Error("refused"));
            },
        );
        const channel = createEventChannel("demo", () => {});
        expect(await settled(channel.ready())).toBe(false);
        void channel.ready();
        expect(mocks.listen).toHaveBeenCalledOnce();
        expect(error).toHaveBeenCalledOnce();
        onListen();
        expect(await settled(channel.ready())).toBe(true);
    });

    it("hands over a notification once that the driver delivers twice, and equal ones after it", async () => {
        const payloads: string[] = [];
        const channel = createEventChannel("demo", (x) => payloads.push(x));
        void channel.ready();
        receive("a");
        receive("a");
        receive("b");
        expect(payloads).toEqual(["a", "b"]);
        await new Promise((resolve) => setImmediate(resolve));
        receive("b");
        expect(payloads).toEqual(["a", "b", "b"]);
    });
});
