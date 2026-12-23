// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
    pendingRecordingStatus,
    screenshotOutcomeText,
} from "../../../extensions/recorder/lib/pending-recordings.js";
import { mountRecordingControls } from "../../../extensions/recorder/lib/recording-controls.js";
import {
    customNoticeText,
    effectiveNoticeText,
} from "../../../extensions/recorder/lib/settings.js";

vi.mock("../../../extensions/recorder/generated/folders.js", () => ({
    createFolderField: () => ({ reset() {}, close() {}, destroy() {} }),
    createRecordingFolder: () => ({ render() {}, close() {}, destroy() {} }),
}));

const read = (path) => readFileSync(`extensions/recorder/${path}`, "utf8");
const en = JSON.parse(read("_locales/en/messages.json"));
const cs = JSON.parse(read("_locales/cs/messages.json"));
const captureId = "1e27b920-d794-4ada-8026-e00879166ac6";
const firstId = "A1111111-1111-4111-8111-111111111111";
const secondId = "A2222222-2222-4222-8222-222222222222";
const shortcut = "Ctrl+Shift+Y";
const shortcutsUrl = "chrome://extensions/shortcuts";
const image = "data:image/webp;base64,ZXhhbXBsZQ==";
const el = (id) => document.getElementById(id);
const query = (selector) => document.querySelector(selector);
const clicks = new WeakMap();
const dispatchClick = (element, isTrusted = true) =>
    clicks.get(element)({ isTrusted });
const tick = () => vi.advanceTimersByTimeAsync(0);
const dot = (id, offsetMs = 754000) => ({
    id,
    offsetMs,
    generation: null,
    undoUntil: null,
    upload: "local",
    reason: null,
});
const limits = { max_screenshots: 100 };

let widget;
let receive;
let send;
let state;
let local;
let shadow;
let bannerMessage;

function setTiles(tiles) {
    state.screenshots = {
        kept: tiles.filter((tile) => !tile.generation).length,
        tiles,
        limits,
    };
}

function update(patch = {}) {
    state = { ...state, ...patch };
    receive({ type: "state", state });
    return tick();
}

function messages(type) {
    return send.mock.calls
        .map(([message]) => message)
        .filter((message) => message.type === type);
}

async function mount(variant = "popup", tabId = 7) {
    widget = await mountRecordingControls(document.body, {
        variant,
        ...(variant === "panel" ? { tabId } : {}),
    });
    await tick();
}

function pill(patch = {}) {
    bannerMessage(
        {
            type: "meeting-banner",
            view: "recording",
            state: {
                ...state,
                screenshots: { limits },
                screenshotCount: 0,
                ...patch,
            },
            screenshotControls: { shortcut, shortcutsUrl },
        },
        { id: chrome.runtime.id },
        () => {},
    );
}

function installPill() {
    const attach = Element.prototype.attachShadow;
    vi.spyOn(Element.prototype, "attachShadow").mockImplementation(
        function (options) {
            shadow = attach.call(this, options);
            return shadow;
        },
    );
    vi.stubGlobal("recorderFolders", {
        createRecordingFolder: () => ({ render() {} }),
    });
    new Function(read("content-meeting.js"))();
}

beforeEach(() => {
    vi.useFakeTimers();
    document.documentElement.innerHTML = read("popup/popup.html");
    state = {
        state: "recording",
        captureId,
        captureMode: "tab",
        tabId: 7,
        screenshotEligible: true,
    };
    setTiles([]);
    local = {
        serverUrl: "https://example.com",
        encryptedApiKey: { nonce: [1] },
        dataUseAcknowledgedAt: "now",
        serverDefaults: { screenshots: 1 },
    };
    const add = EventTarget.prototype.addEventListener;
    vi.spyOn(EventTarget.prototype, "addEventListener").mockImplementation(
        function (type, listener, ...args) {
            if (type === "click" && this instanceof HTMLButtonElement)
                clicks.set(this, listener);
            return add.call(this, type, listener, ...args);
        },
    );
    const dialog = el("screenshot-preview");
    dialog.showModal = () => {
        dialog.open = true;
    };
    dialog.close = () => {
        dialog.open = false;
    };
    el("screenshots").scrollIntoView = vi.fn();
    send = vi.fn(async (message) => {
        switch (message.type) {
            case "get-state":
                return {
                    state,
                    screenshotControls: state.screenshots
                        ? { shortcut, shortcutsUrl }
                        : undefined,
                    ...(message.screenshotScroll
                        ? { screenshotScroll: { captureId } }
                        : {}),
                };
            case "get-screenshot-previews": {
                const end = message.offset + 8;
                return {
                    ok: true,
                    previews: state.screenshots.tiles
                        .slice(message.offset, end)
                        .map((tile) => ({
                            id: tile.id,
                            dataUrl: tile.id === "missing" ? null : image,
                        })),
                    nextOffset:
                        end < state.screenshots.tiles.length ? end : null,
                };
            }
            case "get-screenshot-preview":
                return {
                    ok: true,
                    previews: [{ id: message.id, dataUrl: `${image}LARGE` }],
                };
            default:
                return { ok: true };
        }
    });
    vi.stubGlobal("navigator", {
        permissions: { query: async () => ({ state: "granted" }) },
    });
    vi.stubGlobal("chrome", {
        i18n: {
            getUILanguage: () => "en",
            getMessage: (key, substitutions) =>
                en[key]?.message.replace(
                    /\$(\d)/g,
                    (_, index) =>
                        [substitutions].flat()[Number(index) - 1] ?? "",
                ),
        },
        commands: {
            getAll: vi.fn(async () => [
                { name: "take-screenshot", shortcut },
                { name: "toggle-recording", shortcut: "Ctrl+Shift+U" },
            ]),
        },
        runtime: {
            id: "example-extension",
            getURL: (path) => `chrome-extension://example-extension/${path}`,
            sendMessage: send,
            onMessage: {
                addListener: (fn) => {
                    receive = fn;
                    bannerMessage = fn;
                },
            },
        },
        storage: {
            session: { get: async () => ({}) },
            local: { get: async () => local },
            onChanged: { addListener: vi.fn(), removeListener: vi.fn() },
        },
        tabs: {
            query: async () => [
                {
                    id: 8,
                    windowId: 3,
                    url: "https://example.com",
                    active: true,
                },
            ],
            get: async (id) => ({
                id,
                windowId: 3,
                url: "https://example.com",
                active: true,
            }),
            create: vi.fn(),
            update: vi.fn(async () => ({ windowId: 3 })),
        },
        windows: { get: async () => ({ focused: false }), update: vi.fn() },
    });
});

