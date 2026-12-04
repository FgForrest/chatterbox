import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
    appendCaptureRefusal,
    CAPTURE_REFUSAL_LIMIT,
    captureRefusalCause,
    captureRefusalDetails,
    captureRefusalEntry,
    captureRefusalNotice,
} from "../../../extensions/recorder/lib/capture-refusals.js";

const NOW = Date.parse("2026-12-04T10:00:00Z");

beforeEach(() => {
    vi.stubGlobal("chrome", {
        i18n: {
            getMessage: (key, substitutions) =>
                substitutions === undefined
                    ? key
                    : `${key}(${[substitutions].flat().join("|")})`,
        },
        runtime: { getManifest: () => ({ version: "0.10.1" }) },
    });
    vi.stubGlobal("navigator", {
        userAgent:
            "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/151.0.7300.12 Safari/537.36",
    });
});
afterEach(() => vi.unstubAllGlobals());

describe("captureRefusalCause", () => {
    it.each([
        [
            "Extension has not been invoked for the current page (see activeTab permission). Chrome pages cannot be captured.",
            "not-invoked",
        ],
        ["Cannot capture a tab with an active stream.", "active-stream"],
        ["Error starting tab capture", "other"],
        [undefined, "other"],
    ])("classifies %j as %s", (message, cause) => {
        expect(captureRefusalCause(message)).toBe(cause);
    });
});

describe("captureRefusalEntry", () => {
    it("measures the tab's notes against the refusal time", () => {
        expect(
            captureRefusalEntry(
                {
                    message: "Cannot capture a tab with an active stream.",
                    source: "panel",
                    platform: "google-meet",
                    offscreenOpen: true,
                },
                {
                    invoked: { via: "toolbar", at: NOW - 42_000 },
                    loaded: NOW - 10_000,
                    stopped: NOW - 61_400,
                },
                NOW,
            ),
        ).toEqual({
            at: "2026-12-04T10:00:00.000Z",
            cause: "active-stream",
            message: "Cannot capture a tab with an active stream.",
            source: "panel",
            platform: "google-meet",
            invokedVia: "toolbar",
            invokedSecondsBefore: 42,
            loadedSinceInvocation: true,
            lastCaptureSecondsBefore: 61,
            offscreenOpen: true,
            extensionVersion: "0.10.1",
            browserVersion: "151.0.7300.12",
        });
    });

    it("leaves unknown context empty and ignores a load before the invocation", () => {
        expect(
            captureRefusalEntry({ message: "x".repeat(500) }, {}, NOW),
        ).toMatchObject({
            message: "x".repeat(300),
            source: null,
            invokedVia: null,
            invokedSecondsBefore: null,
            loadedSinceInvocation: null,
            lastCaptureSecondsBefore: null,
            offscreenOpen: false,
        });
        expect(
            captureRefusalEntry(
                { message: "x" },
                {
                    invoked: { via: "popup", at: NOW - 5_000 },
                    loaded: NOW - 9_000,
                },
                NOW,
            ),
        ).toMatchObject({ invokedVia: "popup", loadedSinceInvocation: false });
    });
});

it("keeps only the newest refusals", () => {
    let list;
    for (let index = 0; index < CAPTURE_REFUSAL_LIMIT + 3; index++) {
        list = appendCaptureRefusal(list, { index });
    }
    expect(list).toHaveLength(CAPTURE_REFUSAL_LIMIT);
    expect(list[0]).toEqual({ index: 3 });
    expect(list.at(-1)).toEqual({ index: CAPTURE_REFUSAL_LIMIT + 2 });
    expect(appendCaptureRefusal("corrupt", { index: 0 })).toEqual([
        { index: 0 },
    ]);
});

it("states Chrome's text and explains only known causes", () => {
    expect(
        captureRefusalNotice({ cause: "not-invoked", message: "Not invoked" }),
    ).toBe("captureRefused(Not invoked) captureRefusedNotInvoked");
    expect(
        captureRefusalNotice({ cause: "active-stream", message: "Busy" }),
    ).toBe("captureRefused(Busy) captureRefusedActiveStream");
    expect(captureRefusalNotice({ cause: "other", message: "Odd" })).toBe(
        "captureRefused(Odd)",
    );
});

it("describes the start, the invocation and what happened since", () => {
    expect(
        captureRefusalDetails({
            source: "panel",
            invokedVia: "toolbar",
            invokedSecondsBefore: 42,
            loadedSinceInvocation: true,
            lastCaptureSecondsBefore: 61,
            offscreenOpen: true,
            browserVersion: "151.0",
            extensionVersion: "0.10.1",
        }),
    ).toEqual([
        "captureFromPanel",
        "captureInvokedToolbar(42)",
        "captureLoadedSince",
        "captureStoppedBefore(61)",
        "captureOffscreenOpen",
        "captureVersions(151.0|0.10.1)",
    ]);
    expect(
        captureRefusalDetails({
            source: "shortcut",
            invokedVia: null,
            browserVersion: null,
            extensionVersion: "0.10.1",
        }),
    ).toEqual([
        "captureFromShortcut",
        "captureNotInvoked",
        "captureVersions(unknown|0.10.1)",
    ]);
});
