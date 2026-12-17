// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import {
    AGENDA_TEXT_NAME,
    agendaTextBase64,
    agendaTextBytes,
    createAgendaTextDoc,
} from "@/lib/meetings/text-model";
import {
    type AgendaTextState,
    bindAgendaTextInput,
} from "@/lib/meetings/text-sync";

const disposals: (() => void)[] = [];
afterEach(() => {
    for (const dispose of disposals.splice(0)) dispose();
    document.body.replaceChildren();
    vi.clearAllTimers();
    vi.useRealTimers();
});

function setup(field = "point:p:text") {
    const server = createAgendaTextDoc("Planning");
    disposals.push(() => server.destroy());
    let version = 0;
    const state = (): AgendaTextState => ({
        field,
        update: agendaTextBase64(Y.encodeStateAsUpdate(server)),
        stateVector: agendaTextBase64(Y.encodeStateVector(server)),
        version,
    });
    const get = vi.fn(async () => state());
    const send = vi.fn(
        async (body: {
            field: string;
            update: string;
            stateVector: string;
        }) => {
            Y.applyUpdate(server, agendaTextBytes(body.update));
            version++;
            return {
                ...state(),
                update: agendaTextBase64(
                    Y.encodeStateAsUpdate(
                        server,
                        agendaTextBytes(body.stateVector),
                    ),
                ),
            };
        },
    );
    const input = document.createElement("textarea");
    input.value = "Planning";
    document.body.append(input);
    const onError = vi.fn();
    const onPending = vi.fn();
    const binding = bindAgendaTextInput(
        input,
        field,
        { get, send },
        { onError, onPending, debounceMs: 10000 },
    );
    disposals.push(() => binding.destroy());
    return { server, state, get, send, input, binding, onError, onPending };
}