afterEach(() => {
    widget?.destroy();
    widget = undefined;
    if (shadow)
        bannerMessage(
            { type: "meeting-banner", view: "hidden" },
            { id: chrome.runtime.id },
            () => {},
        );
    shadow = undefined;
    delete globalThis.recorderMeetingBanner;
    vi.clearAllTimers();
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
});

describe("meeting pill", () => {
    it("uses the icon layout with meters and a narrow-screen Stop margin, even when screenshots are unavailable", () => {
        installPill();
        const get = (id) => shadow.getElementById(id);
        pill({
            screenshotEligible: false,
            agendas: [{ id: "review", title: "Acme review" }],
        });
        expect(get("screenshot-segment").hidden).toBe(true);
        expect(shadow.querySelector(".pill .logo").title).toBe(
            "Recording to Chatterbox",
        );
        expect(get("pill-agenda").getAttribute("aria-label")).toBe("Agenda");
        expect(get("pill-agenda").querySelector("svg")).not.toBeNull();
        expect(get("stop").getAttribute("aria-label")).toBe("Stop and save");
        expect(get("stop").querySelector("span")).not.toBeNull();
        pill({ captureMode: "desktop" });
        expect(get("screenshot-segment").hidden).toBe(true);
        pill();
        expect(get("screenshot-segment").hidden).toBe(false);
        expect(get("screenshot-segment").nextElementSibling.className).toBe(
            "levels",
        );
        expect(get("stop").previousElementSibling.className).toBe("levels");
        const css = shadow.querySelector("style").textContent;
        expect(css).toMatch(
            /@media\(max-width:600px\)\s*\{[^}]*\.levels[^}]*display:none/,
        );
        expect(css).toMatch(
            /\.pill-row:has\(\.screenshot-segment:not\(\[hidden\]\)\) \.stop \{ margin-inline-start:12px/,
        );
    });

    it("takes a picture from a trusted gesture and opens the strip from Show and the count without requesting images", async () => {
        const original = send.getMockImplementation();
        send.mockImplementation((message) =>
            message.type === "take-screenshot"
                ? Promise.resolve({ ok: true, count: 1, offsetMs: 761000 })
                : original(message),
        );
        installPill();
        pill();
        const get = (id) => shadow.getElementById(id);
        expect(get("screenshot-camera").title).toContain(shortcut);
        expect(get("screenshot-count").hidden).toBe(true);
        await dispatchClick(get("screenshot-camera"), false);
        expect(messages("take-screenshot")).toEqual([]);
        await dispatchClick(get("screenshot-camera"));
        expect(get("screenshot-count").textContent).toBe("1");
        expect(get("screenshot-count").hidden).toBe(false);
        expect(get("screenshot-feedback").textContent).toBe(
            "Screenshot 12:41 saved · Show",
        );
        expect(get("screenshot-announcement").getAttribute("aria-live")).toBe(
            "polite",
        );
        expect(get("screenshot-announcement").textContent).toBe(
            "Screenshot taken at 12:41",
        );
        const show = dispatchClick(get("screenshot-show"));
        expect(messages("open-screenshots")).toHaveLength(1);
        await show;
        await dispatchClick(get("screenshot-count"));
        expect(send.mock.calls.map(([message]) => message)).toEqual([
            { type: "meeting-banner-ready" },
            { type: "take-screenshot", captureId, gesture: true },
            { type: "open-screenshots", captureId, gesture: true },
            { type: "open-screenshots", captureId, gesture: true },
        ]);
        expect(shadow.querySelector('img[src^="data:image/webp"]')).toBeNull();
        await vi.advanceTimersByTimeAsync(4000);
        expect(get("screenshot-feedback").textContent).toBe("");
        expect(get("screenshot-count").textContent).toBe("1");
        send.mockImplementation((message) =>
            message.type === "take-screenshot"
                ? Promise.resolve({ ok: false, error: "Example refusal" })
                : original(message),
        );
        await dispatchClick(get("screenshot-camera"));
        await vi.advanceTimersByTimeAsync(7000);
        expect(get("screenshot-feedback").textContent).toBe("Example refusal");
        await vi.advanceTimersByTimeAsync(1000);
        expect(get("screenshot-feedback").textContent).toBe("");
    });
});

