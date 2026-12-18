// @vitest-environment jsdom
import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { useAutoSync } from "@/hooks/use-auto-sync";

vi.mock("@/hooks/use-dashboard-refresh", () => ({
    useDashboardRefresh: () => () => {},
}));

afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    localStorage.clear();
});

it("reports a whole-run failure of a manual sync and preserves reconnect", async () => {
    const error =
        "Plaud rejected the stored token. Reconnect your Plaud account.";
    vi.stubGlobal(
        "fetch",
        vi.fn(async () =>
            Response.json(
                {
                    success: false,
                    error,
                    code: "PLAUD_INVALID_TOKEN",
                    needsReconnect: true,
                },
                { status: 401 },
            ),
        ),
    );
    const { result } = renderHook(() => useAutoSync({ enabled: false }));

    await act(() => result.current.manualSync());

    expect(result.current.isAutoSyncing).toBe(false);
    expect(result.current.lastSyncResult).toEqual({
        success: false,
        error,
        needsReconnect: true,
    });
    expect(localStorage.getItem("riffado_last_sync")).toBeNull();
});
