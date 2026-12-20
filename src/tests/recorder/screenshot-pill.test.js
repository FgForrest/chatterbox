// @vitest-environment jsdom

import { readFileSync } from "node:fs";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { takeScreenshotFrame } from "../../../extensions/recorder/lib/screenshot-capture.js";

vi.hoisted(() => {
    globalThis.chrome = { runtime: {} };
});

const source = readFileSync("extensions/recorder/content-meeting.js", "utf8");
const id = "example-extension";
const origin = `chrome-extension://${id}`;
const captureId = "example-capture";
const requestId = "example-request";
const documentId = "example-document";
const tab = { id: 3, windowId: 7 };
const chromeFrame = "data:image/jpeg;base64,ZXhhbXBsZQ==";
let receive;
let session;

function render(view = "error") {
    receive(
        {
            type: "meeting-banner",
            view,
            state: { captureId, error: "Example" },
        },
        { id },
        () => {},
    );
}

function install() {
    new Function(source)();
}

function element() {
    return document.getElementById("recorder-meeting-banner");
}

function capture() {
    return takeScreenshotFrame({
        captureId,
        tab,
        host: { requestId, send: async () => ({ at: Date.now() }) },
        validate: async () => {},
        signal: new AbortController().signal,
    });
}

beforeEach(() => {
    vi.useFakeTimers();
    session = {};
    tab.url = location.href;
    vi.stubGlobal("requestAnimationFrame", (fn) => setTimeout(fn, 16));
    vi.stubGlobal("chrome", {
        i18n: { getMessage: (key) => key, getUILanguage: () => "en" },
        runtime: {
            id,
            getURL: (path) => `${origin}/${path}`,
            sendMessage: async () => ({ ok: true }),
            onMessage: {
                addListener: (listener) => {
                    receive = listener;
                },
            },
        },
        storage: {
            session: {
                get: async () => ({ ...session }),
                set: async (patch) => {
                    Object.assign(session, patch);
                },
            },
        },
        scripting: {
            executeScript: vi.fn(async ({ func, args }) => [
                {
                    documentId,
                    frameId: 0,
                    result: await func(...structuredClone(args)),
                },
            ]),
        },
        tabs: {
            captureVisibleTab: vi.fn(async () => chromeFrame),
        },
    });
});

afterEach(() => {
    if (receive && element()) render("hidden");
    delete globalThis.recorderMeetingBanner;
    delete globalThis.recorderScreenshotLease;
    receive = undefined;
    vi.clearAllTimers();
    vi.useRealTimers();
    vi.unstubAllGlobals();
});

it("hides the entire closed shadow host through repaint and restores previous style priority", async () => {
    install();
    render();
    const host = element();
    host.style.setProperty("visibility", "visible", "important");
    chrome.tabs.captureVisibleTab.mockImplementation(async () => {
        expect(host.style.getPropertyValue("visibility")).toBe("hidden");
        render();
        expect(host.style.getPropertyValue("visibility")).toBe("hidden");
        return chromeFrame;
    });
    const shot = capture();
    await vi.advanceTimersByTimeAsync(16);
    expect(chrome.tabs.captureVisibleTab).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(16);
    expect(await shot).toMatchObject({ frame: chromeFrame, mounted: true });
    expect(
        chrome.scripting.executeScript.mock.calls.map(([call]) => call.args[1]),
    ).toEqual([false, true]);
    expect(host.style.getPropertyValue("visibility")).toBe("visible");
    expect(host.style.getPropertyPriority("visibility")).toBe("important");
    expect(globalThis.recorderScreenshotLease).toBeUndefined();
});

it("gives the focus back to the camera only after keyboard use and only when nothing else took it", async () => {
    let root;
    const attach = Element.prototype.attachShadow;
    const spy = vi
        .spyOn(Element.prototype, "attachShadow")
        .mockImplementation(function (options) {
            root = attach.call(this, options);
            return root;
        });
    install();
    spy.mockRestore();
    render();
    const button = root.querySelector("button");
    const other = document.createElement("input");
    document.body.append(other);
    const hide = async (keyboard, during = () => {}) => {
        button.focus();
        const matches = vi.spyOn(button, "matches");
        matches.mockReturnValue(keyboard);
        chrome.tabs.captureVisibleTab.mockImplementationOnce(async () => {
            // Chrome takes the focus from a hidden element, jsdom does not.
            button.blur();
            during();
            return chromeFrame;
        });
        const shot = capture();
        await vi.advanceTimersByTimeAsync(32);
        await shot;
        const { activeElement } = root;
        await vi.advanceTimersByTimeAsync(1000);
        return activeElement;
    };
    expect(await hide(true)).toBe(button);
    expect(await hide(false)).toBeNull();
    expect(await hide(true, () => other.focus())).toBeNull();
    expect(document.activeElement).toBe(other);
    other.remove();
});

it("suppresses late injection even when the probe proved the pill absent", async () => {
    chrome.tabs.captureVisibleTab.mockImplementation(async () => {
        install();
        render();
        expect(element().style.getPropertyValue("visibility")).toBe("hidden");
        return chromeFrame;
    });
    expect(await capture()).toMatchObject({ mounted: true });
    expect(element().style.getPropertyValue("visibility")).toBe("");
});

it("refuses a mounted pill after 300 ms without a compositor acknowledgement", async () => {
    install();
    render();
    vi.stubGlobal("requestAnimationFrame", () => {});
    const result = expect(capture()).rejects.toThrow("screenshotTryAgain");
    await vi.advanceTimersByTimeAsync(300);
    await result;
    expect(chrome.tabs.captureVisibleTab).not.toHaveBeenCalled();
    expect(element().style.getPropertyValue("visibility")).toBe("");
    expect(globalThis.recorderScreenshotLease).toBeUndefined();
});

it("ignores release of another lease and restores on expiry if the worker cannot release it", async () => {
    install();
    render();
    const execute = chrome.scripting.executeScript.getMockImplementation();
    chrome.scripting.executeScript.mockImplementation(async (call) => {
        const [lease, release] = call.args;
        if (release) {
            await call.func({ ...lease, requestId: "another-request" }, true);
            throw new Error("Script context unavailable");
        }
        return execute(call);
    });
    const result = expect(capture()).rejects.toThrow(
        "Script context unavailable",
    );
    await vi.advanceTimersByTimeAsync(32);
    await result;
    expect(element().style.getPropertyValue("visibility")).toBe("hidden");
    await vi.advanceTimersByTimeAsync(1468);
    expect(element().style.getPropertyValue("visibility")).toBe("");
    expect(globalThis.recorderScreenshotLease).toBeUndefined();
});