describe.each(["popup", "panel"])("%s screenshot controls", (variant) => {
    it("shows a separate camera after the folder only for an eligible tab recording", async () => {
        await mount(variant);
        expect(el("screenshots").hidden).toBe(false);
        expect(el("screenshots-empty").textContent).toBe(
            en.screenshotsEmpty.message,
        );
        expect(el("stop").closest(".recording-status-row")).not.toBeNull();
        expect(
            el("recording-folder-row").compareDocumentPosition(
                el("screenshots"),
            ) & Node.DOCUMENT_POSITION_FOLLOWING,
        ).toBeTruthy();
        expect(el("take-screenshot").title).toContain(shortcut);
        if (variant === "panel") {
            expect(messages("get-state")).toEqual([
                { type: "get-state", screenshotScroll: true },
            ]);
            expect(el("screenshots").scrollIntoView).toHaveBeenCalledOnce();
            receive({ type: "scroll-to-screenshots", captureId, tabId: 8 });
            expect(el("screenshots").scrollIntoView).toHaveBeenCalledOnce();
            receive({ type: "scroll-to-screenshots", captureId, tabId: 7 });
            expect(el("screenshots").scrollIntoView).toHaveBeenCalledTimes(2);
            expect(el("recording-shortcut-text").textContent).toBe(
                `Shortcuts: recording Ctrl+Shift+U, screenshot ${shortcut}.`,
            );
        }
        await update({ captureMode: "desktop" });
        expect(el("screenshots").hidden).toBe(true);
        await update({
            captureMode: "tab",
            screenshotEligible: false,
            screenshots: null,
        });
        expect(el("screenshots").hidden).toBe(true);
        expect(messages("get-screenshot-previews")).toEqual([]);
    });

    it("shows the worker's refusal at the camera and can focus the recorded tab", async () => {
        const original = send.getMockImplementation();
        const error = "Use the recorded tab to take a screenshot.";
        send.mockImplementation((message) =>
            message.type === "take-screenshot"
                ? Promise.resolve({
                      ok: false,
                      code: "screenshotWrongTab",
                      error,
                  })
                : original(message),
        );
        await mount(variant);
        await dispatchClick(el("take-screenshot"));
        expect(messages("take-screenshot")).toEqual([
            {
                type: "take-screenshot",
                captureId,
                gesture: true,
                ...(variant === "popup" ? { tabId: 8 } : {}),
            },
        ]);
        expect(el("screenshot-error-text").textContent).toBe(error);
        expect(el("screenshot-announcement").textContent).toBe(error);
        expect(el("screenshot-show-tab").hidden).toBe(false);
        await dispatchClick(el("screenshot-show-tab"));
        expect(chrome.tabs.update).toHaveBeenCalledWith(7, { active: true });
        expect(chrome.windows.update).toHaveBeenCalledWith(3, {
            focused: true,
        });
        expect(el("screenshot-error").hidden).toBe(true);
        expect(el("view-recording").hidden).toBe(false);
        expect(messages("stop-recording")).toEqual([]);
    });
});

