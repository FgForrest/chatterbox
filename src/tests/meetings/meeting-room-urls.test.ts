import { expect, it, vi } from "vitest";
import { extractCalendarRoom } from "@/lib/integrations/google/calendar-room";
import { isRecorderRoom } from "@/lib/meetings/room-code";
import { recorderRoomKey, recorderRoomKeyFor } from "@/lib/meetings/room-key";
import fixtures from "../fixtures/meeting-room-urls.json";

vi.mock("@/lib/env", () => ({
    env: { BETTER_AUTH_SECRET: "meeting-room-fixture-test-secret" },
}));

it.each(
    fixtures.positive,
)("extracts and accepts the extension room for %s", (url, room) => {
    expect(extractCalendarRoom({ hangoutLink: url })).toBe(room);
    const key = recorderRoomKeyFor(room);
    expect(key).toMatch(/^[a-f0-9]{64}$/);
    if (room.startsWith("meet:")) {
        expect(key).toBe(recorderRoomKey(room.slice("meet:".length)));
    }
});

it.each(fixtures.negative)("rejects %s in Calendar", (url) => {
    expect(extractCalendarRoom({ hangoutLink: url })).toBeNull();
});

it.each(fixtures.invalidCanonical)("rejects canonical room %s", (room) => {
    expect(isRecorderRoom(room)).toBe(false);
});

it("matches Webex prose and an HTML link with a decoded target to one room", () => {
    expect(
        extractCalendarRoom({
            description:
                'Join at https://example.webex.com/meet/daily. <a href="https://example.webex.com/meet/dail&#121;">Join</a>',
        }),
    ).toBe("webex:example/daily");
});

it("preserves trailing punctuation inside an explicit link target", () => {
    expect(
        extractCalendarRoom({
            description:
                '<a href="https://example.webex.com/meet/daily&#46;">Join</a>',
        }),
    ).toBe("webex:example/daily.");
});

it("uses the explicit link target when its label repeats the URL", () => {
    expect(
        extractCalendarRoom({
            description:
                '<a href="https://example.webex.com/meet/daily.">https://example.webex.com/meet/daily.</a>',
        }),
    ).toBe("webex:example/daily.");
});

it("keeps punctuation in a standalone location URL", () => {
    expect(
        extractCalendarRoom({
            location: " https://example.webex.com/meet/daily. ",
        }),
    ).toBe("webex:example/daily.");
});

it("keeps a distinct room URL in the nested label of a recognized link", () => {
    expect(
        extractCalendarRoom({
            description:
                '<a href="https://example.webex.com/meet/daily.">https://example.webex.com/meet/daily. <span>or https://zoom.us/j/123456789.</span></a>',
        }),
    ).toBeNull();
});
