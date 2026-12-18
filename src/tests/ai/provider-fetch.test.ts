import type { IncomingMessage, RequestOptions } from "node:http";
import type { LookupFunction } from "node:net";
import { PassThrough, Writable } from "node:stream";
import { gzipSync } from "node:zlib";
import { OpenAI } from "openai";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { lookup, transport } = vi.hoisted(() => ({
    lookup: vi.fn(),
    transport: vi.fn(),
}));
vi.mock("node:dns/promises", () => ({ lookup }));
vi.mock("node:http", () => ({ request: transport }));
vi.mock("node:https", () => ({ request: transport }));
vi.mock("@/lib/env", () => ({
    env: { WHISPER_REQUEST_TIMEOUT_MS: 60_000 },
}));
vi.mock("@/lib/posthog-server", () => ({ captureServerException: vi.fn() }));

import { providerFetch, vendorFetch } from "@/lib/ai/provider-fetch";
import { providerBaseUrl, validateAiBaseUrl } from "@/lib/ai/validate-base-url";
import { env } from "@/lib/env";
import { AppError, ErrorCode, mapErrorToAppError } from "@/lib/errors";
import { isRetryableError } from "@/lib/jobs/retryable";
import { parseAllowedHosts } from "@/lib/net/allowed-hosts";
import {
    elevenLabsTranscribe,
    resolveElevenLabsUrl,
} from "@/lib/transcription/elevenlabs-transcribe";
import {
    resolveSpeechmaticsBase,
    speechmaticsTranscribe,
} from "@/lib/transcription/speechmatics-transcribe";

function allow(list?: string) {
    env.AI_PROVIDER_ALLOWED_HOSTS = parseAllowedHosts(list);
}

let status: number;
let responseBody: Buffer;
let responseHeaders: string[];
let sent: Buffer[];

beforeEach(() => {
    allow("public");
    lookup.mockReset().mockResolvedValue([
        { address: "8.8.8.8", family: 4 },
        { address: "2606:4700:4700::1111", family: 6 },
    ]);
    sent = [];
    status = 200;
    responseBody = Buffer.from('{"ok":true}');
    responseHeaders = ["Content-Type", "application/json"];
    transport
        .mockReset()
        .mockImplementation(
            (
                options: RequestOptions,
                receive: (response: IncomingMessage) => void,
            ) => {
                const outgoing = Object.assign(
                    new Writable({
                        write(chunk: Buffer, _encoding, callback) {
                            sent.push(Buffer.from(chunk));
                            callback();
                        },
                        final(callback) {
                            const incoming = Object.assign(new PassThrough(), {
                                statusCode: status,
                                statusMessage: "OK",
                                rawHeaders: responseHeaders,
                            });
                            receive(incoming as unknown as IncomingMessage);
                            incoming.end(responseBody);
                            callback();
                        },
                    }),
                    { setTimeout: vi.fn() },
                );
                options.signal?.addEventListener(
                    "abort",
                    () => outgoing.destroy(new Error("aborted")),
                    { once: true },
                );
                return outgoing;
            },
        );
});
afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
});