describe("panel recording strip", () => {
    let observers;
    const strip = () => query(".recording-strip");
    const part = (selector) => strip().querySelector(selector);
    const page = document.documentElement;
    const on = () => page.classList.contains("recording-strip-on");
    const off = () => strip().hasAttribute("inert");
    const place = (above) => {
        el("stop").parentElement.getBoundingClientRect = () => ({
            height: 40,
            bottom: above ? -8 : 60,
        });
    };
    const scroll = (above) => {
        place(above);
        for (const observer of observers) observer.callback([]);
    };
    const scrolledTo = () =>
        Element.prototype.scrollIntoView.mock.contexts.at(-1);

    beforeEach(() => {
        observers = [];
        vi.stubGlobal(
            "IntersectionObserver",
            class {
                constructor(callback) {
                    this.callback = callback;
                    this.targets = [];
                    observers.push(this);
                }
                observe(target) {
                    this.targets.push(target);
                }
                disconnect() {
                    this.targets = [];
                }
            },
        );
        Element.prototype.scrollIntoView = vi.fn();
    });

    afterEach(() => {
        delete Element.prototype.scrollIntoView;
    });

    it("is only in the panel", async () => {
        await mount("popup");
        expect(strip()).toBeNull();
    });

    it("shows the time, the camera with its count, the levels and Stop once the block is scrolled away", async () => {
        state.startedAt = new Date(Date.now() - 754000).toISOString();
        setTiles([dot(firstId)]);
        await mount("panel");
        expect(off()).toBe(true);
        expect(on()).toBe(false);
        expect(observers.map((observer) => observer.targets)).toEqual([
            [el("stop").parentElement],
        ]);
        scroll(true);
        expect(on()).toBe(true);
        expect(off()).toBe(false);
        expect(page.style.getPropertyValue("--recording-strip-height")).toBe(
            "0px",
        );
        expect(part(".recording-strip-time").textContent).toBe(
            el("elapsed").textContent,
        );
        await vi.advanceTimersByTimeAsync(1000);
        expect(part(".recording-strip-time").textContent).toBe("12:35");
        expect(part(".recording-strip-count").textContent).toBe("1");
        expect(part(".recording-strip-camera").title).toBe(
            el("take-screenshot").title,
        );
        expect(
            part(".recording-strip-camera").getAttribute("aria-describedby"),
        ).toBe(part(".recording-strip-count").id);
        receive({ type: "levels", captureId, micDb: 0, systemDb: -60 });
        expect(
            [...strip().querySelectorAll(".recording-strip-fill")].map(
                (fill) => fill.style.width,
            ),
        ).toEqual(["100%", "0%"]);
        expect([...strip().children].map((child) => child.className)).toEqual([
            "status",
            "recording-strip-camera",
            "recording-strip-levels",
            "recording-icon recording-strip-warning",
            "recording-icon recording-strip-stop",
        ]);
        expect(part(".recording-strip-stop").getAttribute("aria-label")).toBe(
            "Stop and save",
        );
        scroll(false);
        expect(on()).toBe(false);
        scroll(true);
        await update({ state: "error", error: "Example upload problem" });
        expect(el("view-recording").hidden).toBe(false);
        expect(on()).toBe(true);
        await update({ state: "recording", error: undefined });
        await update({ captureStopping: true });
        expect(part(".recording-strip-camera").hidden).toBe(true);
        expect(part(".recording-strip-stop").disabled).toBe(true);
        await update({ captureStopping: false, captureMode: "desktop" });
        expect(part(".recording-strip-camera").hidden).toBe(true);
        expect(part(".recording-strip-stop").disabled).toBe(false);
        await update({ stopped: true });
        expect(el("view-recording").hidden).toBe(true);
        expect(on()).toBe(false);
        expect(off()).toBe(true);
        await update({ state: "error", stopped: true, error: "Example" });
        expect(el("view-error").hidden).toBe(false);
        expect(on()).toBe(false);
        widget.destroy();
        widget = undefined;
        expect(strip()).toBeNull();
        expect(observers[0].targets).toEqual([]);
        expect(page.style.getPropertyValue("--recording-strip-height")).toBe(
            "",
        );
    });

    it("appears when the recording starts while the panel is already scrolled", async () => {
        const recording = state;
        state = { state: "idle" };
        await mount("panel");
        place(true);
        expect(on()).toBe(false);
        await update(recording);
        expect(el("view-recording").hidden).toBe(false);
        expect(on()).toBe(true);
        expect(off()).toBe(false);
    });

    it("hands the focus to the block's control when the strip goes away", async () => {
        await mount("panel");
        scroll(true);
        part(".recording-strip-camera").focus();
        scroll(false);
        expect(document.activeElement).toBe(el("take-screenshot"));
        scroll(true);
        part(".recording-strip-stop").focus();
        scroll(false);
        expect(document.activeElement).toBe(el("stop"));
    });

    it.each([
        [
            "microphone",
            { micWarning: "Example microphone problem" },
            "mic-warning-text",
            "Example microphone problem",
        ],
        [
            "storage",
            { localStorageWarning: true },
            "local-storage-warning",
            en.offlineStorageWarning.message,
        ],
        [
            "ended source",
            { sourceEndedAt: 1 },
            "source-ended-notice",
            en.sourceEndedNotice.message,
        ],
        [
            "upload notice",
            { uploadNotice: "Example upload problem" },
            "upload-status",
            "Example upload problem",
        ],
        [
            "upload error",
            { state: "error", error: "Example upload error" },
            "upload-status",
            "Example upload error",
        ],
    ])("marks the %s warning and leads to its text", async (_name, patch, id, text) => {
        await mount("panel");
        // The simulated page has no microphone permission; the plain reminder is dismissed here.
        local.micReminderDismissed = true;
        await update();
        scroll(true);
        const mark = part(".recording-strip-warning");
        expect(mark.hidden).toBe(true);
        await update(patch);
        expect(mark.hidden).toBe(false);
        expect(mark.getAttribute("aria-label")).toBe(
            `Show the warning: ${text}`,
        );
        mark.focus();
        mark.click();
        expect(scrolledTo()).toBe(el(id));
        expect(document.activeElement).toBe(el(id));
        await update({
            state: "recording",
            error: null,
            ...Object.fromEntries(
                Object.keys(patch)
                    .filter((key) => key !== "state")
                    .map((key) => [key, null]),
            ),
        });
        expect(mark.hidden).toBe(true);
    });

    it("names every warning at once and hands the focus to the first one, never to Stop", async () => {
        await mount("panel");
        local.micReminderDismissed = true;
        await update({
            localStorageWarning: true,
            uploadNotice: "Example upload problem",
        });
        scroll(true);
        const mark = part(".recording-strip-warning");
        expect(mark.title).toBe(
            `Show the warning: ${en.offlineStorageWarning.message} Example upload problem`,
        );
        mark.focus();
        scroll(false);
        expect(document.activeElement).toBe(el("local-storage-warning"));
    });

    it("takes a picture only from a trusted click and shows a refusal in the block", async () => {
        const original = send.getMockImplementation();
        send.mockImplementation((message) =>
            message.type === "take-screenshot"
                ? Promise.resolve({ ok: false, error: "Example refusal" })
                : original(message),
        );
        await mount("panel");
        scroll(true);
        await dispatchClick(part(".recording-strip-camera"), false);
        expect(messages("take-screenshot")).toEqual([]);
        el("screenshots").scrollIntoView.mockClear();
        await dispatchClick(part(".recording-strip-camera"));
        expect(messages("take-screenshot")).toEqual([
            { type: "take-screenshot", captureId, gesture: true },
        ]);
        expect(el("screenshot-error-text").textContent).toBe("Example refusal");
        expect(el("screenshots").scrollIntoView).toHaveBeenCalledWith({
            block: "nearest",
        });
    });

    it("stops through the block's Stop check and gives the focus back to the strip, or to the block once the strip is gone", async () => {
        const original = send.getMockImplementation();
        send.mockImplementation((message) =>
            message.type === "stop-recording"
                ? Promise.resolve({
                      ok: true,
                      meetingActive:
                          !message.reason || message.askAgenda === true,
                  })
                : original(message),
        );
        await mount("panel");
        scroll(true);
        const halt = part(".recording-strip-stop");
        halt.focus();
        await dispatchClick(halt);
        expect(messages("stop-recording")).toEqual([
            {
                type: "stop-recording",
                reason: "user",
                captureId,
                askAgenda: true,
            },
        ]);
        await tick();
        expect(el("stop").disabled).toBe(true);
        expect(halt.disabled).toBe(true);
        query(".stop-dialog-keep").click();
        await tick();
        expect(query(".stop-dialog")).toBeNull();
        expect(document.activeElement).toBe(halt);
        expect(halt.disabled).toBe(false);
        await dispatchClick(halt);
        await tick();
        scroll(false);
        query(".stop-dialog-keep").click();
        await tick();
        expect(document.activeElement).toBe(el("stop"));
    });

    it("scrolls back to the block after a Stop from the strip, and after its error", async () => {
        const original = send.getMockImplementation();
        let reply = { ok: true };
        send.mockImplementation((message) =>
            message.type === "stop-recording"
                ? Promise.resolve(reply)
                : original(message),
        );
        await mount("panel");
        scroll(true);
        await dispatchClick(part(".recording-strip-stop"));
        await tick();
        expect(scrolledTo()).toBe(document.body);
        Element.prototype.scrollIntoView.mockClear();
        reply = { ok: false, error: "Example failure" };
        await update({ captureId: "another-capture" });
        await dispatchClick(part(".recording-strip-stop"));
        await tick();
        expect(query(".stop-error").textContent).toBe("Example failure");
        expect(query(".stop-error").hidden).toBe(false);
        expect(scrolledTo()).toBe(el("stop").parentElement);
    });
});

