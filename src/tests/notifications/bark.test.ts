import { EventEmitter } from "node:events";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { encryptText } from "@/lib/encryption/fields";
import {
    sendBarkNotification,
    sendNewRecordingBarkNotification,
} from "@/lib/notifications/bark";

const { dnsLookup, env, httpsRequest } = vi.hoisted(() => ({
    dnsLookup: vi.fn(),
    httpsRequest: vi.fn(),
    env: {
        APP_URL: "https://app.example.com",
        ENCRYPTION_KEY: "ab".repeat(32),
        IS_HOSTED: false,
        WEBHOOKS_REQUIRE_PUBLIC_TARGETS: undefined as boolean | undefined,
    },
}));

vi.mock("@/lib/env", () => ({ env }));
vi.mock("@/lib/posthog-server", () => ({ captureServerException: vi.fn() }));
vi.mock("node:dns/promises", () => ({ lookup: dnsLookup }));
vi.mock("node:https", () => ({ request: httpsRequest }));

const addresses = [{ address: "93.184.215.14", family: 4 }];
const pushUrl = "https://bark.example.com/test-device-key/push";
const payload = { body: "Example" };

function stubPinnedResponse(statusCode: number) {
    const response = { statusCode, destroy: vi.fn() };
    const end = vi.fn();
    httpsRequest.mockImplementation((_url, _options, onResponse) => {
        end.mockImplementation(() => onResponse(response));
        return Object.assign(new EventEmitter(), { end });
    });
    return { response, end };
}

describe("Bark notifications", () => {
    beforeEach(() => {
        vi.resetAllMocks();
        env.IS_HOSTED = false;
        env.WEBHOOKS_REQUIRE_PUBLIC_TARGETS = undefined;
        vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(null)));
        vi.spyOn(console, "warn").mockImplementation(() => {});
    });

    afterEach(() => {
        vi.useRealTimers();
        vi.unstubAllGlobals();
        vi.restoreAllMocks();
    });

    it.each([
        "file:",
        "https://user:test-key@bark.example.com/push",
    ])("refuses a URL outside the webhook policy before transport (%s)", async (url) => {
        await expect(sendBarkNotification(url, payload)).resolves.toBe(false);
        expect(fetch).not.toHaveBeenCalled();
        expect(httpsRequest).not.toHaveBeenCalled();
    });

    it("accepts a legacy plaintext private HTTP target in self-host mode", async () => {
        const url = "http://bark.internal:8080/test-device-key/push";
        await expect(sendNewRecordingBarkNotification(url, 1)).resolves.toBe(
            true,
        );
        expect(fetch).toHaveBeenCalledExactlyOnceWith(
            url,
            expect.objectContaining({ method: "POST", redirect: "manual" }),
        );
        expect(dnsLookup).not.toHaveBeenCalled();
        expect(httpsRequest).not.toHaveBeenCalled();
    });

    it("decrypts the stored URL and pins hosted delivery to the checked addresses", async () => {
        env.IS_HOSTED = true;
        dnsLookup.mockResolvedValue(addresses);
        const { response, end } = stubPinnedResponse(204);

        await expect(
            sendNewRecordingBarkNotification(encryptText(pushUrl), 1),
        ).resolves.toBe(true);

        expect(dnsLookup).toHaveBeenCalledExactlyOnceWith("bark.example.com", {
            all: true,
            verbatim: true,
        });
        expect(httpsRequest).toHaveBeenCalledExactlyOnceWith(
            new URL(pushUrl),
            expect.objectContaining({ method: "POST", agent: false }),
            expect.any(Function),
        );
        const onLookup = vi.fn();
        httpsRequest.mock.calls[0][1].lookup(
            "bark.example.com",
            { all: true },
            onLookup,
        );
        expect(onLookup).toHaveBeenCalledExactlyOnceWith(null, addresses);
        expect(end).toHaveBeenCalledWith(
            expect.stringContaining("New recording synced"),
        );
        expect(response.destroy).toHaveBeenCalledOnce();
        expect(fetch).not.toHaveBeenCalled();
    });

    it("skips a previously saved URL when DNS returns a private address", async () => {
        env.WEBHOOKS_REQUIRE_PUBLIC_TARGETS = true;
        dnsLookup.mockResolvedValue([{ address: "192.168.10.1", family: 4 }]);

        await expect(sendBarkNotification(pushUrl, payload)).resolves.toBe(
            false,
        );
        expect(console.warn).toHaveBeenCalledExactlyOnceWith(
            "Bark notification skipped: stored URL is invalid, blocked, or could not be resolved",
        );
        expect(httpsRequest).not.toHaveBeenCalled();
        expect(fetch).not.toHaveBeenCalled();
    });

    it.each([
        302, 503,
    ])("discards HTTP %i bodies and fails without a follow-up fetch", async (status) => {
        const cancel = vi.fn();
        const body = new ReadableStream({ cancel });
        vi.mocked(fetch).mockResolvedValue(
            new Response(body, {
                status,
                headers: { Location: "https://other.example.com/" },
            }),
        );

        await expect(sendBarkNotification(pushUrl, payload)).resolves.toBe(
            false,
        );
        expect(fetch).toHaveBeenCalledExactlyOnceWith(
            pushUrl,
            expect.objectContaining({ redirect: "manual" }),
        );
        expect(cancel).toHaveBeenCalledOnce();
        expect(console.warn).toHaveBeenCalledExactlyOnceWith(
            "Bark notification failed with HTTP status",
            status,
        );
    });

    it("fails a pinned redirect after the first response headers", async () => {
        env.IS_HOSTED = true;
        dnsLookup.mockResolvedValue(addresses);
        const { response } = stubPinnedResponse(307);

        await expect(sendBarkNotification(pushUrl, payload)).resolves.toBe(
            false,
        );
        expect(httpsRequest).toHaveBeenCalledOnce();
        expect(response.destroy).toHaveBeenCalledOnce();
        expect(fetch).not.toHaveBeenCalled();
    });

    it("times out after three seconds including DNS and skips a late answer", async () => {
        vi.useFakeTimers();
        env.IS_HOSTED = true;
        const dns = Promise.withResolvers<typeof addresses>();
        dnsLookup.mockReturnValue(dns.promise);
        const result = sendBarkNotification(pushUrl, payload);

        await vi.advanceTimersByTimeAsync(3000);
        await expect(result).resolves.toBe(false);
        expect(console.warn).toHaveBeenCalledExactlyOnceWith(
            "Bark notification timed out",
        );
        dns.resolve(addresses);
        await vi.advanceTimersByTimeAsync(0);
        expect(httpsRequest).not.toHaveBeenCalled();
        expect(fetch).not.toHaveBeenCalled();
    });

    it("aborts a stalled fetch when the deadline expires", async () => {
        vi.useFakeTimers();
        vi.mocked(fetch).mockReturnValue(new Promise(() => {}));
        const result = sendBarkNotification(pushUrl, payload);

        await vi.advanceTimersByTimeAsync(3000);
        await expect(result).resolves.toBe(false);
        expect(vi.mocked(fetch).mock.calls[0][1]?.signal?.aborted).toBe(true);
    });

    it("keeps transport error details out of logs", async () => {
        vi.mocked(fetch).mockRejectedValue(
            new Error(`Unable to send to ${pushUrl}`),
        );
        await expect(sendBarkNotification(pushUrl, payload)).resolves.toBe(
            false,
        );
        expect(console.warn).toHaveBeenCalledExactlyOnceWith(
            "Failed to send Bark notification",
        );
    });
});
