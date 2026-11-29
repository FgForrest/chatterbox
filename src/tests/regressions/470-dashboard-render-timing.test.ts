import { redirect } from "next/navigation";
import { beforeEach, expect, it, type MockInstance, vi } from "vitest";
import DashboardPage from "@/app/(app)/dashboard/page";
import { requireAuth } from "@/lib/auth-server";
import { recordingsNeedingReview } from "@/lib/learn/pending";

vi.mock("@/components/dashboard/workstation", () => ({
    Workstation: () => null,
}));
vi.mock("@/db", () => ({
    db: {
        select() {
            const query = Object.assign(Promise.resolve([]), {
                from: () => query,
                innerJoin: () => query,
                where: () => query,
                orderBy: () => query,
            });
            return query;
        },
    },
}));
vi.mock("@/lib/auth-server", () => ({
    requireAuth: vi.fn(async () => ({ user: { id: "viewer" } })),
    getSessionActor: async () => null,
}));
vi.mock("@/lib/env", () => ({ env: { IS_HOSTED: false } }));
vi.mock("@/lib/folder-exports/configurations", () => ({
    exportProvidersAvailability: () => ({}),
}));
vi.mock("@/lib/folders/folders", () => ({
    listFolderOrganization: async () => ({ folders: [], assignments: [] }),
}));
vi.mock("@/lib/learn/pending", () => ({
    recordingsNeedingReview: vi.fn(async () => new Set()),
}));
vi.mock("@/lib/mail/config", () => ({ isMailEnabled: () => false }));
vi.mock("@/lib/mail/list", () => ({ loadMailListRows: async () => [] }));
vi.mock("@/lib/meetings/service", () => ({ listMeetings: async () => [] }));
vi.mock("@/lib/org/config", () => ({
    getOrgUserId: async () => null,
    isOrgAccount: async () => false,
    isOrgScopeVisible: () => false,
}));
vi.mock("@/lib/settings/plaud-connection", () => ({
    getPlaudConnection: async () => undefined,
}));
vi.mock("@/lib/settings/user-settings", () => ({
    getUserSettings: async () => undefined,
}));

let info: MockInstance<typeof console.info>;

beforeEach(() => {
    info = vi.spyOn(console, "info").mockImplementation(() => {});
    return () => {
        info.mockRestore();
    };
});

it("does not log a dashboard render when auth redirects", async () => {
    vi.mocked(requireAuth).mockImplementationOnce(() => redirect("/login"));

    await expect(DashboardPage()).rejects.toThrow("NEXT_REDIRECT");
    expect(info).not.toHaveBeenCalled();
});

it("logs failed=1 when a dashboard stage fails and rethrows the error", async () => {
    const error = new Error("Review stage failed");
    vi.mocked(recordingsNeedingReview).mockRejectedValueOnce(error);

    await expect(DashboardPage()).rejects.toBe(error);
    expect(info).toHaveBeenCalledExactlyOnceWith(
        expect.stringMatching(/^\[dashboard\] render .* failed=1$/),
    );
});

it("logs failed=0 when the dashboard render completes", async () => {
    await DashboardPage();

    expect(info).toHaveBeenCalledExactlyOnceWith(
        expect.stringMatching(/^\[dashboard\] render .* failed=0$/),
    );
});
