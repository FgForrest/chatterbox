import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { OrgEvent } from "@/lib/org/events";

const mocks = vi.hoisted(() => ({
    listen: vi.fn(),
    publish: vi.fn(),
    enabled: true,
    org: "org" as string | null,
    sharing: true,
    orgListeners: new Set<(event: OrgEvent) => void>(),
    orgReady: vi.fn(),
    orgRestored: new Set<() => void>(),
    build: null as string | null,
    payload: null as ((payload: string) => void) | null,
    listening: null as (() => void) | null,
    session: vi.fn(),
    canReadEvent: vi.fn(),
    canReadPersonal: vi.fn(),
}));
vi.mock("@/db", () => ({ sqlClient: { listen: mocks.listen } }));
vi.mock("@/db/queries/events", () => ({
    PERSONAL_CHANNEL: "riffado_personal",
    publishEvent: mocks.publish,
}));
vi.mock("@/lib/mail/config", () => ({ isMailEnabled: () => mocks.enabled }));
vi.mock("@/lib/events/visibility", () => ({
    mayReceiveOrganizationEvent: mocks.canReadEvent,
    mayReceivePersonalEvent: mocks.canReadPersonal,
}));
vi.mock("@/lib/auth-server", () => ({ requireApiSession: mocks.session }));
vi.mock("@/lib/org/config", () => ({
    getOrgUserId: async () => mocks.org,
    isOrgScopeVisible: () => mocks.sharing,
}));
vi.mock("@/lib/posthog-server", () => ({ captureServerException: vi.fn() }));
vi.mock("@/lib/org/events", () => ({
    subscribeOrgEvents: (listener: (event: OrgEvent) => void) => {
        mocks.orgListeners.add(listener);
        return () => mocks.orgListeners.delete(listener);
    },
    orgEventChannel: {
        ready: mocks.orgReady,
        onRestored: (listener: () => void) => {
            mocks.orgRestored.add(listener);
            return () => mocks.orgRestored.delete(listener);
        },
    },
}));
vi.mock("@/lib/events/build-fingerprint", () => ({
    buildFingerprint: () => mocks.build,
}));

import { GET } from "@/app/api/events/route";
import { AppError, ErrorCode } from "@/lib/errors";
import {
    notifyLibraryChanged,
    notifyMailAccepted,
    notifyPersonShareChanged,
    parsePersonalEvent,
    subscribePersonalEvents,
} from "@/lib/events/personal";
import { parseClientEvent } from "@/lib/events/types";

const aborts: AbortController[] = [];
const unsubscribes: (() => void)[] = [];

beforeEach(() => {
    vi.useFakeTimers();
    mocks.enabled = true;
    mocks.canReadEvent.mockReset().mockResolvedValue(true);
    mocks.canReadPersonal.mockReset().mockResolvedValue(true);
    mocks.sharing = true;
    mocks.org = "org";
    mocks.publish.mockReset().mockResolvedValue(undefined);
    mocks.orgReady.mockReset().mockResolvedValue(undefined);
    mocks.build = null;
    mocks.listen.mockImplementation(
        async (
            _channel: string,
            listener: (payload: string) => void,
            onListen: () => void,
        ) => {
            mocks.payload = listener;
            mocks.listening = onListen;
            onListen();
        },
    );
    mocks.session.mockImplementation(async (request: Request) => ({
        user: { id: request.headers.get("test-user") ?? "a" },
    }));
});
afterEach(() => {
    for (const abort of aborts.splice(0)) abort.abort();
    for (const unsubscribe of unsubscribes.splice(0)) unsubscribe();
    expect(mocks.orgListeners.size).toBe(0);
    expect(mocks.orgRestored.size).toBe(0);
    vi.useRealTimers();
});

