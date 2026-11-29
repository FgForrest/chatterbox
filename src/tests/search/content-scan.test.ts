import { describe, expect, it, vi } from "vitest";
import { fetchItemSearch } from "@/lib/search/client-search";
import { ContentScanBusy, runContentScan } from "@/lib/search/content-scan";

describe("content scan admission", () => {
    it("allows two scans per user and holds the slots until aborted work settles", async () => {
        const controller = new AbortController();
        const first = Promise.withResolvers<string>();
        const second = Promise.withResolvers<string>();
        const skipped = vi.fn(async () => "unexpected");
        const firstScan = runContentScan(
            "reader",
            { key: "tab-a", sequence: 1 },
            controller.signal,
            () => first.promise,
        );
        const aborted = expect(firstScan).rejects.toMatchObject({
            name: "AbortError",
        });
        const secondScan = runContentScan(
            "reader",
            undefined,
            undefined,
            () => second.promise,
        );
        try {
            await expect(
                runContentScan(
                    "reader",
                    { key: "tab-c", sequence: 1 },
                    undefined,
                    skipped,
                ),
            ).rejects.toBeInstanceOf(ContentScanBusy);
            controller.abort();
            await expect(
                runContentScan("reader", undefined, undefined, skipped),
            ).rejects.toBeInstanceOf(ContentScanBusy);
            expect(skipped).not.toHaveBeenCalled();
            await expect(
                runContentScan(
                    "other-reader",
                    undefined,
                    undefined,
                    async () => "ok",
                ),
            ).resolves.toBe("ok");
            first.resolve("finished");
            await aborted;
            await expect(
                runContentScan(
                    "reader",
                    { key: "tab-a", sequence: 1 },
                    undefined,
                    async () => "ok",
                ),
            ).resolves.toBe("ok");
        } finally {
            first.resolve("finished");
            second.resolve("finished");
            await Promise.allSettled([firstScan, secondScan]);
        }
    });

    it("rejects an older arrival, cancels only a lower sequence, and clears settled keys", async () => {
        const steps = [
            Promise.withResolvers<void>(),
            Promise.withResolvers<void>(),
        ];
        const work = vi
            .fn<(signal: AbortSignal) => Promise<void>>()
            .mockImplementationOnce(() => steps[0].promise)
            .mockImplementationOnce(() => steps[1].promise)
            .mockResolvedValue(undefined);
        const start = (sequence: number) =>
            runContentScan(
                "reader",
                { key: "same-tab", sequence },
                undefined,
                work,
            );
        const current = start(2);
        const superseded = expect(current).rejects.toMatchObject({
            name: "AbortError",
        });
        try {
            await expect(start(1)).rejects.toMatchObject({
                name: "AbortError",
            });
            expect(work).toHaveBeenCalledOnce();
            expect(work.mock.calls[0]?.[0].aborted).toBe(false);
            const next = start(3);
            expect(work.mock.calls[0]?.[0].aborted).toBe(true);
            steps[0].resolve();
            await superseded;
            await expect(start(2)).rejects.toMatchObject({
                name: "AbortError",
            });
            expect(work.mock.calls[1]?.[0].aborted).toBe(false);
            steps[1].resolve();
            await next;
            await start(1);
            expect(work).toHaveBeenCalledTimes(3);
        } finally {
            for (const step of steps) step.resolve();
            await Promise.allSettled([current]);
        }
    });
});

it("backs off on capacity and retries the same page with a fresh sequence", async () => {
    vi.useFakeTimers();
    const quota = new Response(null, {
        status: 429,
        headers: { "Retry-After": "10" },
    });
    const fetchMock = vi
        .fn<(url: string) => Promise<Response>>()
        .mockResolvedValueOnce(
            new Response(null, {
                status: 429,
                headers: { "X-Search-Busy": "1" },
            }),
        )
        .mockResolvedValueOnce(quota);
    vi.stubGlobal("fetch", fetchMock);
    try {
        const request = fetchItemSearch(
            { current: { key: "tab-a", sequence: 6 } },
            new URLSearchParams({ q: "needle", before: "page-3" }),
            new AbortController().signal,
        );
        await vi.advanceTimersByTimeAsync(999);
        expect(fetchMock).toHaveBeenCalledOnce();
        await vi.advanceTimersByTimeAsync(1);
        expect(await request).toBe(quota);
        expect(
            fetchMock.mock.calls.map(([url]) => {
                const params = new URL(url, "http://localhost").searchParams;
                return [params.get("before"), params.get("searchSequence")];
            }),
        ).toEqual([
            ["page-3", "7"],
            ["page-3", "8"],
        ]);
    } finally {
        vi.unstubAllGlobals();
        vi.useRealTimers();
    }
});