it.each([
    "screenshotBusy",
    "screenshotImageLimit",
    "screenshotLimit",
    "screenshotNeedsInvoke",
    "screenshotStopPending",
    "screenshotStorageLow",
    "screenshotTryAgain",
    "screenshotUnavailable",
    "screenshotUndoExpired",
    "unrecognizedSender",
])("shows the localized %s answer at the camera", async (code) => {
    const original = send.getMockImplementation();
    const error = chrome.i18n.getMessage(code, shortcut);
    send.mockImplementation((message) =>
        message.type === "take-screenshot"
            ? Promise.resolve({ ok: false, code, error })
            : original(message),
    );
    await mount();
    await dispatchClick(el("take-screenshot"));
    expect(el("screenshot-error").hidden).toBe(false);
    expect(el("screenshot-error-text").textContent).toBe(error);
    expect(el("screenshot-error-shortcuts").hidden).toBe(true);
    expect(el("screenshot-show-tab").hidden).toBe(true);
    setTiles([dot("20000000-0000-4000-8000-000000000009")]);
    await update();
    expect(el("screenshot-error").hidden).toBe(true);
    await dispatchClick(el("take-screenshot"));
    await vi.advanceTimersByTimeAsync(7999);
    expect(el("screenshot-error").hidden).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(el("screenshot-error").hidden).toBe(true);
    if (code === "screenshotNeedsInvoke")
        expect(error).toBe(
            `Press ${shortcut} on the recorded tab. That takes the screenshot and the camera works again.`,
        );
});

it("links to Chrome when there is no screenshot shortcut", async () => {
    const original = send.getMockImplementation();
    send.mockImplementation((message) => {
        if (message.type === "get-state")
            return Promise.resolve({
                state,
                screenshotControls: { shortcut: "", shortcutsUrl },
            });
        if (message.type === "take-screenshot")
            return Promise.resolve({
                ok: false,
                code: "screenshotNeedsInvoke",
                error: en.screenshotNeedsShortcut.message,
            });
        return original(message);
    });
    await mount();
    await dispatchClick(el("take-screenshot"));
    expect(el("screenshot-error-text").textContent).toBe(
        en.screenshotNeedsShortcut.message,
    );
    expect(el("screenshot-error-shortcuts").hidden).toBe(false);
    el("screenshot-error-shortcuts").click();
    expect(chrome.tabs.create).toHaveBeenCalledWith({ url: shortcutsUrl });
});

it("shows both assigned shortcuts before recording and in the panel, and gates screenshot copy on server support", async () => {
    state = { state: "idle" };
    await mount();
    expect(chrome.commands.getAll).toHaveBeenCalledOnce();
    expect(el("recording-shortcut-text").textContent).toBe(
        `Shortcuts: recording Ctrl+Shift+U, screenshot ${shortcut}.`,
    );
    el("change-recording-shortcuts").click();
    expect(chrome.tabs.create).toHaveBeenCalledWith({ url: shortcutsUrl });
    local.serverDefaults = {};
    await update();
    expect(el("recording-shortcut-text").textContent).toBe(
        "Recording shortcut: Ctrl+Shift+U.",
    );
});