describe("provider fetch with public", () => {
    const requestPaths = {
        providerFetch: () => providerFetch("https://api.example.com/v1/models"),
        elevenLabs: () =>
            elevenLabsTranscribe({
                apiKey: "test-key",
                model: "scribe_v2",
                file: new File(["audio"], "sample.wav"),
                baseUrl: "https://api.example.com",
            }),
    };

    describe.each(
        Object.entries(requestPaths),
    )("%s error classification", (name, run) => {
        it.each([
            "EAI_AGAIN",
            "ENOTFOUND",
            "empty answer",
        ])("preserves the final DNS failure (%s)", async (code) => {
            vi.useFakeTimers();
            if (code === "empty answer") lookup.mockResolvedValue([]);
            else
                lookup.mockRejectedValue(
                    Object.assign(new Error("DNS failed"), { code }),
                );
            const result = run().catch((error: unknown) => error);
            await vi.runAllTimersAsync();
            const error: unknown = await result;
            expect(mapErrorToAppError(error)).toMatchObject({
                code: ErrorCode.SERVICE_UNAVAILABLE,
                statusCode: 503,
                message: expect.stringContaining("could not be resolved"),
            });
            expect(isRetryableError(error)).toBe(true);
            expect(transport).not.toHaveBeenCalled();
            expect(lookup).toHaveBeenCalledTimes(
                name === "elevenLabs" && code !== "EAI_AGAIN" ? 3 : 1,
            );
        });

        it("does not retry private DNS answers", async () => {
            lookup.mockResolvedValue([{ address: "10.0.0.1", family: 4 }]);
            const error: unknown = await run().catch((error: unknown) => error);
            expect(mapErrorToAppError(error)).toMatchObject({
                code: ErrorCode.INVALID_INPUT,
                statusCode: 400,
            });
            expect(isRetryableError(error)).toBe(false);
            expect(transport).not.toHaveBeenCalled();
        });
    });

    it("rechecks DNS at request time after a successful save", async () => {
        await expect(
            validateAiBaseUrl("https://api.example.com/v1", "Custom"),
        ).resolves.toEqual({ ok: true });
        lookup.mockResolvedValue([{ address: "169.254.169.254", family: 4 }]);
        await expect(
            providerFetch("https://api.example.com/v1/models"),
        ).rejects.toMatchObject({ code: "INVALID_INPUT", statusCode: 400 });
        expect(transport).not.toHaveBeenCalled();
    });

    it.each([
        "http://10.0.0.1/v1/models",
        "http://[fd00:ec2::254]/v2/jobs",
        "http://api.internal/models",
        "file:",
    ])("blocks %s before HTTP", async (url) => {
        await expect(providerFetch(url)).rejects.toMatchObject({
            statusCode: 400,
        });
        expect(transport).not.toHaveBeenCalled();
    });

    it("rejects credentials on the pinned transport before DNS or HTTP", async () => {
        const fetch = vi.fn();
        vi.stubGlobal("fetch", fetch);
        await expect(
            providerFetch(" HTTPS://user:secret@api.example.com/v1\n"),
        ).rejects.toMatchObject({
            code: ErrorCode.INVALID_INPUT,
            statusCode: 400,
        });
        expect(lookup).not.toHaveBeenCalled();
        expect(transport).not.toHaveBeenCalled();
        expect(fetch).not.toHaveBeenCalled();
    });

    it("pins all checked addresses while retaining hostname and TLS authority", async () => {
        const response = await providerFetch(
            "https://api.example.com:8443/v1/models?q=1",
            { headers: { Authorization: "Bearer test-key" } },
        );
        await expect(response.json()).resolves.toEqual({ ok: true });
        const options = transport.mock.calls[0][0] as RequestOptions & {
            lookup: LookupFunction;
        };
        expect(options).toMatchObject({
            protocol: "https:",
            hostname: "api.example.com",
            port: "8443",
            path: "/v1/models?q=1",
            agent: false,
            headers: {
                host: "api.example.com:8443",
                authorization: "Bearer test-key",
            },
        });
        lookup.mockResolvedValue([{ address: "10.0.0.1", family: 4 }]);
        const callback = vi.fn();
        options.lookup("api.example.com", { all: true }, callback);
        expect(callback).toHaveBeenLastCalledWith(null, [
            { address: "8.8.8.8", family: 4 },
            { address: "2606:4700:4700::1111", family: 6 },
        ]);
        options.lookup("api.example.com", { family: 6 }, callback);
        expect(callback).toHaveBeenLastCalledWith(
            null,
            "2606:4700:4700::1111",
            6,
        );
        expect(lookup).toHaveBeenCalledTimes(1);
    });

    it.each([
        301, 302, 303, 307, 308,
    ])("refuses HTTP %i redirects", async (redirectStatus) => {
        status = redirectStatus;
        responseHeaders.push("Location", "http://169.254.169.254/latest");
        await expect(
            providerFetch("https://api.example.com/v1/models"),
        ).rejects.toThrow("redirects are not allowed");
        expect(transport).toHaveBeenCalledTimes(1);
    });

    it("supports SDK chat and embedding calls with the guarded transport", async () => {
        const client = new OpenAI({
            apiKey: "test-key",
            baseURL: "https://api.example.com/v1",
            fetch: providerFetch,
            maxRetries: 0,
        });
        responseBody = Buffer.from(
            '{"choices":[{"message":{"content":"test reply"}}]}',
        );
        const chat = await client.chat.completions.create({
            model: "example",
            messages: [{ role: "user", content: "Český vstup" }],
        });
        expect(chat.choices[0]?.message.content).toBe("test reply");
        expect(
            Number(transport.mock.calls[0][0].headers["content-length"]),
        ).toBe(Buffer.concat(sent).byteLength);
        responseBody = Buffer.from('{"data":[{"embedding":[0.1,0.2]}]}');
        const embedded = await client.embeddings.create({
            model: "example",
            input: "test input",
            encoding_format: "float",
        });
        expect(embedded.data[0]?.embedding).toEqual([0.1, 0.2]);
        expect(lookup).toHaveBeenCalledTimes(2);
        expect(transport.mock.calls.map(([options]) => options.path)).toEqual([
            "/v1/chat/completions",
            "/v1/embeddings",
        ]);
    });

    it.each([
        " HTTPS://api.example.com/v1/models ",
        "https://api.example.com/v1/models\n",
        "https:api.example.com/v1/models",
    ])("accepts URL parser forms through the pinned transport", async (url) => {
        await expect(providerFetch(url)).resolves.toMatchObject({
            url: "https://api.example.com/v1/models",
        });
        expect(transport).toHaveBeenCalledWith(
            expect.objectContaining({
                hostname: "api.example.com",
                path: "/v1/models",
            }),
            expect.any(Function),
        );
    });

    it("serializes multipart uploads and preserves the boundary", async () => {
        const form = new FormData();
        form.set(
            "file",
            new File(["audio-content"], "sample.wav", { type: "audio/wav" }),
        );
        const response = await providerFetch(
            "https://api.example.com/v1/audio/transcriptions",
            { method: "POST", body: form },
        );
        await response.text();
        expect(transport.mock.calls[0][0].headers["content-type"]).toMatch(
            /^multipart\/form-data; boundary=/,
        );
        expect(Buffer.concat(sent).toString()).toContain("audio-content");
        expect(Buffer.concat(sent).toString()).toContain(
            'filename="sample.wav"',
        );
        expect(
            Number(transport.mock.calls[0][0].headers["content-length"]),
        ).toBe(Buffer.concat(sent).byteLength);
    });

    it("escapes multipart field and file names without injecting headers", async () => {
        const form = new FormData();
        form.append('config"\nname', "first\nsecond\rthird");
        form.append(
            "file",
            new File(["audio"], 'sample"\r\nX-Injected.wav', {
                type: "audio/wav",
            }),
        );
        await (
            await providerFetch("https://api.example.com/v2/jobs", {
                method: "POST",
                body: form,
            })
        ).text();
        const body = Buffer.concat(sent).toString();
        expect(body).toContain('name="config%22%0D%0Aname"');
        expect(body).toContain('filename="sample%22%0D%0AX-Injected.wav"');
        expect(body).toContain("first\r\nsecond\r\nthird");
        expect(body).not.toContain("\r\nX-Injected");
        expect(
            Number(transport.mock.calls[0][0].headers["content-length"]),
        ).toBe(Buffer.concat(sent).byteLength);
    });

    it("streams SDK transcription multipart through the guarded transport", async () => {
        const client = new OpenAI({
            apiKey: "test-key",
            baseURL: "https://api.example.com/v1",
            fetch: providerFetch,
            maxRetries: 0,
        });
        responseBody = Buffer.from('{"text":"test transcript"}');
        const result = await client.audio.transcriptions.create({
            model: "example",
            file: new File(["audio"], "sample.wav"),
        });
        expect(result.text).toBe("test transcript");
        expect(transport.mock.calls[0][0].path).toBe(
            "/v1/audio/transcriptions",
        );
        expect(Buffer.concat(sent).toString()).toContain('name="model"');
        expect(Buffer.concat(sent).toString()).toContain(
            'filename="sample.wav"',
        );
        expect(lookup).toHaveBeenCalledTimes(1);
    });

    it("decodes a compressed streaming response", async () => {
        responseBody = gzipSync(responseBody);
        responseHeaders.push(
            "Content-Encoding",
            "gzip",
            "Content-Length",
            String(responseBody.length),
        );
        const response = await providerFetch(
            "https://api.example.com/v1/models",
        );
        await expect(response.json()).resolves.toEqual({ ok: true });
        expect(response.headers.has("content-encoding")).toBe(false);
    });

    it("honors cancellation before connection", async () => {
        const controller = new AbortController();
        controller.abort();
        await expect(
            providerFetch("https://api.example.com/v1/models", {
                signal: controller.signal,
            }),
        ).rejects.toMatchObject({ name: "AbortError" });
        expect(transport).not.toHaveBeenCalled();
    });
});

