import { and, eq } from "drizzle-orm";
import {
    afterAll,
    beforeAll,
    beforeEach,
    describe,
    expect,
    it,
    vi,
} from "vitest";
import { POST as rebind } from "@/app/api/settings/recorder/rebind/route";
import { GET as getStatus } from "@/app/api/settings/recorder/status/route";
import { GET as getConfig } from "@/app/api/v1/recorder/config/route";
import { POST as confirmPairing } from "@/app/api/v1/recorder/confirm-pairing/route";
import { replaceInstallationKeys } from "@/db/queries/recorder-credentials";
import {
    apiKeys,
    recorderOfflineKeys,
    recordingCaptureKeys,
    recordingSessions,
    users,
} from "@/db/schema";
import { encrypt } from "@/lib/encryption";
import type { SealedCapture } from "@/lib/recording-sessions/offline-key";
import {
    createRecordingSession,
    createSealedRecordingSession,
    listRecordingSessionsForUser,
    markRecordingSessionAborted,
    replaceRecordingSession,
} from "@/lib/recording-sessions/store";
import vector from "@/tests/fixtures/recorder-sealed-vectors.json";
import {
    createMigratedTestDatabase,
    getTestDatabaseUrl,
    type TestDatabase,
    type TestPostgresDatabase,
} from "@/tests/integration/postgres";

const state = vi.hoisted(() => ({
    db: null as TestDatabase | null,
    apiKeyId: "",
}));
vi.mock("@/db", () => ({
    sqlClient: null,
    db: new Proxy(
        {},
        {
            get(_, property: keyof TestDatabase) {
                if (!state.db) throw new Error("Test database not initialized");
                const value = state.db[property];
                return typeof value === "function"
                    ? value.bind(state.db)
                    : value;
            },
        },
    ),
}));
vi.mock("@/lib/env", () => ({
    env: {
        ENCRYPTION_KEY: "01".repeat(32),
        BETTER_AUTH_SECRET: "integration-recorder-pairing-secret",
    },
}));
vi.mock("@/lib/recorder/config", async (original) => ({
    ...(await original<typeof import("@/lib/recorder/config")>()),
    getRecorderServerConfig: () => ({}),
    serializeRecorderServerConfig: () => ({}),
}));
vi.mock("@/lib/auth-server", () => ({
    requireApiSession: async () => ({ user: { id: "owner" } }),
}));
vi.mock("@/lib/recording-sessions/route-gate", () => ({
    gateRecordingSessionRequest: async () => ({
        authn: { user: { id: "owner" }, apiKeyId: state.apiKeyId },
    }),
}));

const url = getTestDatabaseUrl();
const INSTALLATION = "0b6f1f0a-0000-4000-8000-00000000000a";
const OTHER_INSTALLATION = "0b6f1f0a-0000-4000-8000-00000000000b";
const descriptor: SealedCapture = {
    protocol: 2,
    kid: vector.kid,
    ephemeralPublicKey: vector.ephemeral.publicKey,
    salt: vector.salt,
};

