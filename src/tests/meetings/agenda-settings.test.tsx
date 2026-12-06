// @vitest-environment jsdom

import {
    cleanup,
    fireEvent,
    render,
    screen,
    waitFor,
} from "@testing-library/react";
import { useState } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ProviderRoleSelect } from "@/components/settings/provider-role-select";
import { SettingsContent } from "@/components/settings-content";
import { SettingsNavSidebar } from "@/components/settings-nav-sidebar";
import { SidebarProvider } from "@/components/ui/sidebar";
import type { SettingsSection } from "@/types/settings";

vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn() }) }));

beforeEach(() => {
    vi.stubGlobal(
        "ResizeObserver",
        class {
            observe() {}
            unobserve() {}
            disconnect() {}
        },
    );
});

afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
});

it("opens Agenda next to Topics and Learning and saves or clears its default independently", async () => {
    let agenda: string | null = null;
    const fetchMock = vi.fn<typeof fetch>(async (url, init) => {
        if (String(url).endsWith("/default-agenda")) {
            agenda =
                init?.method === "DELETE"
                    ? null
                    : JSON.parse(String(init?.body)).providerId;
            return Response.json({ success: true });
        }
        return Response.json(
            String(url).includes("organization-providers")
                ? { providers: [] }
                : {
                      providers: [
                          {
                              id: "summary",
                              provider: "custom",
                              defaultModel: "Summary model",
                          },
                          {
                              id: "chat",
                              provider: "custom",
                              defaultModel: "Agenda model",
                          },
                      ],
                      defaults: { summary: "summary", agenda },
                  },
        );
    });
    vi.stubGlobal("fetch", fetchMock);
    function Settings() {
        const [section, setSection] = useState<SettingsSection>("agenda");
        return (
            <SidebarProvider>
                <SettingsNavSidebar
                    activeSection={section}
                    keyboardSelectedIndex={-1}
                    isHosted={false}
                    onSectionChange={setSection}
                />
                <SettingsContent activeSection={section} />
            </SidebarProvider>
        );
    }
    render(<Settings />);
    const items = screen
        .getAllByRole("button", { name: /settings$/i })
        .map((button) => button.getAttribute("aria-label"));
    expect(
        items.slice(
            items.indexOf("Topics settings"),
            items.indexOf("Learning settings") + 1,
        ),
    ).toEqual(["Topics settings", "Agenda settings", "Learning settings"]);
    fireEvent.click(screen.getByRole("button", { name: "Agenda settings" }));
    const picker = screen.getByRole("combobox", { name: "Agenda provider" });
    await waitFor(() => expect(picker).toHaveProperty("disabled", false));
    expect(
        screen.getByRole("heading", { name: "Agenda", level: 2 }),
    ).toBeTruthy();
    expect(
        screen.getByText("Choose the default provider for agenda drafts."),
    ).toBeTruthy();
    expect(
        screen
            .getByRole("link", { name: "Set in your profiles" })
            .getAttribute("href"),
    ).toBe("#profiles");
    expect(picker.textContent).toContain("Same as summaries");
    fireEvent.keyDown(picker, { key: "Enter" });
    fireEvent.click(
        await screen.findByRole("option", { name: "custom · Agenda model" }),
    );
    await waitFor(() => expect(picker.textContent).toContain("Agenda model"));
    expect(fetchMock).toHaveBeenCalledWith(
        "/api/settings/ai/providers/default-agenda",
        expect.objectContaining({
            method: "PUT",
            body: JSON.stringify({ providerId: "chat" }),
        }),
    );
    fireEvent.keyDown(picker, { key: "Enter" });
    fireEvent.click(
        await screen.findByRole("option", { name: "Same as summaries" }),
    );
    await waitFor(() =>
        expect(picker.textContent).toContain("Same as summaries"),
    );
    expect(fetchMock).toHaveBeenCalledWith(
        "/api/settings/ai/providers/default-agenda",
        expect.objectContaining({ method: "DELETE" }),
    );
});

it.each([
    ["agenda", "Agenda provider", "Same as summaries"],
    ["summary", "Summary provider", "Automatic: custom · Chat model"],
] as const)("shows the expected fallback for the %s provider", async (purpose, label, fallback) => {
    vi.stubGlobal(
        "fetch",
        vi.fn<typeof fetch>(async (url) =>
            Response.json(
                String(url).includes("organization-providers")
                    ? { providers: [] }
                    : {
                          providers: [
                              {
                                  id: "chat",
                                  provider: "custom",
                                  defaultModel: "Chat model",
                              },
                          ],
                          defaults: { agenda: null, summary: null },
                      },
            ),
        ),
    );
    render(<ProviderRoleSelect purpose={purpose} />);

    const picker = screen.getByRole("combobox", { name: label });
    await waitFor(() => expect(picker).toHaveProperty("disabled", false));
    expect(picker.textContent).toContain(fallback);
    fireEvent.keyDown(picker, { key: "Enter" });
    const option = await screen.findByRole("option", { name: fallback });
    if (purpose === "agenda") {
        expect(option.getAttribute("aria-selected")).toBe("true");
        expect(
            screen.queryByRole("option", { name: /^Automatic:/ }),
        ).toBeNull();
    } else {
        expect(option.getAttribute("aria-disabled")).toBe("true");
    }
});