describe("provider fetch with named hosts", () => {
    const fetch = vi.fn();
    beforeEach(() => {
        allow("ollama:11434, api.openai.com");
        fetch.mockReset().mockResolvedValue(new Response("reply"));
        vi.stubGlobal("fetch", fetch);
    });

    it.each([
        "http://ollama:11434/v1/models",
        "https://user:secret@api.openai.com/v1/models",
    ])("reaches %s as it is, without DNS or the idle timeout", async (url) => {
        const response = await providerFetch(url, { redirect: "follow" });
        await expect(response.text()).resolves.toBe("reply");
        expect(fetch).toHaveBeenCalledWith(url, {
            redirect: "manual",
            timeout: false,
        });
        expect(lookup).not.toHaveBeenCalled();
        expect(transport).not.toHaveBeenCalled();
    });

    it("prefers the name over public, so a named host may be private", async () => {
        allow("public, ollama:11434");
        await providerFetch("http://ollama:11434/v1/models");
        expect(fetch).toHaveBeenCalledTimes(1);
        expect(lookup).not.toHaveBeenCalled();
    });

    it.each([
        "https://api.example.com/v1/models",
        "http://ollama:11435/v1/models",
        "http://localhost:11434/v1/models",
    ])("refuses %s before DNS or HTTP, for good", async (url) => {
        const error = await providerFetch(url).catch((error: unknown) => error);
        expect(error).toMatchObject({
            code: ErrorCode.INVALID_INPUT,
            statusCode: 400,
            message: expect.stringContaining(
                `AI requests to ${new URL(url).host}. Its administrator can allow the host in AI_PROVIDER_ALLOWED_HOSTS`,
            ),
        });
        expect(isRetryableError(error)).toBe(false);
        expect(fetch).not.toHaveBeenCalled();
        expect(lookup).not.toHaveBeenCalled();
    });

    it("refuses a redirect from a named host", async () => {
        fetch.mockResolvedValue(
            new Response(null, {
                status: 302,
                headers: { Location: "http://169.254.169.254/latest" },
            }),
        );
        await expect(
            providerFetch("http://ollama:11434/v1/models"),
        ).rejects.toThrow("redirects are not allowed");
        expect(fetch).toHaveBeenCalledTimes(1);
    });

    it("holds a vendor address from our code to the same list", async () => {
        const gemini = "https://generativelanguage.googleapis.com/v1beta/x";
        await expect(vendorFetch(gemini)).rejects.toMatchObject({
            code: ErrorCode.INVALID_INPUT,
        });
        expect(fetch).not.toHaveBeenCalled();
        for (const list of ["public", "*.googleapis.com", undefined]) {
            allow(list);
            await vendorFetch(gemini);
        }
        expect(fetch).toHaveBeenCalledTimes(3);
        expect(lookup).not.toHaveBeenCalled();
    });
});