describe.skipIf(!url)("a recorder extension paired again", () => {
    let database: TestPostgresDatabase;

    beforeAll(async () => {
        database = await createMigratedTestDatabase(url ?? "", "re_pairing");
        state.db = database.db;
    }, 120_000);

    afterAll(async () => {
        state.db = null;
        await database?.dispose();
    }, 30_000);

    beforeEach(async () => {
        await database.db.delete(users);
        await database.db.insert(users).values(
            ["owner", "colleague"].map((id) => ({
                id,
                name: id,
                email: `${id}@example.test`,
            })),
        );
        const key = (
            id: string,
            age: number,
            values: Partial<typeof apiKeys.$inferInsert> = {},
        ) => ({
            id,
            userId: "owner",
            name: id,
            keyHash: `hash-${id}`,
            keyPrefix: "test",
            source: "recorder" as const,
            installationId: INSTALLATION,
            scopes: ["recordings:write"],
            createdAt: new Date(Date.now() - age),
            ...values,
        });
        await database.db.insert(apiKeys).values([
            key("oldest", 4_000),
            key("old", 3_000),
            key("new", 2_000),
            key("newer", 1_000),
            key("other-browser", 3_000, {
                installationId: OTHER_INSTALLATION,
            }),
            key("pasted", 3_000, { installationId: null }),
            key("foreign", 3_000, { userId: "colleague" }),
        ]);
        await database.db.insert(recorderOfflineKeys).values({
            id: descriptor.kid,
            userId: "owner",
            publicKey: vector.recipient.publicKey,
            privateKey: encrypt(vector.recipient.privateKey),
        });
        state.apiKeyId = "new";
    });

    const input = (apiKeyId: string, userId = "owner") => ({
        userId,
        apiKeyId,
        clientRecordingId: crypto.randomUUID(),
        mimeType: "audio/webm",
        metadata: { channelLayout: ["mic"] },
        startedAt: new Date("2026-11-28T01:02:03Z"),
        noticeAcknowledgedAt: new Date("2026-11-28T01:02:02Z"),
        folderId: null,
    });
    const open = async (apiKeyId: string, userId?: string) =>
        (await createRecordingSession(input(apiKeyId, userId))).session;
    /** A recording left at a key which was revoked before. */
    const openUnderRevokedKey = async () => {
        const session = await open("oldest");
        await database.db
            .update(apiKeys)
            .set({ revokedAt: new Date() })
            .where(eq(apiKeys.id, "oldest"));
        return session;
    };
    const post = (route: typeof rebind, body: unknown) =>
        route(
            new Request("https://example.test/", {
                method: "POST",
                body: JSON.stringify(body),
            }),
        );
    const confirm = (installationId = INSTALLATION) =>
        post(confirmPairing, { installationId });
    const keysOf = async (sessionId: string) => {
        const [row] = await database.db
            .select({
                session: recordingSessions.apiKeyId,
                capture: recordingCaptureKeys.apiKeyId,
            })
            .from(recordingSessions)
            .innerJoin(
                recordingCaptureKeys,
                eq(recordingCaptureKeys.id, recordingSessions.captureKeyId),
            )
            .where(eq(recordingSessions.id, sessionId));
        return row;
    };
    const both = (key: string) => ({ session: key, capture: key });
    const expire = (captureKeyId: string) =>
        database.db
            .update(recordingCaptureKeys)
            .set({
                status: "expired",
                encryptedKey: null,
                expiresAt: new Date(0),
            })
            .where(
                and(
                    eq(recordingCaptureKeys.userId, "owner"),
                    eq(recordingCaptureKeys.id, captureKeyId),
                ),
            );

    it.each([
        "open",
        "completing",
        "completed",
        "failed",
        "aborted",
    ] as const)("hands a recording that is %s to the new key", async (status) => {
        const sessions = [await open("old"), await openUnderRevokedKey()];
        await database.db.update(recordingSessions).set({ status });

        const response = await confirm();
        expect(await response.json()).toEqual({ success: true });
        for (const session of sessions)
            expect(await keysOf(session.id)).toEqual(both("new"));
        const listed = await listRecordingSessionsForUser("owner", "new", {
            limit: 10,
        });
        expect(listed.map(({ id }) => id).sort()).toEqual(
            sessions.map(({ id }) => id).sort(),
        );
    });

    it("leaves the recordings of other browsers, users and newer keys alone", async () => {
        const kept = [
            await open("newer"),
            await open("other-browser"),
            await open("pasted"),
            await open("foreign", "colleague"),
        ];
        expect((await confirm()).status).toBe(200);
        for (const session of kept)
            expect(await keysOf(session.id)).toEqual(both(session.apiKeyId));
        const active = await database.db
            .select({ id: apiKeys.id, revokedAt: apiKeys.revokedAt })
            .from(apiKeys);
        expect(
            active
                .filter(({ revokedAt }) => revokedAt)
                .map(({ id }) => id)
                .sort(),
        ).toEqual(["old", "oldest"]);
    });

    it("moves nothing for a key of another installation", async () => {
        const session = await open("old");
        expect((await confirm(OTHER_INSTALLATION)).status).toBe(403);
        expect(await keysOf(session.id)).toEqual(both("old"));
    });

    it("hands recordings over when the new key first asks for its settings", async () => {
        const session = await open("old");
        const late = await openUnderRevokedKey();
        const config = () => getConfig(new Request("https://example.test/"));
        expect((await config()).status).toBe(200);
        expect(await keysOf(session.id)).toEqual(both("new"));
        expect(await keysOf(late.id)).toEqual(both("new"));

        const transaction = vi.spyOn(database.db, "transaction");
        expect((await config()).status).toBe(200);
        expect(transaction).not.toHaveBeenCalled();
        transaction.mockRestore();
    });

    it("leaves an older key alone, which may be used in another browser than the one it names", async () => {
        await database.db
            .update(apiKeys)
            .set({ createdAt: new Date(Date.now() - 2 * 3600_000) })
            .where(eq(apiKeys.id, "old"));
        await database.db
            .update(apiKeys)
            .set({ createdAt: new Date(Date.now() - 3600_000 - 1) })
            .where(eq(apiKeys.id, "new"));
        const session = await open("old");
        await getConfig(new Request("https://example.test/"));
        expect(await keysOf(session.id)).toEqual(both("old"));
    });

    it("binds a key generated by hand to the browser that confirms it", async () => {
        await database.db
            .update(apiKeys)
            .set({ installationId: null })
            .where(eq(apiKeys.id, "newer"));
        state.apiKeyId = "newer";
        const here = await open("old");
        const elsewhere = await open("other-browser");
        await getConfig(new Request("https://example.test/"));
        expect(await keysOf(here.id)).toEqual(both("old"));

        expect((await confirm("")).status).toBe(400);
        expect((await confirm()).status).toBe(200);
        expect(await keysOf(here.id)).toEqual(both("newer"));
        expect(await keysOf(elsewhere.id)).toEqual(both("other-browser"));
        expect((await confirm(OTHER_INSTALLATION)).status).toBe(403);
    });

    it("refuses to open a recording under a key replaced meanwhile", async () => {
        await confirm();
        await expect(open("old")).rejects.toMatchObject({ statusCode: 401 });
        await expect(
            createSealedRecordingSession(input("old"), descriptor),
        ).rejects.toMatchObject({ statusCode: 401 });
        expect(
            await database.db.select().from(recordingCaptureKeys),
        ).toHaveLength(0);
    });

    it("survives pairings and uploads at the same time", async () => {
        const sessions = [];
        for (let index = 0; index < 5; index++)
            sessions.push(await open("old"));
        const replace = (apiKeyId: string) =>
            replaceInstallationKeys(
                database.db,
                { userId: "owner", apiKeyId },
                INSTALLATION,
            );
        const results = await Promise.allSettled([
            replace("new"),
            replace("newer"),
            ...sessions.map(({ id }) =>
                markRecordingSessionAborted(id, "owner", "stale_open", null),
            ),
            replace("newer"),
            replace("new"),
        ]);
        expect(results.filter(({ status }) => status === "rejected")).toEqual(
            [],
        );
        for (const session of sessions)
            expect(await keysOf(session.id)).toEqual(both("newer"));
    });

    it("moves every session of a recording recovered by hand", async () => {
        const { session: first } = await createSealedRecordingSession(
            input("pasted"),
            descriptor,
        );
        await markRecordingSessionAborted(
            first.id,
            "owner",
            "stale_open",
            null,
        );
        const scope = {
            userId: "owner",
            apiKeyId: "pasted",
            sessionId: first.id,
        };
        const { session: second } = await replaceRecordingSession(scope);
        const [response] = await Promise.all([
            post(rebind, {
                clientRecordingId: first.clientRecordingId,
                apiKeyId: "new",
            }),
            replaceRecordingSession(scope).catch(() => null),
        ]);
        expect(response.status).toBe(200);
        expect(await keysOf(first.id)).toEqual(both("new"));
        expect(await keysOf(second.id)).toEqual(both("new"));
    });

    it("lets the new key resume a recording replaced once before", async () => {
        const { session: first } = await createSealedRecordingSession(
            input("old"),
            descriptor,
        );
        await markRecordingSessionAborted(
            first.id,
            "owner",
            "stale_open",
            null,
        );
        const { session: second } = await replaceRecordingSession({
            userId: "owner",
            apiKeyId: "old",
            sessionId: first.id,
        });
        await markRecordingSessionAborted(
            second.id,
            "owner",
            "stale_open",
            null,
        );
        await confirm();
        expect(await keysOf(first.id)).toEqual(both("new"));
        const { session } = await replaceRecordingSession({
            userId: "owner",
            apiKeyId: "new",
            sessionId: second.id,
        });
        expect(session).toMatchObject({ status: "open", apiKeyId: "new" });
    });

    it("offers a sealed recording for recovery by hand after 30 days, not one whose key expired", async () => {
        const { session: sealed } = await createSealedRecordingSession(
            input("pasted"),
            descriptor,
        );
        await markRecordingSessionAborted(
            sealed.id,
            "owner",
            "stale_open",
            null,
        );
        const older = await open("pasted");
        await expire(sealed.captureKeyId);
        await expire(older.captureKeyId);

        const status = await (
            await getStatus(new Request("https://example.test/"))
        ).json();
        expect(status.pending_captures).toEqual([
            expect.objectContaining({
                client_recording_id: sealed.clientRecordingId,
                started_at: "2026-11-28T01:02:03.000Z",
            }),
        ]);

        const move = (clientRecordingId: string) =>
            post(rebind, { clientRecordingId, apiKeyId: "new" });
        expect((await move(older.clientRecordingId)).status).toBe(404);
        expect((await move(sealed.clientRecordingId)).status).toBe(200);
        expect(await keysOf(sealed.id)).toEqual(both("new"));
        const { session } = await replaceRecordingSession({
            userId: "owner",
            apiKeyId: "new",
            sessionId: sealed.id,
        });
        expect(session.status).toBe("open");

        await database.db
            .update(recordingCaptureKeys)
            .set({ createdAt: new Date(Date.now() - 200 * 24 * 3600_000) });
        const later = await getStatus(new Request("https://example.test/"));
        expect((await later.json()).pending_captures).toEqual([]);
    });
});
