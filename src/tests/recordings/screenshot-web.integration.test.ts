import { eq } from "drizzle-orm";
import postgres from "postgres";
import {
    afterAll,
    beforeAll,
    beforeEach,
    describe,
    expect,
    it,
    vi,
} from "vitest";
import { GET as events } from "@/app/api/events/route";
import { GET as readMarkdown } from "@/app/api/recordings/[id]/markdown/[kind]/route";
import { GET as getRecording } from "@/app/api/recordings/[id]/route";
import {
    DELETE,
    GET,
} from "@/app/api/recordings/[id]/screenshots/[screenshotId]/route";
import { queueAccountScreenshotDeletionsInTx } from "@/db/queries/storage-deletions";
import {
    aiEnhancements,
    apiKeys,
    chatterItems,
    folderShares,
    itemShares,
    recordingCaptureKeys,
    recordingFolderAssignments,
    recordingFolders,
    recordingScreenshots,
    recordingSessions,
    recordings,
    restrictedFolderMembers,
    storageDeletions,
    users,
} from "@/db/schema";
import { encryptJsonField, encryptText } from "@/lib/encryption/fields";
import { AppError, ErrorCode } from "@/lib/errors";
import { RECORDING_SCREENSHOTS_ENABLED } from "@/lib/recording-sessions/screenshot-config";
import { loadRecordingContent } from "@/lib/recordings/content";
import { StorageObjectMissingError } from "@/lib/storage/errors";
import { insertAttachedScreenshot } from "@/tests/helpers/attached-screenshots";
import {
    createMigratedTestDatabase,
    getTestDatabaseUrl,
    type TestPostgresDatabase,
} from "@/tests/integration/postgres";
import { insertRecording } from "@/tests/mcp/fixtures";

const mocks = vi.hoisted(() => ({
    database: null as TestPostgresDatabase | null,
    organization: true,
    openRead: vi.fn(),
}));
vi.mock("@/db", () => ({
    get db() {
        return mocks.database?.db;
    },
    get sqlClient() {
        return mocks.database?.sql;
    },
}));
vi.mock("@/lib/org/config", () => ({
    getOrgUserId: async () => (mocks.organization ? "org" : null),
    isOrgScopeVisible: () => mocks.organization,
}));
vi.mock("@/lib/env", () => ({
    env: {
        AUTHZ_MODE: "local",
        APP_URL: "https://app.example.test",
        ENCRYPTION_KEY:
            "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
    },
}));
vi.mock("@/lib/authz/curator", () => ({
    userCuratesOrganizationNow: async (id: string) => id === "curator",
}));
vi.mock("@/lib/mail/config", () => ({ isMailEnabled: () => false }));
vi.mock("@/lib/auth-server", () => ({
    requireApiSession: async (request: Request) => {
        const id = request.headers.get("test-viewer");
        if (!id)
            throw new AppError(ErrorCode.UNAUTHORIZED, "Unauthorized", 401);
        return { user: { id } };
    },
}));
vi.mock("@/lib/storage/factory", () => {
    const make = () => ({ openRead: mocks.openRead });
    return {
        createMediaStorage: make,
        createPlainStorage: make,
    };
});

const testUrl = getTestDatabaseUrl();
const owner = "owner";
const recipient = "recipient";

function request(
    handler: typeof GET,
    id: string,
    screenshotId: string,
    viewer: string,
    search = "",
) {
    return handler(
        new Request(
            `http://app/api/recordings/${id}/screenshots/${screenshotId}${search}`,
            {
                headers: viewer ? { "test-viewer": viewer } : undefined,
            },
        ),
        { params: Promise.resolve({ id, screenshotId }) },
    );
}

function original(ciphertext: Buffer) {
    return {
        totalSize: ciphertext.length,
        body: new ReadableStream<Uint8Array>({
            start(controller) {
                controller.enqueue(new Uint8Array(ciphertext));
                controller.close();
            },
        }),
    };
}

