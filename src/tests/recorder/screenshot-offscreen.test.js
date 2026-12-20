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
