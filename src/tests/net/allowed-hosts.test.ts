import { describe, expect, it } from "vitest";
import { isNamedHost, parseAllowedHosts } from "@/lib/net/allowed-hosts";

function names(list: string, url: string): boolean {
    const allowed = parseAllowedHosts(list);
    if (!allowed) throw new Error("no list");
    return isNamedHost(allowed, new URL(url));
}

describe("parseAllowedHosts", () => {
    it.each([undefined, "", "  \n"])("reads %j as no list", (value) => {
        expect(parseAllowedHosts(value)).toBeUndefined();
    });

    it("reads the word public apart from the hosts", () => {
        expect(parseAllowedHosts(" Public , agent-bridge:8787,")).toEqual({
            publicInternet: true,
            hosts: [
                { hostname: "agent-bridge", subdomains: false, port: "8787" },
            ],
        });
        expect(parseAllowedHosts("api.openai.com")?.publicInternet).toBe(false);
    });

    it.each([
        ",",
        "*",
        "*.",
        "https://api.openai.com",
        "api.openai.com/v1",
        "user@api.openai.com",
        "api.*.com",
        "localhost:",
        "localhost:99999",
        "localhost:http",
        "::1",
        "[::1",
        "two hosts",
        "api.openai.com;localhost",
    ])("refuses %j and shows what a host looks like", (value) => {
        expect(() => parseAllowedHosts(value)).toThrow(
            /is not a host\. Use a host with an optional port/,
        );
    });
});

describe("isNamedHost", () => {
    it.each([
        ["api.openai.com", "https://api.openai.com/v1"],
        ["API.OpenAI.com", "https://api.openai.com./v1"],
        ["api.openai.com.", "https://api.openai.com/v1"],
        ["localhost", "http://localhost:11434/v1"],
        ["localhost:11434", "http://localhost:11434/v1"],
        ["api.openai.com:443", "https://api.openai.com/v1"],
        ["agent-bridge:80", "http://agent-bridge/v1"],
        ["*.example.com", "https://eu.api.example.com/v1"],
        ["*.example.com:8443", "https://eu.example.com:8443/v1"],
        ["192.168.1.10", "http://192.168.1.10:1234/v1"],
        ["my_model-server", "http://my_model-server:8000/v1"],
        ["přepis.example.com", "https://xn--pepis-icb.example.com/v1"],
        ["[::1]:11434", "http://[0:0:0:0:0:0:0:1]:11434/v1"],
        ["127.0.0.1", "http://2130706433/v1"],
    ])("%s covers %s", (list, url) => {
        expect(names(list, url)).toBe(true);
    });

    it.each([
        ["api.openai.com", "https://api.openai.com.example.org/v1"],
        ["api.openai.com", "https://eu.api.openai.com/v1"],
        ["localhost:11434", "http://localhost:11435/v1"],
        ["api.openai.com:443", "http://api.openai.com/v1"],
        ["*.example.com", "https://example.com/v1"],
        ["*.example.com", "https://badexample.com/v1"],
        ["localhost", "http://127.0.0.1:11434/v1"],
        ["api.openai.com", "https://api.openai.com@example.org/v1"],
        ["public", "https://api.openai.com/v1"],
    ])("%s does not cover %s", (list, url) => {
        expect(names(list, url)).toBe(false);
    });
});
