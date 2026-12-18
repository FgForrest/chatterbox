/**
 * Meeting screenshots in a filesystem export, against a real PostgreSQL.
 *
 * The images a summary mentions are written next to it and linked from it by
 * a relative path, and follow whatever happens to the screenshot: a cut, a
 * deletion, retention, a withdrawal from the Organization.
 *
 * Skipped unless `TEST_DATABASE_URL` points at a PostgreSQL the harness may
 * create scratch databases on.
 */

import {
    mkdirSync,
    mkdtempSync,
    readdirSync,
    readFileSync,
    writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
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
import {
    aiEnhancements,
    asyncJobs,
    chatterItems,
    folderExportMaterializations,
    recordingFolders,
    recordingScreenshots,
    transcriptions,
    userSettings,
    users,
} from "@/db/schema";
import {
    createMigratedTestDatabase,
    getTestDatabaseUrl,
    type TestPostgresDatabase,
} from "@/tests/integration/postgres";

const { dbProxy, sqlProxy, dbRef, sqlRef, mockEnv, stored, sessionState } =
    vi.hoisted(() => {
        function lazy(ref: { current: Record<PropertyKey, unknown> | null }) {
            return new Proxy(
                {},
                {
                    get: (_target, property: string | symbol) => {
                        const current = ref.current;
                        if (!current) {
                            throw new Error(
                                "test database was not initialized",
                            );
                        }
                        const value = current[property];
                        return typeof value === "function"
                            ? value.bind(current)
                            : value;
                    },
                },
            );
        }
        const dbRef: { current: Record<PropertyKey, unknown> | null } = {
            current: null,
        };
        const sqlRef: { current: Record<PropertyKey, unknown> | null } = {
            current: null,
        };
        return {
            dbProxy: lazy(dbRef),
            sqlProxy: lazy(sqlRef),
            dbRef,
            sqlRef,
            sessionState: { userId: "" },
            stored: {
                objects: new Map<string, Buffer>(),
                reads: [] as string[],
                beforeRead: null as (() => Promise<void>) | null,
            },
            mockEnv: {
                IS_HOSTED: false,
                SELF_HOST_MODE: "shared",
                ORG_ACCOUNT_EMAIL: "org@example.test",
                ORG_ACCOUNT_PASSWORD: "organization-password",
                FILESYSTEM_EXPORT_ROOT: "",
                ENCRYPTION_KEY:
                    "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
                BETTER_AUTH_SECRET: "test-secret-test-secret-test-secret-00",
                DATABASE_URL: "postgres://unused",
            },
        };
    });

vi.mock("@/db", () => ({ db: dbProxy, sqlClient: sqlProxy }));
vi.mock("@/lib/env", () => ({ env: mockEnv }));
vi.mock("@/lib/posthog-server", () => ({
    captureServerEvent: vi.fn().mockResolvedValue(undefined),
    captureServerException: vi.fn(),
}));
vi.mock("@/lib/jobs/nudge", () => ({ nudge: vi.fn() }));
vi.mock("@/lib/auth-server", () => ({
    requireApiSession: async () => ({ user: { id: sessionState.userId } }),
}));
vi.mock("@/lib/storage/factory", () => {
    const createStorage = () => ({
        exists: async () => false,
        openRead: async (key: string) => {
            await stored.beforeRead?.();
            const object = stored.objects.get(key);
            if (!object) throw new StorageObjectMissingError(key);
            stored.reads.push(key);
            return {
                totalSize: object.length,
                body: new ReadableStream<Uint8Array>({
                    start(controller) {
                        controller.enqueue(new Uint8Array(object));
                        controller.close();
                    },
                }),
            };
        },
    });
    return {
        createMediaStorage: createStorage,
        createPlainStorage: createStorage,
    };
});

import { POST as erase } from "@/app/api/recordings/[id]/erase/route";
import { DELETE as deleteScreenshot } from "@/app/api/recordings/[id]/screenshots/[screenshotId]/route";
import {
    cutRecordingScreenshotsInTx,
    deleteRecordingScreenshot,
} from "@/db/queries/recording-screenshots";
import { encryptBuffer } from "@/lib/encryption";
import { encryptJsonField, encryptText } from "@/lib/encryption/fields";
import { createFolderExport } from "@/lib/folder-exports/configurations";
import { materializeFolderExport } from "@/lib/folder-exports/execution";
import { EXPORT_PLAN_JOB_KIND } from "@/lib/folder-exports/jobs";
import { planFolderExport } from "@/lib/folder-exports/planner";
import { loadExportTarget } from "@/lib/folder-exports/target";
import {
    addRecordingToFolder,
    createFolder,
    ensureRootFolders,
    removeRecordingFromFolder,
} from "@/lib/folders/folders";
import { ensureOrgAccount } from "@/lib/org/account";
import { screenshotStorageAad } from "@/lib/recording-sessions/screenshot-crypto";
import { reapRecording } from "@/lib/retention/reap";
import { StorageObjectMissingError } from "@/lib/storage/errors";
import type { StorageProvider } from "@/lib/storage/types";
import { insertAttachedScreenshot } from "@/tests/helpers/attached-screenshots";
import { insertRecordings } from "@/tests/integration/items";

const testDatabaseUrl = getTestDatabaseUrl();
const describeWithDatabase = testDatabaseUrl ? describe : describe.skip;

const OWNER = "user-owner";
const RECORDING = "rec-weekly";
const DIRECTORY = "rec/Weekly sync";
const IMAGE = Buffer.from([255, 216, 255, 217]);
/** Screenshots 1 and 3 are mentioned, 9 does not exist, 2 is not mentioned. */
const SUMMARY = [
    "![Start](#screenshot-1)",
    "![Diagram](#screenshot-3)",
    "![Lost](#screenshot-9)",
].join("\n\n");

describeWithDatabase("Screenshots in a filesystem export (PostgreSQL)", () => {
    let database: TestPostgresDatabase | null = null;
    let privateRootId = "";
    let orgUserId = "";
    let orgRootId = "";
    let exportId = "";

    function db() {
        if (!database) throw new Error("test database was not initialized");
        return database.db;
    }

    function files(root = mockEnv.FILESYSTEM_EXPORT_ROOT): string[] {
        return readdirSync(root, { recursive: true, withFileTypes: true })
            .map((entry) => {
                const relative = path.relative(
                    root,
                    path.join(entry.parentPath, entry.name),
                );
                return entry.isDirectory() ? `${relative}/` : relative;
            })
            .sort();
    }

    function read(relative: string) {
        return readFileSync(
            path.join(mockEnv.FILESYSTEM_EXPORT_ROOT, relative),
        );
    }

    async function states() {
        return db().select().from(folderExportMaterializations);
    }

    async function materializeAll(userId = OWNER) {
        for (const state of await states()) {
            if (!state.expected || state.status === "exported") continue;
            if (state.userId !== userId) continue;
            await materializeFolderExport(userId, state.id);
        }
    }

    async function exportNow() {
        await planFolderExport(OWNER, exportId);
        await materializeAll();
    }

    async function attach(ordinal: number, offsetMs: number) {
        const shot = await insertAttachedScreenshot(
            db(),
            RECORDING,
            OWNER,
            ordinal,
            offsetMs,
        );
        stored.objects.set(shot.storageKey, shot.ciphertext);
        return shot;
    }

    async function rootFolder(userId: string) {
        const [root] = await db()
            .select({ id: recordingFolders.id })
            .from(recordingFolders)
            .where(
                userId === OWNER
                    ? and(
                          eq(recordingFolders.userId, userId),
                          eq(recordingFolders.kind, "private"),
                      )
                    : eq(recordingFolders.userId, userId),
            );
        return root?.id ?? "";
    }

    async function share() {
        await addRecordingToFolder({
            userId: OWNER,
            recordingId: RECORDING,
            folderId: orgRootId,
        });
    }

    /** The users whose exports a change queued a plan for. */
    async function plansQueuedBy(change: () => Promise<unknown>) {
        await db().delete(asyncJobs);
        await change();
        const jobs = await db()
            .select({ userId: asyncJobs.userId })
            .from(asyncJobs)
            .where(eq(asyncJobs.kind, EXPORT_PLAN_JOB_KIND));
        return jobs.map((job) => job.userId).sort();
    }

    beforeAll(async () => {
        database = await createMigratedTestDatabase(
            testDatabaseUrl ?? "",
            "export_screenshots",
        );
        dbRef.current = database.db as unknown as Record<PropertyKey, unknown>;
        sqlRef.current = database.sql as unknown as Record<
            PropertyKey,
            unknown
        >;
    }, 120_000);

    afterAll(async () => {
        dbRef.current = null;
        sqlRef.current = null;
        await database?.dispose();
    }, 30_000);

    beforeEach(async () => {
        mockEnv.FILESYSTEM_EXPORT_ROOT = mkdtempSync(
            path.join(tmpdir(), "riffado-export-screenshots-"),
        );
        sessionState.userId = OWNER;
        stored.objects.clear();
        stored.reads.length = 0;
        stored.beforeRead = null;
        await db().delete(asyncJobs);
        await db().delete(users);
        await db()
            .insert(users)
            .values([{ id: OWNER, email: "owner@example.test" }]);
        await ensureRootFolders(OWNER);
        orgUserId = (await ensureOrgAccount()) ?? "";
        privateRootId = await rootFolder(OWNER);
        orgRootId = await rootFolder(orgUserId);
        await insertRecordings(db(), {
            id: RECORDING,
            userId: OWNER,
            deviceSn: "SN-1",
            plaudFileId: `plaud-${RECORDING}`,
            filename: encryptText("Weekly sync"),
            duration: 60_000,
            startTime: new Date("2026-09-01T10:00:00Z"),
            endTime: new Date("2026-09-01T10:01:00Z"),
            filesize: 12,
            fileMd5: "0".repeat(32),
            storageType: "local",
            storagePath: `${OWNER}/${RECORDING}.mp3`,
            storageFilename: `${RECORDING}.mp3`,
            plaudVersion: "1",
        });
        await db()
            .insert(transcriptions)
            .values({
                recordingId: RECORDING,
                userId: OWNER,
                text: encryptText("words"),
                provider: "openai",
                model: "whisper-1",
                source: "riffado",
            });
        await db()
            .insert(aiEnhancements)
            .values({
                itemId: RECORDING,
                userId: OWNER,
                summary: encryptText(SUMMARY),
                keyPoints: encryptJsonField(["![Again](#screenshot-3)"]),
                outputLanguage: "en",
                provider: "openai",
                model: "gpt",
                source: "riffado",
            });
        await attach(1, 4_100);
        await attach(2, 11_000);
        await attach(3, 32_900);
        exportId = (
            await createFolderExport(OWNER, privateRootId, {
                targetPath: "rec",
                exportAudio: false,
                exportTranscript: false,
                exportSummary: true,
            })
        ).id;
    });

    it("writes every image the summary mentions and links it from the summary's directory", async () => {
        await exportNow();

        expect(files()).toEqual([
            "rec/",
            `${DIRECTORY}/`,
            `${DIRECTORY}/riffado.summary.md`,
            `${DIRECTORY}/screenshots/`,
            `${DIRECTORY}/screenshots/01-00m04s.jpg`,
            `${DIRECTORY}/screenshots/03-00m32s.jpg`,
        ]);
        const summary = read(`${DIRECTORY}/riffado.summary.md`).toString();
        const links = [...summary.matchAll(/!\[([^\]]*)\]\(([^)]+)\)/g)];
        expect(links.map(([, label, target]) => [label, target])).toEqual([
            ["(screenshot 1, 00:04)", "screenshots/01-00m04s.jpg"],
            ["(screenshot 3, 00:32)", "screenshots/03-00m32s.jpg"],
            ["(screenshot 3, 00:32)", "screenshots/03-00m32s.jpg"],
        ]);
        for (const [, , target] of links)
            expect(read(`${DIRECTORY}/${target}`)).toEqual(IMAGE);
        expect(summary).toContain("Lost");
        expect(summary).not.toContain("#screenshot-");
    });

    it("leaves what it wrote alone when nothing changed", async () => {
        await exportNow();
        const before = await states();
        stored.reads.length = 0;
        expect(await planFolderExport(OWNER, exportId)).toBe(0);
        expect(stored.reads).toEqual([]);
        expect((await states()).map(({ status }) => status)).toEqual(
            before.map(() => "exported"),
        );
        expect(files()).toContain(`${DIRECTORY}/screenshots/01-00m04s.jpg`);
    });

    it("writes no images without the summary, and one file for two summaries", async () => {
        await db()
            .insert(aiEnhancements)
            .values({
                itemId: RECORDING,
                userId: OWNER,
                summary: encryptText("![Same](#screenshot-1)"),
                provider: "plaud",
                model: "plaud",
                source: "plaud",
            });
        await createFolderExport(OWNER, privateRootId, {
            targetPath: "audio-only",
            exportAudio: true,
            exportTranscript: false,
            exportSummary: false,
        }).then(({ id }) => planFolderExport(OWNER, id));
        await planFolderExport(OWNER, exportId);

        const paths = (await states())
            .filter(({ artifactType }) => artifactType === "screenshot")
            .map(({ logicalPath }) => logicalPath)
            .sort();
        expect(paths).toEqual([
            `${DIRECTORY}/screenshots/01-00m04s.jpg`,
            `${DIRECTORY}/screenshots/03-00m32s.jpg`,
        ]);
    });

    it("follows a cut: drops what was cut away and renames what moved in time", async () => {
        await exportNow();
        await db().transaction((tx) =>
            cutRecordingScreenshotsInTx(tx, {
                userId: OWNER,
                recordingId: RECORDING,
                startMs: 10_000,
                endMs: 60_000,
                durationMs: 50_000,
            }),
        );
        await exportNow();

        expect(files()).toEqual([
            "rec/",
            `${DIRECTORY}/`,
            `${DIRECTORY}/riffado.summary.md`,
            `${DIRECTORY}/screenshots/`,
            `${DIRECTORY}/screenshots/03-00m22s.jpg`,
        ]);
        expect(read(`${DIRECTORY}/screenshots/03-00m22s.jpg`)).toEqual(IMAGE);
        const summary = read(`${DIRECTORY}/riffado.summary.md`).toString();
        expect(summary).toContain(
            "![(screenshot 3, 00:22)](screenshots/03-00m22s.jpg)",
        );
        expect(summary).toContain("Start");
        expect(summary).not.toContain("01-00m04s");
    });

    it("removes deleted images and their directory, keeping someone's file in it", async () => {
        await exportNow();
        const [first, , third] = [1, 2, 3].map(
            (ordinal) => `${RECORDING}-image-${ordinal}`,
        );
        await deleteRecordingScreenshot(OWNER, RECORDING, first);
        await exportNow();
        expect(files()).not.toContain(`${DIRECTORY}/screenshots/01-00m04s.jpg`);
        expect(files()).toContain(`${DIRECTORY}/screenshots/03-00m32s.jpg`);

        const own = `${DIRECTORY}/screenshots/mine.jpg`;
        writeFileSync(path.join(mockEnv.FILESYSTEM_EXPORT_ROOT, own), "mine");
        await deleteRecordingScreenshot(OWNER, RECORDING, third);
        await exportNow();
        expect(files()).toEqual([
            "rec/",
            `${DIRECTORY}/`,
            `${DIRECTORY}/riffado.summary.md`,
            `${DIRECTORY}/screenshots/`,
            own,
        ]);
    });

    it("treats a deleted transcript, summary and screenshot alike: every file goes", async () => {
        exportId = (
            await createFolderExport(OWNER, privateRootId, {
                targetPath: "all",
                exportAudio: false,
                exportTranscript: true,
                exportSummary: true,
            })
        ).id;
        const exported = () =>
            files().filter((file) => file.startsWith("all/Weekly sync/"));
        await exportNow();
        expect(exported()).toEqual([
            "all/Weekly sync/",
            "all/Weekly sync/riffado.summary.md",
            "all/Weekly sync/riffado.transcript.md",
            "all/Weekly sync/screenshots/",
            "all/Weekly sync/screenshots/01-00m04s.jpg",
            "all/Weekly sync/screenshots/03-00m32s.jpg",
        ]);

        await db().delete(transcriptions);
        await db().delete(aiEnhancements);
        for (const ordinal of [1, 3])
            await deleteRecordingScreenshot(
                OWNER,
                RECORDING,
                `${RECORDING}-image-${ordinal}`,
            );
        await exportNow();
        expect(exported()).toEqual(["all/Weekly sync/"]);
    });

    it("moves the images with their recording without reading them again", async () => {
        await exportNow();
        stored.reads.length = 0;
        const work = await createFolder({
            userId: OWNER,
            parentId: privateRootId,
            name: "Work",
        });
        await addRecordingToFolder({
            userId: OWNER,
            recordingId: RECORDING,
            folderId: work.id,
        });
        await exportNow();
        expect(files()).toEqual([
            "rec/",
            "rec/Work/",
            "rec/Work/Weekly sync/",
            "rec/Work/Weekly sync/riffado.summary.md",
            "rec/Work/Weekly sync/screenshots/",
            "rec/Work/Weekly sync/screenshots/01-00m04s.jpg",
            "rec/Work/Weekly sync/screenshots/03-00m32s.jpg",
        ]);
        expect(stored.reads).toEqual([]);
    });

    it("does not write an image deleted since the plan, also while it is being read", async () => {
        await planFolderExport(OWNER, exportId);
        const planned = (ordinal: number) => async () => {
            const state = (await states()).find(
                ({ artifactId }) =>
                    artifactId === `${RECORDING}-image-${ordinal}`,
            );
            return materializeFolderExport(OWNER, state?.id ?? "");
        };

        await deleteRecordingScreenshot(
            OWNER,
            RECORDING,
            `${RECORDING}-image-1`,
        );
        expect(await plansQueuedBy(planned(1))).toEqual([OWNER]);

        stored.beforeRead = async () => {
            stored.beforeRead = null;
            await deleteRecordingScreenshot(
                OWNER,
                RECORDING,
                `${RECORDING}-image-3`,
            );
        };
        expect(await plansQueuedBy(planned(3))).toEqual([OWNER]);
        expect(stored.reads).toHaveLength(1);
        expect(files()).toEqual(["rec/", `${DIRECTORY}/`]);
    });

    it("exports the rest and reports no failure when an original is missing", async () => {
        stored.objects.delete(`${OWNER}/screenshots/${RECORDING}-image-1.jpg`);
        await exportNow();
        expect(files()).toEqual([
            "rec/",
            `${DIRECTORY}/`,
            `${DIRECTORY}/riffado.summary.md`,
            `${DIRECTORY}/screenshots/`,
            `${DIRECTORY}/screenshots/03-00m32s.jpg`,
        ]);
        expect((await loadExportTarget(OWNER, exportId))?.lastError).toBeNull();
        expect(
            (await states())
                .filter(({ status }) => status !== "exported")
                .map(({ artifactId, lastError }) => [artifactId, lastError]),
        ).toEqual([
            [
                `${RECORDING}-image-1`,
                "The screenshot's original is missing from storage",
            ],
        ]);

        const [shot] = await db()
            .select()
            .from(recordingScreenshots)
            .where(eq(recordingScreenshots.id, `${RECORDING}-image-1`));
        stored.objects.set(
            shot.storageKey,
            encryptBuffer(IMAGE, screenshotStorageAad(OWNER, shot.id)),
        );
        await exportNow();
        expect(files()).toContain(`${DIRECTORY}/screenshots/01-00m04s.jpg`);
    });

    it("refuses to write over a file someone put in an image's place", async () => {
        await planFolderExport(OWNER, exportId);
        const taken = `${DIRECTORY}/screenshots/01-00m04s.jpg`;
        mkdirSync(
            path.join(
                mockEnv.FILESYSTEM_EXPORT_ROOT,
                `${DIRECTORY}/screenshots`,
            ),
        );
        writeFileSync(path.join(mockEnv.FILESYSTEM_EXPORT_ROOT, taken), "mine");
        await expect(materializeAll()).rejects.toThrow(/did not create/);
        expect(read(taken).toString()).toBe("mine");
    });

    it("exports the images of a shared recording for the Organization until it is withdrawn", async () => {
        await share();
        const configuration = await createFolderExport(orgUserId, orgRootId, {
            targetPath: "org",
            exportAudio: false,
            exportTranscript: false,
            exportSummary: true,
        });
        const exportOrg = async () => {
            await planFolderExport(orgUserId, configuration.id);
            await materializeAll(orgUserId);
        };
        await exportOrg();
        expect(read("org/Weekly sync/screenshots/03-00m32s.jpg")).toEqual(
            IMAGE,
        );
        expect(read("org/Weekly sync/riffado.summary.md").toString()).toContain(
            "](screenshots/03-00m32s.jpg)",
        );

        await removeRecordingFromFolder({
            userId: OWNER,
            recordingId: RECORDING,
            folderId: orgRootId,
            withdraw: true,
        });
        await exportOrg();
        expect(files().filter((file) => file.startsWith("org/"))).toEqual([
            "org/",
        ]);
    });

    it("does not write a withdrawn recording's image planned before", async () => {
        await share();
        const configuration = await createFolderExport(orgUserId, orgRootId, {
            targetPath: "org",
            exportAudio: false,
            exportTranscript: false,
            exportSummary: true,
        });
        await planFolderExport(orgUserId, configuration.id);
        stored.beforeRead = async () => {
            stored.beforeRead = null;
            await removeRecordingFromFolder({
                userId: OWNER,
                recordingId: RECORDING,
                folderId: orgRootId,
                withdraw: true,
            });
        };
        const image = (await states()).find(
            ({ userId, artifactType }) =>
                userId === orgUserId && artifactType === "screenshot",
        );
        expect(await materializeFolderExport(orgUserId, image?.id ?? "")).toBe(
            false,
        );
        expect(files()).not.toContain("org/Weekly sync/screenshots/");
    });

    describe("plans the exports again", () => {
        const withOrgExport = async () => {
            await share();
            await createFolderExport(orgUserId, orgRootId, {
                targetPath: "org",
                exportAudio: false,
                exportTranscript: false,
                exportSummary: true,
            });
        };
        const remove = async () =>
            deleteScreenshot(
                new Request("http://app/api", { method: "DELETE" }),
                {
                    params: Promise.resolve({
                        id: RECORDING,
                        screenshotId: `${RECORDING}-image-1`,
                    }),
                },
            );

        it("after one screenshot is deleted", async () => {
            expect(await plansQueuedBy(remove)).toEqual([OWNER]);
        });

        it("after one screenshot of a shared recording is deleted", async () => {
            await withOrgExport();
            expect(await plansQueuedBy(remove)).toEqual(
                [OWNER, orgUserId].sort(),
            );
        });

        it("after the screenshots are erased", async () => {
            expect(
                await plansQueuedBy(async () => {
                    const response = await erase(
                        new Request("http://app/api", {
                            method: "POST",
                            body: JSON.stringify({ scope: "screenshots" }),
                        }),
                        { params: Promise.resolve({ id: RECORDING }) },
                    );
                    expect(response.status).toBe(200);
                }),
            ).toEqual([OWNER]);
            await exportNow();
            expect(files()).toEqual([
                "rec/",
                `${DIRECTORY}/`,
                `${DIRECTORY}/riffado.summary.md`,
            ]);
        });

        it("after retention removed them", async () => {
            await db()
                .insert(userSettings)
                .values({ userId: OWNER, retentionLocalTranscriptDays: 1 })
                .onConflictDoUpdate({
                    target: userSettings.userId,
                    set: { retentionLocalTranscriptDays: 1 },
                });
            const [item] = await db()
                .select({ occurredAt: chatterItems.occurredAt })
                .from(chatterItems)
                .where(eq(chatterItems.id, RECORDING));
            expect(
                await plansQueuedBy(async () => {
                    const outcome = await reapRecording(
                        {} as StorageProvider,
                        {
                            userId: OWNER,
                            isOrg: false,
                            remoteOriginalDays: null,
                            audioDays: null,
                            transcriptDays: 1,
                            summaryDays: null,
                        },
                        {
                            id: RECORDING,
                            userId: OWNER,
                            storagePath: `${OWNER}/${RECORDING}.mp3`,
                            startTime: item.occurredAt,
                            deviceSn: "SN-1",
                            isTrash: false,
                            downloadedAt: null,
                            audioReapedAt: null,
                            transcriptReapedAt: null,
                            summaryReapedAt: null,
                        },
                    );
                    expect(outcome.reaped).toEqual([
                        "screenshots",
                        "transcript",
                    ]);
                }),
            ).toEqual([OWNER]);
            expect(
                await db()
                    .select({ id: recordingScreenshots.id })
                    .from(recordingScreenshots),
            ).toEqual([]);
        });
    });
});
