import { afterEach, describe, expect, it, vi } from "vitest";
import {
    completeSession,
    uploadScreenshot,
} from "../../../extensions/recorder/lib/api.js";
import {
    finalScreenshotReceipt,
    missingScreenshots,
    nextScreenshotRetry,
    screenshotEndpointMissing,
    screenshotManifestDigest,
    screenshotTrouble,
} from "../../../extensions/recorder/lib/screenshot-upload.js";

const auth = {
    serverUrl: "https://example.com",
    apiKey: "example-recorder-key",
};
const session = "example-session";
const first = "a1111111-1111-4111-8111-111111111111";
const second = "a2222222-2222-4222-8222-222222222222";
const descriptor = {
    id: first,
    offsetMs: 42,
    capturedAt: "2026-12-14T08:20:30.040Z",
    mime: "image/webp",
    hash: "a".repeat(64),
};
const envelope = new Blob(["example ciphertext"], {
    type: "application/octet-stream",
});

afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
});

describe("screenshot recorder wire requests", () => {
    it.each([
        200, 201,
    ])("accepts a matching %s response with exact authenticated headers and ciphertext", async (status) => {
        const fetch = vi.fn(async () =>
            Response.json({ id: first }, { status }),
        );
        vi.stubGlobal("fetch", fetch);
        await uploadScreenshot(auth, session, descriptor, envelope);
        expect(fetch).toHaveBeenCalledOnce();
        const [url, options] = fetch.mock.calls[0];
        expect(url).toBe(
            `https://example.com/api/v1/recording-sessions/${session}/screenshots/${first}`,
        );
        expect(Object.fromEntries(options.headers)).toEqual({
            authorization: "Bearer example-recorder-key",
            "content-type": "application/octet-stream",
            "x-screenshot-captured-at": descriptor.capturedAt,
            "x-screenshot-offset-ms": "42",
            "x-screenshot-sha256": descriptor.hash,
            "x-screenshot-type": "image/webp",
        });
        expect(options.body).toBe(envelope);
        expect(options.redirect).toBe("error");
    });

    it("rejects a mismatched success and retains Retry-After on transient lease errors", async () => {
        const fetch = vi
            .fn()
            .mockResolvedValueOnce(Response.json({ id: second }))
            .mockResolvedValueOnce(
                Response.json(
                    { code: "CONFLICT", error: "Reservation in use" },
                    { status: 503, headers: { "Retry-After": "7" } },
                ),
            );
        vi.stubGlobal("fetch", fetch);
        await expect(
            uploadScreenshot(auth, session, descriptor, envelope),
        ).rejects.toMatchObject({ httpStatus: 200 });
        await expect(
            uploadScreenshot(auth, session, descriptor, envelope),
        ).rejects.toMatchObject({ status: 503, retryAfterSeconds: 7 });
        expect(fetch.mock.calls.map((call) => call[1].body)).toEqual([
            envelope,
            envelope,
        ]);
    });

    it.each([
        404, 405,
    ])("preserves a bare %s so config can distinguish a restart from capability loss", async (status) => {
        vi.stubGlobal(
            "fetch",
            vi.fn(async () => new Response("<html></html>", { status })),
        );
        const error = await uploadScreenshot(
            auth,
            session,
            descriptor,
            envelope,
        ).catch((error) => error);
        expect(screenshotEndpointMissing(error)).toBe(true);
    });

    it("retains only validated 422 details and keeps the pre-receipt audio response", async () => {
        vi.stubGlobal(
            "fetch",
            vi
                .fn()
                .mockResolvedValueOnce(
                    Response.json(
                        {
                            error: "missing",
                            code: "SCREENSHOTS_MISSING",
                            details: { missing: [first] },
                        },
                        { status: 422 },
                    ),
                )
                .mockResolvedValueOnce(
                    Response.json(
                        {
                            error: "missing",
                            code: "SCREENSHOTS_MISSING",
                            details: { missing: [42] },
                        },
                        { status: 422 },
                    ),
                )
                .mockResolvedValueOnce(
                    Response.json({ job_id: "example-job" }),
                ),
        );
        const body = {
            chunkCount: 1,
            endedAt: descriptor.capturedAt,
            stopReason: "user",
            screenshots: [first],
        };
        const proper = await completeSession(auth, session, body).catch(
            (error) => error,
        );
        const invalid = await completeSession(auth, session, body).catch(
            (error) => error,
        );
        expect(missingScreenshots(proper, [first])).toEqual([first]);
        expect(missingScreenshots(proper, [second])).toBeNull();
        expect(
            missingScreenshots({ missing: [first, first] }, [first]),
        ).toBeNull();
        expect(missingScreenshots(invalid, [first])).toBeNull();
        await expect(
            completeSession(auth, session, { ...body, screenshots: undefined }),
        ).resolves.toEqual({ job_id: "example-job" });
    });
});

