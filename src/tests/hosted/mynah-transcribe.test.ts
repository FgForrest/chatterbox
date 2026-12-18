import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { reserveMock, releaseMock, commitMock, envMock } = vi.hoisted(() => ({
    reserveMock: vi.fn(),
    releaseMock: vi.fn(),
    commitMock: vi.fn(),
    envMock: {
        IS_HOSTED: true,
        MYNAH_BASE_URL: "https://mynah.test",
        MYNAH_SERVICE_TOKEN: "secret",
        APP_URL: "https://app.test" as string | undefined,
        BETTER_AUTH_SECRET: "test-secret-at-least-32-characters-long",
    },
}));

vi.mock("@/lib/hosted/billing/enforcement", () => ({
    reserveMynah: reserveMock,
    releaseMynahReservation: releaseMock,
    commitMynahReservation: commitMock,
}));
vi.mock("@/lib/env", () => ({ env: envMock }));

import { AppError, ErrorCode } from "@/lib/errors";
import {
    isMynahConfigured,
    MynahBudgetExhaustedError,
    transcribeViaMynah,
} from "@/lib/hosted/transcription/mynah";
import {
    audioHandoffMatches,
    verifyAudioHandoffToken,
} from "@/lib/recordings/audio-handoff";

const audio = {
    recordingId: "rec-1",
    ownerUserId: "owner-1",
    fileMd5: "0123456789abcdef0123456789abcdef",
    cutAt: new Date("2026-12-01T10:00:00.000Z"),
};
const input = {
    userId: "u1",
    audio,
    durationMs: 65_000,
    language: "en",
};

beforeEach(() => {
    vi.clearAllMocks();
    envMock.MYNAH_BASE_URL = "https://mynah.test";
    envMock.APP_URL = "https://app.test";
});

afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
});

describe("isMynahConfigured", () => {
    it("true when hosted with a token", () => {
        expect(isMynahConfigured()).toBe(true);
    });
});