it("pages unseen tiles, shows a hatched missing preview, and releases image data at Stop", async () => {
    const tiles = Array.from({ length: 10 }, (_, index) =>
        dot(index === 2 ? "missing" : `shot-${index}`),
    );
    setTiles(tiles);
    await mount();
    expect(
        messages("get-screenshot-previews").map((command) => command.offset),
    ).toEqual([0, 8]);
    expect(document.querySelectorAll(".screenshot-open img")).toHaveLength(9);
    const missing = query('[data-id="missing"] .screenshot-open');
    expect(missing.title).toBe("Preview unavailable");
    expect(missing.textContent).toBe("12:34");
    expect(missing.querySelector("img")).toBeNull();
    expect(read("popup/popup.css")).toMatch(
        /button\.screenshot-open\s*\{[^}]*repeating-linear-gradient/,
    );
    await update();
    expect(messages("get-screenshot-previews")).toHaveLength(2);
    setTiles([...tiles, dot("new")]);
    await update();
    expect(
        messages("get-screenshot-previews").map((command) => command.offset),
    ).toEqual([0, 8, 10]);
    query(".screenshot-open").click();
    await tick();
    expect(messages("get-screenshot-preview")).toEqual([
        { type: "get-screenshot-preview", captureId, id: "shot-0" },
    ]);
    expect(el("screenshot-preview").open).toBe(true);
    expect(query("#screenshot-preview-image img").src).toBe(`${image}LARGE`);
    el("screenshot-preview").dispatchEvent(
        new Event("cancel", { cancelable: true }),
    );
    expect(el("screenshot-preview").open).toBe(false);
    query(".screenshot-open").click();
    await tick();
    expect(messages("get-screenshot-preview")).toHaveLength(1);
    el("screenshot-preview-image").click();
    expect(el("screenshot-preview").open).toBe(false);
    query(".screenshot-open").click();
    await update({ stopped: true });
    expect(el("screenshot-preview").open).toBe(false);
    expect(document.querySelectorAll("#screenshots img")).toHaveLength(0);
    expect(el("screenshots").hidden).toBe(true);
});

it("asks again for previews that the worker could not reach, in a side panel of another tab too", async () => {
    const original = send.getMockImplementation();
    let reachable = false;
    send.mockImplementation(async (message) => {
        const reply = await original(message);
        return reply.previews && !reachable
            ? { ...reply, previews: [] }
            : reply;
    });
    setTiles([dot("shot")]);
    await mount("panel", 9);
    expect(query("#screenshots img")).toBeNull();
    query(".screenshot-open").click();
    await tick();
    expect(el("screenshot-preview-image").textContent).toBe(
        "Preview unavailable",
    );
    el("screenshot-preview-image").click();
    reachable = true;
    await update();
    expect(query("#screenshots img").src).toBe(image);
    query(".screenshot-open").click();
    await tick();
    expect(query("#screenshot-preview-image img").src).toBe(`${image}LARGE`);
});

it("deletes one picture for a held Delete key and explains a failed deletion", async () => {
    const original = send.getMockImplementation();
    send.mockImplementation((message) =>
        message.type === "delete-screenshot"
            ? Promise.reject(new Error("Example worker restart"))
            : original(message),
    );
    setTiles([dot("first"), dot("second")]);
    await mount();
    const press = (repeat) =>
        query(".screenshot-open").dispatchEvent(
            new KeyboardEvent("keydown", {
                key: "Delete",
                bubbles: true,
                repeat,
            }),
        );
    press(false);
    press(true);
    await tick();
    expect(messages("delete-screenshot")).toEqual([
        { type: "delete-screenshot", captureId, id: "first" },
    ]);
    expect(el("screenshot-error-text").textContent).toBe(
        "That did not work. Try again.",
    );
});

it("drops previews on a capture change and on pagehide, and ignores a late preview response", async () => {
    const original = send.getMockImplementation();
    let resolve;
    send.mockImplementation((message) =>
        message.type === "get-screenshot-previews" &&
        message.captureId === captureId
            ? new Promise((done) => {
                  resolve = done;
              })
            : original(message),
    );
    setTiles([dot("shot")]);
    await mount();
    await update({ captureId: "another-capture" });
    expect(
        messages("get-screenshot-previews").map((message) => message.captureId),
    ).toEqual([captureId, "another-capture"]);
    window.dispatchEvent(new Event("pagehide"));
    resolve({ ok: true, previews: [{ id: "shot", dataUrl: image }] });
    await tick();
    expect(query("#screenshots img")).toBeNull();
});

it("keeps keyboard focus and each tombstone's exact Undo generation", async () => {
    const first = dot("first");
    const second = dot("second", 761000);
    const third = dot("third", 777000);
    setTiles([first, second, third]);
    await mount();
    const tile = (id) => query(`[data-id="${id}"] .screenshot-open`);
    const key = (name) =>
        document.activeElement.dispatchEvent(
            new KeyboardEvent("keydown", { key: name, bubbles: true }),
        );
    tile("first").focus();
    key("ArrowRight");
    expect(document.activeElement).toBe(tile("second"));
    key("ArrowLeft");
    expect(document.activeElement).toBe(tile("first"));
    key("Delete");
    await tick();
    expect(messages("delete-screenshot")).toEqual([
        { type: "delete-screenshot", captureId, id: "first" },
    ]);
    const removed = {
        ...first,
        generation: "generation-first",
        undoUntil: Date.now() + 1000,
    };
    setTiles([removed, second, third]);
    await update();
    expect(document.activeElement).toBe(tile("second"));
    expect(el("screenshot-announcement").textContent).toBe(
        "Screenshot 12:34 deleted",
    );
    query('[data-id="second"] .screenshot-delete').click();
    await tick();
    expect(messages("delete-screenshot").at(-1)).toEqual({
        type: "delete-screenshot",
        captureId,
        id: "second",
    });
    setTiles([
        removed,
        {
            ...second,
            generation: "generation-second",
            undoUntil: Date.now() + 2000,
        },
        third,
    ]);
    await update();
    expect(document.activeElement).toBe(tile("third"));
    expect(el("screenshot-undos").children).toHaveLength(2);
    expect(el("screenshot-undos").textContent).toContain(
        "Screenshot 12:41 deleted · Undo",
    );
    await vi.advanceTimersByTimeAsync(1000);
    expect(el("screenshot-undos").children).toHaveLength(1);
    const undo = query("#screenshot-undos button");
    undo.focus();
    undo.click();
    await tick();
    expect(messages("restore-screenshot")).toEqual([
        {
            type: "restore-screenshot",
            captureId,
            id: "second",
            generation: "generation-second",
        },
    ]);
    setTiles([second, third]);
    await update();
    expect(document.activeElement).toBe(tile("second"));
    expect(el("screenshot-undos").children).toHaveLength(0);
    expect(messages("get-screenshot-previews")).toHaveLength(1);
});