describe("framework-free agenda text input binding", () => {
    it("reports unsaved text until the server has it, through a failed save", async () => {
        const { input, binding, send, onPending } = setup();
        input.focus();
        await vi.waitFor(() => expect(input.readOnly).toBe(false));
        expect(onPending).not.toHaveBeenCalled();
        send.mockRejectedValueOnce(new Error("offline"));
        for (const value of ["Plan A", "Plan AB"]) {
            input.value = value;
            input.dispatchEvent(new Event("input"));
        }
        expect(onPending.mock.calls).toEqual([[true]]);
        expect(await binding.flush()).toBe(false);
        expect(onPending.mock.calls).toEqual([[true]]);
        expect(await binding.flush()).toBe(true);
        expect(onPending.mock.calls).toEqual([[true], [false]]);
        expect(input.value).toBe("Plan AB");
        input.value = "Plan ABC";
        input.dispatchEvent(new Event("input"));
        await binding.destroy();
        expect(onPending.mock.calls.at(-1)).toEqual([false]);
    });
    it.each([
        "",
        " \t ",
    ])("keeps a required blank %j local through saves and resync, then restores the current document on blur", async (blank) => {
        const { input, server, binding, send, onError } = setup();
        input.focus();
        await vi.waitFor(() => expect(input.readOnly).toBe(false));
        input.value = "Plan";
        input.dispatchEvent(new Event("input"));
        input.value = blank;
        input.dispatchEvent(new Event("input"));
        await binding.flush();
        expect(server.getText(AGENDA_TEXT_NAME).toString()).toBe("Plan");
        expect(input.value).toBe(blank);
        server.getText(AGENDA_TEXT_NAME).insert(0, "Remote ");
        await binding.resync();
        expect(input.value).toBe(blank);
        input.blur();
        expect(input.value).toBe("Remote Plan");
        expect(send).toHaveBeenCalledOnce();
        expect(onError).not.toHaveBeenCalled();
    });
    it("lets a required field be replaced after clearing without sending a blank document", async () => {
        const { input, binding, send, server } = setup();
        input.focus();
        await vi.waitFor(() => expect(input.readOnly).toBe(false));
        input.value = "";
        input.dispatchEvent(new Event("input"));
        await binding.flush();
        expect(send).not.toHaveBeenCalled();
        input.value = "New point";
        input.dispatchEvent(new Event("input"));
        expect(await binding.flush()).toBe(true);
        expect(server.getText(AGENDA_TEXT_NAME).toString()).toBe("New point");
    });
    it.each([
        "point:p:note",
        "task:t:note",
    ])("saves an empty optional %s", async (field) => {
        const { input, binding, send, server } = setup(field);
        input.focus();
        await vi.waitFor(() => expect(input.readOnly).toBe(false));
        input.value = "";
        input.dispatchEvent(new Event("input"));
        expect(await binding.flush()).toBe(true);
        expect(send).toHaveBeenCalledOnce();
        expect(server.getText(AGENDA_TEXT_NAME).toString()).toBe("");
    });
    it.each([
        400, 401, 403, 404, 422,
    ])("stops retrying permanent HTTP %s until a new edit, including polling resyncs and blur", async (status) => {
        const { input, binding, send, onError } = setup();
        input.focus();
        await vi.waitFor(() => expect(input.readOnly).toBe(false));
        vi.useFakeTimers();
        input.value = "Planning local";
        input.dispatchEvent(new Event("input"));
        const save = send.getMockImplementation();
        send.mockRejectedValue(Object.assign(new Error("Refused"), { status }));
        expect(await binding.flush()).toBe(false);
        await vi.advanceTimersByTimeAsync(60000);
        await binding.resync();
        input.blur();
        await binding.flush();
        expect(send).toHaveBeenCalledOnce();
        expect(onError).toHaveBeenCalledOnce();
        send.mockReset();
        if (save) send.mockImplementation(save);
        input.value = "Planning corrected";
        input.dispatchEvent(new Event("input"));
        expect(await binding.flush()).toBe(true);
        expect(send).toHaveBeenCalledOnce();
    });
    it("resyncs once on HTTP 409 and retries the merged document immediately", async () => {
        const { input, binding, send, get, server } = setup();
        input.focus();
        await vi.waitFor(() => expect(input.readOnly).toBe(false));
        input.value = "Planning local";
        input.dispatchEvent(new Event("input"));
        server.getText(AGENDA_TEXT_NAME).insert(0, "Remote ");
        send.mockRejectedValueOnce(
            Object.assign(new Error("Conflict"), { status: 409 }),
        );
        expect(await binding.flush()).toBe(true);
        expect(get).toHaveBeenCalledTimes(2);
        expect(send).toHaveBeenCalledTimes(2);
        expect(server.getText(AGENDA_TEXT_NAME).toString()).toBe(
            "Remote Planning local",
        );
    });
    it("stops retrying HTTP 409 after one resync attempt, even when polled", async () => {
        const { input, binding, send, get, onError } = setup();
        input.focus();
        await vi.waitFor(() => expect(input.readOnly).toBe(false));
        vi.useFakeTimers();
        input.value = "Planning local";
        input.dispatchEvent(new Event("input"));
        send.mockRejectedValue(
            Object.assign(new Error("Conflict"), { status: 409 }),
        );
        expect(await binding.flush()).toBe(false);
        expect(get).toHaveBeenCalledTimes(2);
        await vi.advanceTimersByTimeAsync(60000);
        await binding.resync();
        expect(send).toHaveBeenCalledTimes(2);
        expect(onError).toHaveBeenCalledOnce();
    });
    it.each([
        "input",
        "focus",
    ] as const)("keeps a refused live rename editable and retries only after %s", async (retry) => {
        const { input, binding, send, get, server, onError } = setup();
        input.focus();
        await vi.waitFor(() => expect(input.readOnly).toBe(false));
        vi.useFakeTimers();
        input.value = "Unsaved rename";
        input.dispatchEvent(new Event("input"));
        const error = Object.assign(new Error("End the meeting first"), {
            status: 409,
            code: "AGENDA_MEETING_LIVE",
        });
        send.mockRejectedValueOnce(error);
        expect(await binding.flush()).toBe(false);
        expect(input.readOnly).toBe(false);
        expect(get).toHaveBeenCalledOnce();
        await vi.advanceTimersByTimeAsync(60000);
        expect(await binding.resync({ retryRefusal: true })).toBe(false);
        window.dispatchEvent(new Event("online"));
        await binding.resync();
        expect(send).toHaveBeenCalledOnce();
        expect(onError).toHaveBeenCalledExactlyOnceWith(error);
        expect(input.value).toBe("Unsaved rename");
        expect(server.getText(AGENDA_TEXT_NAME).toString()).toBe("Planning");

        if (retry === "input") {
            input.value = "Revised rename";
            input.dispatchEvent(new Event("input"));
            await vi.advanceTimersByTimeAsync(10000);
        } else {
            input.blur();
            expect(await binding.flush()).toBe(false);
            expect(send).toHaveBeenCalledOnce();
            input.focus();
            await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(2));
        }
        expect(await binding.flush()).toBe(true);
        expect(send).toHaveBeenCalledTimes(2);
        expect(onError).toHaveBeenCalledOnce();
        expect(server.getText(AGENDA_TEXT_NAME).toString()).toBe(
            retry === "input" ? "Revised rename" : "Unsaved rename",
        );
    });
    it("retries once when an edit arrives while a live refusal is in flight", async () => {
        const { input, binding, send, server, onError } = setup();
        input.focus();
        await vi.waitFor(() => expect(input.readOnly).toBe(false));
        vi.useFakeTimers();
        input.value = "First rename";
        input.dispatchEvent(new Event("input"));
        let refuse: ((error: unknown) => void) | undefined;
        send.mockImplementationOnce(
            () =>
                new Promise<AgendaTextState>((_resolve, reject) => {
                    refuse = reject;
                }),
        );
        const first = binding.flush();
        expect(send).toHaveBeenCalledOnce();
        input.value = "Corrected rename";
        input.dispatchEvent(new Event("input"));
        refuse?.(
            Object.assign(new Error("End the meeting first"), {
                status: 409,
                code: "AGENDA_MEETING_LIVE",
            }),
        );
        expect(await first).toBe(false);
        await vi.advanceTimersByTimeAsync(10000);
        expect(send).toHaveBeenCalledTimes(2);
        expect(onError).toHaveBeenCalledOnce();
        expect(server.getText(AGENDA_TEXT_NAME).toString()).toBe(
            "Corrected rename",
        );
    });
    it.each([
        undefined,
        429,
        500,
        502,
        503,
        599,
    ])("backs off and retries transient status %s, resetting the delay after success", async (status) => {
        const { input, binding, send } = setup();
        input.focus();
        await vi.waitFor(() => expect(input.readOnly).toBe(false));
        vi.useFakeTimers();
        input.value = "Planning local";
        input.dispatchEvent(new Event("input"));
        const error = Object.assign(new Error("Temporary"), { status });
        send.mockRejectedValueOnce(error).mockRejectedValueOnce(error);
        expect(await binding.flush()).toBe(false);
        await vi.advanceTimersByTimeAsync(1999);
        expect(send).toHaveBeenCalledTimes(1);
        await vi.advanceTimersByTimeAsync(1);
        expect(send).toHaveBeenCalledTimes(2);
        await vi.advanceTimersByTimeAsync(3999);
        expect(send).toHaveBeenCalledTimes(2);
        await vi.advanceTimersByTimeAsync(1);
        expect(send).toHaveBeenCalledTimes(3);
        input.value = "Planning again";
        input.dispatchEvent(new Event("input"));
        send.mockRejectedValueOnce(error);
        expect(await binding.flush()).toBe(false);
        await vi.advanceTimersByTimeAsync(2000);
        expect(send).toHaveBeenCalledTimes(5);
    });
    it("does not let an obsolete initialization change the read-only state of a replacement binding", async () => {
        const { input, get, state, binding } = setup();
        let finish: ((state: AgendaTextState) => void) | undefined;
        get.mockImplementationOnce(
            () =>
                new Promise((resolve) => {
                    finish = resolve;
                }),
        );
        input.focus();
        expect(input.readOnly).toBe(true);
        binding.destroy();
        const replacement = bindAgendaTextInput(input, "point:p:text", {
            get: async () => state(),
            send: async () => state(),
        });
        disposals.push(() => replacement.destroy());
        await vi.waitFor(() => expect(input.readOnly).toBe(false));
        finish?.(state());
        await Promise.resolve();
        await Promise.resolve();
        expect(input.readOnly).toBe(false);
    });
    it("fetches the server seed before editing, debounces and sends minimal character changes", async () => {
        const { input, get, send, binding, server } = setup();
        expect(get).not.toHaveBeenCalled();
        input.focus();
        await vi.waitFor(() => expect(input.readOnly).toBe(false));
        expect(get).toHaveBeenCalledOnce();
        input.value = "Planning today";
        input.dispatchEvent(new Event("input"));
        expect(send).not.toHaveBeenCalled();
        expect(await binding.flush()).toBe(true);
        expect(server.getText(AGENDA_TEXT_NAME).toString()).toBe(
            "Planning today",
        );
        expect(send).toHaveBeenCalledOnce();
    });
    it("applies remote changes with a relative-position caret and preserves input scroll", async () => {
        const { input, server, binding } = setup();
        input.focus();
        await vi.waitFor(() => expect(input.readOnly).toBe(false));
        input.setSelectionRange(4, 6, "backward");
        input.scrollTop = 30;
        server.getText(AGENDA_TEXT_NAME).insert(0, "A ");
        await binding.resync();
        expect(input.value).toBe("A Planning");
        expect(input.selectionStart).toBe(6);
        expect(input.selectionEnd).toBe(8);
        expect(input.selectionDirection).toBe("backward");
        expect(input.scrollTop).toBe(30);
        expect(document.activeElement).toBe(input);
    });
    it("retains unsent edits through failure and merges remote state on reconnect", async () => {
        const { input, server, binding, send, onError } = setup();
        input.focus();
        await vi.waitFor(() => expect(input.readOnly).toBe(false));
        input.value = "Planning local";
        input.dispatchEvent(new Event("input"));
        send.mockRejectedValueOnce(new Error("Disconnected"));
        expect(await binding.flush()).toBe(false);
        expect(onError).toHaveBeenCalledOnce();
        server.getText(AGENDA_TEXT_NAME).insert(0, "Remote ");
        await binding.resync();
        expect(server.getText(AGENDA_TEXT_NAME).toString()).toBe(
            "Remote Planning local",
        );
        expect(input.value).toBe("Remote Planning local");
    });
    it("does not replace an in-progress IME composition with remote text", async () => {
        const { input, server, binding } = setup();
        input.focus();
        await vi.waitFor(() => expect(input.readOnly).toBe(false));
        input.dispatchEvent(new Event("compositionstart"));
        input.value = "Planning č";
        input.dispatchEvent(new Event("input"));
        server.getText(AGENDA_TEXT_NAME).insert(0, "Remote ");
        await binding.resync();
        expect(input.value).toBe("Planning č");
        input.dispatchEvent(new Event("compositionend"));
        await binding.flush();
        expect(input.value).toBe("Remote Planning č");
        expect(server.getText(AGENDA_TEXT_NAME).toString()).toBe(
            "Remote Planning č",
        );
    });
});