describe("provider fetch without a list", () => {
    beforeEach(() => allow());

    it.each([
        "file:",
        "  file:///x",
        "FILE:",
        new URL("file:"),
        new Request("file:"),
        "data:text/plain,example",
        "ftp://example.com",
        "blob:https://example.com/example",
        "javascript:void(0)",
        " /v1/models",
    ])("rejects invalid request URLs before fetch", async (target) => {
        const fetch = vi.fn();
        vi.stubGlobal("fetch", fetch);

        const error = await providerFetch(target).catch(
            (error: unknown) => error,
        );
        expect(error).toBeInstanceOf(AppError);
        expect(error).toMatchObject({
            code: ErrorCode.INVALID_INPUT,
            statusCode: 400,
            details: { field: "baseUrl" },
        });
        expect(fetch).not.toHaveBeenCalled();
        expect(lookup).not.toHaveBeenCalled();
        expect(transport).not.toHaveBeenCalled();
    });

    it.each([
        ["ElevenLabs", elevenLabsTranscribe, "scribe_v2"],
        ["Speechmatics", speechmaticsTranscribe, "enhanced"],
    ] as const)("%s rejects non-http(s) base URLs before fetch", async (_name, transcribe, model) => {
        const fetch = vi.fn();
        vi.stubGlobal("fetch", fetch);
        const error = await transcribe({
            apiKey: "test-key",
            model,
            file: new File(["audio"], "sample.wav"),
            baseUrl: "file:",
        }).catch((error: unknown) => error);
        expect(error).toBeInstanceOf(AppError);
        expect(error).toMatchObject({
            code: ErrorCode.INVALID_INPUT,
            statusCode: 400,
        });
        expect(fetch).not.toHaveBeenCalled();
    });

    it.each([
        "http://ollama:11434/v1/models",
        "http://192.168.1.10:1234/v1/models",
        "http://169.254.169.254",
        "http://[fd00:ec2::254]",
        "http://api.internal",
        "  http://ollama:11434/v1/models  ",
        "http://ollama:11434/v1/models\n",
        "HTTP://OLLAMA:11434/v1/models",
        "http:ollama:11434/v1/models",
    ])("passes %s to native fetch without DNS or pinning", async (url) => {
        const response = new Response("local response");
        const fetch = vi.fn().mockResolvedValue(response);
        vi.stubGlobal("fetch", fetch);
        const options = { redirect: "follow" as const };
        await expect(providerFetch(url, options)).resolves.toBe(response);
        expect(fetch).toHaveBeenCalledWith(url, { ...options, timeout: false });
        expect(lookup).not.toHaveBeenCalled();
        expect(transport).not.toHaveBeenCalled();
    });

    it.each([
        {
            form: "surrounding whitespace",
            baseUrl: " HTTPS://api.example.com/v1\n",
            requestUrl: "https://api.example.com/v1/chat/completions",
        },
        {
            form: "credentials",
            baseUrl: " https://user:secret@api.example.com/v1\n",
            requestUrl:
                "https://user:secret@api.example.com/v1/chat/completions",
        },
    ])("uses a stored SDK base URL with $form", async ({
        baseUrl,
        requestUrl,
    }) => {
        const fetch = vi.fn().mockResolvedValue(Response.json({ choices: [] }));
        vi.stubGlobal("fetch", fetch);
        const client = new OpenAI({
            apiKey: "test-key",
            baseURL: providerBaseUrl(baseUrl),
            fetch: providerFetch,
            maxRetries: 0,
        });

        await client.chat.completions.create({
            model: "example",
            messages: [],
        });

        expect(fetch).toHaveBeenCalledWith(requestUrl, expect.anything());
        expect(lookup).not.toHaveBeenCalled();
        expect(transport).not.toHaveBeenCalled();
    });
});

describe("native transcription endpoint construction", () => {
    it.each([
        [resolveElevenLabsUrl, "v1", "/v1/speech-to-text"],
        [resolveSpeechmaticsBase, "v2", "/v2"],
    ] as const)("trims the base URL before appending the API path", (resolve, version, path) => {
        expect(resolve(` https://api.example.com/${version}/ \n`)).toBe(
            `https://api.example.com${path}`,
        );
        expect(resolve(`https://user:secret@api.example.com/${version}`)).toBe(
            `https://user:secret@api.example.com${path}`,
        );
        expect(resolve(" \n ")).toBe(resolve(undefined));
    });
});
