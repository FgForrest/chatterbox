import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { candidates, sweepTerminal, expireKeys } = vi.hoisted(() => ({
    candidates: vi.fn(),
    sweepTerminal: vi.fn(),
    expireKeys: vi.fn(),
}));

vi.mock("@/db/queries/recording-session-sweep", () => ({
    listRecordingSessionSweepCandidates: candidates,
    sweepTerminalRecordingSession: sweepTerminal,
}));
vi.mock("@/lib/recording-sessions/finalize-publication", () => ({
    reconcileRecordingSession: vi.fn(),
}));
vi.mock("@/lib/recording-sessions/store", () => ({
    expireRecordingCaptureKeys: expireKeys,
}));

import {
    startRecordingSessionSweeper,
    sweepRecordingSessions,
} from "@/lib/recording-sessions/sweeper";

describe("recording session sweep", () => {
    beforeEach(() => {
        vi.useFakeTimers();
        vi.spyOn(console, "error").mockImplementation(() => {});
    });
    afterEach(() => {
        vi.useRealTimers();
        vi.restoreAllMocks();
    });

    it("says in the log which session failed and goes on with the next one", async () => {
        const failure = new Error("storage down");
        candidates.mockResolvedValue([
            { id: "broken", user_id: "user-1", status: "expired" },
            { id: "fine", user_id: "user-1", status: "expired" },
        ]);
        sweepTerminal.mockRejectedValueOnce(failure).mockResolvedValue(true);

        await expect(sweepRecordingSessions()).resolves.toBe(1);

        expect(console.error).toHaveBeenCalledExactlyOnceWith(
            "[recording-sessions] sweep of session broken failed:",
            failure,
        );
        expect(expireKeys).toHaveBeenCalledOnce();
    });

    it("says in the log that the whole sweep failed and tries again later", async () => {
        const failure = new Error("db down");
        candidates.mockRejectedValue(failure);

        startRecordingSessionSweeper();
        await vi.advanceTimersByTimeAsync(0);
        expect(console.error).toHaveBeenCalledExactlyOnceWith(
            "[recording-sessions] sweep failed:",
            failure,
        );

        await vi.advanceTimersByTimeAsync(60 * 60 * 1000);
        expect(console.error).toHaveBeenCalledTimes(2);
    });
});