function push(userId: string) {
    mocks.payload?.(JSON.stringify({ type: "mail", userId }));
}
async function open(userId: string, hello = 'data: {"type":"hello"}\n\n') {
    const abort = new AbortController();
    aborts.push(abort);
    const response = await GET(
        new Request("http://app/api/events", {
            headers: { "test-user": userId },
            signal: abort.signal,
        }),
    );
    const reader = response.body?.getReader();
    if (!reader) throw new Error("missing stream");
    expect(new TextDecoder().decode((await reader.read()).value)).toBe(
        ": connected\n\n",
    );
    expect(await read(reader)).toBe(hello);
    return { response, reader, abort };
}
async function read(reader: ReadableStreamDefaultReader<Uint8Array>) {
    return new TextDecoder().decode((await reader.read()).value);
}

describe("event parsing", () => {
    it.each([
        "{",
        "null",
        "[]",
        "1",
        "{}",
        '{"type":"tree"}',
        '{"type":"mail"}',
        '{"type":"mail","userId":1}',
        '{"type":"mail","userId":""}',
        '{"type":"mail","userId":"a","content":"secret"}',
        '{"type":"mail","userId":"a","origin":"tab-a"}',
        '{"type":"library","userId":"a","recordingId":"r"}',
        '{"type":"library","userId":"a","origin":1}',
        '{"type":"item","userId":"a"}',
        '{"type":"item","userId":"a","recordingId":""}',
        '{"type":"processing","userId":"a","recordingId":"r","origin":"tab-a"}',
        '{"type":"tree","userId":"a"}',
        '{"type":"resync","userId":"a"}',
        '{"type":"recording","userId":"a","recordingId":"r"}',
    ])("rejects foreign database payload %s", (payload) => {
        expect(parsePersonalEvent(payload)).toBeNull();
    });
    it("accepts ids only on the database side and no user id on the client", () => {
        expect(parsePersonalEvent('{"type":"mail","userId":"a"}')).toEqual({
            type: "mail",
            userId: "a",
        });
        expect(parseClientEvent('{"type":"mail","userId":"a"}')).toBeNull();
        expect(parseClientEvent('{"type":"mail"}')).toEqual({ type: "mail" });
        expect(
            parseClientEvent('{"type":"recording","recordingId":"r"}'),
        ).toEqual({ type: "recording", recordingId: "r" });
    });
    it.each([
        { type: "library" },
        { type: "library", origin: "tab-a" },
        { type: "item", recordingId: "r" },
        { type: "item", recordingId: "r", origin: "tab-a" },
        { type: "processing", recordingId: "r" },
    ])("carries %j for one person", (event) => {
        const stored = JSON.stringify({ ...event, userId: "a" });
        expect(parsePersonalEvent(stored)).toEqual({ ...event, userId: "a" });
        expect(parseClientEvent(stored)).toBeNull();
        expect(parseClientEvent(JSON.stringify(event))).toEqual(event);
    });
    it("preserves an optional recording origin and still rejects extra content", () => {
        const event = { type: "recording", recordingId: "r", origin: "tab-a" };
        expect(parseClientEvent(JSON.stringify(event))).toEqual(event);
        for (const origin of [null, 1, {}]) {
            expect(
                parseClientEvent(JSON.stringify({ ...event, origin })),
            ).toBeNull();
        }
        expect(
            parseClientEvent(JSON.stringify({ ...event, content: "private" })),
        ).toBeNull();
    });
});

