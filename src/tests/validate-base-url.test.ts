import { beforeEach, describe, expect, it, vi } from "vitest";
import { providerBaseUrl, validateAiBaseUrl } from "@/lib/ai/validate-base-url";
import { env } from "@/lib/env";
import { parseAllowedHosts } from "@/lib/net/allowed-hosts";

vi.mock("@/lib/env", () => ({ env: {} }));
const { lookup } = vi.hoisted(() => ({ lookup: vi.fn() }));
vi.mock("node:dns/promises", () => ({ lookup }));

function allow(list?: string) {
    env.AI_PROVIDER_ALLOWED_HOSTS = parseAllowedHosts(list);
}

const REFUSED = {
    ok: false,
    message: expect.stringMatching(
        /does not allow AI requests to .+AI_PROVIDER_ALLOWED_HOSTS/,
    ),
};

const privateUrls = [
    "http://localhost:1234/v1",
    "http://LOCALHOST/v1",
    "https://localhost",
    "http://localhost.:1234/v1",
    "http://app.localhost/v1",
    "http://127.0.0.1:11434/v1",
    "http://127.1.2.3/v1",
    "http://0.0.0.0:8080/v1",
    "http://[::1]:1234/v1",
    "http://[::]:8080/v1",
    "http://[::ffff:127.0.0.1]:1234/v1",
    "http://10.0.0.1/v1",
    "http://172.16.0.1/v1",
    "http://172.31.255.254/v1",
    "http://192.168.1.10/v1",
    "http://169.254.169.254/v1",
    "http://[fd00:ec2::254]/v1",
    "http://[fc00::1]/v1",
    "http://[fe80::1]/v1",
    "http://[::ffff:10.0.0.1]/v1",
    "http://[::ffff:192.168.0.1]/v1",
    "http://[::ffff:a9fe:a9fe]/v1",
    "http://service.internal/v1",
    "http://service.internal./v1",
    "http://service.local/v1",
    "http://service.lan/v1",
    "http://service.home.arpa/v1",
];