describe("screenshot completion evidence", () => {
    it("waits longer after each failure, with a floor for refusals and a short cap offline", () => {
        vi.spyOn(Math, "random").mockReturnValue(0.5);
        const delays = (outcome) => {
            const seen = [];
            for (let retry, n = 0; n < 13; n++) {
                retry = nextScreenshotRetry(retry, { now: 1000, ...outcome });
                seen.push((retry.at - retry.failedAt) / 1000);
            }
            return seen;
        };
        expect(delays({ reached: true })).toEqual([
            1, 2, 4, 8, 16, 32, 64, 128, 256, 512, 900, 900, 900,
        ]);
        expect(delays({ reached: false }).slice(3)).toEqual([
            8, 16, 30, 30, 30, 30, 30, 30, 30, 30,
        ]);
        expect(
            delays({ reached: true, reason: "screenshotQuota" }).slice(4, 8),
        ).toEqual([60, 60, 64, 128]);
        expect(delays({ reached: true, retryAfterMs: 50_000 })[0]).toBe(50);
    });

    it("keeps waiting longer when the connection and the server fail in turns", () => {
        vi.spyOn(Math, "random").mockReturnValue(0.5);
        const delay = (retry) => (retry.at - retry.failedAt) / 1000;
        const seen = [];
        for (let retry, n = 0; n < 12; n++) {
            retry = nextScreenshotRetry(retry, { reached: n % 2 === 1 });
            seen.push(delay(retry));
        }
        expect(seen).toEqual([1, 2, 4, 8, 16, 32, 30, 32, 30, 32, 30, 32]);

        const night = { status: "retry", reached: false, attempt: 900 };
        const server = nextScreenshotRetry(night, { reached: true });
        expect(delay(server)).toBe(32);
        expect(delay(nextScreenshotRetry(server, { reached: true }))).toBe(64);
        const sent = { status: "staged", attempt: 9 };
        expect(delay(nextScreenshotRetry(sent, { reached: true }))).toBe(1);
    });

    it("says that a picture is missing only for the one the server asked for again", () => {
        const [asked, other] = ["asked", "other"].map((id) => ({ id }));
        const meta = {
            serverSessionId: "example-session",
            screenshotRepair: {
                sessionId: "example-session",
                ids: ["asked"],
                round: 2,
                failedAt: 1,
            },
        };
        expect(screenshotTrouble(meta, asked)).toBe("screenshotMissing");
        expect(screenshotTrouble(meta, other)).toBeNull();
    });

    it("checks digest, session, publication and final counts independently", async () => {
        const digest = await screenshotManifestDigest([second, first, second]);
        expect(digest).toBe(await screenshotManifestDigest([first, second]));
        const manifest = { sessionId: session, ids: [first, second], digest };
        const valid = {
            id: session,
            status: "completed",
            recording_id: "example-recording",
            screenshots: { digest, accepted: 2, attached: 1, dropped: 1 },
        };
        expect(finalScreenshotReceipt(valid, manifest)).toEqual({
            attached: 1,
            dropped: 1,
        });
        for (const remote of [
            { ...valid, id: "another-session" },
            { ...valid, status: "completing" },
            { ...valid, recording_id: null },
            { ...valid, screenshots: { digest, accepted: 2 } },
            {
                ...valid,
                screenshots: { digest, accepted: 2, attached: 2, dropped: 1 },
            },
            {
                ...valid,
                screenshots: {
                    ...valid.screenshots,
                    digest: await screenshotManifestDigest([first]),
                },
            },
        ])
            expect(finalScreenshotReceipt(remote, manifest)).toBeNull();
    });
});