describe("transcribeViaMynah", () => {
    it("rejects non-http(s) base URLs before fetch", async () => {
        envMock.MYNAH_BASE_URL = "file:";
        const fetch = vi.fn();
        vi.stubGlobal("fetch", fetch);

        const error = await transcribeViaMynah(input).catch(
            (error: unknown) => error,
        );
        expect(error).toBeInstanceOf(AppError);
        expect(error).toMatchObject({
            code: ErrorCode.INVALID_INPUT,
            statusCode: 400,
        });
        expect(reserveMock).not.toHaveBeenCalled();
        expect(fetch).not.toHaveBeenCalled();
    });

    it("passes a configured URL with credentials to the transport", async () => {
        envMock.MYNAH_BASE_URL = "https://user:secret@mynah.test";
        reserveMock.mockResolvedValue({
            userId: "u1",
            seconds: 65,
            reserved: true,
        });
        const fetch = vi
            .fn()
            .mockResolvedValue(Response.json({ text: "example" }));
        vi.stubGlobal("fetch", fetch);

        await expect(transcribeViaMynah(input)).resolves.toMatchObject({
            text: "example",
        });
        expect(fetch).toHaveBeenCalledWith(
            `${envMock.MYNAH_BASE_URL}/v1/audio/transcriptions`,
            expect.anything(),
        );
    });

    it("reserves ceil(seconds), commits on success, returns parsed text", async () => {
        reserveMock.mockResolvedValue({
            userId: "u1",
            seconds: 65,
            reserved: true,
        });
        vi.stubGlobal(
            "fetch",
            vi
                .fn()
                .mockResolvedValue(
                    new Response(
                        JSON.stringify({ text: "hello", language: "en" }),
                        { status: 200 },
                    ),
                ),
        );

        const result = await transcribeViaMynah(input);

        expect(reserveMock).toHaveBeenCalledWith({ userId: "u1", seconds: 65 });
        expect(commitMock).toHaveBeenCalledOnce();
        expect(releaseMock).not.toHaveBeenCalled();
        expect(result).toEqual({ text: "hello", detectedLanguage: "en" });
    });

    it("hands Mynah an hour-long handoff link under APP_URL instead of a storage URL", async () => {
        const issuedAt = new Date("2026-12-15T08:00:00.400Z");
        vi.useFakeTimers({ toFake: ["Date"], now: issuedAt });
        reserveMock.mockResolvedValue({
            userId: "u1",
            seconds: 65,
            reserved: true,
        });
        const fetchSpy = vi.fn().mockResolvedValue(
            new Response(JSON.stringify({ text: "hi", language: "en" }), {
                status: 200,
            }),
        );
        vi.stubGlobal("fetch", fetchSpy);

        await transcribeViaMynah(input);

        const [, init] = fetchSpy.mock.calls[0];
        expect(init.headers["content-type"]).toBe("application/json");
        const body = JSON.parse(init.body);
        expect(body).toMatchObject({ response_format: "verbose_json" });
        const url = new URL(body.url);
        expect(url.origin).toBe("https://app.test");
        const prefix = "/api/audio/handoff/";
        expect(url.pathname.startsWith(prefix)).toBe(true);

        const token = url.pathname.slice(prefix.length);
        const handoff = verifyAudioHandoffToken(token, "mynah");
        const expiresAt = Math.floor(issuedAt.getTime() / 1000) + 3600;
        expect(handoff).toMatchObject({
            purpose: "mynah",
            recordingId: "rec-1",
            ownerUserId: "owner-1",
            expiresAt,
        });
        if (!handoff) throw new Error("the link did not verify");
        expect(
            audioHandoffMatches(handoff, {
                fileMd5: audio.fileMd5,
                cutAt: audio.cutAt,
            }),
        ).toBe(true);
        expect(
            verifyAudioHandoffToken(token, "mynah", expiresAt * 1000 - 1),
        ).not.toBeNull();
        expect(
            verifyAudioHandoffToken(token, "mynah", expiresAt * 1000),
        ).toBeNull();
    });

    it.each([
        ["unset", undefined],
        ["not HTTP", "ftp://app.test"],
        ["carrying credentials", "https://user:secret@app.test"],
        ["not a URL", "app.test"],
    ])("fails and refunds without calling Mynah when APP_URL is %s", async (_case, appUrl) => {
        envMock.APP_URL = appUrl;
        reserveMock.mockResolvedValue({
            userId: "u1",
            seconds: 65,
            reserved: true,
        });
        const fetchSpy = vi.fn();
        vi.stubGlobal("fetch", fetchSpy);

        await expect(transcribeViaMynah(input)).rejects.toThrow(/APP_URL/);
        expect(fetchSpy).not.toHaveBeenCalled();
        expect(releaseMock).toHaveBeenCalledOnce();
        expect(commitMock).not.toHaveBeenCalled();
    });

    it.each([
        [
            "a JSON error that echoes the link",
            Response.json(
                {
                    error: {
                        message:
                            "Could not download https://app.test/api/audio/handoff/ah1.secret",
                        type: "invalid_request_error",
                        code: "audio_unreachable",
                    },
                },
                { status: 422 },
            ),
            " (type=invalid_request_error, code=audio_unreachable)",
        ],
        [
            "a JSON error whose code holds a URL",
            Response.json(
                {
                    error: {
                        type: "https://app.test/api/audio/handoff/ah1.secret",
                    },
                },
                { status: 422 },
            ),
            "",
        ],
        [
            "a text body that echoes the link",
            new Response(
                "GET https://app.test/api/audio/handoff/ah1.secret failed",
                { status: 422 },
            ),
            "",
        ],
    ])("logs only the status and safe error fields for %s", async (_case, response, fields) => {
        reserveMock.mockResolvedValue({
            userId: "u1",
            seconds: 65,
            reserved: true,
        });
        vi.stubGlobal("fetch", vi.fn().mockResolvedValue(response));
        const logged = vi
            .spyOn(console, "error")
            .mockImplementation(() => undefined);

        await expect(transcribeViaMynah(input)).rejects.toThrow(
            "Mynah transcription failed (422)",
        );

        expect(logged).toHaveBeenCalledOnce();
        expect(logged.mock.calls[0]).toEqual([
            `[mynah] transcription request failed (422) for user u1${fields}`,
        ]);
        expect(JSON.stringify(logged.mock.calls)).not.toContain("handoff");
        expect(releaseMock).toHaveBeenCalledOnce();
    });

    it.each([
        [
            "an error object",
            Response.json({
                error: {
                    message:
                        "Could not download https://app.test/api/audio/handoff/ah1.secret",
                    type: "server_error",
                    code: "audio_unreachable",
                },
            }),
            " (type=server_error, code=audio_unreachable)",
        ],
        [
            "an error beside a text",
            Response.json({ text: "", error: { code: "model_crashed" } }),
            " (code=model_crashed)",
        ],
        ["no text", Response.json({ language: "en" }), ""],
        ["a text that is not a string", Response.json({ text: 7 }), ""],
        ["null", Response.json(null), ""],
        ["a list", Response.json([{ text: "hello" }]), ""],
        [
            "a page instead of JSON",
            new Response("ah1.secret handoff page", { status: 200 }),
            "",
        ],
    ])("refunds a 200 that carries %s, once and without its body in the error", async (_case, response, fields) => {
        reserveMock.mockResolvedValue({
            userId: "u1",
            seconds: 65,
            reserved: true,
        });
        const fetchSpy = vi.fn().mockResolvedValue(response);
        vi.stubGlobal("fetch", fetchSpy);
        const logged = vi
            .spyOn(console, "error")
            .mockImplementation(() => undefined);

        await expect(transcribeViaMynah(input)).rejects.toThrow(
            /^Mynah returned an invalid transcription response$/,
        );

        expect(fetchSpy).toHaveBeenCalledOnce();
        expect(releaseMock).toHaveBeenCalledOnce();
        expect(commitMock).not.toHaveBeenCalled();
        expect(logged.mock.calls).toEqual([
            [
                `[mynah] transcription response was invalid (200) for user u1${fields}`,
            ],
        ]);
    });

    it.each([
        [
            "silence",
            { text: "", language: "en" },
            { text: "", detectedLanguage: "en" },
        ],
        [
            "a null error",
            { text: "hi", language: null, error: null },
            { text: "hi", detectedLanguage: null },
        ],
        [
            "a language that is not a string",
            { text: "hi", language: 7 },
            { text: "hi", detectedLanguage: null },
        ],
    ])("accepts a transcription with %s", async (_case, body, expected) => {
        reserveMock.mockResolvedValue({
            userId: "u1",
            seconds: 65,
            reserved: true,
        });
        vi.stubGlobal("fetch", vi.fn().mockResolvedValue(Response.json(body)));

        await expect(transcribeViaMynah(input)).resolves.toEqual(expected);

        expect(commitMock).toHaveBeenCalledOnce();
        expect(releaseMock).not.toHaveBeenCalled();
    });

    it("throws budget error and never calls fetch when reservation fails", async () => {
        reserveMock.mockResolvedValue({
            userId: "u1",
            seconds: 65,
            reserved: false,
        });
        const fetchSpy = vi.fn();
        vi.stubGlobal("fetch", fetchSpy);

        await expect(transcribeViaMynah(input)).rejects.toBeInstanceOf(
            MynahBudgetExhaustedError,
        );
        expect(fetchSpy).not.toHaveBeenCalled();
    });

    it("refunds the reservation and gives up after exhausting retries on a persistent transient error", async () => {
        vi.useFakeTimers();
        try {
            reserveMock.mockResolvedValue({
                userId: "u1",
                seconds: 65,
                reserved: true,
            });
            const fetchSpy = vi
                .fn()
                .mockResolvedValue(
                    new Response("upstream down", { status: 502 }),
                );
            vi.stubGlobal("fetch", fetchSpy);

            const result = transcribeViaMynah(input);
            const assertion = expect(result).rejects.toThrow(/502/);
            await vi.runAllTimersAsync();
            await assertion;

            // Initial attempt + 2 retries (MAX_RETRIES).
            expect(fetchSpy).toHaveBeenCalledTimes(3);
            expect(releaseMock).toHaveBeenCalledOnce();
            expect(commitMock).not.toHaveBeenCalled();
        } finally {
            vi.useRealTimers();
        }
    });

    it("does not retry a non-transient (4xx) error", async () => {
        reserveMock.mockResolvedValue({
            userId: "u1",
            seconds: 65,
            reserved: true,
        });
        const fetchSpy = vi
            .fn()
            .mockResolvedValue(new Response("bad request", { status: 400 }));
        vi.stubGlobal("fetch", fetchSpy);

        await expect(transcribeViaMynah(input)).rejects.toThrow(/400/);
        expect(fetchSpy).toHaveBeenCalledOnce();
        expect(releaseMock).toHaveBeenCalledOnce();
    });

    it("retries a transient (524) gateway timeout and succeeds", async () => {
        vi.useFakeTimers();
        try {
            reserveMock.mockResolvedValue({
                userId: "u1",
                seconds: 65,
                reserved: true,
            });
            const fetchSpy = vi
                .fn()
                .mockResolvedValueOnce(
                    new Response("gateway timeout", { status: 524 }),
                )
                .mockResolvedValueOnce(
                    new Response(
                        JSON.stringify({ text: "hi", language: "en" }),
                        { status: 200 },
                    ),
                );
            vi.stubGlobal("fetch", fetchSpy);

            const result = transcribeViaMynah(input);
            await vi.runAllTimersAsync();
            await expect(result).resolves.toEqual({
                text: "hi",
                detectedLanguage: "en",
            });

            expect(fetchSpy).toHaveBeenCalledTimes(2);
            expect(commitMock).toHaveBeenCalledOnce();
            expect(releaseMock).not.toHaveBeenCalled();
        } finally {
            vi.useRealTimers();
        }
    });

    it("reuses the same idempotency key across every retry attempt of one logical request", async () => {
        vi.useFakeTimers();
        try {
            reserveMock.mockResolvedValue({
                userId: "u1",
                seconds: 65,
                reserved: true,
            });
            const fetchSpy = vi
                .fn()
                .mockResolvedValueOnce(
                    new Response("bad gateway", { status: 502 }),
                )
                .mockResolvedValueOnce(
                    new Response(
                        JSON.stringify({ text: "hi", language: "en" }),
                        { status: 200 },
                    ),
                );
            vi.stubGlobal("fetch", fetchSpy);

            const result = transcribeViaMynah(input);
            await vi.runAllTimersAsync();
            await expect(result).resolves.toEqual({
                text: "hi",
                detectedLanguage: "en",
            });

            expect(fetchSpy).toHaveBeenCalledTimes(2);
            const [, firstInit] = fetchSpy.mock.calls[0];
            const [, secondInit] = fetchSpy.mock.calls[1];
            const firstKey = firstInit.headers["idempotency-key"];
            const secondKey = secondInit.headers["idempotency-key"];
            expect(firstKey).toBeTruthy();
            expect(secondKey).toBe(firstKey);
        } finally {
            vi.useRealTimers();
        }
    });

    it("uses a fresh idempotency key for a separate transcription call", async () => {
        reserveMock.mockResolvedValue({
            userId: "u1",
            seconds: 65,
            reserved: true,
        });
        const fetchSpy = vi.fn().mockImplementation(
            async () =>
                new Response(JSON.stringify({ text: "hi", language: "en" }), {
                    status: 200,
                }),
        );
        vi.stubGlobal("fetch", fetchSpy);

        await transcribeViaMynah(input);
        await transcribeViaMynah(input);

        const [, firstInit] = fetchSpy.mock.calls[0];
        const [, secondInit] = fetchSpy.mock.calls[1];
        expect(secondInit.headers["idempotency-key"]).not.toBe(
            firstInit.headers["idempotency-key"],
        );
    });
});
