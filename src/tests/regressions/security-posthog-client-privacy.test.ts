import type { CaptureResult } from "posthog-js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PostHogInit } from "@/components/posthog-init";

const { init } = vi.hoisted(() => ({ init: vi.fn() }));
vi.mock("posthog-js", () => ({ default: { init, __loaded: false } }));
vi.mock("react", () => ({ useEffect: (run: () => void) => run() }));

const privateText = "private recording title";
const privateUrl = "https://example.com/dashboard?q=private#secret";

function initialize() {
    PostHogInit({ apiKey: "example-key", uiHost: "https://example.com" });
    return init.mock.calls[0][1] as {
        before_send: (event: CaptureResult) => CaptureResult | null;
    };
}

describe("hosted browser analytics privacy", () => {
    beforeEach(() => {
        vi.stubGlobal("window", {
            location: { origin: "https://example.com" },
        });
    });
    afterEach(() => {
        vi.unstubAllGlobals();
        init.mockClear();
    });

    it("disables replay and masks DOM text, attributes, and inputs", () => {
        initialize();
        expect(init).toHaveBeenCalledWith(
            "example-key",
            expect.objectContaining({
                capture_exceptions: true,
                disable_session_recording: true,
                mask_all_text: true,
                mask_all_element_attributes: true,
                session_recording: { maskAllInputs: true },
            }),
        );
    });

    it.each([
        "$pageview",
        "$autocapture",
    ])("sends %s with metadata and no titles or DOM data", (event) => {
        const config = initialize();
        const result = config.before_send({
            uuid: "test-event",
            event,
            properties: {
                distinct_id: "example-user",
                $current_url: privateUrl,
                $session_entry_url: privateUrl,
                $title: privateText,
                $referrer: privateUrl,
                $el_text: privateText,
                $elements_chain: `a:attr__href="${privateUrl}"`,
                $external_click_url: privateUrl,
                custom_dom_attribute: privateText,
            },
            $set_once: { $initial_current_url: privateUrl },
        });

        expect(result).toMatchObject({
            event,
            properties: {
                distinct_id: "example-user",
                $current_url: "https://example.com/dashboard",
                $session_entry_url: "https://example.com/dashboard",
            },
        });
        expect(JSON.stringify(result)).not.toContain(privateText);
        expect(JSON.stringify(result)).not.toContain(privateUrl);
    });

    it("preserves exception type and source location while stripping messages and URL data", () => {
        const config = initialize();
        const filename = "https://example.com/_next/static/chunks/a.js";
        const result = config.before_send({
            uuid: "test-exception",
            event: "$exception",
            properties: {
                $exception_steps: [privateText],
                $exception_list: [
                    {
                        type: "TypeError",
                        value: privateText,
                        stacktrace: {
                            frames: [
                                {
                                    filename: `${filename}?q=private`,
                                    lineno: 5,
                                    colno: 8,
                                    context_line: privateText,
                                },
                                { filename: privateUrl },
                            ],
                        },
                    },
                ],
            },
        });

        expect(result?.properties.$exception_list).toEqual([
            {
                type: "TypeError",
                value: "Browser exception",
                stacktrace: {
                    type: "raw",
                    frames: [
                        {
                            platform: "web:javascript",
                            filename,
                            lineno: 5,
                            colno: 8,
                        },
                    ],
                },
            },
        ]);
        expect(JSON.stringify(result)).not.toContain("private");
    });
});