describe("personal subscriptions", () => {
    it("publishes receiver-only share events with mail disabled", async () => {
        mocks.enabled = false;
        const a = vi.fn();
        const b = vi.fn();
        unsubscribes.push(
            subscribePersonalEvents("a", a),
            subscribePersonalEvents("b", b),
        );
        await notifyPersonShareChanged("a");
        expect(mocks.publish).toHaveBeenCalledWith("riffado_personal", {
            type: "share",
            userId: "a",
        });
        mocks.payload?.('{"type":"share","userId":"a"}');
        expect(a).toHaveBeenCalledWith({ type: "share", userId: "a" });
        expect(b).not.toHaveBeenCalled();
        expect(parseClientEvent('{"type":"share"}')).toEqual({ type: "share" });
        expect(parseClientEvent('{"type":"share","userId":"a"}')).toBeNull();
        mocks.sharing = false;
        mocks.publish.mockClear();
        await notifyPersonShareChanged("a");
        expect(mocks.publish).not.toHaveBeenCalled();
    });
    it("filters two viewers in one process and unsubscribes", () => {
        const a = vi.fn();
        const b = vi.fn();
        const stopA = subscribePersonalEvents("a", a);
        unsubscribes.push(stopA, subscribePersonalEvents("b", b));
        push("a");
        expect(a).toHaveBeenCalledTimes(1);
        expect(b).not.toHaveBeenCalled();
        push("b");
        expect(a).toHaveBeenCalledTimes(1);
        expect(b).toHaveBeenCalledTimes(1);
        stopA();
        push("a");
        expect(a).toHaveBeenCalledTimes(1);
    });
    it("makes notification failures best effort", async () => {
        const error = vi.spyOn(console, "error").mockImplementation(() => {});
        mocks.publish.mockRejectedValueOnce(new Error("offline"));
        await expect(notifyMailAccepted("a")).resolves.toBeUndefined();
        expect(error).toHaveBeenCalledTimes(1);
        mocks.publish.mockRejectedValueOnce(new Error("offline"));
        await expect(notifyLibraryChanged("a")).resolves.toBeUndefined();
        expect(error).toHaveBeenCalledTimes(2);
        error.mockRestore();
    });
});

