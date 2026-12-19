import { unstable_doesMiddlewareMatch } from "next/experimental/testing/server";
import { NextRequest } from "next/server";
import { describe, expect, it, vi } from "vitest";
import { LOGIN_RETURN_PATH_HEADER } from "@/lib/auth/return-path";
import { config, proxy } from "@/proxy";

vi.mock("@/lib/env", () => ({ env: { APP_URL: "https://example.com" } }));

const forwardedHeader = `x-middleware-request-${LOGIN_RETURN_PATH_HEADER}`;

describe("proxy login destination", () => {
    it.each([
        ["/dashboard?meeting=example", "/dashboard?meeting=example"],
        [
            "/dashboard?filter=a:b&example=%20",
            "/dashboard?filter=a:b&example=%20",
        ],
        ["/tasks/example", "/tasks/example"],
    ])("forwards %s after overwriting a forged header", (path, expected) => {
        expect(unstable_doesMiddlewareMatch({ config, url: path })).toBe(true);
        const request = new NextRequest(`https://example.com${path}`, {
            headers: {
                host: "example.com",
                [LOGIN_RETURN_PATH_HEADER]: "/tasks/forged",
                cookie: "session=example",
            },
        });
        const response = proxy(request);
        expect(response.headers.get(forwardedHeader)).toBe(expected);
        expect(response.headers.get("x-middleware-request-cookie")).toBe(
            "session=example",
        );
        expect(response.headers.has(LOGIN_RETURN_PATH_HEADER)).toBe(false);
    });

    it.each([
        "/api/recordings",
        "/api/v1/recordings",
    ])("does not add a destination to %s", (path) => {
        const response = proxy(new NextRequest(`https://example.com${path}`));
        expect(response.headers.has(forwardedHeader)).toBe(false);
    });

    it("keeps ordinary API requests untouched", () => {
        const response = proxy(
            new NextRequest("https://example.com/api/recordings", {
                headers: { [LOGIN_RETURN_PATH_HEADER]: "/tasks/forged" },
            }),
        );
        expect(response.headers.has("x-middleware-override-headers")).toBe(
            false,
        );
    });
});
