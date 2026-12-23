/**
 * @vitest-environment jsdom
 */

import {
    cleanup,
    fireEvent,
    render,
    screen,
    waitFor,
} from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { PlaudReconnectBanner } from "@/components/dashboard/plaud-reconnect-banner";
import { PlaudConnectTabs } from "@/components/plaud-connect-tabs";
import { PlaudAccountSection } from "@/components/settings-sections/plaud-account-section";
import type { PlaudPreviousSignIn } from "@/lib/plaud/connect-method";

afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
});

function selectedTab() {
    return screen.getByRole("tab", { selected: true }).textContent;
}

const byEmail: PlaudPreviousSignIn = {
    method: "email",
    email: "jitka@example.com",
    server: "eu",
};

describe("reconnecting Plaud with the last sign-in", () => {
    it("starts on the connector without a previous sign-in", () => {
        render(<PlaudConnectTabs onConnected={vi.fn()} />);
        expect(selectedTab()).toBe("Sign in with Plaud");
    });

    it("sends the code to the remembered email in one click", async () => {
        const request = vi.fn(
            async (_url: string, _init?: RequestInit) =>
                new Response(
                    JSON.stringify({
                        otpToken: "otp",
                        apiBase: "https://api-euc1.plaud.ai",
                    }),
                ),
        );
        vi.stubGlobal("fetch", request);
        render(
            <PlaudReconnectBanner
                show
                sessionExpiresAt={null}
                previousSignIn={byEmail}
                onReconnected={vi.fn()}
            />,
        );
        fireEvent.click(screen.getByRole("button", { name: "Reconnect" }));

        expect(selectedTab()).toBe("Email code");
        expect(screen.getByLabelText("Plaud Email")).toHaveProperty(
            "value",
            "jitka@example.com",
        );
        fireEvent.click(
            screen.getByRole("button", { name: "Send Verification Code" }),
        );
        await screen.findByLabelText("Verification Code");
        expect(JSON.parse(String(request.mock.calls[0][1]?.body))).toEqual({
            email: "jitka@example.com",
        });
    });

    it("keeps the known email when the method is not known", () => {
        render(
            <PlaudConnectTabs
                previousSignIn={{ ...byEmail, method: null }}
                onConnected={vi.fn()}
            />,
        );
        expect(selectedTab()).toBe("Sign in with Plaud");
        fireEvent.click(screen.getByRole("tab", { name: "Email code" }));
        expect(screen.getByLabelText("Plaud Email")).toHaveProperty(
            "value",
            "jitka@example.com",
        );
    });

    it("fills in the region of a pasted token and reports the method", async () => {
        const request = vi.fn(
            async (_url: string, _init?: RequestInit) => new Response("{}"),
        );
        vi.stubGlobal("fetch", request);
        const onConnected = vi.fn();
        render(
            <PlaudConnectTabs
                previousSignIn={{
                    method: "token",
                    email: null,
                    server: "custom",
                    apiBase: "https://api-test.plaud.ai",
                }}
                onConnected={onConnected}
            />,
        );
        expect(selectedTab()).toBe("Paste token");
        fireEvent.change(screen.getByLabelText("Access token"), {
            target: { value: "a.b.c" },
        });
        fireEvent.click(
            screen.getByRole("button", { name: "Connect with token" }),
        );
        await waitFor(() => expect(onConnected).toHaveBeenCalled());
        expect(JSON.parse(String(request.mock.calls[0][1]?.body))).toEqual({
            accessToken: "a.b.c",
            apiBase: "https://api-test.plaud.ai",
            method: "token",
        });
    });

    it("fills in the reconnect dialog in Settings too", async () => {
        vi.stubGlobal(
            "fetch",
            vi.fn(
                async () =>
                    new Response(
                        JSON.stringify({
                            connected: true,
                            server: "eu",
                            plaudEmail: "jitka@example.com",
                            connectMethod: "email",
                            needsReconnect: true,
                        }),
                    ),
            ),
        );
        render(<PlaudAccountSection />);
        fireEvent.click(
            await screen.findByRole("button", { name: "Reconnect" }),
        );
        expect(selectedTab()).toBe("Email code");
        expect(screen.getByLabelText("Plaud Email")).toHaveProperty(
            "value",
            "jitka@example.com",
        );
    });

    it("shows no HTML entity in the links", () => {
        render(<PlaudConnectTabs onConnected={vi.fn()} />);
        for (const name of ["Email code", "Paste token"]) {
            fireEvent.click(screen.getByRole("tab", { name }));
            expect(document.body.textContent).not.toContain("&nbsp;");
        }
    });
});