function getContent(id: string, viewer: string, view: string) {
    return getRecording(
        new Request(`http://app/api/recordings/${id}?content=1&view=${view}`, {
            headers: { "test-viewer": viewer },
        }),
        { params: Promise.resolve({ id }) },
    );
}

describe.skipIf(!testUrl)("recording screenshots over the web", () => {
    let database: TestPostgresDatabase;
    beforeAll(async () => {
        database = await createMigratedTestDatabase(
            testUrl ?? "",
            "screenshot_web",
        );
        mocks.database = database;
        await database.db.insert(users).values(
            [owner, recipient, "member", "curator", "org"].map<
                typeof users.$inferInsert
            >((id) => ({
                id,
                name: id,
                email: `${id}@example.test`,
                role: id === "org" ? "org" : "user",
            })),
        );
        await database.db.insert(recordingFolders).values([
            {
                id: "org-open",
                userId: "org",
                name: "Open",
                nameHash: "a".repeat(64),
                kind: "custom",
            },
            {
                id: "org-restricted",
                userId: "org",
                name: "Restricted",
                nameHash: "b".repeat(64),
                kind: "custom",
                restrictedAt: new Date(),
            },
            {
                id: "owner-folder",
                userId: owner,
                name: "Owner folder",
                nameHash: "c".repeat(64),
                kind: "custom",
            },
        ]);
        await database.db
            .insert(restrictedFolderMembers)
            .values({ folderId: "org-restricted", userId: recipient });
        await database.db.insert(folderShares).values({
            folderId: "owner-folder",
            userId: owner,
            receiverUserId: recipient,
            state: "accepted",
        });
    }, 120_000);
    afterAll(async () => {
        await database?.dispose();
    }, 30_000);
    beforeEach(() => {
        mocks.organization = true;
        mocks.openRead.mockReset();
    });

    async function setup(id: string) {
        await insertRecording(database.db, { id, userId: owner });
        const shot = await insertAttachedScreenshot(database.db, id, owner);
        mocks.openRead.mockImplementation(async () =>
            original(shot.ciphertext),
        );
        return shot;
    }

    it("projects only canonical attached summary images to localized, byte-free Markdown", async () => {
        const id = "summary-markdown";
        const screenshot = await setup(id);
        await database.db.insert(aiEnhancements).values({
            itemId: id,
            userId: owner,
            provider: "test",
            model: "test",
            outputLanguage: "cs",
            summary: encryptText(
                [
                    "![Přehled](#screenshot-3)",
                    "![Chybí](#screenshot-6)",
                    "[![Mluvčí](#screenshot-3)](#speaker-1)",
                    "[^unused]: ![Poznámka](#screenshot-3)",
                ].join("\n\n"),
            ),
            keyPoints: encryptJsonField([
                "![Bod](#screenshot-3)",
                "`![Kód](#screenshot-3)`",
            ]),
            actionItems: encryptJsonField(["![Úkol](#screenshot-3)"]),
        });
        await database.db.insert(itemShares).values({
            itemId: id,
            userId: owner,
            receiverUserId: recipient,
            state: "accepted",
        });
        const download = (viewer: string, view: string) =>
            readMarkdown(
                new Request(
                    `http://app/api/recordings/${id}/markdown/summary?view=${view}`,
                    {
                        headers: { "test-viewer": viewer },
                    },
                ),
                { params: Promise.resolve({ id, kind: "summary" }) },
            );
        const response = await download(recipient, "received");
        expect(response.status).toBe(200);
        const czech = await response.text();
        const link = (label: string, view: string) =>
            `![${label}](https://app.example.test/api/recordings/${id}/screenshots/${screenshot.id}?view=${view})`;
        expect(czech.split(link("(snímek 3, 00:04)", "received"))).toHaveLength(
            3,
        );
        expect(czech).toContain("Chybí");
        expect(czech).toContain("[Mluvčí](#speaker-1)");
        expect(czech).toContain("[^unused]: Poznámka");
        expect(czech).not.toContain("#screenshot-6");
        expect(czech).toContain("`![Kód](#screenshot-3)`");
        expect(czech).toContain("![Úkol](#screenshot-3)");
        expect(mocks.openRead).not.toHaveBeenCalled();
        await database.db
            .update(aiEnhancements)
            .set({ outputLanguage: "en" })
            .where(eq(aiEnhancements.itemId, id));
        expect(await (await download(owner, "private")).text()).toContain(
            link("(screenshot 3, 00:04)", "private"),
        );
        expect((await request(DELETE, id, screenshot.id, owner)).status).toBe(
            204,
        );
        const removed = await (await download(owner, "private")).text();
        expect(removed).toContain("Přehled");
        expect(removed).not.toContain("(screenshot 3, 00:04)");
        expect(removed).not.toContain(screenshot.id);
        await database.db.delete(itemShares).where(eq(itemShares.itemId, id));
        expect((await download(recipient, "received")).status).toBe(404);
    });

    it("serves and deletes originals with the gate closed, retaining gaps and a private no-store response", async () => {
        expect(RECORDING_SCREENSHOTS_ENABLED).toBe(false);
        const id = "closed-gate";
        const shot = await setup(id);
        await insertAttachedScreenshot(database.db, id, owner, 6, 200);
        const projection = await getContent(id, owner, "private");
        expect(projection.headers.get("Cache-Control")).toBe(
            "private, no-store",
        );
        const before = await projection.json();
        expect(before.canDeleteScreenshots).toBe(true);
        expect(before.screenshots).toEqual([
            {
                id: `${id}-image-6`,
                ordinal: 6,
                offsetMs: 200,
                width: 128,
                height: 72,
            },
            { id: shot.id, ordinal: 3, offsetMs: 4100, width: 128, height: 72 },
        ]);
        const response = await request(
            GET,
            id,
            shot.id,
            owner,
            "?view=private&download=1",
        );
        expect(response.status).toBe(200);
        expect(response.headers.get("Content-Type")).toBe("image/jpeg");
        expect(response.headers.get("Content-Disposition")).toBe("attachment");
        expect(response.headers.get("Content-Security-Policy")).toBe(
            "default-src 'none'",
        );
        expect(response.headers.get("X-Content-Type-Options")).toBe("nosniff");
        expect(response.headers.get("Cache-Control")).toBe("private, no-store");
        expect(Buffer.from(await response.arrayBuffer())).toEqual(shot.image);
        for (const _ of [1, 2]) {
            const removed = await request(DELETE, id, shot.id, owner);
            expect(removed.status).toBe(204);
            expect(removed.headers.get("Cache-Control")).toBe(
                "private, no-store",
            );
        }
        const after = await loadRecordingContent(owner, id, "private");
        expect(after.screenshotsVersion).not.toBe(before.screenshotsVersion);
        expect(after.screenshots.map(({ ordinal }) => ordinal)).toEqual([6]);
        const ledger = await database.db
            .select()
            .from(storageDeletions)
            .where(eq(storageDeletions.storageKey, shot.storageKey));
        expect(ledger).toMatchObject([
            { ownerId: owner, reason: "screenshot-deleted", state: "delete" },
        ]);
        expect((await request(GET, id, shot.id, owner)).status).toBe(404);
    });

    it.each([
        ["open", "org-open", "member", "org"],
        ["folder", "owner-folder", recipient, "received"],
        ["restricted", "org-restricted", recipient, "received"],
        ["curator", "org-restricted", "curator", "received"],
    ] as const)("gives a %s reader metadata and bytes without DELETE permission", async (id, folderId, viewer, view) => {
        const shot = await setup(id);
        await database.db.insert(recordingFolderAssignments).values({
            itemId: id,
            userId: owner,
            folderId,
            withheld: folderId === "org-restricted",
        });
        const content = await loadRecordingContent(viewer, id, view);
        expect(content.canDeleteScreenshots).toBe(false);
        expect(content.screenshots[0]?.id).toBe(shot.id);
        expect(
            (await request(GET, id, shot.id, viewer, `?view=${view}`)).status,
        ).toBe(200);
        expect(
            (await request(GET, id, shot.id, viewer, "?view=private")).status,
        ).toBe(404);
        expect((await request(DELETE, id, shot.id, viewer)).status).toBe(404);
        expect(
            await database.db
                .select()
                .from(storageDeletions)
                .where(eq(storageDeletions.storageKey, shot.storageKey)),
        ).toEqual([]);
    });

    it("gives a direct receiver metadata, bytes and the download without DELETE permission, until the share ends", async () => {
        const id = "direct-share";
        const shot = await setup(id);
        await database.db.insert(itemShares).values({
            itemId: id,
            userId: owner,
            receiverUserId: recipient,
            state: "accepted",
        });
        const content = await (
            await getContent(id, recipient, "received")
        ).json();
        expect(content.canDeleteScreenshots).toBe(false);
        expect(
            content.screenshots.map((each: { id: string }) => each.id),
        ).toEqual([shot.id]);
        for (const [search, disposition] of [
            ["?view=received", null],
            ["?view=received&download=1", "attachment"],
        ] as const) {
            const response = await request(GET, id, shot.id, recipient, search);
            expect(response.status).toBe(200);
            expect(response.headers.get("Content-Disposition")).toBe(
                disposition,
            );
            expect(Buffer.from(await response.arrayBuffer())).toEqual(
                shot.image,
            );
        }
        expect((await request(DELETE, id, shot.id, recipient)).status).toBe(
            404,
        );
        expect(
            (await loadRecordingContent(owner, id, "private")).screenshots,
        ).toHaveLength(1);
        for (const state of ["declined", "pending"] as const) {
            await database.db
                .update(itemShares)
                .set({ state })
                .where(eq(itemShares.itemId, id));
            expect(
                (await request(GET, id, shot.id, recipient, "?view=received"))
                    .status,
            ).toBe(404);
            expect((await getContent(id, recipient, "received")).status).toBe(
                404,
            );
        }
    });

    it("rechecks the selected view after reading even when another grant still allows the recording", async () => {
        const id = "two-grants";
        const shot = await setup(id);
        await database.db.insert(itemShares).values({
            itemId: id,
            userId: owner,
            receiverUserId: recipient,
            state: "accepted",
        });
        await database.db
            .insert(recordingFolderAssignments)
            .values({ itemId: id, userId: owner, folderId: "org-open" });
        mocks.openRead.mockImplementationOnce(async () => {
            await database.db
                .delete(itemShares)
                .where(eq(itemShares.itemId, id));
            return original(shot.ciphertext);
        });
        const response = await request(
            GET,
            id,
            shot.id,
            recipient,
            "?view=received",
        );
        expect(response.status).toBe(404);
        expect(response.headers.get("Cache-Control")).toBe("private, no-store");
        await expect(
            loadRecordingContent(recipient, id, "received"),
        ).rejects.toMatchObject({ statusCode: 404 });
        expect(
            (await request(GET, id, shot.id, recipient, "?view=org")).status,
        ).toBe(200);
    });

    it("keeps denied, tombstoned, cross-recording and failed storage reads out of the cache", async () => {
        const id = "denials";
        const shot = await setup(id);
        await insertRecording(database.db, {
            id: "another-recording",
            userId: owner,
        });
        for (const [response, expectedStatus] of [
            [await request(GET, id, shot.id, "member"), 404],
            [await request(GET, "another-recording", shot.id, owner), 404],
            [await request(DELETE, id, shot.id, ""), 401],
        ] as const) {
            expect(response.status).toBe(expectedStatus);
            expect(response.headers.get("Cache-Control")).toBe(
                "private, no-store",
            );
        }
        expect(mocks.openRead).not.toHaveBeenCalled();
        mocks.openRead
            .mockRejectedValueOnce(new StorageObjectMissingError())
            .mockRejectedValueOnce(new Error("storage failed"));
        for (const status of [404, 500]) {
            const response = await request(GET, id, shot.id, owner);
            expect(response.status).toBe(status);
            expect(response.headers.get("Cache-Control")).toBe(
                "private, no-store",
            );
        }
        await database.db
            .update(chatterItems)
            .set({ deletedAt: new Date() })
            .where(eq(chatterItems.id, id));
        expect((await request(GET, id, shot.id, owner)).status).toBe(404);
        expect((await request(DELETE, id, shot.id, owner)).status).toBe(404);
    });

    it("keeps listing a screenshot whose original is missing until its owner deletes it", async () => {
        const id = "missing-original";
        const shot = await setup(id);
        mocks.openRead.mockRejectedValue(new StorageObjectMissingError());
        expect((await request(GET, id, shot.id, owner)).status).toBe(404);
        const listed = await loadRecordingContent(owner, id, "private");
        expect(listed.canDeleteScreenshots).toBe(true);
        expect(listed.screenshots.map((each) => each.id)).toEqual([shot.id]);
        expect((await request(DELETE, id, shot.id, "member")).status).toBe(404);
        expect((await request(DELETE, id, shot.id, owner)).status).toBe(204);
        const left = await loadRecordingContent(owner, id, "private");
        expect(left.screenshots).toEqual([]);
        expect(
            await database.db
                .select()
                .from(storageDeletions)
                .where(eq(storageDeletions.storageKey, shot.storageKey)),
        ).toMatchObject([{ reason: "screenshot-deleted", state: "delete" }]);
    });

    it("rolls back a failed ledger transfer and serves a cut that committed before the read", async () => {
        const id = "rollback";
        const shot = await setup(id);
        const cutAt = new Date();
        await database.db
            .update(recordings)
            .set({ cutAt })
            .where(eq(recordings.id, id));
        expect((await request(GET, id, shot.id, owner)).status).toBe(200);
        await database.db.insert(storageDeletions).values({
            ownerId: recipient,
            storageKey: shot.storageKey,
            reason: "fixture",
            state: "delete",
        });
        expect((await request(DELETE, id, shot.id, owner)).status).toBe(500);
        expect(
            await database.db
                .select()
                .from(recordingScreenshots)
                .where(eq(recordingScreenshots.id, shot.id)),
        ).toHaveLength(1);
        mocks.openRead.mockImplementationOnce(async () => {
            await database.db
                .update(recordingScreenshots)
                .set({ offsetMs: 100 })
                .where(eq(recordingScreenshots.id, shot.id));
            return original(shot.ciphertext);
        });
        expect((await request(GET, id, shot.id, owner)).status).toBe(404);
    });

    it("does not list, serve or delete a screenshot that is still staged", async () => {
        const id = "still-staged";
        const shot = await setup(id);
        const key = "test-staging-key";
        await database.db.insert(apiKeys).values({
            id: key,
            userId: owner,
            name: "Test key",
            keyHash: "fixture",
            keyPrefix: "test",
        });
        await database.db.insert(recordingCaptureKeys).values({
            id,
            userId: owner,
            apiKeyId: key,
            clientRecordingId: id,
            expiresAt: new Date("2027-01-01"),
        });
        await database.db.insert(recordingSessions).values({
            id,
            userId: owner,
            apiKeyId: key,
            captureKeyId: id,
            clientRecordingId: id,
            startedAt: new Date("2026-09-01"),
            mimeType: "audio/webm",
        });
        await database.db
            .update(recordingScreenshots)
            .set({
                recordingId: null,
                sessionId: id,
                ordinal: null,
                state: "staged",
            })
            .where(eq(recordingScreenshots.id, shot.id));
        expect(
            (await loadRecordingContent(owner, id, "private")).screenshots,
        ).toEqual([]);
        expect((await request(GET, id, shot.id, owner)).status).toBe(404);
        expect((await request(DELETE, id, shot.id, owner)).status).toBe(204);
        expect(mocks.openRead).not.toHaveBeenCalled();
        expect(
            await database.db
                .select()
                .from(recordingScreenshots)
                .where(eq(recordingScreenshots.id, shot.id)),
        ).toHaveLength(1);
    });

    it("delivers an owner-only committed invalidation through PostgreSQL while mail and Organization are off", async () => {
        mocks.organization = false;
        const id = "personal-frame";
        const shot = await setup(id);
        const listener = postgres(database.url);
        const ownerFrame = Promise.withResolvers<string>();
        await listener.listen("riffado_personal", ownerFrame.resolve);
        try {
            expect((await request(DELETE, id, shot.id, owner)).status).toBe(
                204,
            );
            await expect(ownerFrame.promise.then(JSON.parse)).resolves.toEqual({
                type: "screenshots",
                userId: owner,
                recordingId: id,
            });
        } finally {
            await listener.end();
        }
    });

    it("sends a current recipient an id-less share refresh through SSE", async () => {
        const id = "received-frame";
        const shot = await setup(id);
        await database.db.insert(itemShares).values({
            itemId: id,
            userId: owner,
            receiverUserId: recipient,
            state: "accepted",
        });
        const abort = new AbortController();
        const subscription = await database.sql.listen(
            "riffado_personal",
            () => {},
        );
        const orgSubscription = await database.sql.listen(
            "riffado_org",
            () => {},
        );
        try {
            const stream = await events(
                new Request("http://app/api/events", {
                    headers: { "test-viewer": recipient },
                    signal: abort.signal,
                }),
            );
            const reader = stream.body?.getReader();
            if (!reader) throw new Error("Missing stream");
            const read = async () =>
                new TextDecoder().decode((await reader.read()).value);
            expect(await read()).toBe(": connected\n\n");
            expect(await read()).toMatch(/^data: \{"type":"hello"/);
            expect((await request(DELETE, id, shot.id, owner)).status).toBe(
                204,
            );
            const frames = [await read(), await read()];
            expect(frames).toContain('data: {"type":"share"}\n\n');
            expect(frames).toContain(
                `data: {"type":"recording","recordingId":"${id}","screenshots":true}\n\n`,
            );
        } finally {
            abort.abort();
            await subscription.unlisten();
            await orgSubscription.unlisten();
        }
    });

    it("captures the recipient audience before a bulk account cascade and emits one id-less hint", async () => {
        const userId = "leaving-owner";
        await database.db.insert(users).values({
            id: userId,
            name: "Leaving owner",
            email: "leaving@example.test",
        });
        for (const id of ["cascade-first", "cascade-second"]) {
            await insertRecording(database.db, { id, userId });
            await insertAttachedScreenshot(database.db, id, userId);
            await database.db.insert(itemShares).values({
                itemId: id,
                userId,
                receiverUserId: recipient,
                state: "accepted",
            });
        }
        const listener = postgres(database.url);
        const complete = Promise.withResolvers<void>();
        const hints: unknown[] = [];
        await listener.listen("riffado_personal", (payload) => {
            hints.push(JSON.parse(payload));
        });
        await listener.listen("riffado_org", () => complete.resolve());
        try {
            await database.db.transaction(async (tx) => {
                await tx
                    .select({ id: users.id })
                    .from(users)
                    .where(eq(users.id, userId))
                    .for("update");
                await queueAccountScreenshotDeletionsInTx(tx, userId);
                await tx.delete(users).where(eq(users.id, userId));
            });
            await complete.promise;
            expect(hints).toEqual([{ userId: recipient, type: "share" }]);
            expect(
                await database.db
                    .select()
                    .from(storageDeletions)
                    .where(eq(storageDeletions.ownerId, userId)),
            ).toHaveLength(2);
        } finally {
            await listener.end();
        }
    });
});
