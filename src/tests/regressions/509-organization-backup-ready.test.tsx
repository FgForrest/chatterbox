// @vitest-environment jsdom

import {
    cleanup,
    fireEvent,
    render,
    screen,
    waitFor,
} from "@testing-library/react";
import { IntlProvider } from "use-intl/react";
import { afterEach, expect, it, vi } from "vitest";
import SettingsPage from "@/app/(app)/settings/page";
import { ExportSection } from "@/components/settings-sections/export-section";
import { useSettingsNav } from "@/hooks/use-settings-nav";
import { messagesForLocale } from "@/lib/i18n/messages";

const mocks = vi.hoisted(() => ({
    mayUseDelegatedBackup: vi.fn(),
    requireAuth: vi.fn().mockResolvedValue({ user: { id: "curator" } }),
    requireCompletedOnboarding: vi.fn(),
    getSessionActor: vi.fn().mockResolvedValue({ actorId: "curator" }),
}));

vi.mock("@/lib/auth-server", () => ({
    requireAuth: mocks.requireAuth,
    requireCompletedOnboarding: mocks.requireCompletedOnboarding,
    getSessionActor: mocks.getSessionActor,
}));
vi.mock("@/lib/export/delegated-access", () => ({
    mayUseDelegatedBackup: mocks.mayUseDelegatedBackup,
}));
vi.mock("@/lib/org/config", () => ({ isOrgScopeVisible: () => true }));
vi.mock("@/components/app-chrome-provider", () => ({
    useAppChrome: () => ({
        setOrganizationBackupView: vi.fn(),
        setSettingsOpen: vi.fn(),
    }),
}));

afterEach(() => {
    cleanup();
    window.history.replaceState(null, "", "/");
    window.localStorage.clear();
    vi.unstubAllGlobals();
    vi.clearAllMocks();
});

it("opens the Organization settings view for a current curator", async () => {
    mocks.mayUseDelegatedBackup.mockResolvedValue(true);
    const searchParams = Promise.resolve({ view: "org" });

    expect(await SettingsPage({ searchParams })).toMatchObject({
        props: { organizationBackupView: true },
    });

    mocks.mayUseDelegatedBackup.mockResolvedValue(false);
    await expect(SettingsPage({ searchParams })).rejects.toMatchObject({
        digest: "NEXT_HTTP_ERROR_FALLBACK;404",
    });
});

it.each([
    true,
    false,
])("shows a linked backup only if published (%s)", async (publishedOnly) => {
    window.history.replaceState(
        null,
        "",
        "/settings?section=export&view=org&export=from-email",
    );
    const fetchBackup = vi.fn<typeof fetch>(async (url) =>
        url === "/api/backup/from-email"
            ? Response.json({
                  job: {
                      id: "from-email",
                      status: "completed",
                      publishedOnly,
                      createdAt: "2026-01-01T10:00:00Z",
                      recordingCount: null,
                      fileSize: null,
                  },
              })
            : Response.json({ jobs: [], scope: "organization" }),
    );
    vi.stubGlobal("fetch", fetchBackup);
    function Settings() {
        const { activeSection } = useSettingsNav(true, () => {}, false);
        return activeSection === "export" ? (
            <ExportSection organizationBackupView />
        ) : null;
    }

    render(<Settings />);
    if (publishedOnly) {
        expect(
            (
                await screen.findByRole("link", { name: "Download" })
            ).getAttribute("href"),
        ).toBe("/api/backup/from-email/download");
    } else {
        const create = await screen.findByRole("button", {
            name: "Create Organization backup",
        });
        await waitFor(() => expect(create).toHaveProperty("disabled", false));
        expect(screen.queryByRole("link", { name: "Download" })).toBeNull();
    }
    expect(fetchBackup).toHaveBeenCalledWith(
        "/api/backup/from-email",
        expect.any(Object),
    );
});

it("keeps the ready download available while recent history can be retried", async () => {
    window.history.replaceState(
        null,
        "",
        "/settings?section=export&view=org&export=from-email",
    );
    const history = vi
        .fn()
        .mockResolvedValueOnce(new Response(null, { status: 503 }))
        .mockResolvedValueOnce(
            Response.json({ jobs: [], scope: "organization" }),
        );
    vi.stubGlobal(
        "fetch",
        vi.fn<typeof fetch>(async (url) => {
            if (url === "/api/backup?view=org") return history();
            if (url !== "/api/backup/from-email")
                throw new Error("Unexpected request");
            return Response.json({
                job: {
                    id: "from-email",
                    status: "completed",
                    publishedOnly: true,
                    createdAt: "2026-01-01T10:00:00Z",
                    recordingCount: 1,
                    fileSize: 1024,
                },
            });
        }),
    );

    render(<ExportSection organizationBackupView />);
    expect(
        (await screen.findByRole("link", { name: "Download" })).getAttribute(
            "href",
        ),
    ).toBe("/api/backup/from-email/download");
    fireEvent.click(await screen.findByRole("button", { name: "Retry" }));
    await waitFor(() => expect(history).toHaveBeenCalledTimes(2));
    await waitFor(() =>
        expect(screen.queryByRole("button", { name: "Retry" })).toBeNull(),
    );
    expect(screen.getByRole("link", { name: "Download" })).toBeTruthy();
});

it("formats the archive timestamp in the app locale", async () => {
    const createdAt = "2026-01-02T10:00:00Z";
    vi.stubGlobal(
        "fetch",
        vi.fn().mockResolvedValue(
            Response.json({
                scope: "organization",
                jobs: [
                    { id: "localized-backup", status: "completed", createdAt },
                ],
            }),
        ),
    );
    const locale = "cs-CZ";
    const { container } = render(
        <IntlProvider
            locale={locale}
            messages={messagesForLocale(locale)}
            timeZone="UTC"
        >
            <ExportSection organizationBackupView />
        </IntlProvider>,
    );
    const expected = new Intl.DateTimeFormat(locale, {
        dateStyle: "medium",
        timeStyle: "short",
        timeZone: "UTC",
    }).format(new Date(createdAt));
    await waitFor(() => {
        const time = container.querySelector("time");
        expect(time?.getAttribute("datetime")).toBe(createdAt);
        expect(time?.textContent).toBe(expected);
    });
});
