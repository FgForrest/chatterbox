/**
 * Organization invalidations travel through PostgreSQL, not process memory.
 *
 * Several app processes serve the same instance, so a folder renamed through
 * one must reach a browser connected to another. That only holds if the
 * event goes out as `NOTIFY` and comes back in over `LISTEN`, which is what
 * this checks against a real server.
 *
 * Skipped unless `TEST_DATABASE_URL` points at a PostgreSQL the harness may
 * create scratch databases on.
 */

import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
    createMigratedTestDatabase,
    getTestDatabaseUrl,
    type TestPostgresDatabase,
} from "@/tests/integration/postgres";

const { refs } = vi.hoisted(() => ({
    refs: {
        db: null as Record<PropertyKey, unknown> | null,
        sql: null as Record<PropertyKey, unknown> | null,
    },
}));

function forward(key: "db" | "sql") {
    return new Proxy(
        {},
        {
            get: (_target, property: string | symbol) => {
                const current = refs[key];
                if (!current) throw new Error("test database missing");
                const value = current[property];
                return typeof value === "function"
                    ? value.bind(current)
                    : value;
            },
        },
    );
}

vi.mock("@/db", () => ({ db: forward("db"), sqlClient: forward("sql") }));

vi.mock("@/lib/events/build-fingerprint", () => ({
    buildFingerprint: () => null,
}));
vi.mock("@/lib/events/visibility", () => ({
    mayReceiveOrganizationEvent: async () => true,
    mayReceivePersonalEvent: async () => true,
}));
vi.mock("@/lib/auth-server", () => ({
    requireApiSession: async (request: Request) => ({
        user: { id: request.headers.get("test-user") },
    }),
}));
vi.mock("@/lib/org/config", () => ({
    getOrgUserId: async () => "org",
    isOrgScopeVisible: () => true,
}));
vi.mock("@/lib/mail/config", () => ({ isMailEnabled: () => false }));
vi.mock("@/lib/posthog-server", () => ({ captureServerException: vi.fn() }));

import { GET } from "@/app/api/events/route";
import {
    notifyOrgChange,
    type OrgEvent,
    subscribeOrgEvents,
} from "@/lib/org/events";

const testDatabaseUrl = getTestDatabaseUrl();
const describeWithDatabase = testDatabaseUrl ? describe : describe.skip;

function nextEvent(): Promise<OrgEvent> {
    return new Promise((resolve, reject) => {
        const timer = setTimeout(
            () => reject(new Error("no event within 5s")),
            5_000,
        );
        const unsubscribe = subscribeOrgEvents((event) => {
            clearTimeout(timer);
            unsubscribe();
            resolve(event);
        });
    });
}

describeWithDatabase("Organization events (PostgreSQL)", () => {
    let database: TestPostgresDatabase | null = null;

    beforeAll(async () => {
        database = await createMigratedTestDatabase(
            testDatabaseUrl ?? "",
            "org_events",
        );
        refs.db = database.db as unknown as Record<PropertyKey, unknown>;
        refs.sql = database.sql as unknown as Record<PropertyKey, unknown>;
    }, 120_000);

    afterAll(async () => {
        refs.db = null;
        refs.sql = null;
        await database?.dispose();
    }, 30_000);

    it("delivers a notification to every subscriber in the process", async () => {
        const first = nextEvent();
        const second = nextEvent();
        // LISTEN is established on first subscribe; give it a moment.
        await new Promise((resolve) => setTimeout(resolve, 300));
        await notifyOrgChange({ type: "recording", recordingId: "rec-1" });
        await expect(first).resolves.toEqual({
            type: "recording",
            recordingId: "rec-1",
        });
        await expect(second).resolves.toEqual({
            type: "recording",
            recordingId: "rec-1",
        });
    });

    it("delivers Organization changes to both viewers through /api/events while mail is off", async () => {
        const aborts = [new AbortController(), new AbortController()];
        try {
            const responses = await Promise.all(
                aborts.map((abort, index) =>
                    GET(
                        new Request("http://app/api/events", {
                            signal: abort.signal,
                            headers: { "test-user": `user-${index}` },
                        }),
                    ),
                ),
            );
            const readers = responses.map((response) => {
                const reader = response.body?.getReader();
                if (!reader) throw new Error("missing stream");
                return reader;
            });
            for (const reader of readers) {
                expect(
                    new TextDecoder().decode((await reader.read()).value),
                ).toBe(": connected\n\n");
                expect(
                    new TextDecoder().decode((await reader.read()).value),
                ).toBe('data: {"type":"hello"}\n\n');
            }
            await notifyOrgChange({
                type: "tree",
                folderId: "restricted",
                structural: true,
            });
            for (const reader of readers) {
                expect(
                    new TextDecoder().decode((await reader.read()).value),
                ).toBe('data: {"type":"tree"}\n\n');
            }
        } finally {
            for (const abort of aborts) abort.abort();
        }
    });

    it("tells open streams that events were lost after the listening connection broke", async () => {
        const abort = new AbortController();
        try {
            const response = await GET(
                new Request("http://app/api/events", {
                    signal: abort.signal,
                    headers: { "test-user": "user-0" },
                }),
            );
            const reader = response.body?.getReader();
            if (!reader || !database) throw new Error("missing stream");
            const frame = async () =>
                new TextDecoder().decode((await reader.read()).value);
            expect(await frame()).toBe(": connected\n\n");
            expect(await frame()).toBe('data: {"type":"hello"}\n\n');
            const broken = await database.sql`
                select pg_terminate_backend(pid) from pg_stat_activity
                where datname = current_database() and query ilike 'listen %'`;
            expect(broken.length).toBeGreaterThan(0);
            // One per channel, the browser merges them.
            expect(await frame()).toBe('data: {"type":"resync"}\n\n');
            expect(await frame()).toBe('data: {"type":"resync"}\n\n');
            await notifyOrgChange({ type: "tree" });
            expect(await frame()).toBe('data: {"type":"tree"}\n\n');
        } finally {
            abort.abort();
        }
    }, 30_000);

    it.each([
        false,
        true,
    ])("carries tree changes (structural=%s)", async (structural) => {
        const event = nextEvent();
        await new Promise((resolve) => setTimeout(resolve, 100));
        const payload: OrgEvent = {
            type: "tree",
            folderId: "restricted",
            ...(structural ? { structural: true } : {}),
        };
        await notifyOrgChange(payload);
        await expect(event).resolves.toEqual(payload);
    });
    it("preserves a tab origin through PostgreSQL and both SSE streams", async () => {
        const aborts = [new AbortController(), new AbortController()];
        try {
            const responses = await Promise.all(
                aborts.map((abort) =>
                    GET(
                        new Request("http://app/api/events", {
                            signal: abort.signal,
                        }),
                    ),
                ),
            );
            const readers = responses.map((response) => {
                const reader = response.body?.getReader();
                if (!reader) throw new Error("missing stream");
                return reader;
            });
            for (const reader of readers) {
                await reader.read();
                await reader.read();
            }
            const event: OrgEvent = {
                type: "recording",
                recordingId: "rec-origin",
                origin: "tab-a",
            };
            await notifyOrgChange(event);
            for (const reader of readers) {
                expect(
                    new TextDecoder().decode((await reader.read()).value),
                ).toBe(`data: ${JSON.stringify(event)}\n\n`);
            }
        } finally {
            for (const abort of aborts) abort.abort();
        }
    });
});
