import { beforeEach, expect, it, vi } from "vitest";
import {
    arm,
    h,
    message,
    offscreen,
    settle,
    startFromPopup,
} from "./meeting-worker-fixture.js";

let badges;
const badge = (id) => badges.get(id) ?? badges.get(undefined) ?? "";
const load = (id, url) => {
    const tab = { id, windowId: 4, url };
    h.tabs.set(id, tab);
    return h.listeners.updated(id, { status: "complete" }, tab);
};

async function record() {
    await arm();
    expect(await startFromPopup()).toMatchObject({ ok: true });
    await vi.waitFor(() =>
        expect(h.session.recordingState?.state).toBe("recording"),
    );
    await settle();
}

beforeEach(() => {
    badges = new Map();
    chrome.action.setBadgeText.mockImplementation(async ({ tabId, text }) => {
        badges.set(tabId, text);
    });
});

it.each([
    ["with the calendar", { nextMeeting: true }],
    ["on a server without the calendar", {}],
])("keeps REC on every tab, also one loaded while recording, until Stop %s", async (_name, features) => {
    Object.assign(h.local.serverDefaults, features);
    await load(8, "https://example.com/a");
    await record();
    expect([7, 8].map(badge)).toEqual(["REC", "REC"]);
    await load(8, "https://example.com/b");
    await load(9, "https://example.com/c");
    await load(10, "https://meet.google.com/xyz-abcd-efg");
    await settle();
    expect([7, 8, 9, 10].map(badge)).toEqual(["REC", "REC", "REC", "REC"]);
    void message(
        {
            type: "recording-stopped",
            captureId: h.session.recordingState.captureId,
            chunkCount: 1,
        },
        offscreen,
    );
    await vi.waitFor(() =>
        expect(h.session.recordingState?.stopped ?? true).toBe(true),
    );
    await settle();
    await vi.waitFor(() =>
        expect([8, 9, 10].map(badge)).toEqual(["", "", "REC?"]),
    );
});

it("shows REC instead of the microphone reminder while recording", async () => {
    await record();
    navigator.permissions.query.mockResolvedValue({ state: "denied" });
    try {
        await load(8, "https://example.com/a");
        await settle();
        expect(badge(8)).toBe("REC");
    } finally {
        navigator.permissions.query.mockResolvedValue({ state: "granted" });
    }
});