it("saves without the waiting pictures and discards leftovers without touching saved audio", async () => {
    await mount("panel");
    const tiles = [dot("waiting"), { ...dot("sent"), upload: "staged" }];
    const waiting = {
        stopped: true,
        chunkCount: 2,
        uploaded: [0],
        screenshots: {
            kept: 2,
            waiting: { count: 1, ids: [firstId], reasons: [] },
            tiles,
        },
    };
    await update(waiting);
    expect(el("finalizing-stage").textContent).toBe(
        "Uploading encrypted audio…",
    );
    expect(el("finalizing-upload").hidden).toBe(false);
    expect(el("screenshot-stop-text").textContent).toBe(
        "Sending 1 screenshot…",
    );
    expect(el("save-without-screenshots").hidden).toBe(false);
    el("save-without-screenshots").focus();
    await update({ ...waiting, uploaded: [0, 1] });
    expect(document.activeElement).toBe(el("save-without-screenshots"));
    expect(el("finalizing-stage").textContent).toBe("The audio is sent.");
    expect(el("finalizing-upload").hidden).toBe(true);
    await update({ ...waiting, uploaded: [0, 1], uploadNotice: "Offline." });
    expect(el("finalizing-upload").hidden).toBe(false);
    await update({
        ...waiting,
        screenshots: { kept: 1, waiting: null, tiles: tiles.slice(1) },
    });
    expect(el("screenshot-stop-status").hidden).toBe(true);
    el("save-without-screenshots").click();
    await tick();
    expect(messages("complete-without-screenshots")).toEqual([]);
    expect(el("save-without-screenshots").disabled).toBe(false);
    await update({
        ...waiting,
        screenshots: {
            kept: 2,
            waiting: { count: 2, ids: [], reasons: [] },
            tiles: [],
        },
    });
    expect(el("screenshot-stop-status").hidden).toBe(false);
    expect(el("save-without-screenshots").hidden).toBe(true);
    await update(waiting);
    expect(el("save-without-screenshots").hidden).toBe(false);
    expect(el("retry-screenshots").hidden).toBe(true);
    await update({
        ...waiting,
        screenshots: {
            kept: 2,
            waiting: {
                count: 1,
                ids: [firstId],
                reasons: ["screenshotFormat"],
            },
            tiles,
        },
    });
    expect(el("screenshot-stop-text").textContent).toBe(
        "The recording is waiting for screenshots that were not sent: 1. The server rejected the image format or dimensions.",
    );
    expect(el("retry-screenshots").hidden).toBe(false);
    el("retry-screenshots").click();
    await tick();
    expect(messages("retry-screenshots")).toEqual([
        { type: "retry-screenshots", captureId },
    ]);
    el("save-without-screenshots").click();
    await tick();
    expect(messages("complete-without-screenshots")).toEqual([
        { type: "complete-without-screenshots", captureId, ids: [firstId] },
    ]);
    await update({
        state: "completed",
        screenshots: {
            outcome: {
                attached: 1,
                dropped: 0,
                omitted: { screenshotSkipped: 1 },
                unverified: false,
            },
        },
    });
    expect(el("screenshot-stop-text").textContent).toBe(
        "Screenshots left out (1). You chose to save without the remaining screenshots.",
    );
    expect(el("save-without-screenshots").hidden).toBe(true);
    expect(el("discard-screenshots").hidden).toBe(false);
    el("discard-screenshots").click();
    await tick();
    expect(messages("discard-local-screenshots")).toEqual([
        { type: "discard-local-screenshots", captureId },
    ]);
    expect(messages("discard-session")).toEqual([]);
    await update({ screenshots: { kept: 0, outcome: null } });
    expect(el("screenshot-stop-status").hidden).toBe(true);
});