describe("validateAiBaseUrl", () => {
    beforeEach(() => {
        allow();
        vi.mocked(lookup).mockReset();
        vi.mocked(lookup).mockResolvedValue([
            { address: "8.8.8.8", family: 4 },
        ]);
    });

    it.each([
        null,
        undefined,
        "",
        " \t\n ",
    ])("allows default endpoint %j without a list and with public", async (url) => {
        for (const list of [undefined, "public"]) {
            allow(list);
            await expect(validateAiBaseUrl(url, "OpenAI")).resolves.toEqual({
                ok: true,
            });
        }
        expect(providerBaseUrl(url)).toBeUndefined();
        expect(lookup).not.toHaveBeenCalled();
    });

    it.each([
        "  https://api.example.com/v1  ",
        "https://api.example.com/v1\n",
        "HTTPS://API.EXAMPLE.COM/v1",
        "https:api.example.com/v1",
    ])("accepts URL parser forms without a list and with public", async (url) => {
        for (const list of [undefined, "public"]) {
            allow(list);
            await expect(validateAiBaseUrl(url, "Custom")).resolves.toEqual({
                ok: true,
            });
        }
        expect(providerBaseUrl(url)).toBe(url);
        expect(lookup).toHaveBeenCalledWith("api.example.com", {
            all: true,
            verbatim: true,
        });
    });

    it.each(privateUrls)("public does not cover %s", async (url) => {
        allow("public");
        await expect(validateAiBaseUrl(url, "Custom")).resolves.toEqual(
            REFUSED,
        );
        expect(lookup).not.toHaveBeenCalled();
    });

    it.each([
        ...privateUrls,
        "http://ollama:11434/v1",
        "https://api.example.com/v1",
        "HTTP://lm-studio:1234/v1",
    ])("accepts %s without a list and without DNS", async (url) => {
        await expect(validateAiBaseUrl(url, "Custom")).resolves.toEqual({
            ok: true,
        });
        expect(lookup).not.toHaveBeenCalled();
    });

    it.each([
        "https://api.example.com/v1",
        "http://localhostfoo.example.com/v1",
        "http://my-localhost.example.com/v1",
        "http://[::ffff:8.8.8.8]/v1",
        "http://128.0.0.1/v1",
        "http://172.15.0.1/v1",
        "http://172.32.0.1/v1",
    ])("public covers %s", async (url) => {
        allow("public");
        await expect(validateAiBaseUrl(url, "Custom")).resolves.toEqual({
            ok: true,
        });
    });

    it("accepts a named private host without DNS, next to public or alone", async () => {
        for (const list of ["public, ollama:11434", "ollama"]) {
            allow(list);
            await expect(
                validateAiBaseUrl("http://ollama:11434/v1", "Ollama"),
            ).resolves.toEqual({ ok: true });
        }
        expect(lookup).not.toHaveBeenCalled();
    });

    it("refuses a public host the list does not name", async () => {
        allow("api.openai.com, ollama:11434");
        for (const url of [
            "https://api.example.com/v1",
            "http://ollama:11435/v1",
        ]) {
            await expect(validateAiBaseUrl(url, "Custom")).resolves.toEqual(
                REFUSED,
            );
        }
        expect(lookup).not.toHaveBeenCalled();
    });

    it.each([
        ["OpenAI", "api.openai.com"],
        ["Custom", "api.openai.com"],
        ["Google Gemini", "generativelanguage.googleapis.com"],
        ["ElevenLabs", "api.elevenlabs.io"],
        ["Speechmatics", "asr.api.speechmatics.com"],
    ])("checks the address %s uses without a base URL", async (provider, host) => {
        allow("localhost");
        await expect(validateAiBaseUrl("", provider)).resolves.toEqual({
            ok: false,
            message: expect.stringContaining(`AI requests to ${host}.`),
        });
        allow(host);
        await expect(validateAiBaseUrl("", provider)).resolves.toEqual({
            ok: true,
        });
    });

    it.each([
        "10.0.0.1",
        "172.20.0.1",
        "192.168.1.10",
        "169.254.169.254",
        "fd00:ec2::254",
        "fe80::1",
        "::ffff:192.168.0.1",
    ])("rejects a public name with a private DNS answer %s", async (address) => {
        allow("public");
        vi.mocked(lookup).mockResolvedValue([
            { address: "8.8.8.8", family: 4 },
            { address, family: address.includes(":") ? 6 : 4 },
        ]);
        await expect(
            validateAiBaseUrl("https://api.example.com/v1", "Custom"),
        ).resolves.toEqual(REFUSED);
    });

    it("rejects unparseable URLs", async () => {
        await expect(
            validateAiBaseUrl("not a url", "Custom"),
        ).resolves.toMatchObject({
            ok: false,
            message: expect.stringContaining("valid absolute URL"),
        });
    });
    it.each([
        "file:",
        "  file:///x",
        "FILE:",
        "data:text/plain,example",
        "ftp://example.com",
        "blob:https://example.com/example",
        "javascript:void(0)",
        "/v1",
        "//api.example.com/v1",
        "https://",
        "https://user@example.com/v1",
        "https://:secret@example.com/v1",
        " https://user:secret@example.com/v1\n",
        42,
    ])("rejects invalid provider base URLs whatever the list", async (url) => {
        for (const list of [undefined, "public", "example.com"]) {
            allow(list);
            await expect(validateAiBaseUrl(url, "Custom")).resolves.toEqual({
                ok: false,
                message:
                    "Enter a valid absolute URL using HTTP or HTTPS without credentials.",
            });
        }
        expect(lookup).not.toHaveBeenCalled();
    });
    it("rejects unresolved and empty DNS answers", async () => {
        allow("public");
        vi.mocked(lookup)
            .mockRejectedValueOnce(new Error("ENOTFOUND"))
            .mockResolvedValueOnce([]);
        for (let i = 0; i < 2; i++)
            await expect(
                validateAiBaseUrl("https://missing.example.com/v1", "Custom"),
            ).resolves.toEqual({
                ok: false,
                message: expect.stringContaining("could not be resolved"),
            });
    });
});
