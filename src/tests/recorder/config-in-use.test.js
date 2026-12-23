import { expect, it, vi } from "vitest";
import {
    arm,
    extension,
    h,
    message,
    settle,
} from "./meeting-worker-fixture.js";

const later = () => {
    vi.setSystemTime(Date.now() + 5 * 60_000 + 1);
    h.getRecorderConfig.mockClear();
};
const withScreenshots = {
    encrypted_recording_protocol: 1,
    features: { screenshots: 1 },
    limits: {
        max_screenshots: 100,
        max_screenshot_bytes: 3 * 1024 * 1024,
        max_session_screenshot_bytes: 64 * 1024 * 1024,
    },
};

it("learns what an upgraded server offers when the popup opens, at most every five minutes", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
        await settle();
        later();
        h.getRecorderConfig.mockResolvedValue(withScreenshots);
        await message({ type: "get-state" }, extension);
        await vi.waitFor(() =>
            expect(h.local.serverDefaults.screenshots).toBe(1),
        );
        await message({ type: "get-state" }, extension);
        await arm();
        await settle();
        expect(h.getRecorderConfig).toHaveBeenCalledOnce();

        later();
        await arm();
        await vi.waitFor(() =>
            expect(h.getRecorderConfig).toHaveBeenCalledOnce(),
        );
    } finally {
        vi.useRealTimers();
    }
});

it("does not repeat a failed question before the next five minutes", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
        vi.setSystemTime(Date.now() + 60 * 60_000);
        await settle();
        later();
        h.getRecorderConfig.mockRejectedValue(
            Object.assign(new Error("Timed out"), { kind: "unreachable" }),
        );
        await message({ type: "get-state" }, extension);
        await message({ type: "get-state" }, extension);
        await settle();
        expect(h.getRecorderConfig).toHaveBeenCalledOnce();
    } finally {
        vi.useRealTimers();
    }
});
