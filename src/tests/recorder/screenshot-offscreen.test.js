import { afterEach, beforeEach, expect, it, vi } from "vitest";

const fixture = vi.hoisted(() => {
    const host = {
        begin: vi.fn(async () => {}),
        mark: vi.fn(() => ({ at: Date.now(), offsetMs: 42 })),
        save: vi.fn(async () => ({
            id: "example-shot",
            hash: "example-digest",
        })),
    };
    let receive;
    let disconnect;
    const port = {
        postMessage: vi.fn(),
        disconnect: vi.fn(),
        onMessage: {
            addListener: (listener) => {
                receive = listener;
            },
        },
        onDisconnect: {
            addListener: (listener) => {
                disconnect = listener;
            },
        },
    };
    const connect = vi.fn(() => port);
    const fixture = {
        host,
        port,
        connect,
        emit: (message) => receive(message),
        close: () => disconnect(),
    };
    globalThis.chrome = {
        runtime: {
            id: "example",
            getURL: (path) => `chrome-extension://example/${path}`,
            sendMessage: vi.fn(async () => {}),
            connect,
            onMessage: {
                addListener: (listener) => {
                    fixture.listen = listener;
                },
            },
        },
    };
    return fixture;
});

vi.mock("../../../extensions/recorder/lib/capture-host.js", () => ({
    createCaptureHost: () => ({
        screenshots: (id) => (id === "example-capture" ? fixture.host : null),
    }),
}));
import "../../../extensions/recorder/offscreen/offscreen.js";

const captureId = "example-capture";
const requestId = "10000000-0000-4000-8000-000000000001";
const worker = {
    id: "example",
    url: "chrome-extension://example/service-worker.js",
};

function bootstrap(sender, override) {
    const answer = vi.fn();
    fixture.listen(
        {
            type: "screenshot-connect",
            target: "offscreen",
            payload: { captureId, requestId, operation: "take", ...override },
        },
        sender,
        answer,
    );
    return answer.mock.calls[0]?.[0];
}

beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers();
});

afterEach(() => {
    vi.clearAllTimers();
    vi.useRealTimers();
});

it.each([
    { ...worker, id: "another-extension" },
    { ...worker, url: "chrome-extension://example/popup/popup.html" },
    { ...worker, tab: { id: 2 } },
    { ...worker, documentId: "example-document" },
])("rejects a screenshot bootstrap that is not the worker (%j)", (sender) => {
    expect(bootstrap(sender)).toBeUndefined();
    expect(fixture.connect).not.toHaveBeenCalled();
});

it("binds the private port to one nonce, capture, request and phase", async () => {
    const { nonce } = bootstrap(worker);
    const scope = { captureId, requestId, nonce };
    const frame = "data:image/jpeg;base64,ZXhhbXBsZQ==";
    const capturedAt = "2026-12-14T08:20:30.040Z";
    expect(fixture.connect).toHaveBeenCalledExactlyOnceWith({
        name: `recorder-screenshot:${requestId}`,
    });
    await fixture.emit({ ...scope, type: "frame", frame, capturedAt });
    await fixture.emit({ ...scope, type: "admit", nonce: "incorrect" });
    await fixture.emit({ ...scope, type: "admit", captureId: "stale-capture" });
    expect(fixture.host.begin).not.toHaveBeenCalled();
    expect(fixture.host.save).not.toHaveBeenCalled();
    await fixture.emit({ ...scope, type: "admit" });
    await fixture.emit({ ...scope, type: "mark" });
    await fixture.emit({ ...scope, type: "frame", frame, capturedAt });
    expect(fixture.host.save).toHaveBeenCalledExactlyOnceWith(
        frame,
        { at: Date.now(), offsetMs: 42 },
        capturedAt,
        expect.any(AbortSignal),
    );
    expect(fixture.port.postMessage).toHaveBeenLastCalledWith({
        ...scope,
        replyTo: "frame",
        ok: true,
        type: "screenshot-ready",
        shot: { id: "example-shot", hash: "example-digest" },
    });
    fixture.close();
    expect(fixture.host.begin.mock.calls[0][0].signal.aborted).toBe(true);
});

it("rejects a discarded capture before opening a port", () => {
    expect(bootstrap(worker, { captureId: "discarded" })).toEqual({
        ok: false,
    });
    expect(fixture.connect).not.toHaveBeenCalled();
});

it("lets every step of a picture use its own time limit", async () => {
    const { nonce } = bootstrap(worker);
    const scope = { captureId, requestId, nonce };
    let saved;
    fixture.host.save.mockImplementationOnce(
        () =>
            new Promise((resolve) => {
                saved = resolve;
            }),
    );
    await vi.advanceTimersByTimeAsync(3000);
    await fixture.emit({ ...scope, type: "admit" });
    await vi.advanceTimersByTimeAsync(1500);
    await fixture.emit({ ...scope, type: "mark" });
    const saving = fixture.emit({ ...scope, type: "frame", frame: "" });
    await vi.advanceTimersByTimeAsync(9900);
    saved({ id: "example-shot" });
    await saving;
    expect(fixture.port.disconnect).not.toHaveBeenCalled();
    expect(fixture.port.postMessage).toHaveBeenLastCalledWith(
        expect.objectContaining({ replyTo: "frame", ok: true }),
    );
});

it("ends a request whose worker went silent", async () => {
    const { nonce } = bootstrap(worker);
    await fixture.emit({ captureId, requestId, nonce, type: "admit" });
    await vi.advanceTimersByTimeAsync(20000);
    expect(fixture.port.disconnect).toHaveBeenCalledOnce();
    expect(fixture.host.begin.mock.calls[0][0].signal.aborted).toBe(true);
});