describe("GET /api/events", () => {
    it("delivers screenshot invalidations solely to the authenticated owner with both optional surfaces off", async () => {
        mocks.org = null;
        mocks.enabled = false;
        mocks.sharing = false;
        const owner = await open("a");
        const foreign = await open("b");
        mocks.payload?.(
            '{"type":"screenshots","userId":"a","recordingId":"r"}',
        );
        expect(await read(owner.reader)).toBe(
            'data: {"type":"screenshots","recordingId":"r"}\n\n',
        );
        vi.advanceTimersByTime(25_000);
        expect(await read(foreign.reader)).toBe(": keep-alive\n\n");
        expect(
            parseClientEvent(
                '{"type":"screenshots","userId":"a","recordingId":"r"}',
            ),
        ).toBeNull();
    });
    it.each([
        { type: "item", recordingId: "r", origin: "tab-a" },
        { type: "processing", recordingId: "r" },
        { type: "library" },
    ])("sends $type to its person only, with both optional surfaces off", async (frame) => {
        mocks.org = null;
        mocks.enabled = false;
        mocks.sharing = false;
        const person = await open("a");
        const foreign = await open("b");
        mocks.payload?.(JSON.stringify({ ...frame, userId: "a" }));
        expect(await read(person.reader)).toBe(
            `data: ${JSON.stringify(frame)}\n\n`,
        );
        vi.advanceTimersByTime(25_000);
        expect(await read(foreign.reader)).toBe(": keep-alive\n\n");
    });
    it.each([
        ["refused", () => Promise.resolve(false)],
        ["failed", () => Promise.reject(new Error("offline"))],
    ])("drops a personal event whose access check %s", async (_, check) => {
        mocks.canReadPersonal.mockImplementationOnce(check);
        const a = await open("a");
        mocks.payload?.('{"type":"item","userId":"a","recordingId":"r"}');
        expect(mocks.canReadPersonal).toHaveBeenCalledWith({
            type: "item",
            userId: "a",
            recordingId: "r",
        });
        push("a");
        expect(await read(a.reader)).toBe('data: {"type":"mail"}\n\n');
    });
    it("serves personal events without an Organization and sends no identifying data", async () => {
        mocks.org = null;
        const a = await open("a");
        const b = await open("b");
        push("b");
        expect(await read(b.reader)).toBe('data: {"type":"mail"}\n\n');
        push("a");
        expect(await read(a.reader)).toBe('data: {"type":"mail"}\n\n');
        vi.advanceTimersByTime(25_000);
        expect(await read(a.reader)).toBe(": keep-alive\n\n");
        expect(await read(b.reader)).toBe(": keep-alive\n\n");
        expect(mocks.orgListeners.size).toBe(0);
    });
    it("sends org events to every signed-in stream alongside personal events", async () => {
        const a = await open("a");
        const b = await open("b");
        for (const listener of mocks.orgListeners) listener({ type: "tree" });
        expect(await read(a.reader)).toBe('data: {"type":"tree"}\n\n');
        expect(await read(b.reader)).toBe('data: {"type":"tree"}\n\n');
        const event = {
            type: "recording" as const,
            recordingId: "r",
            origin: "tab-a",
        };
        for (const listener of mocks.orgListeners) listener(event);
        expect(await read(a.reader)).toBe(`data: ${JSON.stringify(event)}\n\n`);
        expect(await read(b.reader)).toBe(`data: ${JSON.stringify(event)}\n\n`);
        expect(a.response.headers.get("Content-Type")).toBe(
            "text/event-stream; charset=utf-8",
        );
        expect(a.response.headers.get("Cache-Control")).toBe(
            "no-cache, no-transform",
        );
        expect(a.response.headers.get("Connection")).toBe("keep-alive");
        expect(a.response.headers.get("X-Accel-Buffering")).toBe("no");
    });
    it("filters recording ids independently for each authenticated stream", async () => {
        mocks.canReadEvent.mockImplementation(
            async (userId: string, event: OrgEvent) =>
                event.type === "tree" || userId === "a",
        );
        const a = await open("a");
        const b = await open("b");
        for (const listener of mocks.orgListeners)
            listener({ type: "recording", recordingId: "restricted" });
        expect(await read(a.reader)).toBe(
            'data: {"type":"recording","recordingId":"restricted"}\n\n',
        );
        for (const listener of mocks.orgListeners) listener({ type: "tree" });
        expect(await read(b.reader)).toBe('data: {"type":"tree"}\n\n');
    });
    it("strips internal folder routing from an authorized tree event", async () => {
        const a = await open("a");
        for (const listener of mocks.orgListeners)
            listener({
                type: "tree",
                folderId: "restricted",
                structural: true,
            });
        expect(await read(a.reader)).toBe('data: {"type":"tree"}\n\n');
    });
    it("ignores mail while disabled and still delivers org changes", async () => {
        mocks.enabled = false;
        const a = await open("a");
        await notifyMailAccepted("a");
        push("a");
        expect(mocks.publish).not.toHaveBeenCalled();
        for (const listener of mocks.orgListeners) listener({ type: "tree" });
        expect(await read(a.reader)).toBe('data: {"type":"tree"}\n\n');
    });
    it("cleans up subscriptions and keepalives on abort and cancel", async () => {
        const a = await open("a");
        const b = await open("b");
        a.abort.abort();
        await b.reader.cancel();
        expect((await a.reader.read()).done).toBe(true);
        expect(mocks.orgListeners.size).toBe(0);
        expect(vi.getTimerCount()).toBe(0);
    });
    it("handles an already aborted request", async () => {
        const abort = new AbortController();
        abort.abort();
        const response = await GET(
            new Request("http://app/api/events", { signal: abort.signal }),
        );
        expect(await response.text()).toBe("");
        expect(vi.getTimerCount()).toBe(0);
    });
    it("names the build once every channel listens, and says when events were lost", async () => {
        mocks.build = "mark";
        const organization = Promise.withResolvers<void>();
        mocks.orgReady.mockReturnValueOnce(organization.promise);
        const opening = open("a", 'data: {"type":"hello","build":"mark"}\n\n');
        let greeted = false;
        void opening.then(() => {
            greeted = true;
        });
        await vi.advanceTimersByTimeAsync(1_000);
        expect(greeted).toBe(false);
        organization.resolve();
        const a = await opening;
        for (const listener of mocks.orgRestored) listener();
        expect(await read(a.reader)).toBe('data: {"type":"resync"}\n\n');
        mocks.listening?.();
        expect(await read(a.reader)).toBe('data: {"type":"resync"}\n\n');
    });
    it("requires a signed-in session", async () => {
        mocks.session.mockRejectedValueOnce(
            new AppError(ErrorCode.UNAUTHORIZED, "Unauthorized", 401),
        );
        const response = await GET(new Request("http://app/api/events"));
        expect(response.status).toBe(401);
        expect(mocks.orgListeners.size).toBe(0);
    });
});
