// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import "../../../extensions/recorder/lib/recording-stop.js";
import { STATE } from "../../../extensions/recorder/lib/constants.js";

const catalog = JSON.parse(
    readFileSync("extensions/recorder/_locales/en/messages.json", "utf8"),
);
const t = (key) => catalog[key]?.message ?? key;
const AsyncFunction = (async () => {}).constructor;
const source = readFileSync(
    "extensions/recorder/confirm/confirm.js",
    "utf8",
).replace(/^import[\s\S]*?from "[^"]+";\s*/gm, "");
const recording = {
    state: STATE.recording,
    captureId: "capture-one",
    uploaded: [],
};
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
const dialog = () => document.querySelector(".stop-dialog");
const labels = () =>
    [...dialog().querySelectorAll("button")].map(
        (button) => button.textContent,
    );
const button = (label) =>
    [...dialog().querySelectorAll("button")].find(
        (candidate) => candidate.textContent === label,
    );
let listener;
let send;
let close;
let current;
let reply;

beforeEach(() => {
    document.documentElement.innerHTML = readFileSync(
        "extensions/recorder/confirm/confirm.html",
        "utf8",
    );
    current = recording;
    reply = { ok: true, meetingActive: true };
    send = vi.fn(async (message) => {
        if (message.type === "get-state") return { state: current };
        return message.askAgenda ? reply : { ok: true };
    });
    vi.stubGlobal("chrome", {
        runtime: {
            sendMessage: send,
            onMessage: {
                addListener: (fn) => {
                    listener = fn;
                },
            },
        },
    });
    vi.stubGlobal("location", {
        href: "chrome-extension://test/confirm/confirm.html?captureId=capture-one",
    });
    close = vi.spyOn(window, "close").mockImplementation(() => {});
});

afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    document.body.replaceChildren();
});

async function open() {
    await new AsyncFunction(
        "STATE",
        "fitWindowToContent",
        "localizeDocument",
        "t",
        source,
    )(STATE, vi.fn(), vi.fn(), t);
    await settle();
}

it("asks at once, even when the meeting fell quiet, with Keep recording focused", async () => {
    await open();
    expect(send).toHaveBeenCalledWith({
        type: "stop-recording",
        reason: "user",
        captureId: "capture-one",
        askAgenda: true,
        askConfirm: true,
    });
    expect(dialog().querySelector("h2").textContent).toBe(
        t("stopMeetingActiveTitle"),
    );
    expect(dialog().querySelector("img").getAttribute("src")).toBe(
        "../icons/icon-48.png",
    );
    expect(labels()).toEqual([t("keepRecording"), t("stopSave")]);
    expect(document.activeElement).toBe(button(t("keepRecording")));
    expect(close).not.toHaveBeenCalled();
});

it.each([
    "Keep recording",
    "Escape",
])("keeps recording and closes the window on %s", async (action) => {
    await open();
    send.mockClear();
    if (action === "Escape")
        document.activeElement.dispatchEvent(
            new KeyboardEvent("keydown", { key: "Escape", bubbles: true }),
        );
    else button(t("keepRecording")).click();
    await settle();
    expect(close).toHaveBeenCalledOnce();
    expect(send).not.toHaveBeenCalled();
});

it("keeps the question open when the window loses focus", async () => {
    await open();
    window.dispatchEvent(new Event("blur"));
    await settle();
    expect(dialog()).not.toBeNull();
    expect(close).not.toHaveBeenCalled();
});

it("stops on confirmation and then closes", async () => {
    await open();
    send.mockClear();
    button(t("stopSave")).click();
    await settle();
    expect(send).toHaveBeenCalledExactlyOnceWith({
        type: "stop-recording",
        reason: "user",
        captureId: "capture-one",
    });
    expect(close).toHaveBeenCalledOnce();
});

it("offers the untouched agenda choices in the same question", async () => {
    reply = {
        ok: true,
        meetingActive: true,
        agendaChoice: true,
        agendaId: "agenda-one",
    };
    await open();
    expect(labels()).toEqual([
        t("stopAttachAgenda"),
        t("stopWithoutAgenda"),
        t("keepRecording"),
    ]);
    send.mockClear();
    button(t("stopWithoutAgenda")).click();
    await settle();
    expect(send).toHaveBeenCalledExactlyOnceWith({
        type: "stop-recording",
        reason: "user",
        captureId: "capture-one",
        agenda: "none",
        expectedAgendaId: "agenda-one",
    });
    expect(close).toHaveBeenCalledOnce();
});

it.each([
    ["stopped", { ...recording, stopped: true }],
    ["stopping", { ...recording, captureStopping: true }],
    ["replaced", { ...recording, captureId: "capture-two" }],
    ["idle", { state: STATE.idle }],
])("closes without asking when the capture is %s", async (_case, state) => {
    current = state;
    await open();
    expect(close).toHaveBeenCalledOnce();
    expect(send).toHaveBeenCalledExactlyOnceWith({ type: "get-state" });
});

it("closes when the recording stops elsewhere while it asks", async () => {
    await open();
    listener({ type: "state", state: { ...recording, stopped: true } });
    await settle();
    expect(close).toHaveBeenCalledOnce();
});

it("shows a failed stop with a way to close the window", async () => {
    await open();
    send.mockResolvedValueOnce({ ok: false, error: "Capture host missing" });
    button(t("stopSave")).click();
    await settle();
    const status = document.getElementById("confirm-status");
    expect(status.hidden).toBe(false);
    expect(status.textContent).toBe("Capture host missing");
    const dismiss = document.getElementById("confirm-close");
    expect(dismiss.hidden).toBe(false);
    expect(document.activeElement).toBe(dismiss);
    expect(close).not.toHaveBeenCalled();
    dismiss.click();
    expect(close).toHaveBeenCalledOnce();
});