it("renders a saved Options row with the picture reason and a picture-only discard", async () => {
    const settings = { hasApiKey: true, serverUrl: "https://example.com" };
    const meta = {
        captureId,
        audioPublished: "example-recording",
        protocol: 2,
        serverUrl: settings.serverUrl,
        screenshotOutcome: { omitted: { screenshotQuota: 2 } },
    };
    document.body.innerHTML =
        '<div id="pending-buffers"><ul id="pending-buffer-list"></ul><span id="pending-buffer-space"></span></div><p id="manual-recovery-label"></p>';
    const source = read("options/options.js");
    const render = new Function(
        "el",
        "t",
        "getSettings",
        "listPendingCaptures",
        "serverUnavailable",
        "pendingRecordingBytes",
        "formatBufferedBytes",
        "captureAgendaTitleKey",
        "captureHasGap",
        "serverSessionFor",
        "pendingRecordingStatus",
        "screenshotOutcomeText",
        "setStatus",
        `${source.slice(
            source.indexOf("const pendingBufferRetries"),
            source.indexOf("async function renderCaptureRefusals"),
        )}return renderPendingBuffers;`,
    )(
        el,
        chrome.i18n.getMessage,
        async () => settings,
        async () => [{ id: captureId, meta }],
        async () => false,
        async () => 10_000,
        () => "0.01 MB",
        (id) => id,
        () => false,
        () => null,
        pendingRecordingStatus,
        screenshotOutcomeText,
        (node, message) => {
            node.textContent = message;
        },
    );
    await render();
    const row = query("#pending-buffer-list li");
    expect(row.textContent).toContain("Audio saved.");
    expect(row.textContent).toContain(
        "Screenshots left out (2). The screenshot exceeds the server's size or storage limit.",
    );
    expect(
        [...row.querySelectorAll("button")].map((button) => button.textContent),
    ).toEqual(["Discard these screenshots"]);
    expect(row.querySelector("input")).toBeNull();
    row.querySelector("button").click();
    await tick();
    expect(send).toHaveBeenCalledExactlyOnceWith({
        type: "discard-local-screenshots",
        captureId,
    });
    meta.screenshotOutcome = null;
    await render();
    expect(query("#pending-buffer-list li")).toBeNull();
    expect(el("pending-buffers").hidden).toBe(true);

    Object.assign(meta, {
        audioPublished: null,
        serverSessionId: "example-session",
        stoppedAt: new Date().toISOString(),
        screenshotHold: {
            count: 2,
            ids: [firstId, secondId],
            reasons: ["screenshotQuota"],
        },
    });
    const hold = meta.screenshotHold;
    meta.screenshotHold = { count: 0, ids: [], reasons: [] };
    await render();
    const early = query("#pending-buffer-list li").textContent;
    expect(early).toContain("Sending 0 of 0 parts");
    expect(early).not.toContain("screenshots");
    meta.screenshotHold = hold;
    await render();
    const held = query("#pending-buffer-list li");
    expect(held.textContent).toContain(
        "The recording is waiting for screenshots that were not sent: 2. The screenshot exceeds the server's size or storage limit.",
    );
    const button = (label) =>
        [...query("#pending-buffer-list li").querySelectorAll("button")].find(
            (node) => node.textContent === label,
        );
    for (const [label, type] of [
        ["Retry upload", "retry-screenshots"],
        ["Save without these screenshots", "complete-without-screenshots"],
    ]) {
        send.mockClear();
        button(label).click();
        await tick();
        expect(send).toHaveBeenCalledExactlyOnceWith({
            type,
            bufferId: captureId,
            captureId,
            ...(type === "complete-without-screenshots" && {
                ids: [firstId, secondId],
            }),
        });
        await tick();
    }
    meta.completeIntent = { chunkCount: 1 };
    await render();
    expect(button("Save without these screenshots")).toBeUndefined();
    send.mockClear();
    button("Retry upload").click();
    await tick();
    expect(send).toHaveBeenCalledExactlyOnceWith({
        type: "retry-buffer",
        bufferId: captureId,
    });
});

it("localizes the default notice by capability and preserves both explicit overrides", () => {
    expect(Object.keys(cs).sort()).toEqual(Object.keys(en).sort());
    for (const [locale, catalog] of [
        ["en", en],
        ["cs", cs],
    ]) {
        chrome.i18n.getMessage = (key) => catalog[key]?.message;
        const operator =
            locale === "en"
                ? "Acme participation notice"
                : "Upozornění pro účastníky";
        expect(
            effectiveNoticeText({
                serverDefaults: { noticeTextIsDefault: true },
            }),
        ).toBe(catalog.noticeDefault.message);
        expect(
            effectiveNoticeText({
                serverDefaults: { screenshots: 1, noticeTextIsDefault: true },
            }),
        ).toBe(catalog.noticeDefaultScreenshots.message);
        expect(
            customNoticeText({
                serverDefaults: { screenshots: 1, noticeTextIsDefault: true },
            }),
        ).toBe("");
        expect(
            effectiveNoticeText({
                serverDefaults: {
                    screenshots: 1,
                    noticeText: operator,
                    noticeTextIsDefault: false,
                },
            }),
        ).toBe(operator);
        expect(
            effectiveNoticeText({
                noticeText: "Acme",
                serverDefaults: { screenshots: 1, noticeText: operator },
            }),
        ).toBe("Acme");
    }
    chrome.i18n.getMessage = () => "";
    expect(effectiveNoticeText({})).not.toContain("screenshots");
    expect(
        effectiveNoticeText({ serverDefaults: { screenshots: 1 } }),
    ).toContain("may include screenshots");
});

it("shows both assigned shortcuts in Options and opens Chrome's shortcut settings", async () => {
    document.body.innerHTML =
        '<p id="shortcut"></p><button id="open-shortcuts"></button>';
    const source = read("options/options.js");
    const render = new Function(
        "el",
        "t",
        "getSettings",
        `${source.slice(
            source.indexOf("async function renderShortcut()"),
            source.indexOf("async function loadMicList()"),
        )}return renderShortcut;`,
    )(el, chrome.i18n.getMessage, async () => local);
    await render();
    expect(el("shortcut").textContent).toBe(
        `Shortcuts: recording Ctrl+Shift+U, screenshot ${shortcut}.`,
    );
    el("open-shortcuts").click();
    expect(chrome.tabs.create).toHaveBeenCalledWith({ url: shortcutsUrl });
    local.serverDefaults = {};
    await render();
    expect(el("shortcut").textContent).toBe(
        "Recording shortcut: Ctrl+Shift+U.",
    );
});
