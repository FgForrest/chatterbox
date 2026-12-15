/**
 * Backup and export scope against a real PostgreSQL: a person's archive
 * carries their own content and nothing a colleague or the Organization
 * wrote, the organization account's carries the Organization's (shared)
 * content and nobody's private one, and neither can fetch the other's.
 *
 * Every string only another account holds is a `BRAVO` sentinel, so a leak
 * shows up as a plain substring of the archive.
 *
 * Skipped unless `TEST_DATABASE_URL` points at a PostgreSQL the harness may
 * create scratch databases on.
 */

import { readFileSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { ZipArchive } from "archiver";
import { eq, sql } from "drizzle-orm";
import { PostgresJsPreparedQuery } from "drizzle-orm/postgres-js";
import unzipper from "unzipper";
import {
    afterAll,
    beforeAll,
    beforeEach,
    describe,
    expect,
    it,
    vi,
} from "vitest";
import { GET as readScreenshot } from "@/app/api/recordings/[id]/screenshots/[screenshotId]/route";
import * as archivedScreenshots from "@/db/queries/archive-screenshots";
import { upsertLearnSeenNamesInTx } from "@/db/queries/learn-seen-names";
import {
    agendaPoints,
    aiEnhancements,
    aiUsageEvents,
    apiKeys,
    chatterItems,
    exportJobs,
    folderDefaultProfiles,
    itemProcessing,
    knowledgeEntities,
    knowledgeFactEvidence,
    knowledgeFacts,
    learnReviewItems,
    learnRuns,
    learnSeenNames,
    mailAddresses,
    mailContents,
    mailMessages,
    mailPendingShares,
    meetingAgendas,
    people,
    personNotes,
    processingProfileRevisions,
    processingProfiles,
    recordingCaptureKeys,
    recordingFolderAssignments,
    recordingFolders,
    recordingScreenshots,
    recordingSessions,
    recordings,
    recordingTasks,
    taskHomeMoves,
    taskMentions,
    taskUpdateProposals,
    transcriptions,
    transcriptSpeakerRejections,
    transcriptSpeakers,
    userSettings,
    users,
} from "@/db/schema";
import {
    createMigratedTestDatabase,
    getTestDatabaseUrl,
    type TestPostgresDatabase,
} from "@/tests/integration/postgres";

const { dbProxy, dbRef, mockEnv, sessionUser } = vi.hoisted(() => {
    const ref: { current: Record<PropertyKey, unknown> | null } = {
        current: null,
    };
    const proxy = new Proxy(
        {},
        {
            get: (_target, property: string | symbol) => {
                const current = ref.current;
                if (!current) {
                    throw new Error("test database was not initialized");
                }
                const value = current[property];
                return typeof value === "function"
                    ? value.bind(current)
                    : value;
            },
        },
    );
    return {
        dbProxy: proxy,
        dbRef: ref,
        sessionUser: { id: "" },
        mockEnv: {
            IS_HOSTED: false,
            SELF_HOST_MODE: "shared",
            ORG_ACCOUNT_EMAIL: "org@example.test",
            ORG_ACCOUNT_PASSWORD: "organization-password",
            ENCRYPTION_KEY:
                "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
            BETTER_AUTH_SECRET: "test-secret-test-secret-test-secret-00",
            DATABASE_URL: "postgres://unused",
            MAIL_DOMAIN: "mail.example.test",
            MAIL_ADDRESS_HASH_SECRET: "test-mail-secret-test-mail-secret",
        },
    };
});

vi.mock("@/db", () => ({ db: dbProxy, sqlClient: null }));
vi.mock("@/lib/env", () => ({ env: mockEnv }));
vi.mock("@/lib/posthog-server", () => ({
    captureServerEvent: vi.fn().mockResolvedValue(undefined),
    captureServerException: vi.fn(),
}));
vi.mock("@/lib/folder-exports/jobs", () => ({
    enqueueExportPlansForUser: vi.fn().mockResolvedValue(undefined),
}));
vi.mock("@/lib/jobs/nudge", () => ({ nudge: vi.fn() }));
vi.mock("@/lib/auth-server", () => ({
    requireApiSession: vi.fn(async () => ({ user: { id: sessionUser.id } })),
    requireApiSessionActor: vi.fn(async () => ({
        session: { user: { id: sessionUser.id } },
        actor: {
            kind: "user",
            actorId: sessionUser.id,
            capabilities: new Set(["use"]),
        },
    })),
}));

import { GET as downloadBackup } from "@/app/api/backup/[jobId]/download/route";
import { GET as pollBackup } from "@/app/api/backup/[jobId]/route";
import {
    GET as listBackups,
    POST as startBackup,
} from "@/app/api/backup/route";
import { GET as exportFile } from "@/app/api/export/route";
import { POST as restoreCare } from "@/app/api/knowledge/care/restore/route";
import { POST as restoreSeenNames } from "@/app/api/knowledge/learn-seen-names/restore/route";
import {
    claimPendingExportJobs,
    listUsersDueForScheduledBackup,
} from "@/db/queries/export-jobs";
import {
    deleteSummaryForRecording,
    deleteTranscriptsForRecording,
    reapAudioForRecording,
} from "@/db/queries/retention";
import { encryptBuffer } from "@/lib/encryption";
import { encryptJsonField, encryptText } from "@/lib/encryption/fields";
import type { ArchiveScope } from "@/lib/export/archive-scope";
import { buildAndUploadExportArchive } from "@/lib/export/build-archive";
import {
    folderExportDocumentOptions,
    getRecordingMarkdownDocument,
} from "@/lib/export/document-sidecars";
import {
    isPublishedBackupResult,
    PUBLISHED_BACKUP_CLAIM_PREFIX,
} from "@/lib/export/job-policy";
import { resolveArchiveScope } from "@/lib/export/resolve-archive-scope";
import { addRecordingToFolder } from "@/lib/folders/folders";
import { acceptCorrection } from "@/lib/knowledge/corrections";
import {
    insertMeetSnapshot,
    lockMeetSource,
    publishMeetRosterInTx,
} from "@/lib/knowledge/meet-identities";
import { lockOrgPeople } from "@/lib/knowledge/org-people";
import { proposePhrase } from "@/lib/knowledge/vocabulary";
import { confirmedOverlays } from "@/lib/learn/llm-input";
import { participantProposals } from "@/lib/learn/mail-candidates";
import { readSpeakerMeasurementArchive } from "@/lib/learn/speaker-measurement-archive";
import { localPartHash } from "@/lib/mail/hash";
import { ensureOrgAccount } from "@/lib/org/account";
import { loadPrivateItemProcessing } from "@/lib/pipeline/presentation";
import { defaultProfileSettings } from "@/lib/profiles/settings";
import { screenshotStorageAad } from "@/lib/recording-sessions/screenshot-crypto";
import { hasAudio } from "@/lib/recordings/audio-availability";
import { loadRecordingContent } from "@/lib/recordings/content";
import type { StoredTrimProposal } from "@/lib/recordings/trim-proposal";
import {
    recordingReadCondition,
    requireRecordingView,
} from "@/lib/sharing/access";
import { StorageObjectMissingError } from "@/lib/storage/errors";
import * as storageFactory from "@/lib/storage/factory";
import type { StorageProvider } from "@/lib/storage/types";
import { readStoredSummaries } from "@/lib/summary/read-summary";
import type { TranscriptTurn } from "@/lib/transcription/turns";
import { jpegHeader } from "@/tests/fixtures/recorder-screenshot";
import { insertRecordings } from "@/tests/integration/items";

const testDatabaseUrl = getTestDatabaseUrl();
const describeWithDatabase = testDatabaseUrl ? describe : describe.skip;

const ALICE = "user-alice";
const BRAVO = "user-bravo";
const SHARED = "rec-alice-shared";
const PRIVATE_ALICE = "rec-alice-private";
const PRIVATE_BRAVO = "rec-bravo-private";

const TURNS: TranscriptTurn[] = [
    {
        speaker: "speaker_0",
        startMs: 0,
        endMs: 12_000,
        text: "Tady Novák, vedu Orion a zítra volám Honzovi.",
    },
];
const at = (heard: string) => {
    const charStart = TURNS[0]?.text.indexOf(heard) ?? -1;
    return {
        turnIndex: 0,
        charStart,
        charEnd: charStart + heard.length,
        heard,
    };
};

it.each([
    "",
    ".cs-CZ",
])("documents splitting one name's sources in the backup guide (%s)", (locale) => {
    const guide = readFileSync(
        new URL(
            `../../../content/docs/guides/backup-and-restore${locale}.mdx`,
            import.meta.url,
        ),
        "utf8",
    );
    expect(guide.split(/\n\s*\n/u)).toContainEqual(
        expect.stringMatching(/`sources`[\s\S]*`idMap`/u),
    );
});

describeWithDatabase("backup and export scope (PostgreSQL)", () => {
    let database: TestPostgresDatabase | null = null;
    let orgUserId = "";
    let sharedTranscript = "";
    let jan = "";
    let colleague = "";

    function db() {
        if (!database) throw new Error("test database was not initialized");
        return database.db;
    }

    beforeAll(async () => {
        database = await createMigratedTestDatabase(
            testDatabaseUrl ?? "",
            "archive_scope",
        );
        dbRef.current = database.db as unknown as Record<PropertyKey, unknown>;
    }, 120_000);

    afterAll(async () => {
        dbRef.current = null;
        await database?.dispose();
    }, 30_000);

    async function recording(id: string, userId: string, title: string) {
        await insertRecordings(db(), {
            id,
            userId,
            deviceSn: "SN-1",
            plaudFileId: `plaud-${id}`,
            filename: encryptText(title),
            duration: 12_000,
            startTime: new Date("2026-09-01T10:00:00Z"),
            endTime: new Date("2026-09-01T10:00:12Z"),
            filesize: 11,
            fileMd5: "0".repeat(32),
            storageType: "local",
            storagePath: `${userId}/${id}.mp3`,
            plaudVersion: "1",
        });
    }

    async function transcript(
        recordingId: string,
        userId: string,
        text: string,
    ) {
        const [row] = await db()
            .insert(transcriptions)
            .values({
                recordingId,
                userId,
                text: encryptText(text),
                turns: encryptJsonField([{ ...TURNS[0], text }]),
                detectedLanguage: "cs",
                provider: "openai",
                model: "gpt-4o-transcribe-diarize",
                source: "riffado",
            })
            .returning({ id: transcriptions.id });
        return row?.id ?? "";
    }

    beforeEach(async () => {
        await db().delete(users);
        await db()
            .insert(users)
            .values([
                { id: ALICE, email: "alice@example.test", name: "Alice" },
                {
                    id: BRAVO,
                    email: "bravo-account@example.test",
                    name: "BRAVO-ACCOUNT-NAME",
                },
            ]);
        orgUserId = (await ensureOrgAccount()) ?? "";

        await recording(SHARED, ALICE, "Weekly");
        sharedTranscript = await transcript(
            SHARED,
            ALICE,
            TURNS[0]?.text ?? "",
        );
        await recording(PRIVATE_ALICE, ALICE, "Alice diary");
        await transcript(PRIVATE_ALICE, ALICE, "Alice private words.");
        await recording(PRIVATE_BRAVO, BRAVO, "BRAVO-PRIVATE-TITLE");
        await transcript(PRIVATE_BRAVO, BRAVO, "BRAVO-PRIVATE-TEXT");

        // Alice names her speaker; sharing promotes Jan to the Organization.
        const [person] = await db()
            .insert(people)
            .values({
                userId: ALICE,
                displayName: encryptText("Jan Novotný"),
                primaryEmail: encryptText("jan@example.test"),
            })
            .returning({ id: people.id });
        jan = person?.id ?? "";
        await db().insert(transcriptSpeakers).values({
            userId: ALICE,
            transcriptionId: sharedTranscript,
            label: "speaker_0",
            personId: jan,
            source: "user",
            status: "confirmed",
            confirmedByUserId: ALICE,
        });
        await acceptCorrection({
            userId: ALICE,
            transcriptionId: sharedTranscript,
            revision: 0,
            anchor: at("Novák"),
            kind: "correct",
            target: { personId: jan },
            replacement: "Novotný",
            actorUserId: ALICE,
            orgUserId,
        });
        const [root] = await db()
            .select({ id: recordingFolders.id })
            .from(recordingFolders)
            .where(eq(recordingFolders.userId, orgUserId));
        await addRecordingToFolder({
            userId: ALICE,
            recordingId: SHARED,
            folderId: root?.id ?? "",
        });

        // A colleague's Organization person, and the Organization's own
        // correction naming them on Alice's shared transcript.
        const [other] = await db()
            .insert(people)
            .values({
                userId: orgUserId,
                displayName: encryptText("Honza Dvořák"),
                primaryEmail: encryptText("bravo-person@example.test"),
                notes: encryptText("BRAVO-ORG-NOTES"),
                createdByUserId: BRAVO,
            })
            .returning({ id: people.id });
        colleague = other?.id ?? "";
        await acceptCorrection({
            userId: ALICE,
            transcriptionId: sharedTranscript,
            revision: 0,
            anchor: at("Honzovi"),
            kind: "correct",
            target: { personId: colleague },
            replacement: "BRAVO-CORRECTION",
            actorUserId: orgUserId,
            orgUserId,
        });
        // Alice once said her speaker is not the colleague's person, and
        // a colleague re-confirmed her speaker and wrote notes on Jan.
        await db().insert(transcriptSpeakerRejections).values({
            userId: ALICE,
            transcriptionId: sharedTranscript,
            label: "speaker_0",
            personId: colleague,
        });
        await db()
            .update(transcriptSpeakers)
            .set({ confirmedByUserId: BRAVO })
            .where(eq(transcriptSpeakers.transcriptionId, sharedTranscript));
        await db()
            .insert(personNotes)
            .values({
                personId: jan,
                userId: BRAVO,
                notes: encryptText("BRAVO-OVERLAY-NOTES"),
            });
    });

    async function archive(
        scope: ArchiveScope,
        storage = new ArchiveStorage(),
    ) {
        await buildAndUploadExportArchive({
            scope,
            sourceStorage: storage,
            mailStorage: storage,
            destinationStorage: storage,
            storageKey: "exports/archive.zip",
        });
        const directory = await unzipper.Open.buffer(storage.uploaded);
        const files = new Map<string, string>();
        for (const entry of directory.files) {
            files.set(entry.path, (await entry.buffer()).toString("utf-8"));
        }
        const json = (path: string) => JSON.parse(files.get(path) ?? "{}");
        return { text: [...files.values()].join("\n"), json, files };
    }

    const capturedAt = new Date("2026-09-01T10:00:04Z");

    async function addShot(
        recordingId: string,
        userId: string,
        ordinal: number,
        image: Buffer,
        offset = 4000,
        metadata?: Pick<
            typeof recordingScreenshots.$inferInsert,
            "width" | "height" | "capturedAt" | "mimeType"
        >,
    ) {
        const [shot] = await db()
            .insert(recordingScreenshots)
            .values({
                recordingId,
                userId,
                ordinal,
                offsetMs: offset,
                state: "attached",
                storageKey: `test-screens/${recordingId}/${ordinal}`,
                capturedAt,
                clientShotId: `shot-${ordinal}`,
                width: 4,
                height: 3,
                mimeType: "image/jpeg",
                contentDigest: "test-digest",
                byteSize: image.length,
                ...metadata,
            })
            .returning();
        return shot;
    }

    function screenshotSource(objects: Map<string, Buffer>) {
        const storage = new ArchiveStorage();
        storage.openRead.mockImplementation(async (key) => {
            const payload = objects.get(key);
            if (!payload) throw new StorageObjectMissingError();
            return {
                body: new ReadableStream({
                    start(controller) {
                        controller.enqueue(payload);
                        controller.close();
                    },
                }),
                range: null,
                totalSize: payload.length,
            };
        });
        return storage;
    }

    async function exportZip(scope: ArchiveScope, storage: ArchiveStorage) {
        await buildAndUploadExportArchive({
            scope,
            sourceStorage: storage,
            mailStorage: storage,
            destinationStorage: storage,
            storageKey: "export.zip",
        });
        return unzipper.Open.buffer(storage.uploaded);
    }

    function screenshotArchiveScope(
        kind: "personal" | "organization" | "published",
        userId = ALICE,
    ): ArchiveScope {
        return kind === "personal"
            ? { kind, userId }
            : {
                  kind: "organization",
                  orgUserId,
                  ...(kind === "published"
                      ? { publishedOnly: true as const }
                      : {}),
              };
    }

    it.each([
        "personal",
        "organization",
        "published",
    ] as const)("round-trips 2.6 screenshots through restored GET and re-export in %s scope", async (kind) => {
        await db()
            .update(recordings)
            .set({ audioReapedAt: capturedAt })
            .where(eq(recordings.id, SHARED));
        const firstImage = jpegHeader();
        const secondImage = Buffer.from(
            "UklGRiIAAABXRUJQVlA4IBYAAAAwAQCdASoBAAEADsD+JaQAA3AAAAAA",
            "base64",
        );
        const later = new Date(capturedAt.getTime() + 1000);
        const first = await addShot(SHARED, ALICE, 1, firstImage);
        const second = await addShot(SHARED, ALICE, 3, secondImage, 5000, {
            width: 1,
            height: 1,
            mimeType: "image/webp",
            capturedAt: later,
        });
        await addShot(SHARED, ALICE, 5, firstImage);
        const corrupt = await addShot(SHARED, ALICE, 6, firstImage);
        const foreign = await addShot(PRIVATE_BRAVO, BRAVO, 9, firstImage);
        const tombstoneId = "discarded-recording";
        await recording(tombstoneId, ALICE, "Discarded");
        await addShot(tombstoneId, ALICE, 10, firstImage);
        await db()
            .update(recordings)
            .set({ deletedAt: new Date() })
            .where(eq(recordings.id, tombstoneId));
        const source = screenshotSource(
            new Map([
                [
                    first.storageKey,
                    encryptBuffer(
                        firstImage,
                        screenshotStorageAad(ALICE, first.id),
                    ),
                ],
                [
                    second.storageKey,
                    encryptBuffer(
                        secondImage,
                        screenshotStorageAad(ALICE, second.id),
                    ),
                ],
                [corrupt.storageKey, Buffer.alloc(firstImage.length)],
                [
                    foreign.storageKey,
                    encryptBuffer(
                        firstImage,
                        screenshotStorageAad(BRAVO, foreign.id),
                    ),
                ],
            ]),
        );
        const summary = "See ![Example](#screenshot-3).";
        await db()
            .insert(aiEnhancements)
            .values({
                userId: ALICE,
                itemId: SHARED,
                source: "riffado",
                provider: "test",
                model: "test",
                summary: encryptText(summary),
            });
        const zipped = await exportZip(screenshotArchiveScope(kind), source);
        const summaryEntry = zipped.files.find(({ path }) =>
            path.endsWith("/summary.json"),
        );
        expect((await summaryEntry?.buffer())?.toString()).toContain(summary);
        if (kind === "published") {
            const directory = await mkdtemp(
                join(tmpdir(), "archive-2-6-measurement-"),
            );
            try {
                const path = join(directory, "archive.zip");
                await writeFile(path, source.uploaded);
                expect(await readSpeakerMeasurementArchive(path)).toMatchObject(
                    {
                        version: "2.6",
                        publishedOnly: true,
                    },
                );
            } finally {
                await rm(directory, { recursive: true, force: true });
            }
        }

        const manifestFile = zipped.files.find(
            ({ path }) => path === "manifest.json",
        );
        if (!manifestFile) throw new Error("Missing archive manifest");
        const manifestText = (await manifestFile.buffer()).toString();
        const manifest = JSON.parse(manifestText);
        expect(manifest.version).toBe("2.6");
        expect(manifest.recordings).toContainEqual(
            expect.objectContaining({
                id: SHARED,
                audio: expect.objectContaining({ included: false }),
                screenshots: expect.objectContaining({
                    count: 2,
                    included: true,
                }),
            }),
        );
        expect(manifest.recordings).not.toContainEqual(
            expect.objectContaining({ id: tombstoneId }),
        );
        expect(source.openRead.mock.calls.map(([path]) => path)).not.toContain(
            foreign.storageKey,
        );
        const sidecar = zipped.files.find(({ path }) =>
            path.endsWith("/screenshots.json"),
        );
        if (!sidecar) throw new Error("Missing screenshot sidecar");
        const sidecarText = (await sidecar.buffer()).toString();
        expect(manifestText + sidecarText).not.toContain(first.storageKey);
        expect(manifestText + sidecarText).not.toContain(first.contentDigest);
        const rows: {
            ordinal: number;
            offset_ms: number;
            captured_at: string;
            width: number;
            height: number;
            mime_type: "image/jpeg" | "image/webp";
            file: string | null;
            reason?: string;
        }[] = JSON.parse(sidecarText);
        expect(rows).toMatchObject([
            {
                ordinal: 1,
                offset_ms: 4000,
                captured_at: capturedAt.toISOString(),
                width: 4,
                height: 3,
                mime_type: "image/jpeg",
                file: "screenshots/01-00m04s.jpg",
            },
            {
                ordinal: 3,
                offset_ms: 5000,
                captured_at: later.toISOString(),
                width: 1,
                height: 1,
                mime_type: "image/webp",
                file: "screenshots/03-00m05s.webp",
            },
            { ordinal: 5, file: null, reason: "Screenshot file not found" },
            { ordinal: 6, file: null, reason: "Screenshot could not be read" },
        ]);

        const restored = "restored-recording";
        await recording(restored, BRAVO, "Restored");
        if (kind !== "personal") {
            const [root] = await db()
                .select({ id: recordingFolders.id })
                .from(recordingFolders)
                .where(eq(recordingFolders.userId, orgUserId));
            await db().insert(recordingFolderAssignments).values({
                userId: BRAVO,
                itemId: restored,
                folderId: root.id,
            });
        }
        await db()
            .delete(recordingScreenshots)
            .where(eq(recordingScreenshots.recordingId, PRIVATE_BRAVO));
        const objects = new Map<string, Buffer>();
        const restoredStorage = screenshotSource(objects);
        sessionUser.id = BRAVO;
        const provider = vi
            .spyOn(storageFactory, "createPlainStorage")
            .mockReturnValue(restoredStorage);
        try {
            for (const [i, row] of rows.entries()) {
                if (!row.file) continue;
                const entry = zipped.files.find(
                    ({ path }) =>
                        path ===
                        sidecar.path.replace(
                            "screenshots.json",
                            row.file ?? "",
                        ),
                );
                if (!entry) throw new Error("Missing screenshot original");
                const bytes = await entry.buffer();
                expect(bytes).toEqual([firstImage, secondImage][i]);
                const shot = await addShot(
                    restored,
                    BRAVO,
                    row.ordinal,
                    bytes,
                    row.offset_ms,
                    {
                        capturedAt: new Date(row.captured_at),
                        width: row.width,
                        height: row.height,
                        mimeType: row.mime_type,
                    },
                );
                objects.set(
                    shot.storageKey,
                    encryptBuffer(bytes, screenshotStorageAad(BRAVO, shot.id)),
                );
                const response = await readScreenshot(
                    new Request("https://example.test/"),
                    {
                        params: Promise.resolve({
                            id: restored,
                            screenshotId: shot.id,
                        }),
                    },
                );
                expect(response.status).toBe(200);
                expect(response.headers.get("content-type")).toBe(
                    row.mime_type,
                );
                expect(Buffer.from(await response.arrayBuffer())).toEqual(
                    bytes,
                );
            }
        } finally {
            provider.mockRestore();
        }
        const again = await exportZip(
            screenshotArchiveScope(kind, BRAVO),
            restoredStorage,
        );
        const againManifest = again.files.find(
            ({ path }) => path === "manifest.json",
        );
        if (!againManifest) throw new Error("Missing restored manifest");
        const againEntries: {
            id: string;
            screenshots: { path: string | null };
        }[] = JSON.parse((await againManifest.buffer()).toString()).recordings;
        const restoredPath = againEntries.find(({ id }) => id === restored)
            ?.screenshots.path;
        const restoredIndex = again.files.find(
            ({ path }) => path === restoredPath,
        );
        if (!restoredIndex) throw new Error("Missing restored index");
        expect(JSON.parse((await restoredIndex.buffer()).toString())).toEqual(
            rows.filter(({ file }) => file),
        );
        const restoredFiles = again.files.filter(({ path }) =>
            path.startsWith(
                restoredIndex.path.replace("screenshots.json", "screenshots/"),
            ),
        );
        expect(
            await Promise.all(restoredFiles.map((file) => file.buffer())),
        ).toEqual([firstImage, secondImage]);
    });

    it.each([
        "personal",
        "organization",
        "published",
    ] as const)("limits screenshot reads against a paused %s archive sink", async (kind) => {
        const scope = screenshotArchiveScope(kind);
        const image = Buffer.concat([
            jpegHeader(),
            Buffer.alloc(2 * 1024 * 1024),
        ]);
        const first = await addShot(SHARED, ALICE, 1, image);
        const second = await addShot(SHARED, ALICE, 2, image);
        const objects = new Map(
            [first, second].map((shot) => [
                shot.storageKey,
                encryptBuffer(image, screenshotStorageAad(ALICE, shot.id)),
            ]),
        );
        if (kind === "personal") {
            const smallImage = jpegHeader();
            for (let ordinal = 3; ordinal <= 100; ordinal++) {
                const shot = await addShot(SHARED, ALICE, ordinal, smallImage);
                objects.set(
                    shot.storageKey,
                    encryptBuffer(
                        smallImage,
                        screenshotStorageAad(ALICE, shot.id),
                    ),
                );
            }
        }
        const storage = screenshotSource(objects);
        const pause = Promise.withResolvers<void>();
        const blocked = Promise.withResolvers<void>();
        const firstOpen = Promise.withResolvers<void>();
        const open = storage.openRead.getMockImplementation();
        storage.openRead.mockImplementation(async (...args) => {
            firstOpen.resolve();
            if (!open) throw new Error("Missing source");
            return open(...args);
        });
        vi.spyOn(storage, "uploadStream").mockImplementation(
            async (key, stream) => {
                let bytes = 0;
                const chunks: Buffer[] = [];
                for await (const chunk of stream) {
                    chunks.push(Buffer.from(chunk));
                    bytes += chunk.length;
                    if (bytes >= 100_000) {
                        blocked.resolve();
                        await pause.promise;
                    }
                }
                storage.uploaded = Buffer.concat(chunks);
                return key;
            },
        );
        const imageQueued = Promise.withResolvers<ZipArchive>();
        const append = ZipArchive.prototype.append;
        const appendSpy = vi
            .spyOn(ZipArchive.prototype, "append")
            .mockImplementation(function (this: ZipArchive, ...args) {
                if (args[1]?.name?.endsWith(".jpg")) imageQueued.resolve(this);
                return append.apply(this, args);
            });
        const current = vi.spyOn(
            archivedScreenshots,
            "archiveScreenshotIsCurrent",
        );
        const pending = exportZip(scope, storage);
        try {
            await Promise.race([
                Promise.all([firstOpen.promise, blocked.promise]),
                pending,
            ]);
            const writer = await imageQueued.promise;
            expect(storage.openRead).toHaveBeenCalledTimes(1);
            expect(current).toHaveBeenCalledTimes(2);
            writer.emit("entry", { name: "unrelated.json" });
            await new Promise<void>((resolve) => setImmediate(resolve));
            expect(current).toHaveBeenCalledTimes(2);
        } finally {
            appendSpy.mockRestore();
            current.mockRestore();
            pause.resolve();
            const zip = await pending;
            expect(
                zip.files.filter(({ path }) => path.endsWith(".jpg")),
            ).toHaveLength(objects.size);
        }
        expect(storage.openRead).toHaveBeenCalledTimes(objects.size);
    });

    it.each([
        "request abort",
        "destination failure",
    ] as const)("cancels the active screenshot read after %s", async (cause) => {
        const image = jpegHeader();
        await addShot(SHARED, ALICE, 1, image);
        await addShot(SHARED, ALICE, 2, image);
        const storage = new ArchiveStorage();
        const activeRead = Promise.withResolvers<void>();
        const sourceAborted = vi.fn();
        storage.openRead.mockImplementation(async (_key, _range, signal) => ({
            body: new ReadableStream({
                start(controller) {
                    signal?.addEventListener(
                        "abort",
                        () => {
                            sourceAborted();
                            controller.error(signal.reason);
                        },
                        { once: true },
                    );
                    activeRead.resolve();
                },
            }),
            range: null,
            totalSize: null,
        }));
        const request = new AbortController();
        const failDestination = Promise.withResolvers<never>();
        if (cause === "destination failure") {
            vi.spyOn(storage, "uploadStream").mockReturnValue(
                failDestination.promise,
            );
        }
        const pending = buildAndUploadExportArchive({
            scope: { kind: "personal", userId: ALICE },
            sourceStorage: storage,
            mailStorage: storage,
            destinationStorage: storage,
            storageKey: "export.zip",
            signal: request.signal,
        });
        const failure = expect(pending).rejects.toThrow(
            cause === "request abort" ? "Export aborted" : cause,
        );
        await activeRead.promise;
        if (cause === "request abort") {
            request.abort();
        } else {
            failDestination.reject(new Error(cause));
        }
        await failure;
        expect(sourceAborted).toHaveBeenCalledOnce();
        expect(storage.openRead).toHaveBeenCalledOnce();
    });

    it("reads screenshots from the byte-exact store, not the media store", async () => {
        const image = jpegHeader();
        const shot = await addShot(SHARED, ALICE, 1, image);
        const media = new ArchiveStorage();
        media.openRead.mockRejectedValue(new StorageObjectMissingError());
        const bytes = screenshotSource(
            new Map([
                [
                    shot.storageKey,
                    encryptBuffer(image, screenshotStorageAad(ALICE, shot.id)),
                ],
            ]),
        );
        await buildAndUploadExportArchive({
            scope: { kind: "personal", userId: ALICE },
            sourceStorage: media,
            mailStorage: bytes,
            destinationStorage: media,
            storageKey: "export.zip",
        });
        const zip = await unzipper.Open.buffer(media.uploaded);
        const sidecar = zip.files.find(({ path }) =>
            path.endsWith("/screenshots.json"),
        );
        if (!sidecar) throw new Error("Missing screenshot sidecar");
        expect(JSON.parse((await sidecar.buffer()).toString())).toMatchObject([
            { ordinal: 1, file: "screenshots/01-00m04s.jpg" },
        ]);
        const original = zip.files.find(
            ({ path }) =>
                path ===
                sidecar.path.replace(
                    "screenshots.json",
                    "screenshots/01-00m04s.jpg",
                ),
        );
        expect(await original?.buffer()).toEqual(image);
        expect(media.openRead).not.toHaveBeenCalled();
        expect(bytes.openRead.mock.calls.map(([path]) => path)).toEqual([
            shot.storageKey,
        ]);
    });

    it.each([
        "cut",
        "withdrawal",
    ] as const)("rechecks a delegated screenshot after %s during the read", async (change) => {
        const image = jpegHeader();
        const shot = await addShot(SHARED, ALICE, 1, image);
        const storage = screenshotSource(
            new Map([
                [
                    shot.storageKey,
                    encryptBuffer(image, screenshotStorageAad(ALICE, shot.id)),
                ],
            ]),
        );
        const open = storage.openRead.getMockImplementation();
        storage.openRead.mockImplementationOnce(async (...args) => {
            if (change === "cut") {
                await db().transaction(async (tx) => {
                    await tx
                        .update(recordings)
                        .set({ cutAt: new Date(), duration: 9000 })
                        .where(eq(recordings.id, SHARED));
                    await tx
                        .update(recordingScreenshots)
                        .set({ offsetMs: 2000 })
                        .where(eq(recordingScreenshots.id, shot.id));
                });
            } else {
                await db()
                    .delete(recordingFolderAssignments)
                    .where(eq(recordingFolderAssignments.itemId, SHARED));
            }
            if (!open) throw new Error("Missing source");
            return open(...args);
        });
        const zip = await exportZip(
            { kind: "organization", orgUserId, publishedOnly: true },
            storage,
        );
        expect(zip.files.some(({ path }) => path.endsWith(".jpg"))).toBe(false);
        const sidecar = zip.files.find(({ path }) =>
            path.endsWith("/screenshots.json"),
        );
        expect(JSON.parse((await sidecar?.buffer())?.toString() ?? "")).toEqual(
            [
                expect.objectContaining({
                    ordinal: 1,
                    offset_ms: 4000,
                    file: null,
                    reason: expect.stringContaining("no longer available"),
                }),
            ],
        );
    });

    it("never opens screenshots from restricted, withdrawn or staged rows in a published backup", async () => {
        const image = jpegHeader();
        const shared = await addShot(SHARED, ALICE, 1, image);
        const withdrawn = await addShot(PRIVATE_ALICE, ALICE, 2, image);
        const restricted = await addShot(PRIVATE_BRAVO, BRAVO, 3, image);
        const [root] = await db()
            .select({ id: recordingFolders.id })
            .from(recordingFolders)
            .where(eq(recordingFolders.userId, orgUserId));
        await db()
            .insert(recordingFolders)
            .values({
                id: "restricted-archive",
                userId: orgUserId,
                parentId: root.id,
                name: encryptText("Restricted fixture"),
                nameHash: "restricted-fixture",
                restrictedAt: new Date(),
            });
        await db()
            .insert(recordingFolderAssignments)
            .values([
                { itemId: PRIVATE_ALICE, userId: ALICE, folderId: root.id },
                {
                    itemId: PRIVATE_BRAVO,
                    userId: BRAVO,
                    folderId: "restricted-archive",
                },
            ]);
        await db()
            .delete(recordingFolderAssignments)
            .where(eq(recordingFolderAssignments.itemId, PRIVATE_ALICE));
        await db().insert(apiKeys).values({
            id: "fixture-recorder",
            userId: ALICE,
            name: "Fixture recorder",
            keyHash: "fixture-hash",
            keyPrefix: "test",
        });
        await db()
            .insert(recordingCaptureKeys)
            .values({
                id: "fixture-capture",
                userId: ALICE,
                apiKeyId: "fixture-recorder",
                clientRecordingId: "fixture-recording",
                expiresAt: new Date(Date.now() + 3600000),
            });
        await db().insert(recordingSessions).values({
            id: "fixture-session",
            userId: ALICE,
            apiKeyId: "fixture-recorder",
            captureKeyId: "fixture-capture",
            clientRecordingId: "fixture-recording",
            startedAt: new Date(),
            mimeType: "audio/webm",
        });
        const staged = {
            ...shared,
            id: "fixture-staged",
            recordingId: null,
            sessionId: "fixture-session",
            ordinal: null,
            state: "staged" as const,
            storageKey: "test-screens/staged",
            apiKeyId: "fixture-recorder",
        };
        await db().insert(recordingScreenshots).values(staged);
        const storage = screenshotSource(
            new Map(
                [shared, withdrawn, restricted, staged].map((shot) => [
                    shot.storageKey,
                    encryptBuffer(
                        image,
                        screenshotStorageAad(shot.userId, shot.id),
                    ),
                ]),
            ),
        );
        const zip = await exportZip(
            screenshotArchiveScope("published"),
            storage,
        );
        expect(storage.openRead.mock.calls.map(([path]) => path)).toEqual([
            shared.storageKey,
        ]);
        expect(
            zip.files.filter(({ path }) => path.endsWith(".jpg")),
        ).toHaveLength(1);
    });

    it("skips a cut that wins after collecting the screenshot snapshot and before opening its bytes", async () => {
        const image = jpegHeader();
        const shot = await addShot(SHARED, ALICE, 1, image);
        const storage = screenshotSource(
            new Map([
                [
                    shot.storageKey,
                    encryptBuffer(image, screenshotStorageAad(ALICE, shot.id)),
                ],
            ]),
        );
        const isCurrent = archivedScreenshots.archiveScreenshotIsCurrent;
        const cut = vi
            .spyOn(archivedScreenshots, "archiveScreenshotIsCurrent")
            .mockImplementationOnce(async (...args) => {
                await db().transaction(async (tx) => {
                    await tx
                        .update(recordings)
                        .set({ cutAt: new Date(), duration: 9000 })
                        .where(eq(recordings.id, SHARED));
                    await tx
                        .update(recordingScreenshots)
                        .set({ offsetMs: 2000 })
                        .where(eq(recordingScreenshots.id, shot.id));
                });
                return isCurrent(...args);
            });
        try {
            const zip = await exportZip(
                screenshotArchiveScope("personal"),
                storage,
            );
            expect(storage.openRead).not.toHaveBeenCalled();
            const sidecar = zip.files.find(({ path }) =>
                path.endsWith("/screenshots.json"),
            );
            expect(
                JSON.parse((await sidecar?.buffer())?.toString() ?? ""),
            ).toMatchObject([
                {
                    offset_ms: 4000,
                    file: null,
                    reason: expect.stringContaining("no longer available"),
                },
            ]);
        } finally {
            cut.mockRestore();
        }
    });
    it("starts curator metadata upload inside its publication snapshot", async () => {
        const storage = new ArchiveStorage();
        const transaction = db().transaction.bind(db());
        let snapshotOpen = false;
        const observed: boolean[] = [];
        const spy = vi
            .spyOn(db(), "transaction")
            .mockImplementation(async (collect, config) => {
                return transaction(async (tx) => {
                    snapshotOpen = config?.isolationLevel === "repeatable read";
                    try {
                        return await collect(tx);
                    } finally {
                        snapshotOpen = false;
                    }
                }, config);
            });
        const upload = storage.uploadStream.bind(storage);
        storage.uploadStream = (...args) => {
            observed.push(snapshotOpen);
            return upload(...args);
        };
        try {
            const result = await archive(
                { kind: "organization", orgUserId, publishedOnly: true },
                storage,
            );
            expect(result.files.has("knowledge/meet-identities.json")).toBe(
                false,
            );
            expect(observed).toEqual([true]);
        } finally {
            spy.mockRestore();
        }
    });

    it("releases the database snapshot before full-backup audio, mail or upload", async () => {
        const storage = new ArchiveStorage();
        const activeSnapshots: { stage: string; count: number }[] = [];
        const id = "raw-mail-transaction-check";
        await db()
            .insert(chatterItems)
            .values({
                id,
                userId: ALICE,
                kind: "mail",
                title: encryptText("Fixture"),
                occurredAt: new Date(),
            });
        await db()
            .insert(mailMessages)
            .values({
                id,
                userId: ALICE,
                rawHash: "c".repeat(64),
                receivedAt: new Date(),
                sizeBytes: 4,
                rawStoragePath: "test/raw.eml",
                auth: encryptJsonField({}),
                senderVerified: true,
            });
        async function sample(stage: string) {
            if (!database) throw new Error("Missing test database");
            const rows =
                await database.sql`select backend_xmin from pg_stat_activity
                where datname = current_database() and state = 'idle in transaction'
                  and backend_xmin is not null`;
            activeSnapshots.push({ stage, count: rows.length });
        }
        storage.exists = async () => true;
        storage.downloadStream = async () =>
            Readable.from(
                (async function* () {
                    await sample("audio");
                    yield Buffer.from("audio");
                })(),
            );
        storage.downloadFile = async () => {
            await sample("mail");
            return encryptBuffer(Buffer.from("mail"));
        };
        const upload = storage.uploadStream.bind(storage);
        storage.uploadStream = async (...args) => {
            await sample("upload");
            return upload(...args);
        };
        const result = await archive(
            { kind: "personal", userId: ALICE },
            storage,
        );
        expect(new Set(activeSnapshots.map(({ stage }) => stage))).toEqual(
            new Set(["audio", "mail", "upload"]),
        );
        expect(activeSnapshots.filter(({ count }) => count > 0)).toEqual([]);
        expect(result.files.has("knowledge/meet-identities.json")).toBe(false);
    });

    it("keeps portable Meet account resources inside the full account sidecar", async () => {
        const account = "users/InventedAccount";
        await db().transaction(async (tx) => {
            await lockOrgPeople(tx);
            const key = { ownerId: ALICE, recordingId: SHARED };
            const version = await lockMeetSource(tx, key);
            if (!version) throw new Error("Missing archive recording");
            await insertMeetSnapshot(tx, key, ALICE, version, {
                conferenceName: "conferenceRecords/invented-archive-meeting",
                conferenceEnd: version.end,
                googleUserIds: [account],
            });
            await publishMeetRosterInTx(tx, { ...key, orgId: orgUserId });
        });
        const path = "knowledge/meet-identities.json";
        for (const scope of [
            { kind: "personal", userId: ALICE },
            { kind: "organization", orgUserId },
        ] satisfies ArchiveScope[]) {
            const full = await archive(scope);
            expect(full.json(path)).toMatchObject({
                version: 1,
                scope: scope.kind,
                sources: [{ recordingId: SHARED, googleUserIds: [account] }],
            });
            for (const [name, content] of full.files) {
                if (name !== path) expect(content).not.toContain(account);
            }
        }
        const curator = await archive({
            kind: "organization",
            orgUserId,
            publishedOnly: true,
        });
        expect(curator.files.has(path)).toBe(false);
        expect(curator.text).not.toContain(account);
    });

    function profileRevisionReferences(archive: {
        files: Map<string, string>;
        json: (path: string) => unknown;
    }) {
        const profileData = archive.json("profiles/profiles.json") as {
            profiles?: { id: string }[];
            revisions?: { id: string }[];
            externalProfileIds?: string[];
            externalRevisionIds?: string[];
        };
        const resolvedProfiles = new Set([
            ...(profileData.profiles ?? []).map((profile) => profile.id),
            ...(profileData.externalProfileIds ?? []),
        ]);
        const resolved = new Set([
            ...(profileData.revisions ?? []).map((revision) => revision.id),
            ...(profileData.externalRevisionIds ?? []),
        ]);
        const profileReferences = new Set<string>();
        const references = new Set<string>();
        const visit = (value: unknown): void => {
            if (Array.isArray(value)) {
                for (const child of value) visit(child);
                return;
            }
            if (!value || typeof value !== "object") return;
            for (const [key, child] of Object.entries(value)) {
                if (key === "profileId" && typeof child === "string") {
                    profileReferences.add(child);
                }
                if (key === "profileRevisionId" && typeof child === "string") {
                    references.add(child);
                }
                visit(child);
            }
        };
        for (const [path, contents] of archive.files) {
            if (path.endsWith(".json")) visit(JSON.parse(contents));
        }
        return { profileReferences, resolvedProfiles, references, resolved };
    }

    it("resolves the scope from the account", async () => {
        expect(await resolveArchiveScope(ALICE)).toEqual({
            kind: "personal",
            userId: ALICE,
        });
        expect(await resolveArchiveScope(orgUserId)).toEqual({
            kind: "organization",
            orgUserId,
        });
        mockEnv.SELF_HOST_MODE = "local";
        try {
            await expect(resolveArchiveScope(orgUserId)).rejects.toMatchObject({
                statusCode: 409,
            });
        } finally {
            mockEnv.SELF_HOST_MODE = "shared";
        }
    });

    it("gives a person their own recordings and nothing a colleague or the Organization wrote", async () => {
        const { text, json } = await archive({
            kind: "personal",
            userId: ALICE,
        });
        expect(json("manifest.json").scope).toBe("personal");
        expect(
            json("manifest.json").recordings.map(
                (row: { id: string }) => row.id,
            ),
        ).toEqual(expect.arrayContaining([SHARED, PRIVATE_ALICE]));
        expect(json("manifest.json").recordings).toHaveLength(2);
        expect(text).not.toContain("BRAVO");
        expect(text).not.toContain(BRAVO);
        expect(text).not.toContain(PRIVATE_BRAVO);

        const knowledge = json("knowledge/people.json");
        // Her own correction, published by the share, is still hers.
        expect(
            knowledge.corrections.map((row: { heard: string }) => row.heard),
        ).toEqual(["Novák"]);
        // Jan she created: in full. The colleague's person: a name.
        expect(knowledge.people).toContainEqual(
            expect.objectContaining({
                id: jan,
                organization: true,
                primaryEmail: "jan@example.test",
                notes: null,
            }),
        );
        expect(knowledge.people).toContainEqual(
            expect.objectContaining({
                id: colleague,
                displayName: "Honza Dvořák",
                organization: true,
                primaryEmail: null,
                notes: null,
            }),
        );
        expect(knowledge.attributions).toEqual([
            expect.objectContaining({ personId: jan, confirmedByUserId: null }),
        ]);
    });

    it("gives the colleague none of Alice's recordings", async () => {
        const { text, json } = await archive({
            kind: "personal",
            userId: BRAVO,
        });
        expect(
            json("manifest.json").recordings.map(
                (row: { id: string }) => row.id,
            ),
        ).toEqual([PRIVATE_BRAVO]);
        expect(text).not.toContain(SHARED);
        expect(text).not.toContain("Novák");
        expect(text).not.toContain("Alice");
    });

    it("round-trips scoped Learn name memory with remapped items and no instance hashes", async () => {
        const time = "2026-09-01T10:00:00.000Z";
        const seen = { firstSeenAt: time, lastSeenAt: time };
        const personal = {
            kind: "entity",
            typeKey: "product",
            name: "Velnatrix",
        } as const;
        const organization = { ...personal, name: "Serivon" };
        await db().transaction(async (tx) => {
            await upsertLearnSeenNamesInTx(tx, ALICE, [
                {
                    ...personal,
                    itemSources: {
                        [PRIVATE_ALICE]: { private: seen },
                        [SHARED]: { private: seen },
                    },
                },
            ]);
            await upsertLearnSeenNamesInTx(tx, orgUserId, [
                {
                    ...organization,
                    itemSources: {
                        [SHARED]: { org: seen },
                        [PRIVATE_ALICE]: { org: seen },
                    },
                },
            ]);
        });
        const path = "knowledge/learn-seen-names.json";
        const aliceArchive = await archive({ kind: "personal", userId: ALICE });
        const orgArchive = await archive({ kind: "organization", orgUserId });
        const personalSidecar = aliceArchive.json(path);
        const orgSidecar = orgArchive.json(path);
        const skippedSidecar = vi.spyOn(console, "warn");
        try {
            const delegated = await archive({
                kind: "organization",
                orgUserId,
                publishedOnly: true,
            });
            expect.soft(delegated.files.has(path)).toBe(false);
            expect
                .soft(delegated.json("manifest.json"))
                .not.toHaveProperty("learnSeenNames");
            expect.soft(delegated.text).not.toContain(organization.name);
            expect
                .soft(skippedSidecar)
                .not.toHaveBeenCalledWith(
                    "[export] Skipped unapproved delegated knowledge sidecar",
                    path,
                );
        } finally {
            skippedSidecar.mockRestore();
        }
        expect(personalSidecar).toEqual({
            version: 1,
            scope: "personal",
            names: [
                {
                    ...personal,
                    sources: [
                        { itemId: SHARED, view: "private", ...seen },
                        { itemId: PRIVATE_ALICE, view: "private", ...seen },
                    ],
                },
            ],
        });
        expect(orgSidecar).toEqual({
            version: 1,
            scope: "organization",
            names: [
                {
                    ...organization,
                    sources: [{ itemId: SHARED, view: "org", ...seen }],
                },
            ],
        });
        expect(aliceArchive.json("manifest.json")).toMatchObject({
            learnSeenNames: { count: 1, path },
        });
        const [original] = await db()
            .select()
            .from(learnSeenNames)
            .where(eq(learnSeenNames.userId, ALICE));
        expect(aliceArchive.files.get(path)).not.toContain(original?.nameHash);

        async function restore(
            userId: string,
            sidecar: unknown,
            idMap: Record<string, string>,
        ) {
            sessionUser.id = userId;
            return restoreSeenNames(
                new Request(
                    "http://localhost/api/knowledge/learn-seen-names/restore",
                    {
                        method: "POST",
                        headers: { "content-type": "application/json" },
                        body: JSON.stringify({ archive: sidecar, idMap }),
                    },
                ),
            );
        }
        expect(
            (await restore(BRAVO, orgSidecar, { [SHARED]: PRIVATE_BRAVO }))
                .status,
        ).toBe(400);
        for (let attempt = 0; attempt < 2; attempt++) {
            const result = await restore(BRAVO, personalSidecar, {
                [PRIVATE_ALICE]: PRIVATE_BRAVO,
                [SHARED]: SHARED,
            });
            expect(result.status).toBe(200);
            expect(await result.json()).toEqual({
                restored: 1,
                skippedSources: 1,
                skippedNames: 0,
            });
        }
        const [restored] = await db()
            .select()
            .from(learnSeenNames)
            .where(eq(learnSeenNames.userId, BRAVO));
        expect(restored).toMatchObject({
            seenCount: 1,
            firstItemId: PRIVATE_BRAVO,
            itemSources: { [PRIVATE_BRAVO]: { private: seen } },
        });
        expect(restored?.nameHash).not.toBe(original?.nameHash);
        expect(restored?.name).not.toBe(original?.name);

        const restoredOrg = await restore(orgUserId, orgSidecar, {
            [SHARED]: SHARED,
        });
        expect(restoredOrg.status).toBe(200);
        expect(await restoredOrg.json()).toEqual({
            restored: 1,
            skippedSources: 0,
            skippedNames: 0,
        });
    });

    it("restores a mail-header name at the limit from a real archive alongside an overlong legacy name", async () => {
        const time = "2026-09-01T10:00:00.000Z";
        const valid = `Mira ${"V".repeat(195)}`;
        const long = Array<string>(175).fill("Velran").join(" ");
        const headers = participantProposals(
            [valid, `${valid}a`, long].map((displayName, index) => ({
                ref: `p${index}`,
                address: `mail${index}@example.test`,
                displayName,
                roles: ["from"],
            })),
            new Map(),
            (address) => address,
            { knownPerson: "Known person", newPerson: "Mail participant" },
        );
        const names = headers.map(({ payload }) => payload.name);
        expect(names).toEqual([valid]);
        await db().transaction((tx) =>
            upsertLearnSeenNamesInTx(
                tx,
                ALICE,
                [...names, long].map((name) => ({
                    name,
                    kind: "person",
                    typeKey: null,
                    itemSources: {
                        [PRIVATE_ALICE]: {
                            private: { firstSeenAt: time, lastSeenAt: time },
                        },
                    },
                })),
            ),
        );
        const backup = await archive({ kind: "personal", userId: ALICE });
        const sidecar = backup.json("knowledge/learn-seen-names.json");
        expect(sidecar.names).toHaveLength(2);
        sessionUser.id = BRAVO;
        const result = await restoreSeenNames(
            new Request(
                "http://localhost/api/knowledge/learn-seen-names/restore",
                {
                    method: "POST",
                    body: JSON.stringify({
                        archive: sidecar,
                        idMap: { [PRIVATE_ALICE]: PRIVATE_BRAVO },
                    }),
                },
            ),
        );
        expect(result.status).toBe(200);
        expect(await result.json()).toMatchObject({
            restored: 1,
            skippedNames: 1,
        });
    });

    it("makes both knowledge restore endpoints unavailable on hosted deployments", async () => {
        sessionUser.id = ALICE;
        mockEnv.IS_HOSTED = true;
        try {
            const input = {
                archive: { version: 1, scope: "personal", names: [] },
                idMap: {},
            };
            const request = (path: string) =>
                new Request(`http://localhost/api/knowledge/${path}/restore`, {
                    method: "POST",
                    body: JSON.stringify(input),
                });
            expect((await restoreCare(request("care"))).status).toBe(404);
            expect(
                (await restoreSeenNames(request("learn-seen-names"))).status,
            ).toBe(404);
        } finally {
            mockEnv.IS_HOSTED = false;
        }
    });

    it("gives the Organization every shared recording with its owner, and nobody's private content", async () => {
        const { text, json } = await archive({
            kind: "organization",
            orgUserId,
        });
        const manifest = json("manifest.json");
        expect(manifest.scope).toBe("organization");
        expect(manifest.recordings).toEqual([
            expect.objectContaining({
                id: SHARED,
                owner: {
                    id: ALICE,
                    name: "Alice",
                    email: "alice@example.test",
                },
            }),
        ]);
        expect(text).not.toContain(PRIVATE_ALICE);
        expect(text).not.toContain("Alice private words.");
        expect(text).not.toContain("BRAVO-PRIVATE");
        expect(text).not.toContain("BRAVO-OVERLAY-NOTES");

        const knowledge = json("knowledge/people.json");
        expect(
            knowledge.corrections.map((row: { heard: string }) => row.heard),
        ).toEqual(expect.arrayContaining(["Novák", "Honzovi"]));
        expect(knowledge.people).toContainEqual(
            expect.objectContaining({
                id: colleague,
                createdByUserId: BRAVO,
                notes: "BRAVO-ORG-NOTES",
            }),
        );
        // The owners' speaker rows on the shared transcript come along.
        expect(knowledge.attributions).toContainEqual(
            expect.objectContaining({
                transcriptionId: sharedTranscript,
                personId: jan,
            }),
        );
        const folders = json("organization/folders.json");
        expect(folders.assignments).toContainEqual(
            expect.objectContaining({ recordingId: SHARED }),
        );
    });

    it("carries tasks, proposals and follow-ups by the same rules, and none to an assignee", async () => {
        // A colleague's Organization person, named only by a task.
        const [petra] = await db()
            .insert(people)
            .values({
                userId: orgUserId,
                displayName: encryptText("Petra Malá"),
                primaryEmail: encryptText("BRAVO-PETRA@example.test"),
                createdByUserId: BRAVO,
            })
            .returning({ id: people.id });
        const [call] = await db()
            .insert(recordingTasks)
            .values({
                itemId: SHARED,
                userId: ALICE,
                status: "open",
                text: encryptText("Call Petra"),
                assigneePersonId: petra?.id,
                source: "riffado",
                createdByUserId: ALICE,
            })
            .returning({ id: recordingTasks.id });
        await db()
            .insert(recordingTasks)
            .values([
                {
                    itemId: SHARED,
                    userId: ALICE,
                    status: "proposed",
                    text: encryptText("Book the venue"),
                    source: "riffado",
                    ticked: true,
                },
                {
                    itemId: SHARED,
                    userId: ALICE,
                    status: "open",
                    text: encryptText("BRAVO-ORG-TASK"),
                    source: "manual",
                    createdByUserId: orgUserId,
                },
                {
                    itemId: PRIVATE_BRAVO,
                    userId: BRAVO,
                    status: "open",
                    text: encryptText("BRAVO-PRIVATE-TASK"),
                    source: "manual",
                    createdByUserId: BRAVO,
                },
            ]);
        await db()
            .insert(taskUpdateProposals)
            .values({
                taskId: call?.id ?? "",
                itemId: PRIVATE_ALICE,
                userId: ALICE,
                kind: "done",
                quote: encryptText("I called Petra"),
            });
        type Archive = Awaited<ReturnType<typeof archive>>;
        const listed = (from: Archive, recordingId: string, file: string) => {
            const entry = from
                .json("manifest.json")
                .recordings.find(
                    (row: { id: string }) => row.id === recordingId,
                );
            const path = entry?.[file]?.path;
            return path ? from.json(path) : [];
        };
        const texts = (from: Archive, recordingId: string) =>
            listed(from, recordingId, "tasks")
                .map((task: { text: string }) => task.text)
                .sort();

        const alice = await archive({ kind: "personal", userId: ALICE });
        expect(texts(alice, SHARED)).toEqual(["Book the venue", "Call Petra"]);
        expect(listed(alice, SHARED, "tasks")).toContainEqual(
            expect.objectContaining({
                status: "proposed",
                review: { ticked: true, assigneeCheck: false },
            }),
        );
        expect(listed(alice, PRIVATE_ALICE, "taskUpdates")).toEqual([
            expect.objectContaining({
                taskId: call?.id,
                kind: "done",
                quote: "I called Petra",
            }),
        ]);
        // The assignee goes by name, as a colleague's person does.
        expect(alice.json("knowledge/people.json").people).toContainEqual(
            expect.objectContaining({
                id: petra?.id,
                displayName: "Petra Malá",
                organization: true,
                primaryEmail: null,
            }),
        );
        expect(alice.text).not.toContain("BRAVO");

        // The colleague: their own task, none of Alice's, whoever they name.
        const bravo = await archive({ kind: "personal", userId: BRAVO });
        expect(texts(bravo, PRIVATE_BRAVO)).toEqual(["BRAVO-PRIVATE-TASK"]);
        for (const words of ["Call Petra", "Book the venue", "I called"]) {
            expect(bravo.text).not.toContain(words);
        }

        // The Organization: every task of the shared recording, nothing private.
        const organization = await archive({ kind: "organization", orgUserId });
        expect(texts(organization, SHARED)).toEqual([
            "BRAVO-ORG-TASK",
            "Book the venue",
            "Call Petra",
        ]);
        expect(organization.text).not.toContain("BRAVO-PRIVATE-TASK");
        expect(organization.text).not.toContain("I called Petra");
    });

    it("archives scoped task evidence, home moves, profiles, and referenced revisions", async () => {
        const [task] = await db()
            .insert(recordingTasks)
            .values({
                itemId: SHARED,
                userId: ALICE,
                status: "open",
                text: encryptText("Prepare the launch"),
                source: "riffado",
                createdByUserId: ALICE,
                originItemId: PRIVATE_ALICE,
            })
            .returning({ id: recordingTasks.id });
        const taskId = task?.id ?? "";
        const [organizationTask] = await db()
            .insert(recordingTasks)
            .values({
                itemId: PRIVATE_ALICE,
                userId: ALICE,
                status: "open",
                text: encryptText("Organization-only private match task"),
                source: "manual",
                createdByUserId: orgUserId,
            })
            .returning({ id: recordingTasks.id });
        const organizationTaskId = organizationTask?.id ?? "";
        const orgRoot = await db()
            .select({ id: recordingFolders.id })
            .from(recordingFolders)
            .where(eq(recordingFolders.userId, orgUserId))
            .then((rows) => rows[0]?.id ?? "");
        await db().insert(recordingFolderAssignments).values({
            itemId: PRIVATE_BRAVO,
            userId: BRAVO,
            folderId: orgRoot,
        });

        const statementAt = new Date("2026-09-02T10:00:00Z");
        await db()
            .insert(taskMentions)
            .values([
                {
                    taskId,
                    itemId: SHARED,
                    userId: ALICE,
                    view: "org",
                    quote: encryptText("We should prepare the launch"),
                    evidenceStartMs: 1_000,
                    contentSourceId: "source-shared",
                    contentRevision: 0,
                    statementAt,
                    matchDecision: "accepted",
                    decidedByUserId: ALICE,
                    decidedAt: new Date("2026-09-02T10:05:00Z"),
                },
                {
                    taskId,
                    itemId: SHARED,
                    userId: ALICE,
                    view: "private",
                    quote: encryptText("ALICE-PRIVATE-MENTION"),
                    evidenceStartMs: 2_000,
                    statementAt,
                    matchDecision: "rejected",
                    decidedByUserId: ALICE,
                    decidedAt: new Date("2026-09-02T10:06:00Z"),
                },
                {
                    taskId,
                    itemId: PRIVATE_ALICE,
                    userId: ALICE,
                    view: "org",
                    quote: encryptText("ALICE-WITHDRAWN-MENTION"),
                    evidenceStartMs: 3_000,
                    statementAt,
                    matchDecision: "rejected",
                    decidedByUserId: ALICE,
                    decidedAt: new Date("2026-09-02T10:07:00Z"),
                },
                {
                    taskId,
                    itemId: PRIVATE_BRAVO,
                    userId: BRAVO,
                    view: "org",
                    quote: encryptText("BRAVO-OTHER-OWNER-QUOTE"),
                    evidenceStartMs: 4_000,
                    statementAt,
                    matchDecision: "accepted",
                    decidedByUserId: BRAVO,
                    decidedAt: new Date("2026-09-02T10:08:00Z"),
                },
                {
                    taskId: organizationTaskId,
                    itemId: PRIVATE_ALICE,
                    userId: ALICE,
                    view: "private",
                    quote: encryptText("ALICE-ORGANIZATION-TASK-QUOTE"),
                    evidenceStartMs: 3_500,
                    statementAt,
                    matchDecision: "accepted",
                    decidedByUserId: ALICE,
                    decidedAt: new Date("2026-09-02T10:08:30Z"),
                },
            ]);
        await db()
            .insert(taskHomeMoves)
            .values({
                taskId,
                fromItemId: PRIVATE_ALICE,
                toItemId: SHARED,
                fromUserId: ALICE,
                toUserId: ALICE,
                reason: "withdrawn",
                actorUserId: ALICE,
                createdAt: new Date("2026-09-02T10:09:00Z"),
            });
        await db()
            .insert(taskUpdateProposals)
            .values([
                {
                    taskId,
                    itemId: SHARED,
                    userId: ALICE,
                    kind: "done",
                    quote: encryptText("This was already completed"),
                    evidenceStartMs: 5_000,
                    state: "obsolete",
                    obsoleteReason: "earlier_statement",
                    ticked: false,
                },
                {
                    taskId,
                    itemId: PRIVATE_ALICE,
                    userId: ALICE,
                    kind: "due_phrase",
                    duePhrase: encryptText("after the launch"),
                    quote: encryptText("Move it until after the launch"),
                    evidenceStartMs: 6_000,
                    state: "awaiting_share",
                    ticked: false,
                },
            ]);

        await db()
            .insert(processingProfiles)
            .values({
                id: "profile-alice",
                ownerUserId: ALICE,
                scope: "personal",
                channel: "audio",
                name: encryptText("Alice audio"),
                description: encryptText("Alice profile description"),
                currentRevisionId: "revision-alice-current",
                createdBy: ALICE,
                updatedBy: ALICE,
            });
        await db()
            .insert(processingProfileRevisions)
            .values([
                {
                    id: "revision-alice-old",
                    profileId: "profile-alice",
                    settings: encryptText(JSON.stringify({ version: "old" })),
                    createdBy: ALICE,
                },
                {
                    id: "revision-alice-current",
                    profileId: "profile-alice",
                    settings: encryptText(
                        JSON.stringify({ version: "current" }),
                    ),
                    createdBy: ALICE,
                },
            ]);
        await db()
            .update(transcriptions)
            .set({
                profileRevisionId: "revision-alice-old",
                builtinPromptsVersion: "2026-10",
                inputs: { contentRevision: 0 },
                payerUserId: ALICE,
            })
            .where(eq(transcriptions.id, sharedTranscript));

        await db()
            .insert(processingProfiles)
            .values({
                id: "profile-org",
                ownerUserId: orgUserId,
                scope: "organization",
                channel: "audio",
                name: encryptText("Organization audio"),
                currentRevisionId: "revision-org-current",
                createdBy: orgUserId,
                updatedBy: orgUserId,
            });
        await db()
            .insert(processingProfileRevisions)
            .values({
                id: "revision-org-current",
                profileId: "profile-org",
                settings: encryptText(JSON.stringify({ version: "org" })),
                createdBy: orgUserId,
            });
        await db()
            .insert(learnRuns)
            .values({
                id: "learn-org",
                userId: ALICE,
                scopeUserId: orgUserId,
                itemId: SHARED,
                transcriptionId: sharedTranscript,
                view: "org",
                actorUserId: orgUserId,
                payerUserId: orgUserId,
                trigger: "auto",
                transcriptRevision: 0,
                vocabularyVersion: 1,
                profileRevisionId: "revision-org-current",
                builtinPromptsVersion: "2026-10",
                inputs: { contentRevision: 0 },
                status: "finished",
            });
        await db()
            .insert(learnRuns)
            .values({
                id: "learn-personal-org-profile",
                userId: ALICE,
                scopeUserId: ALICE,
                itemId: PRIVATE_ALICE,
                transcriptionId: sharedTranscript,
                view: "private",
                actorUserId: ALICE,
                payerUserId: ALICE,
                trigger: "manual",
                transcriptRevision: 0,
                vocabularyVersion: 1,
                profileRevisionId: "revision-org-current",
                builtinPromptsVersion: "2026-10",
                inputs: { contentRevision: 0 },
                status: "finished",
            });

        const personal = await archive({ kind: "personal", userId: ALICE });
        const personalMentions = personal.json("tasks/mentions.json");
        expect(personalMentions).toContainEqual(
            expect.objectContaining({
                taskId,
                itemId: SHARED,
                external: false,
                taskExternal: false,
                quote: "We should prepare the launch",
                matchDecision: "accepted",
            }),
        );
        expect(personalMentions).toContainEqual(
            expect.objectContaining({
                taskId: organizationTaskId,
                itemId: PRIVATE_ALICE,
                external: false,
                taskExternal: true,
                evidenceStartMs: 3_500,
                quote: "ALICE-ORGANIZATION-TASK-QUOTE",
                matchDecision: "accepted",
            }),
        );
        expect(personal.text).not.toContain(
            "Organization-only private match task",
        );
        expect(personalMentions).toContainEqual({
            taskId,
            itemId: PRIVATE_BRAVO,
            external: true,
            taskExternal: false,
            statementAt: statementAt.toISOString(),
            matchDecision: "accepted",
            decidedAt: "2026-09-02T10:08:00.000Z",
            createdAt: expect.any(String),
            updatedAt: expect.any(String),
        });
        expect(personal.text).not.toContain("BRAVO-OTHER-OWNER-QUOTE");
        expect(personal.json("tasks/home-moves.json")).toContainEqual(
            expect.objectContaining({
                taskId,
                fromItemId: PRIVATE_ALICE,
                fromItemExternal: false,
                toItemId: SHARED,
                toItemExternal: false,
                reason: "withdrawn",
            }),
        );
        const personalProfiles = personal.json("profiles/profiles.json");
        expect(personalProfiles.profiles).toContainEqual(
            expect.objectContaining({
                id: "profile-alice",
                name: "Alice audio",
                description: "Alice profile description",
            }),
        );
        expect(personalProfiles.revisions).toEqual(
            expect.arrayContaining([
                expect.objectContaining({
                    id: "revision-alice-old",
                    settings: { version: "old" },
                }),
                expect.objectContaining({
                    id: "revision-alice-current",
                    settings: { version: "current" },
                }),
            ]),
        );
        expect(personalProfiles.profiles).not.toContainEqual(
            expect.objectContaining({ id: "profile-org" }),
        );
        expect(personalProfiles.externalRevisionIds).toContain(
            "revision-org-current",
        );
        expect(personalProfiles.revisions).not.toContainEqual(
            expect.objectContaining({ id: "revision-org-current" }),
        );
        const personalManifest = personal.json("manifest.json");
        const sharedEntry = personalManifest.recordings.find(
            (row: { id: string }) => row.id === SHARED,
        );
        expect(personal.json(sharedEntry.transcripts.path)).toContainEqual(
            expect.objectContaining({
                id: sharedTranscript,
                profileRevisionId: "revision-alice-old",
                builtinPromptsVersion: "2026-10",
                inputs: { contentRevision: 0 },
                payerUserId: ALICE,
            }),
        );
        expect(personal.json(sharedEntry.taskUpdates.path)).toContainEqual(
            expect.objectContaining({
                taskId,
                state: "obsolete",
                obsoleteReason: "earlier_statement",
                decidedByUserId: null,
                quote: "This was already completed",
            }),
        );
        const privateEntry = personalManifest.recordings.find(
            (row: { id: string }) => row.id === PRIVATE_ALICE,
        );
        expect(personal.json(privateEntry.taskUpdates.path)).toContainEqual(
            expect.objectContaining({
                taskId,
                state: "awaiting_share",
                quote: "Move it until after the launch",
            }),
        );

        const organization = await archive({
            kind: "organization",
            orgUserId,
        });
        const organizationMentions = organization.json("tasks/mentions.json");
        expect(organizationMentions).toContainEqual(
            expect.objectContaining({
                taskId,
                itemId: PRIVATE_BRAVO,
                external: false,
                quote: "BRAVO-OTHER-OWNER-QUOTE",
            }),
        );
        expect(organization.text).not.toContain("ALICE-PRIVATE-MENTION");
        expect(organization.text).not.toContain("ALICE-WITHDRAWN-MENTION");
        expect(organizationMentions).not.toContainEqual(
            expect.objectContaining({ itemId: PRIVATE_ALICE }),
        );
        const organizationProfiles = organization.json(
            "profiles/profiles.json",
        );
        expect(organizationProfiles.profiles).toContainEqual(
            expect.objectContaining({ id: "profile-org" }),
        );
        expect(organizationProfiles.revisions).toContainEqual(
            expect.objectContaining({
                id: "revision-org-current",
                settings: { version: "org" },
            }),
        );
        expect(organizationProfiles.profiles).not.toContainEqual(
            expect.objectContaining({ id: "profile-alice" }),
        );
        expect(organization.json("knowledge/learn.json").runs).toContainEqual(
            expect.objectContaining({
                id: "learn-org",
                profileRevisionId: "revision-org-current",
                builtinPromptsVersion: "2026-10",
                inputs: { contentRevision: 0 },
                payerUserId: orgUserId,
            }),
        );
        const personalProfileReferences = profileRevisionReferences(personal);
        expect(
            [...personalProfileReferences.references].every((id) =>
                personalProfileReferences.resolved.has(id),
            ),
        ).toBe(true);
        const organizationProfileReferences =
            profileRevisionReferences(organization);
        expect(
            [...organizationProfileReferences.references].every((id) =>
                organizationProfileReferences.resolved.has(id),
            ),
        ).toBe(true);
        expect(organizationProfiles.externalRevisionIds).toContain(
            "revision-alice-old",
        );
        expect(organizationProfiles.revisions).not.toContainEqual(
            expect.objectContaining({ id: "revision-alice-old" }),
        );
        expect(organizationMentions).not.toContainEqual(
            expect.objectContaining({ taskId: organizationTaskId }),
        );
    });

    it("archives processing choices in the scope that owns each folder, item view, or pending placement", async () => {
        await db()
            .insert(processingProfiles)
            .values([
                {
                    id: "profile-alice-choice",
                    ownerUserId: ALICE,
                    scope: "personal",
                    channel: "audio",
                    name: encryptText("Alice choice"),
                    currentRevisionId: "revision-alice-choice",
                    createdBy: ALICE,
                    updatedBy: ALICE,
                },
                {
                    id: "profile-org-choice",
                    ownerUserId: orgUserId,
                    scope: "organization",
                    channel: "audio",
                    name: encryptText("Organization choice"),
                    currentRevisionId: "revision-org-choice",
                    createdBy: orgUserId,
                    updatedBy: orgUserId,
                },
            ]);
        await db()
            .insert(processingProfileRevisions)
            .values([
                {
                    id: "revision-alice-choice",
                    profileId: "profile-alice-choice",
                    settings: encryptText(JSON.stringify({ choice: "alice" })),
                    createdBy: ALICE,
                },
                {
                    id: "revision-org-choice",
                    profileId: "profile-org-choice",
                    settings: encryptText(JSON.stringify({ choice: "org" })),
                    createdBy: orgUserId,
                },
            ]);
        await db()
            .insert(recordingFolders)
            .values([
                {
                    id: "folder-alice-choice",
                    userId: ALICE,
                    name: encryptText("Alice processing"),
                    nameHash: "alice-processing",
                    kind: "custom",
                },
                {
                    id: "folder-org-choice",
                    userId: orgUserId,
                    name: encryptText("Organization processing"),
                    nameHash: "organization-processing",
                    kind: "custom",
                },
                {
                    id: "folder-bravo-choice",
                    userId: BRAVO,
                    name: encryptText("BRAVO-PROCESSING-FOLDER"),
                    nameHash: "bravo-processing",
                    kind: "custom",
                },
            ]);
        await db()
            .insert(folderDefaultProfiles)
            .values([
                {
                    folderId: "folder-alice-choice",
                    channel: "audio",
                    profileId: "profile-alice-choice",
                },
                {
                    folderId: "folder-alice-choice",
                    channel: "mail",
                    profileId: null,
                    manualOnly: true,
                },
                {
                    folderId: "folder-org-choice",
                    channel: "audio",
                    profileId: "profile-org-choice",
                },
                {
                    folderId: "folder-bravo-choice",
                    channel: "audio",
                    profileId: null,
                    manualOnly: true,
                },
            ]);
        const itemChoices = [
            {
                itemId: PRIVATE_ALICE,
                userId: ALICE,
                view: "private" as const,
                profileId: "profile-alice-choice",
                profileRevisionId: "revision-alice-choice",
                manualOnly: false,
            },
            {
                itemId: SHARED,
                userId: ALICE,
                view: "private" as const,
                profileId: null,
                profileRevisionId: null,
                manualOnly: true,
            },
            {
                itemId: SHARED,
                userId: ALICE,
                view: "org" as const,
                profileId: "profile-org-choice",
                profileRevisionId: "revision-org-choice",
                manualOnly: false,
            },
            {
                itemId: PRIVATE_BRAVO,
                userId: BRAVO,
                view: "private" as const,
                profileId: null,
                profileRevisionId: null,
                manualOnly: true,
            },
        ];
        for (const choice of itemChoices) {
            await db()
                .insert(itemProcessing)
                .values(choice)
                .onConflictDoUpdate({
                    target: [itemProcessing.itemId, itemProcessing.view],
                    set: {
                        profileId: choice.profileId,
                        profileRevisionId: choice.profileRevisionId,
                        manualOnly: choice.manualOnly,
                    },
                });
        }
        const requestedAt = new Date("2026-09-03T10:00:00Z");
        const confirmedAt = new Date("2026-09-03T10:05:00Z");
        await db().insert(mailPendingShares).values({
            itemId: PRIVATE_ALICE,
            userId: ALICE,
            folderId: "folder-org-choice",
            createdAt: requestedAt,
            confirmedAt,
        });

        const personal = await archive({ kind: "personal", userId: ALICE });
        expect(personal.json("processing/choices.json")).toEqual({
            folderDefaults: [
                {
                    folderId: "folder-alice-choice",
                    channel: "audio",
                    profileId: "profile-alice-choice",
                    manualOnly: false,
                },
                {
                    folderId: "folder-alice-choice",
                    channel: "mail",
                    profileId: null,
                    manualOnly: true,
                },
            ],
            itemChoices: expect.arrayContaining([
                {
                    itemId: PRIVATE_ALICE,
                    view: "private",
                    profileId: "profile-alice-choice",
                    profileRevisionId: "revision-alice-choice",
                    manualOnly: false,
                },
                {
                    itemId: SHARED,
                    view: "private",
                    profileId: null,
                    profileRevisionId: null,
                    manualOnly: true,
                },
            ]),
            pendingOrganizationPlacements: [
                {
                    itemId: PRIVATE_ALICE,
                    folderId: "folder-org-choice",
                    requestedAt: requestedAt.toISOString(),
                    confirmedAt: confirmedAt.toISOString(),
                },
            ],
        });
        expect(
            personal.json("processing/choices.json").itemChoices,
        ).toHaveLength(2);
        expect(personal.json("manifest.json").processing).toEqual({
            folderDefaults: 2,
            itemChoices: 2,
            pendingOrganizationPlacements: 1,
            path: "processing/choices.json",
        });
        const personalProfileReferences = profileRevisionReferences(personal);
        expect(
            [...personalProfileReferences.profileReferences].every((id) =>
                personalProfileReferences.resolvedProfiles.has(id),
            ),
        ).toBe(true);
        expect(
            [...personalProfileReferences.references].every((id) =>
                personalProfileReferences.resolved.has(id),
            ),
        ).toBe(true);
        expect(personal.text).not.toContain("BRAVO-PROCESSING-FOLDER");
        expect(personal.json("profiles/profiles.json").profiles).toContainEqual(
            expect.objectContaining({ id: "profile-alice-choice" }),
        );
        expect(
            personal.json("profiles/profiles.json").revisions,
        ).toContainEqual(
            expect.objectContaining({ id: "revision-alice-choice" }),
        );

        const organization = await archive({
            kind: "organization",
            orgUserId,
        });
        expect(organization.json("processing/choices.json")).toEqual({
            folderDefaults: [
                {
                    folderId: "folder-org-choice",
                    channel: "audio",
                    profileId: "profile-org-choice",
                    manualOnly: false,
                },
            ],
            itemChoices: [
                {
                    itemId: SHARED,
                    view: "org",
                    profileId: "profile-org-choice",
                    profileRevisionId: "revision-org-choice",
                    manualOnly: false,
                },
            ],
            pendingOrganizationPlacements: [],
        });
        expect(organization.json("manifest.json").processing).toEqual({
            folderDefaults: 1,
            itemChoices: 1,
            pendingOrganizationPlacements: 0,
            path: "processing/choices.json",
        });
        const organizationProfileReferences =
            profileRevisionReferences(organization);
        expect(
            [...organizationProfileReferences.profileReferences].every((id) =>
                organizationProfileReferences.resolvedProfiles.has(id),
            ),
        ).toBe(true);
        expect(
            [...organizationProfileReferences.references].every((id) =>
                organizationProfileReferences.resolved.has(id),
            ),
        ).toBe(true);
        expect(organization.text).not.toContain("folder-alice-choice");
        expect(organization.text).not.toContain(PRIVATE_ALICE);
        expect(
            organization.json("profiles/profiles.json").profiles,
        ).toContainEqual(expect.objectContaining({ id: "profile-org-choice" }));
        expect(
            organization.json("profiles/profiles.json").revisions,
        ).toContainEqual(
            expect.objectContaining({ id: "revision-org-choice" }),
        );

        const bravo = await archive({ kind: "personal", userId: BRAVO });
        expect(bravo.json("processing/choices.json")).toEqual({
            folderDefaults: [
                {
                    folderId: "folder-bravo-choice",
                    channel: "audio",
                    profileId: null,
                    manualOnly: true,
                },
            ],
            itemChoices: [
                {
                    itemId: PRIVATE_BRAVO,
                    view: "private",
                    profileId: null,
                    profileRevisionId: null,
                    manualOnly: true,
                },
            ],
            pendingOrganizationPlacements: [],
        });
        expect(bravo.text).not.toContain("folder-alice-choice");
        expect(bravo.text).not.toContain("profile-alice-choice");
    });

    it("exports tombstoned profile metadata and all immutable revisions while preserving scope", async () => {
        const deletedAt = new Date("2026-10-20T12:00:00Z");
        await db()
            .insert(processingProfiles)
            .values({
                id: "deleted-profile",
                ownerUserId: ALICE,
                scope: "personal",
                channel: "audio",
                name: encryptText("Historical profile"),
                currentRevisionId: "deleted-current",
                deletedAt,
            });
        await db()
            .insert(processingProfileRevisions)
            .values(
                ["deleted-first", "deleted-middle", "deleted-current"].map(
                    (id) => ({
                        id,
                        profileId: "deleted-profile",
                        settings: encryptText(JSON.stringify({ version: id })),
                        createdBy: ALICE,
                    }),
                ),
            );
        const personal = await archive({ kind: "personal", userId: ALICE });
        const profiles = personal.json("profiles/profiles.json");
        expect(profiles.profiles).toContainEqual(
            expect.objectContaining({
                id: "deleted-profile",
                name: "Historical profile",
                deletedAt: deletedAt.toISOString(),
            }),
        );
        expect(
            profiles.revisions.filter(
                (r: { profileId: string }) => r.profileId === "deleted-profile",
            ),
        ).toHaveLength(3);
        const other = await archive({ kind: "personal", userId: BRAVO });
        expect(other.text).not.toContain("Historical profile");
    });

    it("backs up the owner trim decision and its old profile revision without publishing it in the Organization archive", async () => {
        await db()
            .insert(processingProfiles)
            .values({
                id: "trim-profile",
                ownerUserId: ALICE,
                scope: "personal",
                channel: "audio",
                name: encryptText("Trim recipe"),
                currentRevisionId: "trim-new",
            });
        await db()
            .insert(processingProfileRevisions)
            .values(
                ["trim-old", "trim-new"].map((id) => ({
                    id,
                    profileId: "trim-profile",
                    settings: encryptText(
                        JSON.stringify(defaultProfileSettings("audio")),
                    ),
                })),
            );
        const proposal: StoredTrimProposal = {
            schemaVersion: 1,
            id: "trim-private",
            promptVersion: 1,
            createdAt: new Date().toISOString(),
            deadline: new Date(Date.now() + 14_400_000).toISOString(),
            transcript: {
                id: sharedTranscript,
                source: "riffado",
                revision: 0,
            },
            revisions: [{ id: sharedTranscript, revision: 0 }],
            inputFingerprint: "source-private-hmac",
            audio: { duration: 12000, fileMd5: "snapshot", cutAt: null },
            profileRevisionId: "trim-old",
            provider: {
                credentialId: "trim-card",
                provider: "Custom",
                model: "local",
                payerUserId: ALICE,
            },
            start: null,
            end: {
                firstRemovedSentenceId: "t0s0",
                startMs: 10000,
                reason: "PRIVATE-TRIM-REASON",
            },
        };
        await db()
            .update(recordings)
            .set({ trimProposal: encryptJsonField(proposal) })
            .where(eq(recordings.id, SHARED));
        const owner = await archive({ kind: "personal", userId: ALICE });
        const row = owner
            .json("manifest.json")
            .recordings.find((r: { id: string }) => r.id === SHARED);
        expect(row.trim.proposal).toMatchObject({
            id: proposal.id,
            deadline: proposal.deadline,
            end: { reason: "PRIVATE-TRIM-REASON" },
        });
        expect(row.trim.proposal).not.toHaveProperty("inputFingerprint");
        expect(row.trim.inputDigest).toMatch(/^[a-f0-9]{64}$/);
        expect(owner.json("profiles/profiles.json").revisions).toContainEqual(
            expect.objectContaining({ id: "trim-old" }),
        );
        const organization = await archive({ kind: "organization", orgUserId });
        expect(organization.text).not.toContain("PRIVATE-TRIM-REASON");
        expect(
            organization
                .json("manifest.json")
                .recordings.find((r: { id: string }) => r.id === SHARED),
        ).not.toHaveProperty("trim");
    });

    it("renders a person's exports without the Organization's corrections", async () => {
        const overlays = await confirmedOverlays({
            ownerUserId: ALICE,
            ownerAuthoredOnly: true,
        });
        expect(overlays.get(sharedTranscript)?.map((row) => row.heard)).toEqual(
            ["Novák"],
        );

        const personal = await getRecordingMarkdownDocument(
            ALICE,
            SHARED,
            "transcript",
            folderExportDocumentOptions("riffado", false),
        );
        expect(personal?.content).toContain("Novotný");
        expect(personal?.content).not.toContain("BRAVO-CORRECTION");
        const organization = await getRecordingMarkdownDocument(
            ALICE,
            SHARED,
            "transcript",
            folderExportDocumentOptions("riffado", true),
        );
        expect(organization?.content).toContain("BRAVO-CORRECTION");

        sessionUser.id = ALICE;
        const own = await (
            await exportFile(
                new Request("https://app.example.test/api/export?format=json"),
            )
        ).text();
        expect(own).toContain(PRIVATE_ALICE);
        expect(own).not.toContain("BRAVO");

        sessionUser.id = orgUserId;
        const shared = await (
            await exportFile(
                new Request("https://app.example.test/api/export?format=json"),
            )
        ).text();
        expect(shared).toContain(SHARED);
        expect(shared).toContain("BRAVO-CORRECTION");
        expect(shared).not.toContain(PRIVATE_ALICE);
        expect(shared).not.toContain(PRIVATE_BRAVO);
    });

    it("archives the Organization projection and masks multiline mail before encoding", async () => {
        const [root] = await db()
            .select()
            .from(recordingFolders)
            .where(eq(recordingFolders.userId, orgUserId));
        const ownedRecording = "published-account-recording";
        await recording(ownedRecording, orgUserId, "Shared account recording");
        const ownedTranscript = await transcript(
            ownedRecording,
            orgUserId,
            "Published audio",
        );
        await db()
            .insert(learnRuns)
            .values(
                ["private", "org"].map((view) => ({
                    id: `review-${view}`,
                    userId: orgUserId,
                    scopeUserId: orgUserId,
                    itemId: ownedRecording,
                    transcriptionId: ownedTranscript,
                    view: view as "private" | "org",
                    transcriptRevision: 0,
                    vocabularyVersion: 1,
                    trigger: "manual" as const,
                    status: "finished" as const,
                })),
            );
        await db()
            .insert(learnReviewItems)
            .values(
                ["private", "org"].map((view) => ({
                    runId: `review-${view}`,
                    userId: orgUserId,
                    kind: "known_fact" as const,
                    fingerprintHmac: view,
                    payload: encryptJsonField({
                        text: `hidden-review-${view}`,
                    }),
                })),
            );
        await db().insert(aiUsageEvents).values({
            itemId: PRIVATE_ALICE,
            userId: ALICE,
            payerUserId: orgUserId,
            operation: "summary",
            provider: "test",
            model: "private-usage-model",
        });
        for (const [id, deleted] of [
            ["visible-profile", false],
            ["deleted-profile", true],
        ] as const) {
            await db()
                .insert(processingProfiles)
                .values({
                    id,
                    ownerUserId: orgUserId,
                    scope: "organization",
                    channel: "audio",
                    name: encryptText(id),
                    currentRevisionId: `${id}-current`,
                    createdBy: orgUserId,
                    updatedBy: orgUserId,
                    deletedAt: deleted ? new Date() : null,
                });
            await db()
                .insert(processingProfileRevisions)
                .values(
                    ["current", "used", "unused"].map((revision) => ({
                        id: `${id}-${revision}`,
                        profileId: id,
                        settings: encryptText(
                            JSON.stringify({ value: `${id}-${revision}` }),
                        ),
                        createdBy: orgUserId,
                    })),
                );
        }
        await db()
            .update(transcriptions)
            .set({ profileRevisionId: "visible-profile-used" })
            .where(eq(transcriptions.id, ownedTranscript));

        const secret = "inbox.mask-me@mail.example.test";
        const multiline = `Published mail\n${secret}\n"${secret}\n\\${secret}`;
        const transcriptText = `Published transcript\n${secret}`;
        await db()
            .update(transcriptions)
            .set({ text: encryptText(transcriptText) })
            .where(eq(transcriptions.id, ownedTranscript));
        await db()
            .insert(mailAddresses)
            .values({
                namespaceUserId: ALICE,
                localPart: encryptText("inbox.mask-me"),
                localPartHash: localPartHash("inbox.mask-me"),
                kind: "secret",
                status: "blocked",
            });
        for (const [index, id] of [
            "published-reply",
            "published-original",
            "excluded-original",
        ].entries()) {
            await db()
                .insert(chatterItems)
                .values({
                    id,
                    userId: ALICE,
                    kind: "mail",
                    title: encryptText(id),
                    occurredAt: new Date(),
                });
            await db()
                .insert(mailMessages)
                .values({
                    id,
                    userId: ALICE,
                    rawHash: String(index).repeat(64),
                    receivedAt: new Date(),
                    sizeBytes: 120,
                    rawStoragePath: "test/raw.eml",
                    auth: encryptJsonField({}),
                    senderVerified: true,
                    attachments: encryptJsonField([{ filename: "notes.txt" }]),
                });
        }
        await db()
            .insert(recordingFolderAssignments)
            .values([
                {
                    itemId: ownedRecording,
                    userId: orgUserId,
                    folderId: root.id,
                },
                ...["published-reply", "published-original"].map((itemId) => ({
                    itemId,
                    userId: ALICE,
                    folderId: root.id,
                })),
            ]);
        await db()
            .insert(mailContents)
            .values({
                itemId: "published-reply",
                userId: ALICE,
                parserVersion: 1,
                segments: encryptJsonField([
                    { text: multiline, role: "body" },
                    {
                        text: "Public quote",
                        role: "quoted",
                        knownItemId: "published-original",
                    },
                    {
                        text: "Quoted content remains",
                        role: "quoted",
                        knownItemId: "excluded-original",
                    },
                ]),
            });
        await db()
            .insert(aiEnhancements)
            .values({
                itemId: "published-reply",
                userId: ALICE,
                source: "riffado",
                summary: encryptText(multiline),
                provider: "test",
                model: "summary",
            });
        await db()
            .insert(recordingTasks)
            .values([
                {
                    id: "accepted-mail-task",
                    itemId: "published-reply",
                    userId: ALICE,
                    source: "manual",
                    status: "open",
                    text: encryptText("Accepted mail task"),
                },
                {
                    id: "private-draft-task",
                    itemId: "published-reply",
                    userId: ALICE,
                    source: "riffado",
                    status: "proposed",
                    text: encryptText("Private draft task"),
                },
            ]);
        await db()
            .insert(taskMentions)
            .values([
                {
                    taskId: "accepted-mail-task",
                    itemId: "published-reply",
                    userId: ALICE,
                    view: "org",
                    matchDecision: "home",
                    statementAt: new Date(),
                    quote: encryptText(multiline),
                },
                {
                    taskId: "accepted-mail-task",
                    itemId: "published-original",
                    userId: ALICE,
                    view: "org",
                    matchDecision: "suggested",
                    statementAt: new Date(),
                    quote: encryptText("Private match decision"),
                },
            ]);
        await db()
            .insert(taskUpdateProposals)
            .values({
                taskId: "accepted-mail-task",
                itemId: "published-original",
                userId: ALICE,
                kind: "done",
                quote: encryptText("Private source review"),
            });

        const delegated = await archive({
            kind: "organization",
            orgUserId,
            publishedOnly: true,
        });
        const full = await archive({ kind: "organization", orgUserId });
        for (const marker of [
            secret,
            "Private draft task",
            "Private match decision",
            "Private source review",
            "private-usage-model",
            "hidden-review-private",
            "hidden-review-org",
            "deleted-profile",
            "visible-profile-unused",
            "excluded-original",
        ]) {
            expect.soft(delegated.text).not.toContain(marker);
        }
        expect.soft(delegated.text).toContain("Accepted mail task");
        expect.soft(delegated.text).toContain("Quoted content remains");
        expect.soft(delegated.text).toContain("notes.txt");
        expect.soft(delegated.text).toContain("visible-profile-current");
        expect.soft(delegated.text).toContain("visible-profile-used");
        const published = delegated
            .json("manifest.json")
            .recordings.find(
                (entry: { id: string }) => entry.id === ownedRecording,
            );
        const accountRecording = full
            .json("manifest.json")
            .recordings.find(
                (entry: { id: string }) => entry.id === ownedRecording,
            );
        expect
            .soft(delegated.files.get(published.transcript.path))
            .toBe("Published transcript\ninbox.•••••••@mail.example.test");
        expect
            .soft(full.files.get(accountRecording.transcript.path))
            .toBe(transcriptText);
        const limitations = delegated
            .json("manifest.json")
            .limitations.join(" ");
        expect.soft(limitations).toMatch(/attachment.*(bytes|files)/i);
        expect.soft(limitations).toContain("Unaccepted tasks");
        expect.soft(limitations).toContain("Account AI usage");
        expect.soft(limitations).toContain("Learn review history");
        expect
            .soft(
                [...delegated.files.keys()].filter((path) =>
                    path.startsWith("mail/"),
                ),
            )
            .toEqual([
                expect.stringMatching(/\/mail\.json$/),
                expect.stringMatching(/\/mail\.json$/),
            ]);
        const mail = [...delegated.files.values()]
            .filter((value) => value.includes("Quoted content remains"))
            .map((value) => JSON.parse(value))[0];
        const masked = multiline.replaceAll(
            secret,
            "inbox.•••••••@mail.example.test",
        );
        expect.soft(mail.segments[0].text).toBe(masked);
        expect.soft(mail.summaries[0].summary).toBe(masked);
        expect.soft(mail.tasks[0].quote).toBe(masked);
        expect.soft(mail.segments[1].knownItemId).toBe("published-original");
        expect.soft(mail.segments[2].knownItemId).toBeNull();
        expect
            .soft(delegated.json("tasks/mentions.json"))
            .toContainEqual(expect.objectContaining({ quote: masked }));
        for (const marker of [
            "Private draft task",
            "private-usage-model",
            "hidden-review-private",
            "hidden-review-org",
            "deleted-profile-unused",
            "visible-profile-unused",
        ]) {
            expect.soft(full.text).toContain(marker);
        }
    });

    it("excludes restricted, restricting, and withheld items from a delegated ZIP", async () => {
        const [open] = await db()
            .select({ id: recordingFolders.id })
            .from(recordingFolders)
            .where(eq(recordingFolders.userId, orgUserId));
        const at = new Date();
        await db()
            .insert(recordingFolders)
            .values([
                {
                    id: "restricted-archive-folder",
                    parentId: open.id,
                    userId: orgUserId,
                    name: encryptText("Restricted archive folder"),
                    nameHash: "restricted-archive-folder",
                    restrictedAt: at,
                },
                {
                    id: "restricting-archive-folder",
                    parentId: open.id,
                    userId: orgUserId,
                    name: encryptText("Restricting archive folder"),
                    nameHash: "restricting-archive-folder",
                    restrictingAt: at,
                },
            ]);
        const hidden = [
            {
                id: "restricted-archive-item",
                folderId: "restricted-archive-folder",
                withheld: false,
            },
            {
                id: "restricting-archive-item",
                folderId: "restricting-archive-folder",
                withheld: false,
            },
            { id: "withheld-archive-item", folderId: open.id, withheld: true },
        ];
        for (const { id, folderId, withheld } of hidden) {
            await recording(id, orgUserId, `Hidden title for ${id}`);
            await transcript(id, orgUserId, `Hidden transcript for ${id}`);
            await db().insert(recordingFolderAssignments).values({
                itemId: id,
                folderId,
                userId: orgUserId,
                withheld,
            });
        }
        const storage = new ArchiveStorage();
        const exists = vi.spyOn(storage, "exists").mockResolvedValue(true);
        const download = vi
            .spyOn(storage, "downloadStream")
            .mockImplementation(async () =>
                Readable.from([Buffer.from("Published audio")]),
            );

        const zip = await archive(
            { kind: "organization", orgUserId, publishedOnly: true },
            storage,
        );
        const contents = [...zip.files.keys(), zip.text].join("\n");
        for (const { id } of hidden) expect(contents).not.toContain(id);
        expect(contents).not.toContain("restricted-archive-folder");
        expect(contents).not.toContain("restricting-archive-folder");
        expect(zip.files.has("organization/restrictions.json")).toBe(false);
        expect(zip.json("manifest.json").recordings).toEqual([
            expect.objectContaining({
                id: SHARED,
                audio: expect.objectContaining({ included: true }),
            }),
        ]);
        expect(zip.text).toContain("Published audio");
        expect(exists.mock.calls).toEqual([[`${ALICE}/${SHARED}.mp3`]]);
        expect(download.mock.calls).toEqual([[`${ALICE}/${SHARED}.mp3`]]);
    });

    it("does not read surviving audio or export reaped content and speaker data", async () => {
        await db()
            .update(recordings)
            .set({ audioReapedAt: new Date() })
            .where(eq(recordings.id, SHARED));
        await db()
            .update(chatterItems)
            .set({ contentReapedAt: new Date(), summaryReapedAt: new Date() })
            .where(eq(chatterItems.id, SHARED));
        await db()
            .insert(aiEnhancements)
            .values({
                itemId: SHARED,
                userId: ALICE,
                summary: encryptText("Reaped summary"),
                provider: "test",
                model: "test",
            });
        const storage = new ArchiveStorage();
        const exists = vi.spyOn(storage, "exists").mockResolvedValue(true);
        const download = vi
            .spyOn(storage, "downloadStream")
            .mockImplementation(async () =>
                Readable.from([Buffer.from("Surviving audio")]),
            );

        const zip = await archive(
            { kind: "organization", orgUserId, publishedOnly: true },
            storage,
        );
        expect.soft(exists).not.toHaveBeenCalled();
        expect.soft(download).not.toHaveBeenCalled();
        expect.soft(zip.text).not.toContain("Surviving audio");
        expect.soft(zip.text).not.toContain("Reaped summary");
        expect.soft(zip.text).not.toContain(sharedTranscript);
        expect.soft(zip.text).not.toContain("BRAVO-CORRECTION");
        expect(zip.json("manifest.json").recordings).toEqual([
            expect.objectContaining({
                id: SHARED,
                audio: expect.objectContaining({
                    included: false,
                    reason: expect.stringMatching(
                        /unavailable|no longer available/i,
                    ),
                }),
                transcript: { included: false, path: null },
            }),
        ]);
    });

    it.each([
        "audio",
        "transcript",
        "summary",
    ] as const)("matches the Organization reader and full archive when only %s expires", async (expired) => {
        await db()
            .insert(aiEnhancements)
            .values({
                itemId: SHARED,
                userId: ALICE,
                summary: encryptText("Published retention summary"),
                provider: "test",
                model: "test",
            });
        const governor = { isOrg: true, orgUserId };
        const at = new Date();
        const audioBytes = "Published retention audio";
        let retainedAudio = true;
        if (expired === "audio") {
            expect(
                await reapAudioForRecording(
                    SHARED,
                    ALICE,
                    governor,
                    at,
                    async () => {
                        retainedAudio = false;
                    },
                ),
            ).toBe(true);
        } else if (expired === "transcript") {
            expect(
                await deleteTranscriptsForRecording(
                    SHARED,
                    ALICE,
                    governor,
                    at,
                ),
            ).toBe(1);
        } else {
            expect(
                await deleteSummaryForRecording(SHARED, ALICE, governor, at),
            ).toBe(1);
        }

        const access = await requireRecordingView(BRAVO, SHARED, "org");
        const [audio] = await db()
            .select()
            .from(recordings)
            .where(recordingReadCondition(BRAVO, access));
        const transcript = await loadRecordingContent(BRAVO, SHARED, "org");
        const summaries = await readStoredSummaries(
            access.contentUserId,
            SHARED,
            "org",
        );
        const readable = {
            audio: hasAudio(
                audio && {
                    kind: "audio",
                    audioId: audio.id,
                    audioDeletedAt: audio.deletedAt,
                    audioReapedAt: audio.audioReapedAt,
                },
            ),
            transcript: transcript.variants.length > 0,
            summary: summaries.length > 0,
        };
        expect(readable).toEqual({
            audio: expired !== "audio",
            transcript: expired !== "transcript",
            summary: expired !== "summary",
        });
        for (const publishedOnly of [false, true]) {
            const storage = new ArchiveStorage();
            vi.spyOn(storage, "exists").mockResolvedValue(retainedAudio);
            vi.spyOn(storage, "downloadStream").mockImplementation(async () =>
                Readable.from([Buffer.from(audioBytes)]),
            );
            const zip = await archive(
                {
                    kind: "organization",
                    orgUserId,
                    ...(publishedOnly ? { publishedOnly: true } : {}),
                },
                storage,
            );
            const [entry] = zip.json("manifest.json").recordings;
            expect(entry.id).toBe(SHARED);
            const artifacts = [
                [entry.audio, "/audio.mp3", readable.audio, audioBytes],
                [
                    entry.transcript,
                    "/transcript.txt",
                    readable.transcript,
                    TURNS[0]?.text,
                ],
                [
                    entry.transcripts,
                    "/transcripts.json",
                    readable.transcript,
                    sharedTranscript,
                ],
                [
                    entry.summary,
                    "/summary.json",
                    readable.summary,
                    summaries[0]?.summary,
                ],
                [
                    entry.summaries,
                    "/summaries.json",
                    readable.summary,
                    summaries[0]?.summary,
                ],
            ] as const;
            for (const [file, suffix, included, excerpt] of artifacts) {
                const paths = [...zip.files.keys()].filter((path) =>
                    path.endsWith(suffix),
                );
                expect.soft(file.included).toBe(included);
                expect.soft(paths).toEqual(included ? [file.path] : []);
                if (included && file.path && excerpt) {
                    expect.soft(zip.files.get(file.path)).toContain(excerpt);
                } else if (!included) {
                    expect.soft(file.path).toBeNull();
                }
            }
        }
    });

    it("does not open audio withdrawn or replaced after the metadata snapshot", async () => {
        const [root] = await db()
            .select({ id: recordingFolders.id })
            .from(recordingFolders)
            .where(eq(recordingFolders.userId, orgUserId));
        await db().insert(recordingFolderAssignments).values({
            userId: ALICE,
            itemId: PRIVATE_ALICE,
            folderId: root.id,
        });

        const storage = new ArchiveStorage();
        const exists = vi.spyOn(storage, "exists").mockResolvedValue(true);
        const download = vi
            .spyOn(storage, "downloadStream")
            .mockImplementation(async () =>
                Readable.from([
                    Buffer.from("Audio unavailable to the snapshot"),
                ]),
            );
        const transaction = db().transaction.bind(db());
        const snapshot = vi
            .spyOn(db(), "transaction")
            .mockImplementationOnce(async (collect, config) => {
                const metadata = await transaction(collect, config);
                await transaction(async (tx) => {
                    await tx
                        .delete(recordingFolderAssignments)
                        .where(eq(recordingFolderAssignments.itemId, SHARED));
                    await tx
                        .update(recordings)
                        .set({ fileMd5: "1".repeat(32) })
                        .where(eq(recordings.id, PRIVATE_ALICE));
                });
                return metadata;
            });
        let zip: Awaited<ReturnType<typeof archive>>;
        try {
            zip = await archive(
                { kind: "organization", orgUserId, publishedOnly: true },
                storage,
            );
        } finally {
            snapshot.mockRestore();
        }
        expect.soft(exists).not.toHaveBeenCalled();
        expect.soft(download).not.toHaveBeenCalled();
        expect
            .soft(zip.text)
            .not.toContain("Audio unavailable to the snapshot");
        expect
            .soft(
                [...zip.files.keys()].filter((path) =>
                    path.endsWith("/audio.mp3"),
                ),
            )
            .toEqual([]);
        expect(zip.json("manifest.json").recordings).toEqual(
            expect.arrayContaining(
                [SHARED, PRIVATE_ALICE].map((id) =>
                    expect.objectContaining({
                        id,
                        transcript: expect.objectContaining({ included: true }),
                        audio: {
                            included: false,
                            path: null,
                            reason: "Audio is no longer available",
                        },
                    }),
                ),
            ),
        );
    });

    it("matches profile Settings and the processing panel when archiving revisions", async () => {
        const current = defaultProfileSettings("audio");
        current.steps.summary.fullPrompt = "Current custom prompt";
        const historical = defaultProfileSettings("audio");
        historical.steps.learn.automatic = true;
        historical.steps.summary.automatic = true;
        historical.steps.summary.fullPrompt = "Superseded custom prompt";
        const past = defaultProfileSettings("audio");
        past.steps.summary.automatic = true;
        past.steps.summary.fullPrompt = "Past run custom prompt";
        const archived = defaultProfileSettings("audio");
        archived.steps.summary.fullPrompt = "Archived profile custom prompt";
        const archivedAt = new Date("2026-10-10T09:00:00Z");
        await db()
            .insert(processingProfiles)
            .values([
                {
                    id: "published-profile",
                    ownerUserId: orgUserId,
                    scope: "organization",
                    channel: "audio",
                    name: encryptText("Published profile"),
                    currentRevisionId: "current",
                    createdBy: ALICE,
                    updatedBy: BRAVO,
                },
                {
                    id: "archived-profile",
                    ownerUserId: orgUserId,
                    scope: "organization",
                    channel: "audio",
                    name: encryptText("Archived profile"),
                    description: encryptText("Archived description"),
                    currentRevisionId: "archived",
                    archivedAt,
                    updatedAt: archivedAt,
                    createdBy: ALICE,
                },
            ]);
        await db()
            .insert(processingProfileRevisions)
            .values(
                Object.entries({
                    current,
                    used: historical,
                    past,
                    archived,
                }).map(([id, settings]) => ({
                    id,
                    profileId:
                        id === "archived"
                            ? "archived-profile"
                            : "published-profile",
                    settings: encryptText(JSON.stringify(settings)),
                    createdBy: ALICE,
                })),
            );
        await db()
            .update(transcriptions)
            .set({ profileRevisionId: "used" })
            .where(eq(transcriptions.id, sharedTranscript));
        await db()
            .insert(aiEnhancements)
            .values(
                (["plaud", "riffado"] as const).map((source) => ({
                    itemId: SHARED,
                    userId: ALICE,
                    profileRevisionId: source === "plaud" ? "past" : "archived",
                    summary: encryptText("Readable summary from an older run"),
                    provider: "test",
                    model: "test",
                    source,
                })),
            );

        const phases = {
            categorize: {
                state: "done" as const,
                generation: 1,
                at: archivedAt.toISOString(),
                placementProfile: {
                    profileId: "published-profile",
                    profileRevisionId: "used",
                    manualOnly: false,
                },
            },
        };

        await db()
            .insert(itemProcessing)
            .values({
                itemId: SHARED,
                userId: ALICE,
                view: "private",
                profileId: "published-profile",
                profileRevisionId: "past",
                phases,
            })
            .onConflictDoUpdate({
                target: [itemProcessing.itemId, itemProcessing.view],
                set: {
                    profileId: "published-profile",
                    profileRevisionId: "past",
                    phases,
                },
            });
        const access = await requireRecordingView(BRAVO, SHARED, "org");
        const panel = await loadPrivateItemProcessing(
            access.ownerUserId,
            SHARED,
            BRAVO,
            "en",
            "org",
        );
        expect(panel?.profile).toMatchObject({
            id: "published-profile",
            revisionId: "used",
            automatic: {
                transcribe: false,
                learn: true,
                summary: true,
                taskReview: true,
            },
        });
        const path = "profiles/profiles.json";
        const full = (await archive({ kind: "organization", orgUserId })).json(
            path,
        );
        const delegated = (
            await archive({
                kind: "organization",
                orgUserId,
                publishedOnly: true,
            })
        ).json(path);
        const profile = delegated.profiles.find(
            (row: { id: string }) => row.id === "published-profile",
        );
        expect.soft(profile).not.toHaveProperty("createdBy");
        expect.soft(profile).not.toHaveProperty("updatedBy");
        const currentRow = delegated.revisions.find(
            (row: { id: string }) => row.id === "current",
        );
        expect.soft(currentRow.settings).toEqual(current);
        expect.soft(currentRow).not.toHaveProperty("createdBy");
        expect
            .soft(
                delegated.profiles.find(
                    (row: { id: string }) => row.id === "archived-profile",
                ),
            )
            .toEqual({
                id: "archived-profile",
                name: "Archived profile",
                description: "Archived description",
                channel: "audio",
                scope: "organization",
                isDefault: false,
                version: 1,
                archivedAt: archivedAt.toISOString(),
                updatedAt: archivedAt.toISOString(),
            });
        expect.soft(delegated.revisions).toContainEqual({
            id: "past",
            profileId: "published-profile",
            settings: null,
        });
        expect.soft(delegated.revisions).toContainEqual({
            id: "archived",
            profileId: "archived-profile",
            settings: null,
        });
        expect
            .soft(
                delegated.revisions.find(
                    (row: { id: string }) => row.id === "used",
                ),
            )
            .toEqual({
                id: "used",
                profileId: "published-profile",
                settings: { automatic: panel?.profile?.automatic },
            });
        expect(full.revisions).toEqual(
            expect.arrayContaining([
                expect.objectContaining({
                    id: "used",
                    settings: historical,
                    createdBy: ALICE,
                }),
                expect.objectContaining({ id: "past", settings: past }),
                expect.objectContaining({ id: "archived", settings: archived }),
            ]),
        );
    });

    it("keeps readable evidence and public agenda origins without internal metadata", async () => {
        const releasedAt = new Date("2026-10-10T09:00:00Z");
        await db()
            .update(recordingFolderAssignments)
            .set({ releasedAt })
            .where(eq(recordingFolderAssignments.itemId, SHARED));
        await db()
            .update(transcriptions)
            .set({ audioMd5: "a".repeat(32) })
            .where(eq(transcriptions.id, sharedTranscript));
        await db().insert(meetingAgendas).values({
            id: "published-agenda",
            userId: ALICE,
            meetingItemId: SHARED,
        });
        await db()
            .insert(agendaPoints)
            .values({
                id: "public-origin",
                agendaId: "published-agenda",
                userId: ALICE,
                text: encryptText("Published origin"),
            });
        await db()
            .insert(agendaPoints)
            .values([
                {
                    id: "public-carry-over",
                    agendaId: "published-agenda",
                    userId: ALICE,
                    text: encryptText("Published carry-over"),
                    origin: "carry_over",
                    originPointId: "public-origin",
                    sources: {
                        itemIds: [SHARED],
                        taskIds: ["removed-source-task"],
                    },
                },
                {
                    id: "hidden-source-point",
                    agendaId: "published-agenda",
                    userId: ALICE,
                    text: encryptText("Private source point"),
                    origin: "ai",
                    sources: { itemIds: [PRIVATE_ALICE], taskIds: [] },
                },
            ]);
        const [fact] = await db()
            .insert(knowledgeFacts)
            .values({
                userId: orgUserId,
                subjectPersonId: colleague,
                subjectKey: `p:${colleague}`,
                relationKey: "role",
                objectKey: "l:published",
                objectLiteral: encryptText("Published role"),
                origin: "recording",
            })
            .returning({ id: knowledgeFacts.id });
        await db()
            .insert(knowledgeFactEvidence)
            .values({
                factId: fact.id,
                userId: orgUserId,
                itemId: SHARED,
                transcriptionId: sharedTranscript,
                transcriptRevision: 0,
                startMs: 200,
                endMs: 500,
                speakerLabel: "speaker_0",
                dependsOnSpeaker: true,
                quote: encryptText("Published evidence quote"),
            });
        for (const publishedOnly of [false, true]) {
            const zip = await archive({
                kind: "organization",
                orgUserId,
                ...(publishedOnly ? { publishedOnly: true } : {}),
            });
            const correction = zip
                .json("knowledge/people.json")
                .corrections.find(
                    (row: { transcriptionId: string; replacement: string }) =>
                        row.transcriptionId === sharedTranscript &&
                        row.replacement === "BRAVO-CORRECTION",
                );
            expect.soft(correction).toMatchObject({
                heard: "Honzovi",
                replacement: "BRAVO-CORRECTION",
            });
            const [evidence] = zip.json("knowledge/facts.json").evidence;
            expect.soft(evidence).toMatchObject({
                quote: "Published evidence quote",
                speakerLabel: "speaker_0",
                startMs: 200,
                status: "supported",
            });
            const [assignment] = zip.json(
                "organization/folders.json",
            ).assignments;
            const [agenda] = zip.json("meetings/agendas.json");
            const [placement] = agenda.folderPlacements;
            const carryOver = agenda.points.find(
                (point: { id: string }) => point.id === "public-carry-over",
            );
            expect.soft(carryOver).toMatchObject({
                text: "Published carry-over",
                origin: "carry_over",
                originPointId: "public-origin",
            });
            const [entry] = zip.json("manifest.json").recordings;
            const [transcript] = zip.json(entry.transcripts.path);
            expect.soft(transcript.id).toBe(sharedTranscript);
            if (publishedOnly) {
                expect
                    .soft(agenda.points)
                    .not.toContainEqual(
                        expect.objectContaining({ id: "hidden-source-point" }),
                    );
                for (const [row, keys] of [
                    [correction, ["preTicked", "createdAt"]],
                    [evidence, ["confirmedAt", "dependsOnSpeaker"]],
                    [assignment, ["releasedAt"]],
                    [placement, ["releasedAt"]],
                    [carryOver, ["sources"]],
                    [transcript, ["audioMd5"]],
                ] as const) {
                    for (const key of keys)
                        expect.soft(row).not.toHaveProperty(key);
                }
            } else {
                expect.soft(correction).toMatchObject({
                    preTicked: expect.any(Boolean),
                    createdAt: expect.any(String),
                });
                expect.soft(evidence).toMatchObject({
                    dependsOnSpeaker: true,
                    confirmedAt: expect.any(String),
                });
                expect
                    .soft(assignment.releasedAt)
                    .toBe(releasedAt.toISOString());
                expect
                    .soft(placement.releasedAt)
                    .toBe(releasedAt.toISOString());
                expect.soft(carryOver.sources).toEqual({
                    itemIds: [SHARED],
                    taskIds: ["removed-source-task"],
                });
                expect.soft(transcript.audioMd5).toBe("a".repeat(32));
            }
        }
    });

    it("exports the curator's readable fields across every JSON entry", async () => {
        await db()
            .update(recordings)
            .set({
                calendarEventId: "private-calendar-event",
                calendarSeriesId: "private-calendar-series",
            })
            .where(eq(recordings.id, SHARED));
        await db()
            .insert(processingProfiles)
            .values({
                id: "private-run-profile",
                ownerUserId: ALICE,
                scope: "personal",
                channel: "audio",
                name: encryptText("Private run profile"),
                currentRevisionId: "private-run-revision",
                createdBy: ALICE,
                updatedBy: ALICE,
            });
        await db()
            .insert(processingProfileRevisions)
            .values({
                id: "private-run-revision",
                profileId: "private-run-profile",
                settings: encryptText(
                    JSON.stringify(defaultProfileSettings("audio")),
                ),
                createdBy: ALICE,
            });
        const run = {
            profileRevisionId: "private-run-revision",
            inputs: {
                scopeFingerprint: "private-folder-hash",
                revision: "private-run-revision",
            },
            producedByUserId: BRAVO,
            payerUserId: BRAVO,
        };
        await db()
            .update(transcriptions)
            .set(run)
            .where(eq(transcriptions.id, sharedTranscript));
        await db()
            .insert(chatterItems)
            .values({
                id: "curator-field-mail",
                userId: ALICE,
                kind: "mail",
                title: encryptText("Published subject"),
                occurredAt: new Date("2026-09-04T10:00:00Z"),
            });
        await db()
            .insert(mailMessages)
            .values({
                id: "curator-field-mail",
                userId: ALICE,
                rawHash: "a".repeat(64),
                receivedAt: new Date(),
                sizeBytes: 120,
                auth: encryptJsonField({}),
                senderVerified: true,
            });
        const [root] = await db()
            .select()
            .from(recordingFolders)
            .where(eq(recordingFolders.userId, orgUserId));
        await db().insert(recordingFolderAssignments).values({
            itemId: "curator-field-mail",
            userId: ALICE,
            folderId: root.id,
        });
        await db()
            .insert(aiEnhancements)
            .values(
                [SHARED, "curator-field-mail"].map((itemId) => ({
                    ...run,
                    itemId,
                    userId: ALICE,
                    summary: encryptText("Readable summary"),
                    provider: "test",
                    model: "test",
                })),
            );
        await db()
            .insert(recordingTasks)
            .values({
                id: "accepted-evidence-task",
                itemId: SHARED,
                userId: ALICE,
                source: "manual",
                status: "open",
                text: encryptText("Readable task"),
            });
        const statementAt = new Date("2026-09-04T10:00:00Z");
        await db()
            .insert(taskMentions)
            .values({
                taskId: "accepted-evidence-task",
                itemId: SHARED,
                userId: ALICE,
                view: "org",
                matchDecision: "accepted",
                evidenceStartMs: 125,
                quote: encryptText("Readable quote"),
                provenance: "quoted",
                statementAt,
                decidedByUserId: BRAVO,
                decidedAt: new Date("2026-09-06T10:00:00Z"),
                ticked: true,
                contentRevision: 42,
            });
        await db()
            .insert(knowledgeEntities)
            .values({
                id: "published-entity",
                userId: orgUserId,
                typeKey: "project",
                name: encryptText("Shared project"),
                nameHmac: "shared-project",
                createdByUserId: BRAVO,
            });
        await db()
            .insert(knowledgeFacts)
            .values({
                userId: orgUserId,
                subjectPersonId: colleague,
                subjectKey: `p:${colleague}`,
                relationKey: "role",
                objectKey: "l:published",
                objectLiteral: encryptText("Published role"),
                origin: "manual",
            });
        await proposePhrase(orgUserId, "works with");
        await proposePhrase(ALICE, "works with");
        await proposePhrase(BRAVO, "reports to");

        const warnings = vi.spyOn(console, "warn");
        let zip: Awaited<ReturnType<typeof archive>>;
        try {
            zip = await archive({
                kind: "organization",
                orgUserId,
                publishedOnly: true,
            });
            expect
                .soft(
                    warnings.mock.calls
                        .filter(
                            ([message]) =>
                                message ===
                                "[export] Skipped unapproved delegated knowledge sidecar",
                        )
                        .map(([, path]) => path),
                    "Delegated ZIP attempted to write an unapproved knowledge sidecar",
                )
                .toEqual([]);
        } finally {
            warnings.mockRestore();
        }

        const recordingDirectory = `2026-09-01T10-00-00-000Z_${SHARED}`;
        // Check a new archive file against the curator boundary before adding it here.
        const allowedPaths = [
            `${recordingDirectory}/summaries.json`,
            `${recordingDirectory}/summary.json`,
            `${recordingDirectory}/tasks.json`,
            `${recordingDirectory}/transcript.txt`,
            `${recordingDirectory}/transcripts.json`,
            "knowledge/entities.json",
            "knowledge/facts.json",
            "knowledge/people.json",
            "knowledge/vocabulary.json",
            "mail/2026-09-04T10-00-00-000Z_curator-field-mail/mail.json",
            "manifest.json",
            "organization/folders.json",
            "tasks/mentions.json",
        ];
        expect([...zip.files.keys()].sort()).toEqual(allowedPaths.sort());

        const json = [...zip.files]
            .filter(([path]) => path.endsWith(".json"))
            .map(([, value]) => value)
            .join("\n");
        for (const key of [
            "inputs",
            "scopeFingerprint",
            "payerUserId",
            "producedByUserId",
            "decidedByUserId",
            "decidedAt",
            "contentRevision",
            "calendarEventId",
            "calendarSeriesId",
            "rejections",
            "createdByUserId",
        ]) {
            expect.soft(json).not.toMatch(new RegExp(`"${key}"\\s*:`));
        }
        for (const value of [
            "private-run-profile",
            "private-run-revision",
            "private-folder-hash",
            "private-calendar-event",
            "private-calendar-series",
            "2026-09-06T10:00:00",
        ]) {
            expect.soft(json).not.toContain(value);
        }
        const manifest = zip.json("manifest.json");
        expect.soft(manifest.vocabulary).not.toHaveProperty("suggestedPhrases");
        expect
            .soft(manifest.recordings[0].owner)
            .toMatchObject({ id: ALICE, email: "alice@example.test" });
        expect
            .soft(zip.json("knowledge/people.json").attributions)
            .toContainEqual(
                expect.objectContaining({
                    transcriptionId: sharedTranscript,
                    label: "speaker_0",
                    personId: jan,
                }),
            );
        expect
            .soft(zip.json("knowledge/entities.json").entities)
            .toContainEqual(
                expect.objectContaining({
                    id: "published-entity",
                    name: "Shared project",
                }),
            );
        expect
            .soft(zip.json("knowledge/vocabulary.json").suggestedPhrases)
            .toEqual(
                expect.arrayContaining([
                    expect.objectContaining({
                        phrase: "works with",
                        status: "open",
                        count: 2,
                    }),
                    expect.objectContaining({
                        phrase: "reports to",
                        status: "open",
                        count: 1,
                    }),
                ]),
            );
        const [mention] = zip.json("tasks/mentions.json");
        expect.soft(mention).not.toHaveProperty("ticked");
        expect.soft(mention).toMatchObject({
            evidenceStartMs: 125,
            provenance: "quoted",
            quote: "Readable quote",
            statementAt: statementAt.toISOString(),
        });
        const recording =
            [...zip.files.keys()].find((path) =>
                path.endsWith("/summary.json"),
            ) ?? "";
        const mail =
            [...zip.files.keys()].find((path) => path.endsWith("/mail.json")) ??
            "";
        const publicSummary = {
            summary: "Readable summary",
            profileId: null,
            profileName: null,
            profileVisibility: "hidden",
            scopeChanged: true,
        };
        expect.soft(zip.json(recording)).toMatchObject(publicSummary);
        expect.soft(zip.json(mail).summaries?.[0]).toMatchObject(publicSummary);
    });

    it("keeps a recording calendar link only as exposed through its included agenda", async () => {
        await db()
            .update(recordings)
            .set({
                calendarEventId: "shared-agenda-event",
                calendarSeriesId: "private-recording-series",
            })
            .where(eq(recordings.id, SHARED));
        await db().insert(meetingAgendas).values({
            id: "shared-agenda",
            userId: ALICE,
            recordingItemId: SHARED,
            calendarEventId: "shared-agenda-event",
            calendarSeriesId: "readable-agenda-series",
        });
        const storage = new ArchiveStorage();
        vi.spyOn(storage, "exists").mockResolvedValue(true);
        const download = vi
            .spyOn(storage, "downloadStream")
            .mockImplementation(async () =>
                Readable.from([Buffer.from("Published audio bytes")]),
            );

        const zip = await archive(
            { kind: "organization", orgUserId, publishedOnly: true },
            storage,
        );
        expect(download).toHaveBeenCalledOnce();
        expect(zip.text).toContain("Published audio bytes");
        expect(zip.text).not.toContain("private-recording-series");
        const [recording] = zip.json("manifest.json").recordings;
        expect(recording).toHaveProperty(
            "calendarEventId",
            "shared-agenda-event",
        );
        expect(recording).not.toHaveProperty("calendarSeriesId");
        expect(zip.json("meetings/agendas.json")).toContainEqual(
            expect.objectContaining({
                calendarEventId: "shared-agenda-event",
                calendarSeriesId: "readable-agenda-series",
            }),
        );
    });

    it.each([
        "restricted",
        "open",
    ] as const)("uses only published agenda meeting items in delegated output (%s folder)", async (folderKind) => {
        const meetingId = "attached-meeting-item";
        const meetingTitle = "Title of the attached meeting item";
        const mailId = "meeting-reference-mail";
        const evidenceQuote = "Evidence from the attached meeting item";
        const quoteText = "Readable quote in the published mail";
        const [root] = await db()
            .select({ id: recordingFolders.id })
            .from(recordingFolders)
            .where(eq(recordingFolders.userId, orgUserId));
        await db()
            .insert(recordingFolders)
            .values({
                id: "attached-meeting-folder",
                userId: orgUserId,
                parentId: root.id,
                name: encryptText("Folder for the attached meeting"),
                nameHash: "attached-meeting-folder",
                restrictedAt: folderKind === "restricted" ? new Date() : null,
            });
        await db()
            .insert(chatterItems)
            .values([
                {
                    id: meetingId,
                    userId: orgUserId,
                    kind: "meeting",
                    title: encryptText(meetingTitle),
                    occurredAt: new Date(),
                },
                {
                    id: mailId,
                    userId: ALICE,
                    kind: "mail",
                    title: encryptText("Published meeting follow-up"),
                    occurredAt: new Date(),
                },
            ]);
        await db()
            .insert(recordingFolderAssignments)
            .values([
                {
                    itemId: meetingId,
                    userId: orgUserId,
                    folderId: "attached-meeting-folder",
                },
                { itemId: mailId, userId: ALICE, folderId: root.id },
            ]);
        await db().insert(meetingAgendas).values({
            id: "attached-agenda",
            userId: orgUserId,
            meetingItemId: meetingId,
            recordingItemId: SHARED,
            state: "held",
        });
        const [fact] = await db()
            .insert(knowledgeFacts)
            .values({
                userId: orgUserId,
                subjectPersonId: colleague,
                subjectKey: `p:${colleague}`,
                relationKey: "role",
                objectKey: "l:attached-meeting",
                objectLiteral: encryptText("Role from the attached meeting"),
                origin: "recording",
            })
            .returning({ id: knowledgeFacts.id });
        await db()
            .insert(knowledgeFactEvidence)
            .values({
                factId: fact.id,
                userId: orgUserId,
                itemId: meetingId,
                transcriptRevision: 0,
                segmentIndex: 0,
                charStart: 0,
                charEnd: evidenceQuote.length,
                quote: encryptText(evidenceQuote),
            });
        await db()
            .insert(mailMessages)
            .values({
                id: mailId,
                userId: ALICE,
                receivedAt: new Date(),
                rawHash: "7".repeat(64),
                sizeBytes: 120,
                senderVerified: true,
                auth: encryptJsonField({}),
            });
        await db()
            .insert(mailContents)
            .values({
                itemId: mailId,
                userId: ALICE,
                parserVersion: 1,
                segments: encryptJsonField([
                    { text: quoteText, role: "quoted", knownItemId: meetingId },
                ]),
            });

        for (const publishedOnly of [true, false]) {
            const zip = await archive({
                kind: "organization",
                orgUserId,
                ...(publishedOnly ? { publishedOnly: true } : {}),
            });
            const included = !publishedOnly || folderKind === "open";
            const expectedMeetingId = included ? meetingId : null;
            const expectedTitle = included ? meetingTitle : "Meeting";
            expect.soft(zip.json("meetings/agendas.json")).toContainEqual(
                expect.objectContaining({
                    id: "attached-agenda",
                    recordingItemId: SHARED,
                    meetingItemId: expectedMeetingId,
                    title: expectedTitle,
                }),
            );
            const mailPath = [...zip.files.keys()].find((path) =>
                path.endsWith(`_${mailId}/mail.json`),
            );
            expect(mailPath).toBeDefined();
            expect.soft(zip.json(mailPath ?? "").segments).toEqual([
                expect.objectContaining({
                    text: quoteText,
                    knownItemId: expectedMeetingId,
                }),
            ]);
            if (included) {
                expect
                    .soft(zip.json("knowledge/facts.json").evidence)
                    .toContainEqual(
                        expect.objectContaining({
                            recordingId: meetingId,
                            quote: evidenceQuote,
                        }),
                    );
            } else {
                expect.soft(zip.files.has("knowledge/facts.json")).toBe(false);
                const contents = [...zip.files.keys(), zip.text].join("\n");
                expect.soft(contents).not.toContain(meetingId);
                expect.soft(contents).not.toContain(meetingTitle);
                expect.soft(contents).not.toContain(evidenceQuote);
            }
        }
    });

    it("uses one snapshot across mail withdrawal and recording publication", async () => {
        const [root] = await db()
            .select()
            .from(recordingFolders)
            .where(eq(recordingFolders.userId, orgUserId));
        await db()
            .insert(processingProfiles)
            .values({
                id: "snapshot-profile",
                ownerUserId: orgUserId,
                scope: "organization",
                channel: "audio",
                name: encryptText("Snapshot profile"),
                currentRevisionId: "snapshot-current",
                createdBy: orgUserId,
                updatedBy: orgUserId,
            });
        await db()
            .insert(processingProfileRevisions)
            .values(
                ["snapshot-current", "snapshot-included", "snapshot-late"].map(
                    (id) => ({
                        id,
                        profileId: "snapshot-profile",
                        createdBy: orgUserId,
                        settings: encryptText(
                            JSON.stringify(defaultProfileSettings("audio")),
                        ),
                    }),
                ),
            );
        await db()
            .update(transcriptions)
            .set({ profileRevisionId: "snapshot-included" })
            .where(eq(transcriptions.id, sharedTranscript));
        await db()
            .update(transcriptions)
            .set({ profileRevisionId: "snapshot-late" })
            .where(eq(transcriptions.recordingId, PRIVATE_ALICE));
        await db()
            .insert(chatterItems)
            .values({
                id: "snapshot-mail",
                userId: ALICE,
                kind: "mail",
                title: encryptText("Snapshot mail"),
                occurredAt: new Date(),
            });
        await db()
            .insert(mailMessages)
            .values({
                id: "snapshot-mail",
                userId: ALICE,
                rawHash: "b".repeat(64),
                receivedAt: new Date(),
                sizeBytes: 120,
                auth: encryptJsonField({}),
                senderVerified: true,
            });
        await db().insert(recordingFolderAssignments).values({
            itemId: "snapshot-mail",
            userId: ALICE,
            folderId: root.id,
        });
        await db()
            .insert(aiEnhancements)
            .values({
                itemId: "snapshot-mail",
                userId: ALICE,
                summary: encryptText("Published snapshot summary"),
                provider: "test",
                model: "test",
            });
        const intercepted = new Set<string>();
        const original = PostgresJsPreparedQuery.prototype.execute;
        const query = vi
            .spyOn(PostgresJsPreparedQuery.prototype, "execute")
            .mockImplementation(async function (
                this: PostgresJsPreparedQuery<{
                    execute: unknown;
                    all: unknown;
                    values: unknown;
                }>,
                parameters,
            ) {
                const rows = await original.call(this, parameters);
                const statement = this.getQuery().sql;
                if (
                    !intercepted.has("recordings") &&
                    statement.includes(
                        'from "recordings" inner join "chatter_items"',
                    ) &&
                    statement.includes('inner join "users"')
                ) {
                    intercepted.add("recordings");
                    await db().insert(recordingFolderAssignments).values({
                        itemId: PRIVATE_ALICE,
                        userId: ALICE,
                        folderId: root.id,
                    });
                }
                if (
                    !intercepted.has("mail") &&
                    statement.includes(
                        'from "chatter_items" inner join "mail_messages"',
                    )
                ) {
                    intercepted.add("mail");
                    await db().transaction(async (writer) => {
                        await writer
                            .delete(recordingFolderAssignments)
                            .where(
                                eq(
                                    recordingFolderAssignments.itemId,
                                    "snapshot-mail",
                                ),
                            );
                        await writer
                            .update(aiEnhancements)
                            .set({
                                summary: encryptText("Never published summary"),
                            })
                            .where(eq(aiEnhancements.itemId, "snapshot-mail"));
                    });
                }
                return rows;
            });
        try {
            const zip = await archive({
                kind: "organization",
                orgUserId,
                publishedOnly: true,
            });

            expect(intercepted).toEqual(new Set(["recordings", "mail"]));
            expect.soft(zip.text).toContain("Published snapshot summary");
            expect.soft(zip.text).not.toContain("Never published summary");
            expect.soft(zip.text).not.toContain(PRIVATE_ALICE);
            expect
                .soft(
                    zip
                        .json("profiles/profiles.json")
                        .revisions.map((row: { id: string }) => row.id)
                        .sort(),
                )
                .toEqual(["snapshot-current", "snapshot-included"]);
            const recordingId = zip.json("manifest.json").recordings[0].id;
            const transcripts =
                [...zip.files.keys()].find((path) =>
                    path.endsWith("/transcripts.json"),
                ) ?? "";
            expect.soft(zip.json(transcripts)).toContainEqual(
                expect.objectContaining({
                    recordingId,
                    profileRevisionId: "snapshot-included",
                }),
            );
        } finally {
            query.mockRestore();
        }
    });

    it("keeps local backups under the signed-in account", async () => {
        const request = (view: string) =>
            new Request(`https://app.example.test/api/backup${view}`, {
                method: "POST",
            });
        sessionUser.id = ALICE;
        expect((await startBackup(request("?view=org"))).status).toBe(403);
        expect((await startBackup(request(""))).status).toBe(202);
        sessionUser.id = orgUserId;
        expect((await startBackup(request("?view=org"))).status).toBe(202);

        const rows = await db().select().from(exportJobs);
        expect(rows).toHaveLength(2);
        expect(rows).toEqual(
            expect.arrayContaining([
                expect.objectContaining({
                    userId: ALICE,
                    requestedByUserId: null,
                }),
                expect.objectContaining({
                    userId: orgUserId,
                    requestedByUserId: null,
                }),
            ]),
        );
    });

    it("lets only the account that made an archive download it", async () => {
        const completed = (userId: string) =>
            db()
                .insert(exportJobs)
                .values({
                    userId,
                    status: "completed",
                    storageKey: `exports/${userId}/job.zip`,
                    completedAt: new Date(),
                })
                .returning({ id: exportJobs.id })
                .then((rows) => rows[0]?.id ?? "");
        const orgJob = await completed(orgUserId);
        const aliceJob = await completed(ALICE);
        const download = (jobId: string) =>
            downloadBackup(
                new Request(
                    `https://app.example.test/api/backup/${jobId}/download`,
                ),
                { params: Promise.resolve({ jobId }) },
            );

        sessionUser.id = ALICE;
        expect((await download(orgJob)).status).toBe(404);
        sessionUser.id = BRAVO;
        expect((await download(aliceJob)).status).toBe(404);
        expect((await download(orgJob)).status).toBe(404);
        sessionUser.id = orgUserId;
        expect((await download(aliceJob)).status).toBe(404);
    });

    it("keeps local Organization account history separate from delegated jobs", async () => {
        const [delegated] = await db()
            .insert(exportJobs)
            .values({
                userId: orgUserId,
                requestedByUserId: ALICE,
                status: "completed",
            })
            .returning();
        const [full] = await db()
            .insert(exportJobs)
            .values({
                userId: orgUserId,
                status: "completed",
            })
            .returning();
        sessionUser.id = orgUserId;
        const url = "https://app.example.test/api/backup";
        const listing = await listBackups(new Request(url));
        expect(await listing.json()).toMatchObject({ jobs: [{ id: full.id }] });
        const response = await pollBackup(
            new Request(`${url}/${delegated.id}`),
            {
                params: Promise.resolve({ jobId: delegated.id }),
            },
        );
        expect(response.status).toBe(404);
    });

    it("assigns publication-scoped claim tokens to delegated jobs only", async () => {
        const [delegated] = await db()
            .insert(exportJobs)
            .values({ userId: orgUserId, requestedByUserId: ALICE })
            .returning();
        const [delegatedClaim] = await claimPendingExportJobs(1);
        expect(delegatedClaim).toMatchObject({
            id: delegated.id,
            requestedByUserId: ALICE,
            claimToken: expect.stringMatching(
                new RegExp(`^${PUBLISHED_BACKUP_CLAIM_PREFIX}.+`),
            ),
        });

        await db()
            .update(exportJobs)
            .set({ status: "completed" })
            .where(eq(exportJobs.id, delegated.id));
        const [full] = await db()
            .insert(exportJobs)
            .values({ userId: orgUserId })
            .returning();
        const [fullClaim] = await claimPendingExportJobs(1);
        expect(fullClaim).toMatchObject({
            id: full.id,
            requestedByUserId: null,
            claimToken: expect.any(String),
        });
        expect(
            fullClaim.claimToken.startsWith(PUBLISHED_BACKUP_CLAIM_PREFIX),
        ).toBe(false);

        const claimToken = delegatedClaim.claimToken;
        expect(
            isPublishedBackupResult({
                ...delegated,
                claimToken,
                storageKey: `exports/${orgUserId}/${delegated.id}-${claimToken}.zip`,
            }),
        ).toBe(true);
        expect(
            isPublishedBackupResult({
                ...delegated,
                claimToken,
                storageKey: `exports/${orgUserId}/${full.id}-${fullClaim.claimToken}.zip`,
            }),
        ).toBe(false);
    });

    it("waits for a delegated build without counting it as a full scheduled backup", async () => {
        await db()
            .update(userSettings)
            .set({ backupFrequency: "daily" })
            .where(eq(userSettings.userId, orgUserId));
        const [delegated] = await db()
            .insert(exportJobs)
            .values({ userId: orgUserId, requestedByUserId: ALICE })
            .returning({ id: exportJobs.id });
        expect(await listUsersDueForScheduledBackup(10)).toEqual([]);

        await db()
            .update(exportJobs)
            .set({ status: "completed" })
            .where(eq(exportJobs.id, delegated.id));
        expect(await listUsersDueForScheduledBackup(10)).toEqual([
            { userId: orgUserId, frequency: "daily" },
        ]);

        await db().insert(exportJobs).values({
            userId: orgUserId,
            status: "completed",
        });
        expect(await listUsersDueForScheduledBackup(10)).toEqual([]);
    });
    it("reports progress for each missing audio object in a published library", async () => {
        const [root] = await db()
            .select({ id: recordingFolders.id })
            .from(recordingFolders)
            .where(eq(recordingFolders.userId, orgUserId));
        const count = 64;
        const ids = Array.from(
            { length: count - 1 },
            (_, index) => `missing-audio-${index}`,
        );
        for (const id of ids) await recording(id, ALICE, "Published recording");
        await db()
            .insert(recordingFolderAssignments)
            .values(
                ids.map((itemId) => ({
                    itemId,
                    userId: ALICE,
                    folderId: root.id,
                })),
            );

        const storage = new ArchiveStorage();
        let progress = 0;
        const samples: number[] = [];
        vi.spyOn(storage, "exists").mockImplementation(async () => {
            samples.push(progress);
            return false;
        });
        const result = await buildAndUploadExportArchive({
            scope: { kind: "organization", orgUserId, publishedOnly: true },
            sourceStorage: storage,
            mailStorage: storage,
            destinationStorage: storage,
            storageKey: "exports/archive.zip",
            onProgress: () => {
                progress++;
            },
        });
        expect(result.recordingCount).toBe(count);
        expect(samples).toHaveLength(count);
        expect(
            samples.slice(1).map((sample, index) => sample - samples[index]),
        ).toEqual(Array(count - 1).fill(1));
    });

    it("archives a published library over the driver's bind parameter limit", async () => {
        const [root] = await db()
            .select({ id: recordingFolders.id })
            .from(recordingFolders)
            .where(eq(recordingFolders.userId, orgUserId));
        const count = 65_535;
        await db().execute(sql`
            with items as (
                insert into chatter_items (id, user_id, kind, title, occurred_at)
                select 'capacity-' || n, ${ALICE}, 'audio', ${encryptText("Published capacity fixture")}, now()
                from generate_series(1, ${count}::int) as n
                returning id, user_id
            ), audio as (
                insert into recordings (id, user_id, device_sn, plaud_file_id, duration,
                    end_time, filesize, file_md5, storage_type, storage_path, plaud_version, audio_reaped_at)
                select id, user_id, 'local', id, 1000, now(), 32, repeat('0', 32), 'local', id || '.mp3', '1', now()
                from items returning id, user_id
            )
            insert into recording_folder_assignments (recording_id, user_id, folder_id)
            select id, user_id, ${root.id} from audio
        `);
        const storage = new ArchiveStorage();
        const result = await buildAndUploadExportArchive({
            scope: { kind: "organization", orgUserId, publishedOnly: true },
            sourceStorage: storage,
            mailStorage: storage,
            destinationStorage: storage,
            storageKey: "exports/archive.zip",
        });
        expect(result.recordingCount).toBe(count + 1);
        expect(result.fileSize).toBe(storage.uploaded.length);
        const zip = await unzipper.Open.buffer(storage.uploaded);
        const manifest = zip.files.find(
            (entry) => entry.path === "manifest.json",
        );
        expect(manifest).toBeDefined();
        const { recordings: entries } = JSON.parse(
            (await manifest?.buffer())?.toString("utf-8") ?? "{}",
        );
        expect(entries).toHaveLength(count + 1);
        expect(entries).toContainEqual(
            expect.objectContaining({ id: "capacity-65535" }),
        );
    }, 120_000);
});

/** Captures the archive; no recording's audio is there. */
class ArchiveStorage implements StorageProvider {
    uploaded = Buffer.alloc(0);
    async uploadFile(key: string): Promise<string> {
        return key;
    }
    async downloadFile(): Promise<Buffer> {
        throw new Error("not found");
    }
    async downloadStream(): Promise<Readable> {
        throw new Error("not found");
    }
    openRead = vi.fn<StorageProvider["openRead"]>();
    async getObjectSize(): Promise<number> {
        throw new Error("not found");
    }
    async uploadStream(key: string, stream: Readable): Promise<string> {
        const chunks: Buffer[] = [];
        for await (const chunk of stream) {
            chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
        }
        this.uploaded = Buffer.concat(chunks);
        return key;
    }
    async exists(): Promise<boolean> {
        return false;
    }
    async getSignedUrl(): Promise<string> {
        return "";
    }
    async deleteFile(): Promise<void> {}
    async testConnection(): Promise<boolean> {
        return true;
    }
}
