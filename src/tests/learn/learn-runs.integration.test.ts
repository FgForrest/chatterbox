/**
 * Learn runs against a real PostgreSQL: what happens to them when their
 * transcript is rewritten, and when their recording leaves the
 * Organization.
 *
 * Skipped unless `TEST_DATABASE_URL` points at a PostgreSQL the harness may
 * create scratch databases on.
 */

import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Readable } from "node:stream";
import { and, eq, sql } from "drizzle-orm";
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
import { deleteUser } from "@/db/queries/account-deletion";
import {
    claimDueJobs,
    completeJob,
    heartbeatJob,
} from "@/db/queries/async-jobs";
import type * as LearnMemoryQueries from "@/db/queries/learn-seen-names";
import {
    listLearnNameSightings,
    lockLearnNameSightingsInTx,
    upsertLearnSeenNamesInTx,
} from "@/db/queries/learn-seen-names";
import { removeLearnSeenSourcesInTx } from "@/db/queries/learn-seen-sources";
import * as speakerHistory from "@/db/queries/learn-speaker-history";
import { recentLearnSpeakers } from "@/db/queries/learn-speaker-history";
import {
    apiCredentials,
    asyncJobs,
    chatterItems,
    itemProcessing,
    knowledgeAliases,
    knowledgeFacts,
    learnDismissals,
    learnReviewItems,
    learnRuns,
    learnSeenNames,
    recordingFolderAssignments,
    recordingFolders,
    transcriptCorrections,
    transcriptions,
    transcriptSpeakers,
    users,
} from "@/db/schema";
import {
    releaseAutoLearnHold,
    startAutomaticLearn,
} from "@/lib/learn/auto-learn";
import {
    createMigratedTestDatabase,
    getTestDatabaseUrl,
    type TestPostgresDatabase,
} from "@/tests/integration/postgres";

const { dbProxy, dbRef, mockEnv } = vi.hoisted(() => {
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
        mockEnv: {
            SELF_HOST_MODE: "shared",
            ORG_ACCOUNT_EMAIL: "org@example.test",
            ORG_ACCOUNT_PASSWORD: "organization-password",
            ENCRYPTION_KEY:
                "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
            BETTER_AUTH_SECRET: "test-secret-test-secret-test-secret-00",
            DATABASE_URL: "postgres://unused",
            AUTO_SUMMARY_RATE_LIMIT_PER_HOUR: 20,
        },
    };
});

vi.mock("@/db", () => ({ db: dbProxy, sqlClient: null }));
vi.mock("@/lib/env", () => ({ env: mockEnv }));
vi.mock("@/lib/folder-exports/jobs", () => ({
    enqueueExportPlansForUser: vi.fn().mockResolvedValue(undefined),
}));
vi.mock("@/lib/sharing/notify", () => ({ notifyItemChanged: vi.fn() }));
vi.mock("@/lib/jobs/nudge", () => ({ nudge: vi.fn() }));

const { createCompletion } = vi.hoisted(() => ({
    createCompletion: vi.fn(),
}));
vi.mock("openai", async (importOriginal) => {
    const actual = await importOriginal<typeof import("openai")>();
    return {
        ...actual,
        OpenAI: class {
            chat = { completions: { create: createCompletion } };
        },
    };
});

// Runs once, just before the next read of the vocabulary: in the handler,
// the one that builds the final frame, after the knowledge view was read.
const { beforeVocabulary } = vi.hoisted(() => ({
    beforeVocabulary: { current: null as null | (() => Promise<void>) },
}));
const { afterSightings } = vi.hoisted(() => ({
    afterSightings: { current: null as null | (() => Promise<void>) },
}));
vi.mock("@/db/queries/learn-seen-names", async (importOriginal) => {
    const actual = await importOriginal<typeof LearnMemoryQueries>();
    return {
        ...actual,
        listLearnNameSightings: async (
            ...args: Parameters<typeof actual.listLearnNameSightings>
        ) => {
            const sightings = await actual.listLearnNameSightings(...args);
            const hook = afterSightings.current;
            afterSightings.current = null;
            if (hook) await hook();
            return sightings;
        },
    };
});
vi.mock("@/lib/knowledge/vocabulary", async (importOriginal) => {
    const actual =
        await importOriginal<typeof import("@/lib/knowledge/vocabulary")>();
    return {
        ...actual,
        vocabularyVisibleTo: async (
            ...args: Parameters<typeof actual.vocabularyVisibleTo>
        ) => {
            const hook = beforeVocabulary.current;
            beforeVocabulary.current = null;
            if (hook) await hook();
            return actual.vocabularyVisibleTo(...args);
        },
    };
});

vi.mock("@/lib/storage/factory", () => {
    const createStorage = vi.fn().mockReturnValue({
        deleteFile: vi.fn().mockResolvedValue(undefined),
    });
    return {
        createMediaStorage: createStorage,
        createPlainStorage: createStorage,
    };
});

// Runs once, right after a request was authorized: a change landing there.
const { afterAuthorize } = vi.hoisted(() => ({
    afterAuthorize: { current: null as null | (() => Promise<void>) },
}));
vi.mock("@/lib/sharing/access", async (importOriginal) => {
    const actual =
        await importOriginal<typeof import("@/lib/sharing/access")>();
    return {
        ...actual,
        requireRecordingView: async (
            ...args: Parameters<typeof actual.requireRecordingView>
        ) => {
            const access = await actual.requireRecordingView(...args);
            const hook = afterAuthorize.current;
            afterAuthorize.current = null;
            if (hook) await hook();
            return access;
        },
    };
});

vi.mock("@/lib/auth-server", async () => {
    const { AppError, ErrorCode } =
        await vi.importActual<typeof import("@/lib/errors")>("@/lib/errors");
    const { withSessionActor } = await vi.importActual<
        typeof import("@/tests/helpers/session-actor")
    >("@/tests/helpers/session-actor");
    return withSessionActor({
        requireApiSession: vi.fn(async (request: Request) => {
            const id = request.headers.get("x-test-user");
            if (!id) {
                throw new AppError(
                    ErrorCode.AUTH_SESSION_MISSING,
                    "Unauthorized",
                    401,
                );
            }
            return { user: { id, email: `${id}@example.test` } };
        }),
    });
});

import { GET as getPending } from "@/app/api/learn/pending/route";
import { DELETE as deleteCorrectionRoute } from "@/app/api/recordings/[id]/corrections/[correctionId]/route";
import { GET as getCorrectionsRoute } from "@/app/api/recordings/[id]/corrections/route";
import { POST as shareRoute } from "@/app/api/recordings/[id]/folders/route";
import {
    GET as getLearnRoute,
    POST as postLearnRoute,
} from "@/app/api/recordings/[id]/learn/route";
import { GET as getMarkdownRoute } from "@/app/api/recordings/[id]/markdown/[kind]/route";
import { POST as postFinishRoute } from "@/app/api/recordings/[id]/review/finish/route";
import { PATCH as patchItemRoute } from "@/app/api/recordings/[id]/review/items/[itemId]/route";
import { GET as getReviewRoute } from "@/app/api/recordings/[id]/review/route";
import { DELETE as deleteRecordingRoute } from "@/app/api/recordings/[id]/route";
import { GET as getSummaryRoute } from "@/app/api/recordings/[id]/summary/route";
import * as transactionRetry from "@/lib/deadlock-retry";
import { encrypt } from "@/lib/encryption";
import {
    decryptJsonField,
    decryptText,
    encryptJsonField,
    encryptText,
} from "@/lib/encryption/fields";
import { buildAndUploadExportArchive } from "@/lib/export/build-archive";
import { getRecordingMarkdownDocument } from "@/lib/export/document-sidecars";
import {
    addRecordingToFolder,
    createFolder,
    removeRecordingFromFolder,
    unshareRecording,
} from "@/lib/folders/folders";
import { changeFolderRestriction } from "@/lib/folders/restricted-folders";
import { listCorrections } from "@/lib/knowledge/corrections";
import { createEntity, deleteEntity } from "@/lib/knowledge/entities";
import { confirmManualFact } from "@/lib/knowledge/facts";
import { knowledgeStore } from "@/lib/knowledge/knowledge-loader";
import * as orgPeople from "@/lib/knowledge/org-people";
import {
    createPerson,
    deletePerson,
    mergePeople,
} from "@/lib/knowledge/people";
import { bumpScopeInTx } from "@/lib/knowledge/scope-generation";
import {
    bumpVocabularyVersionInTx,
    createOrgType,
    createPrivateType,
    type NewTypeSpec,
    seedCoreVocabulary,
} from "@/lib/knowledge/vocabulary";
import { learnFingerprintHmac } from "@/lib/learn/fingerprint-hmac";
import { learnJobHandler } from "@/lib/learn/learn-job-handler";
import { llmRendering } from "@/lib/learn/llm-input";
import {
    pendingReviewCount,
    recordingsNeedingReview,
    reviewQueue,
} from "@/lib/learn/pending";
import {
    decideReviewItem,
    finishReview,
    forgetDismissals,
    loadReview,
} from "@/lib/learn/review";
import { measureSpeakerCandidates } from "@/lib/learn/speaker-measurement";
import { readSpeakerMeasurementArchive } from "@/lib/learn/speaker-measurement-archive";
import { newRecordFingerprint } from "@/lib/learn/validate-new-records";
import { ensureOrgAccount } from "@/lib/org/account";
import { pipelineAdvanceJobHandler } from "@/lib/pipeline/advance-job";
import { updatePhaseInTx } from "@/lib/pipeline/state";
import { BUILTIN_PROMPTS_VERSION } from "@/lib/profiles/prompts";
import { resolveDefaultProfile } from "@/lib/profiles/resolve";
import { deletePersonalProfile, updateProfile } from "@/lib/profiles/store";
import { eraseLearnResults } from "@/lib/recordings/erase";
import { requireRecordingView } from "@/lib/sharing/access";
import { notifyItemChanged } from "@/lib/sharing/notify";
import type { StorageProvider } from "@/lib/storage/types";
import { generateSummaryForRecording } from "@/lib/summary/generate-summary";
import { upsertTranscription } from "@/lib/transcription/persist";
import type { TranscriptTurn } from "@/lib/transcription/turns";
import { acceptCorrection } from "@/tests/helpers/knowledge";
import { requestAdvance } from "@/tests/helpers/pipeline";
import { insertRecordings } from "@/tests/integration/items";
import { seedExistingPersonalProfiles } from "@/tests/integration/profile-fixtures";

const testDatabaseUrl = getTestDatabaseUrl();
const describeWithDatabase = testDatabaseUrl ? describe : describe.skip;

const OWNER = "user-owner";
const BOB = "user-bob";
const REC = "rec-learn";
const TURNS: TranscriptTurn[] = [
    { speaker: "speaker_0", startMs: 0, endMs: 5_000, text: "Dobrý den." },
];

describeWithDatabase("Learn runs (PostgreSQL)", () => {
    let database: TestPostgresDatabase | null = null;
    let orgUserId = "";
    let transcriptId = "";

    function db() {
        if (!database) throw new Error("test database was not initialized");
        return database.db;
    }

    beforeAll(async () => {
        database = await createMigratedTestDatabase(
            testDatabaseUrl ?? "",
            "learn_runs",
        );
        dbRef.current = database.db as unknown as Record<PropertyKey, unknown>;
    }, 120_000);

    afterAll(async () => {
        dbRef.current = null;
        await database?.dispose();
    }, 30_000);

    beforeEach(async () => {
        await db().delete(users);
        await db()
            .insert(users)
            .values([
                { id: OWNER, email: "o@example.test" },
                { id: BOB, email: "b@example.test" },
            ]);
        orgUserId = (await ensureOrgAccount()) ?? "";
        await insertRecordings(db(), {
            id: REC,
            userId: OWNER,
            deviceSn: "SN-1",
            plaudFileId: "plaud-1",
            filename: encryptText("Weekly"),
            duration: 5_000,
            startTime: new Date("2026-09-01T10:00:00Z"),
            endTime: new Date("2026-09-01T10:00:05Z"),
            filesize: 11,
            fileMd5: "0".repeat(32),
            storageType: "local",
            storagePath: `${OWNER}/rec.mp3`,
            plaudVersion: "1",
        });
        const [transcript] = await db()
            .insert(transcriptions)
            .values({
                recordingId: REC,
                userId: OWNER,
                text: encryptText(TURNS[0]?.text ?? ""),
                turns: encryptJsonField(TURNS),
                provider: "openai",
                model: "gpt-4o-transcribe-diarize",
                source: "riffado",
            })
            .returning({ id: transcriptions.id });
        transcriptId = transcript?.id ?? "";
        await db().insert(transcriptSpeakers).values({
            userId: OWNER,
            transcriptionId: transcriptId,
            label: "speaker_0",
            personId: null,
            source: "user",
            status: "confirmed",
            markedUnknown: true,
            confirmedByUserId: OWNER,
        });
    });

    function run(
        view: "private" | "org",
        status: "queued" | "running" | "ready" | "finished",
    ) {
        return db()
            .insert(learnRuns)
            .values({
                userId: OWNER,
                scopeUserId: view === "org" ? orgUserId : OWNER,
                itemId: REC,
                transcriptionId: transcriptId,
                view,
                actorUserId: view === "org" ? orgUserId : OWNER,
                trigger: "manual",
                transcriptRevision: 0,
                vocabularyVersion: 0,
                status,
            })
            .returning({ id: learnRuns.id })
            .then((rows) => rows[0]?.id ?? "");
    }

    const statusOf = async (id: string) =>
        (
            await db()
                .select({ status: learnRuns.status })
                .from(learnRuns)
                .where(eq(learnRuns.id, id))
        )[0]?.status;

    async function setAutomaticSummary({
        correctAfterLearn,
        automaticLearn,
        ownerUserId = OWNER,
    }: {
        correctAfterLearn?: boolean;
        automaticLearn?: boolean;
        ownerUserId?: string;
    } = {}): Promise<void> {
        await seedExistingPersonalProfiles(ownerUserId, mockEnv);
        const resolved = await resolveDefaultProfile(ownerUserId, "audio");
        const settings = resolved.settings;
        if (!("transcribe" in settings.steps)) {
            throw new Error("audio profile");
        }
        await updateProfile({
            ownerUserId,
            profileId: resolved.profile.id,
            actor: {
                kind: "user",
                actorId: ownerUserId,
                issuer: null,
                subject: null,
                capabilities: new Set(["use", "org.curate"]),
                clientId: null,
                clientPermissions: new Set(),
                verifiedAt: null,
            },
            expectedVersion: resolved.profile.version,
            settings: {
                ...settings,
                steps: {
                    ...settings.steps,
                    summary: {
                        ...settings.steps.summary,
                        automatic: true,
                    },
                    learn: {
                        ...settings.steps.learn,
                        ...(automaticLearn === undefined
                            ? {}
                            : { automatic: automaticLearn }),
                        ...(correctAfterLearn === undefined
                            ? {}
                            : { correctAfterLearn }),
                    },
                },
            },
        });
    }

    it("supersedes the pending runs of a transcript that is rewritten, and leaves finished ones", async () => {
        const queued = await run("private", "queued");
        const ready = await run("private", "ready");
        const finished = await run("private", "finished");

        await upsertTranscription({
            userId: OWNER,
            recordingId: REC,
            text: "Dobrý den všem.",
            detectedLanguage: "cs",
            source: "riffado",
            provider: "openai",
            model: "gpt-4o-transcribe-diarize",
            turns: [
                { ...(TURNS[0] as TranscriptTurn), text: "Dobrý den všem." },
            ],
        });

        expect(await statusOf(queued)).toBe("superseded");
        expect(await statusOf(ready)).toBe("superseded");
        expect(await statusOf(finished)).toBe("finished");
    });

    it("takes the Organization's dismissals with the recording even when no transcript is left", async () => {
        const [root] = await db()
            .select({ id: recordingFolders.id })
            .from(recordingFolders)
            .where(eq(recordingFolders.userId, orgUserId));
        await addRecordingToFolder({
            userId: OWNER,
            recordingId: REC,
            folderId: root?.id ?? "",
        });
        await db().insert(learnDismissals).values({
            userId: orgUserId,
            itemId: REC,
            fingerprintHmac: "f",
        });
        const time = "2026-09-01T10:00:00.000Z";
        const name = {
            name: "Velnatrix",
            kind: "entity",
            typeKey: "product",
        } as const;
        const sighting = { firstSeenAt: time, lastSeenAt: time };
        await db().transaction(async (tx) => {
            await upsertLearnSeenNamesInTx(tx, orgUserId, [
                { ...name, itemSources: { [REC]: { org: sighting } } },
            ]);
            await upsertLearnSeenNamesInTx(tx, OWNER, [
                { ...name, itemSources: { [REC]: { private: sighting } } },
            ]);
        });
        await db().delete(transcriptions);

        await unshareRecording(OWNER, REC, { withdraw: true });

        expect(await db().select().from(learnDismissals)).toEqual([]);
        expect(await db().select().from(learnSeenNames)).toMatchObject([
            {
                userId: OWNER,
                seenCount: 1,
                firstItemId: REC,
                firstView: "private",
            },
        ]);
    });

    it("takes every dismissal with a deleted recording, whose tombstone stays", async () => {
        await db()
            .insert(learnDismissals)
            .values([
                { userId: OWNER, itemId: REC, fingerprintHmac: "a" },
                { userId: orgUserId, itemId: REC, fingerprintHmac: "b" },
            ]);
        const deleted = await deleteRecordingRoute(
            new Request(`http://localhost/api/recordings/${REC}`, {
                method: "DELETE",
                headers: { "x-test-user": OWNER },
            }),
            { params: Promise.resolve({ id: REC }) },
        );
        expect(deleted.status).toBe(200);
        expect(await db().select().from(learnDismissals)).toEqual([]);
    });

    it.each([
        "restricting",
        "removing",
    ] as const)("%s the final open Organization placement keeps only private sightings", async (operation) => {
        const [root] = await db()
            .select({ id: recordingFolders.id })
            .from(recordingFolders)
            .where(eq(recordingFolders.userId, orgUserId));
        const { id: folderId } = await createFolder({
            userId: orgUserId,
            parentId: root?.id ?? "",
            name: "Planning",
            canCurate: true,
        });
        await addRecordingToFolder({
            userId: OWNER,
            recordingId: REC,
            folderId,
        });
        const time = "2026-09-01T10:00:00.000Z";
        const name = {
            name: "Velmora",
            kind: "entity",
            typeKey: "product",
        } as const;
        const sighting = { firstSeenAt: time, lastSeenAt: time };
        await db().transaction(async (tx) => {
            await upsertLearnSeenNamesInTx(tx, orgUserId, [
                { ...name, itemSources: { [REC]: { org: sighting } } },
            ]);
            await upsertLearnSeenNamesInTx(tx, OWNER, [
                { ...name, itemSources: { [REC]: { private: sighting } } },
            ]);
        });

        if (operation === "restricting") {
            await changeFolderRestriction(orgUserId, folderId, "restrict");
        } else {
            await expect(
                removeRecordingFromFolder({
                    userId: OWNER,
                    recordingId: REC,
                    folderId,
                    withdraw: true,
                }),
            ).resolves.toBe("unshared");
        }

        expect(await db().select().from(learnSeenNames)).toMatchObject([
            {
                userId: OWNER,
                seenCount: 1,
                itemSources: { [REC]: { private: sighting } },
            },
        ]);
    });

    it("merges overlapping writes and keeps other sightings when an account is deleted", async () => {
        const secondItem = "another-mail";
        const firstSeenAt = "2026-09-01T10:00:00.000Z";
        const lastSeenAt = "2026-09-02T10:00:00.000Z";
        await db()
            .insert(chatterItems)
            .values({
                id: secondItem,
                userId: BOB,
                kind: "mail",
                title: encryptText("Later mail"),
                occurredAt: new Date(lastSeenAt),
            });
        const names = ["Talvenix", "Velnatrix"].map((name) => ({
            name,
            kind: "entity" as const,
            typeKey: "product",
        }));
        const onItem = (itemId: string, time: string) => ({
            [itemId]: { org: { firstSeenAt: time, lastSeenAt: time } },
        });
        await Promise.all([
            db().transaction((tx) =>
                upsertLearnSeenNamesInTx(
                    tx,
                    orgUserId,
                    names.map((name) => ({
                        ...name,
                        itemSources: onItem(REC, firstSeenAt),
                    })),
                ),
            ),
            db().transaction((tx) =>
                upsertLearnSeenNamesInTx(
                    tx,
                    orgUserId,
                    [...names].reverse().map((name) => ({
                        ...name,
                        itemSources: onItem(secondItem, lastSeenAt),
                    })),
                ),
            ),
        ]);
        await db().transaction((tx) =>
            upsertLearnSeenNamesInTx(tx, OWNER, [
                {
                    name: "Serivon",
                    kind: "entity",
                    typeKey: "product",
                    itemSources: {
                        [REC]: {
                            private: { firstSeenAt, lastSeenAt: firstSeenAt },
                        },
                    },
                },
            ]),
        );
        expect(
            await db()
                .select()
                .from(learnSeenNames)
                .where(eq(learnSeenNames.userId, orgUserId)),
        ).toMatchObject(
            names.map(() => ({
                seenCount: 2,
                firstItemId: REC,
                lastItemId: secondItem,
            })),
        );
        expect(await deleteUser(OWNER)).toBe(true);
        expect(await db().select().from(learnSeenNames)).toMatchObject(
            names.map(() => ({
                userId: orgUserId,
                seenCount: 1,
                firstItemId: secondItem,
                lastItemId: secondItem,
            })),
        );
    });

    it("takes the Organization's runs, and what they proposed, with the recording when it leaves", async () => {
        const [root] = await db()
            .select({ id: recordingFolders.id })
            .from(recordingFolders)
            .where(eq(recordingFolders.userId, orgUserId));
        await addRecordingToFolder({
            userId: OWNER,
            recordingId: REC,
            folderId: root?.id ?? "",
        });
        const orgs = await run("org", "ready");
        await db()
            .insert(learnReviewItems)
            .values({
                runId: orgs,
                userId: orgUserId,
                kind: "fact",
                fingerprintHmac: "f",
                payload: encryptJsonField({ secret: "what the curator found" }),
            });

        await unshareRecording(OWNER, REC, { withdraw: true });

        expect(await statusOf(orgs)).toBeUndefined();
        expect(await db().select().from(learnReviewItems)).toEqual([]);
    });

    function learn(
        user: string,
        {
            view,
            method = "POST",
            source,
            itemId = REC,
        }: {
            view?: "org";
            method?: string;
            source?: "plaud";
            itemId?: string;
        } = {},
    ) {
        const query = new URLSearchParams({
            ...(view ? { view } : {}),
            ...(source ? { source } : {}),
        }).toString();
        const handler = method === "POST" ? postLearnRoute : getLearnRoute;
        return handler(
            new Request(
                `http://localhost/api/recordings/${itemId}/learn${query ? `?${query}` : ""}`,
                { method, headers: { "x-test-user": user } },
            ),
            { params: Promise.resolve({ id: itemId }) },
        );
    }

    const provider = (userId: string) =>
        db()
            .insert(apiCredentials)
            .values({
                userId,
                provider: "openai",
                apiKey: encrypt("key"),
                defaultModel: "gpt-4o-mini",
                isDefaultEnhancement: true,
            });

    async function share() {
        const [root] = await db()
            .select({ id: recordingFolders.id })
            .from(recordingFolders)
            .where(eq(recordingFolders.userId, orgUserId));
        await addRecordingToFolder({
            userId: OWNER,
            recordingId: REC,
            folderId: root?.id ?? "",
        });
    }

    async function prepareAutomaticLearn() {
        await setAutomaticSummary({ automaticLearn: true });
        await setAutomaticSummary({
            automaticLearn: true,
            ownerUserId: orgUserId,
        });
        await db().insert(recordingFolders).values({
            id: "learn-private-root",
            userId: OWNER,
            name: "Private",
            nameHash: "learn-private-root-hash",
            kind: "private",
        });
        await db().insert(recordingFolders).values({
            id: "learn-private-folder",
            userId: OWNER,
            parentId: "learn-private-root",
            name: "Learn",
            nameHash: "learn-private-folder-hash",
            kind: "custom",
        });
        await db().insert(recordingFolderAssignments).values({
            userId: OWNER,
            itemId: REC,
            folderId: "learn-private-folder",
        });
    }

    async function advance() {
        const profile = await resolveDefaultProfile(OWNER, "audio");
        await db()
            .update(itemProcessing)
            .set({
                profileId: profile.profile.id,
                profileRevisionId: profile.revisionId,
            })
            .where(
                and(
                    eq(itemProcessing.itemId, REC),
                    eq(itemProcessing.userId, OWNER),
                    eq(itemProcessing.view, "private"),
                ),
            );
        const [processing] = await db()
            .select()
            .from(itemProcessing)
            .where(
                and(
                    eq(itemProcessing.itemId, REC),
                    eq(itemProcessing.userId, OWNER),
                    eq(itemProcessing.view, "private"),
                ),
            );
        await db().transaction((tx) =>
            updatePhaseInTx(tx, REC, "private", OWNER, "categorize", {
                state: "done",
                reason: "categorized",
                generation: processing?.requestedGeneration ?? 0,
                at: new Date().toISOString(),
            }),
        );
        let processed = 0;
        for (let iteration = 0; iteration < 10; iteration++) {
            const [job] = await claimDueJobs("pipeline.advance", 1);
            if (!job) {
                expect(processed).toBeGreaterThan(0);
                return;
            }
            const result = await pipelineAdvanceJobHandler.run({
                userId: job.userId,
                jobId: job.id,
                payload: pipelineAdvanceJobHandler.parsePayload(job.payload),
                attempt: job.attempts,
                maxAttempts: job.maxAttempts,
                signal: new AbortController().signal,
                reportProgress: () => {},
            });
            expect(
                await completeJob({
                    jobId: job.id,
                    claimToken: job.claimToken,
                    result: result ?? null,
                }),
            ).toBe(true);
            processed++;
        }
        throw new Error("pipeline did not settle");
    }

    it("starts a run for its owner, with their chat provider, and joins it when asked again", async () => {
        const refused = await learn(OWNER);
        expect(refused.status).toBe(400);
        await expect(refused.json()).resolves.toMatchObject({
            code: "AI_PROVIDER_NOT_CONFIGURED",
        });

        await provider(OWNER);
        const started = await learn(OWNER);
        expect(started.status).toBe(202);
        const { runId, created } = (await started.json()) as {
            runId: string;
            created: boolean;
        };
        expect(created).toBe(true);
        const [row] = await db()
            .select()
            .from(learnRuns)
            .where(eq(learnRuns.id, runId));
        expect(row).toMatchObject({
            userId: OWNER,
            scopeUserId: OWNER,
            view: "private",
            status: "queued",
            transcriptionId: transcriptId,
            profileRevisionId: expect.any(String),
            builtinPromptsVersion: BUILTIN_PROMPTS_VERSION,
            payerUserId: OWNER,
            inputs: { contentId: transcriptId, contentRevision: 0 },
        });
        const jobs = await db()
            .select({
                kind: asyncJobs.kind,
                subjectId: asyncJobs.subjectId,
                payload: asyncJobs.payload,
            })
            .from(asyncJobs);
        expect(jobs).toEqual([
            { kind: "learn.run", subjectId: REC, payload: { runId } },
        ]);

        const again = await learn(OWNER);
        await expect(again.json()).resolves.toMatchObject({
            runId,
            created: false,
        });
        const listed = await learn(OWNER, { method: "GET" });
        await expect(listed.json()).resolves.toMatchObject({
            runs: [{ id: runId, source: "riffado", status: "queued" }],
        });
        // Nobody else sees it.
        expect((await learn(BOB, { method: "GET" })).status).toBe(404);
    });

    it("refuses a transcript without timings, or one the recording does not have", async () => {
        await provider(OWNER);
        await db()
            .update(transcriptions)
            .set({
                turns: encryptJsonField([
                    { ...(TURNS[0] as TranscriptTurn), startMs: 0, endMs: 0 },
                ]),
            })
            .where(eq(transcriptions.id, transcriptId));
        expect((await learn(OWNER)).status).toBe(400);
        expect((await learn(OWNER, { source: "plaud" })).status).toBe(400);
    });

    it("treats a run whose job is gone as dead: it blocks neither a new run nor sharing", async () => {
        await provider(OWNER);
        const first = (await (await learn(OWNER)).json()) as {
            runId: string;
        };
        // What a buried job leaves: the job failed, the run still running.
        await db()
            .update(learnRuns)
            .set({ status: "running" })
            .where(eq(learnRuns.id, first.runId));
        await db()
            .update(asyncJobs)
            .set({ status: "failed", completedAt: new Date() });

        const again = (await (await learn(OWNER)).json()) as {
            runId: string;
            created: boolean;
        };
        expect(again.created).toBe(true);
        expect(again.runId).not.toBe(first.runId);
        const [dead] = await db()
            .select({ status: learnRuns.status })
            .from(learnRuns)
            .where(eq(learnRuns.id, first.runId));
        expect(dead?.status).toBe("failed");

        // Its job gone too, the new one no longer holds the share either.
        await db()
            .update(asyncJobs)
            .set({ status: "failed", completedAt: new Date() });
        await expect(share()).resolves.toBeUndefined();
    });

    it("starts afresh after a rewrite superseded a run whose job still held the slot", async () => {
        await provider(OWNER);
        const first = (await (await learn(OWNER)).json()) as {
            runId: string;
        };
        await upsertTranscription({
            userId: OWNER,
            recordingId: REC,
            text: "Dobrý den všem.",
            detectedLanguage: "cs",
            source: "riffado",
            provider: "openai",
            model: "gpt-4o-transcribe-diarize",
            turns: [
                { ...(TURNS[0] as TranscriptTurn), text: "Dobrý den všem." },
            ],
        });
        const again = (await (await learn(OWNER)).json()) as {
            runId: string;
            created: boolean;
        };
        expect(again).toMatchObject({ created: true });
        expect(again.runId).not.toBe(first.runId);
        const jobs = await db()
            .select({ status: asyncJobs.status, payload: asyncJobs.payload })
            .from(asyncJobs);
        const pending = jobs
            .filter((job) => job.status === "pending")
            .map((job) => job.payload);
        expect(pending).toHaveLength(2);
        expect(pending).toEqual(
            expect.arrayContaining([
                { runId: again.runId },
                {
                    itemId: REC,
                    view: "private",
                    reason: "transcript",
                },
            ]),
        );
    });

    it.each([
        "queued",
        "running",
        "ready",
    ] as const)("cancels private %s Learn at share and lets the owner review Organization Learn", async (status) => {
        await provider(OWNER);
        await provider(orgUserId);
        const privateStarted = await learn(OWNER);
        const { runId: privateRunId } = (await privateStarted.json()) as {
            runId: string;
        };
        await db()
            .update(learnRuns)
            .set({ status })
            .where(eq(learnRuns.id, privateRunId));
        await db()
            .insert(learnReviewItems)
            .values({
                runId: privateRunId,
                userId: OWNER,
                kind: "fact",
                fingerprintHmac: "private",
                payload: encryptJsonField({ secret: "private finding" }),
            });
        await expect(share()).resolves.toBeUndefined();
        expect(await statusOf(privateRunId)).toBe("cancelled");
        expect((await learn(BOB, { view: "org" })).status).toBe(403);
        const ownerTry = await learn(OWNER);
        expect(ownerTry.status).toBe(202);
        const { runId } = (await ownerTry.json()) as { runId: string };
        const [row] = await db()
            .select()
            .from(learnRuns)
            .where(eq(learnRuns.id, runId));
        expect(row).toMatchObject({
            scopeUserId: orgUserId,
            view: "org",
            actorUserId: OWNER,
        });
        const curated = await learn(orgUserId, { view: "org" });
        expect(curated.status).toBe(202);
        expect(await curated.json()).toMatchObject({ runId, created: false });
        const review = await getReviewRoute(
            new Request(`http://localhost/api/recordings/${REC}/review`, {
                headers: { "x-test-user": OWNER },
            }),
            { params: Promise.resolve({ id: REC }) },
        );
        expect(review.status).toBe(200);
        expect(JSON.stringify(await review.json())).not.toContain(
            "private finding",
        );
        const [finding] = await db().select().from(learnReviewItems);
        expect(finding).toMatchObject({ runId: privateRunId, userId: OWNER });
    });

    it.each([
        false,
        true,
    ])("uses live sharing for a pending scope restart (re-share before advance: %s)", async (reshareBeforeAdvance) => {
        async function setManualOnly(manualOnly: boolean) {
            const where = and(
                eq(itemProcessing.itemId, REC),
                eq(itemProcessing.userId, OWNER),
                eq(itemProcessing.view, "private"),
            );
            const [processing] = await db()
                .select({ phases: itemProcessing.phases })
                .from(itemProcessing)
                .where(where);
            const categorize = processing?.phases.categorize;
            await db()
                .update(itemProcessing)
                .set({
                    manualOnly,
                    ...(categorize?.placementProfile
                        ? {
                              phases: {
                                  ...processing?.phases,
                                  categorize: {
                                      ...categorize,
                                      placementProfile: {
                                          ...categorize.placementProfile,
                                          manualOnly,
                                      },
                                  },
                              },
                          }
                        : {}),
                })
                .where(where);
        }
        async function shareWhileManual() {
            await setManualOnly(true);
            await share();
            await setManualOnly(false);
        }
        await provider(OWNER);
        await prepareAutomaticLearn();
        expect(
            await startAutomaticLearn({
                userId: OWNER,
                itemId: REC,
                source: "riffado",
                timed: true,
            }),
        ).toEqual({ status: "started" });
        const [original] = await db().select().from(learnRuns);
        await shareWhileManual();
        await unshareRecording(OWNER, REC, { withdraw: true });
        const [pending] = await db()
            .select()
            .from(itemProcessing)
            .where(eq(itemProcessing.view, "private"));
        expect(pending?.phases.learn?.reason).toBe("scope_changed");
        if (reshareBeforeAdvance) await shareWhileManual();
        await advance();

        const expectedView = reshareBeforeAdvance ? "org" : "private";
        const runs = await db().select().from(learnRuns);
        expect(runs).toHaveLength(2);
        expect(runs.find((row) => row.id === original?.id)?.status).toBe(
            "cancelled",
        );
        expect(runs.find((row) => row.id !== original?.id)).toMatchObject({
            view: expectedView,
            scopeUserId: reshareBeforeAdvance ? orgUserId : OWNER,
            status: "queued",
            trigger: "auto",
        });
        await requestAdvance({
            itemId: REC,
            userId: OWNER,
            view: "private",
            reason: "learn-settled",
        });
        await advance();
        expect(await db().select().from(learnRuns)).toHaveLength(2);

        if (!reshareBeforeAdvance) {
            await shareWhileManual();
            await advance();
            await requestAdvance({
                itemId: REC,
                userId: OWNER,
                view: "private",
                reason: "learn-settled",
            });
            await advance();
            const afterReshare = await db().select().from(learnRuns);
            expect(
                afterReshare
                    .filter((row) => row.view === "private")
                    .map((row) => row.status),
            ).toEqual(["cancelled", "cancelled"]);
            expect(
                afterReshare.filter((row) => row.view === "org"),
            ).toMatchObject([
                {
                    scopeUserId: orgUserId,
                    status: "queued",
                    trigger: "auto",
                },
            ]);
        }
        expect(
            (
                await db()
                    .select()
                    .from(itemProcessing)
                    .where(eq(itemProcessing.view, "private"))
            )[0]?.phases.learn,
        ).toMatchObject({ state: "running", reason: "started" });
    });

    describe("running", () => {
        const preset = [
            "contact_for",
            "has_role",
            "leads",
            "means",
            "member_of",
            "reports_to",
            "works_for",
            "works_on",
        ];
        const promptRelations = (call: number) => {
            const body = createCompletion.mock.calls[call]?.[0] as {
                messages: { role: string; content: string }[];
            };
            const context =
                body.messages
                    .find((message) => message.role === "user")
                    ?.content.split("\n")[1] ?? "";
            return (
                JSON.parse(context) as {
                    relations: {
                        key: string;
                        subjectTypes: string[];
                        object: string | string[];
                    }[];
                }
            ).relations;
        };

        const reply = (content: object | string) =>
            createCompletion.mockResolvedValueOnce({
                choices: [
                    {
                        message: {
                            content:
                                typeof content === "string"
                                    ? content
                                    : JSON.stringify(content),
                        },
                    },
                ],
            });
        const runJob = (runId: string) =>
            learnJobHandler.run({
                payload: { runId },
                userId: OWNER,
                jobId: "job",
                attempt: 1,
                maxAttempts: 2,
                signal: new AbortController().signal,
                reportProgress: () => {},
            });
        const statusAndStats = async (runId: string) =>
            (
                await db()
                    .select({
                        status: learnRuns.status,
                        stats: learnRuns.stats,
                    })
                    .from(learnRuns)
                    .where(eq(learnRuns.id, runId))
            )[0];

        beforeEach(async () => {
            createCompletion.mockReset();
            knowledgeStore().invalidateAll();
            await seedCoreVocabulary();
            await provider(OWNER);
            await db()
                .update(transcriptions)
                .set({
                    turns: encryptJsonField([
                        {
                            speaker: "speaker_0",
                            startMs: 0,
                            endMs: 5_000,
                            text: "Dobrý den, máme tu Tavesy.",
                        },
                    ]),
                })
                .where(eq(transcriptions.id, transcriptId));
        });

        it("discards a claimed private handler's output when sharing commits during its model call and restarts once", async () => {
            await prepareAutomaticLearn();
            const entity = await createEntity(OWNER, {
                typeKey: "organization",
                name: "Tavesi",
            });
            expect(
                await startAutomaticLearn({
                    userId: OWNER,
                    itemId: REC,
                    source: "riffado",
                    timed: true,
                }),
            ).toEqual({ status: "started" });
            const [job] = await claimDueJobs("learn.run", 1);
            if (!job) throw new Error("Learn job missing");
            const payload = learnJobHandler.parsePayload(job.payload);
            let entered = () => {};
            let release = () => {};
            const atModel = new Promise<void>((resolve) => {
                entered = resolve;
            });
            const modelReleased = new Promise<void>((resolve) => {
                release = resolve;
            });
            reply({ mentions: [{ text: "Tavesy", turn: 0 }] });
            createCompletion.mockImplementationOnce(async () => {
                entered();
                await modelReleased;
                return {
                    choices: [
                        {
                            message: {
                                content: JSON.stringify({
                                    speakers: [],
                                    corrections: [
                                        {
                                            turnIndex: 0,
                                            charStart: 19,
                                            charEnd: 25,
                                            heard: "Tavesy",
                                            kind: "correct",
                                            target: { entityId: entity.id },
                                            replacement: "Tavesi",
                                        },
                                    ],
                                    facts: [],
                                }),
                            },
                        },
                    ],
                };
            });
            const executing = learnJobHandler.run({
                payload,
                userId: job.userId,
                jobId: job.id,
                attempt: job.attempts,
                maxAttempts: job.maxAttempts,
                signal: new AbortController().signal,
                reportProgress: () => {},
            });
            try {
                await Promise.race([
                    atModel,
                    executing.then(() => {
                        throw new Error("handler ended before model call");
                    }),
                ]);
                expect(await statusOf(payload.runId)).toBe("running");
                await share();
                expect(await statusOf(payload.runId)).toBe("cancelled");
                const [cancelledJob] = await db()
                    .select()
                    .from(asyncJobs)
                    .where(eq(asyncJobs.id, job.id));
                expect(cancelledJob).toMatchObject({
                    status: "failed",
                    claimToken: null,
                    heartbeatAt: null,
                    lastError:
                        "Private Learn cancelled because the item was shared",
                });
                expect(cancelledJob?.completedAt).toBeInstanceOf(Date);
            } finally {
                release();
                await executing;
            }
            expect(await executing).toEqual({
                status: "cancelled",
                items: 0,
                outcome: { kind: "skipped", reason: "cancelled" },
            });
            expect(await statusOf(payload.runId)).toBe("cancelled");
            expect(await db().select().from(learnReviewItems)).toEqual([]);
            expect(await db().select().from(transcriptCorrections)).toEqual([]);
            expect(await db().select().from(knowledgeFacts)).toEqual([]);
            expect(await heartbeatJob(job.id, job.claimToken)).toBe(false);
            expect(
                await completeJob({
                    jobId: job.id,
                    claimToken: job.claimToken,
                }),
            ).toBe(false);
            expect(await releaseAutoLearnHold(REC)).toBe(false);
            await advance();
            await requestAdvance({
                itemId: REC,
                userId: OWNER,
                view: "private",
                reason: "learn-settled",
            });
            await advance();
            const runs = await db().select().from(learnRuns);
            expect(runs).toHaveLength(2);
            expect(runs.find((row) => row.view === "org")).toMatchObject({
                scopeUserId: orgUserId,
                trigger: "auto",
                status: "queued",
            });
            const orgJobs = await db()
                .select()
                .from(asyncJobs)
                .where(
                    and(
                        eq(asyncJobs.kind, "learn.run"),
                        eq(asyncJobs.status, "pending"),
                    ),
                );
            expect(orgJobs).toHaveLength(1);
            expect(orgJobs[0]?.payload.runId).toBe(
                runs.find((row) => row.view === "org")?.id,
            );
            expect(await db().select().from(learnReviewItems)).toEqual([]);
        });

        it("takes the bridge path for a bridge provider: one call, this run's token and the schema, validated the same", async () => {
            const tavesi = (
                await createEntity(OWNER, {
                    typeKey: "organization",
                    name: "Tavesi",
                })
            ).id;
            await db()
                .update(apiCredentials)
                .set({
                    provider: "Claude Code",
                    defaultModel: "claude-opus-5-5",
                    baseUrl: "http://agent-bridge:8787/v1",
                })
                .where(eq(apiCredentials.userId, OWNER));
            (mockEnv as Record<string, unknown>).LEARN_MCP_URL =
                "http://app:3000/api/mcp/learn";
            (mockEnv as Record<string, unknown>).LEARN_BRIDGE_URL =
                "http://agent-bridge:8787/v1";
            try {
                const { runId } = (await (await learn(OWNER)).json()) as {
                    runId: string;
                };
                reply({
                    speakers: [],
                    corrections: [
                        {
                            turnIndex: 0,
                            charStart: 0,
                            charEnd: 1,
                            heard: "Tavesy",
                            kind: "correct",
                            target: { entityId: tavesi },
                            replacement: "Tavesi",
                        },
                    ],
                    facts: [],
                });

                await expect(runJob(runId)).resolves.toMatchObject({
                    status: "finished",
                    items: 0,
                });
                expect((await statusAndStats(runId))?.stats).toMatchObject({
                    fixed: 1,
                });
                expect(notifyItemChanged).toHaveBeenLastCalledWith(REC);
                expect(createCompletion).toHaveBeenCalledTimes(1);
                const body = createCompletion.mock.calls[0]?.[0] as {
                    model: string;
                    response_format: { type: string };
                    riffado_mcp: { token: string; tools: string[] };
                };
                expect(body.model).toBe("claude-opus-5-5");
                expect(
                    promptRelations(0)
                        .map((relation) => relation.key)
                        .sort(),
                ).toEqual(preset);
                expect(body.response_format.type).toBe("json_schema");
                expect(body.riffado_mcp.tools).toEqual([
                    "find_entities",
                    "get_entity",
                    "find_facts",
                ]);
                expect(body.riffado_mcp.token).toMatch(
                    new RegExp(`^lr1\\.${runId}\\.`),
                );
            } finally {
                (mockEnv as Record<string, unknown>).LEARN_MCP_URL = undefined;
                (mockEnv as Record<string, unknown>).LEARN_BRIDGE_URL =
                    undefined;
            }
        });

        it("offers and accepts the Organization's relation shape while dropping private and excluded core relations", async () => {
            const shape = {
                kind: "relation",
                subjectTypes: ["person"],
                objectTypes: ["product"],
                objectKind: "entity",
                cardinality: "many",
            } satisfies Omit<
                Extract<NewTypeSpec, { kind: "relation" }>,
                "label"
            >;
            const orgKey = await createOrgType(orgUserId, {
                ...shape,
                label: "Maintains",
            });
            const privateKey = await createPrivateType(OWNER, {
                ...shape,
                label: "Tests",
            });
            const product = await createEntity(OWNER, {
                typeKey: "product",
                name: "Acme Console",
            });
            const person = await createPerson({
                userId: OWNER,
                displayName: "Jitka Dvořáková",
            });
            const { runId } = (await (await learn(OWNER)).json()) as {
                runId: string;
            };
            reply({ mentions: [] });
            reply({
                speakers: [],
                corrections: [],
                facts: [orgKey, privateKey, "uses"].map((relationKey) => ({
                    relationKey,
                    subject: { personId: person.id },
                    object: { entityId: product.id },
                    speakerLabel: null,
                    start: "00:00",
                    end: "00:00",
                    sensitivity: "none",
                })),
            });
            await runJob(runId);
            const relations = promptRelations(1);
            expect(relations.map((relation) => relation.key).sort()).toEqual(
                [...preset, orgKey].sort(),
            );
            expect(relations).toContainEqual({
                key: orgKey,
                label: "Maintains",
                subjectTypes: ["person"],
                object: ["product"],
            });
            const rows = await db()
                .select()
                .from(learnReviewItems)
                .where(
                    and(
                        eq(learnReviewItems.runId, runId),
                        eq(learnReviewItems.kind, "fact"),
                    ),
                );
            expect(rows.map((row) => decryptJsonField(row.payload))).toEqual([
                expect.objectContaining({ relationKey: orgKey }),
            ]);
        });

        it("writes a misheard name of a known thing without a review, encrypted", async () => {
            const tavesi = (
                await createEntity(OWNER, {
                    typeKey: "organization",
                    name: "Tavesi",
                })
            ).id;
            const started = await learn(OWNER);
            const { runId } = (await started.json()) as { runId: string };
            reply({ mentions: [{ text: "Tavesy", turn: 0 }] });
            reply({
                speakers: [],
                corrections: [
                    {
                        turnIndex: 0,
                        charStart: 0,
                        charEnd: 1,
                        heard: "Tavesy",
                        kind: "correct",
                        target: { entityId: tavesi },
                        replacement: "Tavesi",
                    },
                    {
                        turnIndex: 0,
                        charStart: 0,
                        charEnd: 5,
                        heard: "Dobrý",
                        kind: "correct",
                        target: { entityId: "someone-elses" },
                        replacement: "x",
                    },
                ],
                facts: [],
            });

            await expect(runJob(runId)).resolves.toMatchObject({
                status: "finished",
                items: 0,
            });
            expect(await statusAndStats(runId)).toMatchObject({
                status: "finished",
                stats: expect.objectContaining({
                    fixed: 1,
                    items: 0,
                    dropped_outOfScope: 1,
                }),
            });
            expect(await db().select().from(learnReviewItems)).toEqual([]);
            const [row] = await db().select().from(transcriptCorrections);
            expect(row).toMatchObject({
                userId: OWNER,
                transcriptionId: transcriptId,
                kind: "fix",
                charStart: 19,
                charEnd: 25,
                targetEntityId: tavesi,
                targetPersonId: null,
                passId: null,
                createdByUserId: null,
            });
            expect(row?.replacement).not.toContain("Tavesi");
            expect(decryptText(row?.replacement ?? "")).toBe("Tavesi");
            // Only a person's confirmation teaches how a name is heard.
            expect(
                await db()
                    .select()
                    .from(knowledgeAliases)
                    .where(eq(knowledgeAliases.kind, "heard_as")),
            ).toEqual([]);
        });

        it("tells the model who made the recording, and names them on their role", async () => {
            // Their own record, carrying the account's email.
            const me = await createPerson({
                userId: OWNER,
                displayName: "Jan Novák",
                primaryEmail: "O@example.test",
            });
            await db()
                .update(transcriptions)
                .set({
                    turns: encryptJsonField([
                        {
                            speaker: "speaker_0",
                            startMs: 0,
                            endMs: 5_000,
                            text: "Dobrý den, máme tu Tavesy.",
                        },
                        {
                            speaker: "speaker_1",
                            startMs: 5_000,
                            endMs: 9_000,
                            text: "Tak začneme.",
                        },
                    ]),
                })
                .where(eq(transcriptions.id, transcriptId));
            const { runId } = (await (await learn(OWNER)).json()) as {
                runId: string;
            };
            reply({ mentions: [] });
            reply({
                speakers: [
                    {
                        label: "speaker_1",
                        personId: me.id,
                        evidence: ["00:05"],
                        reason: "Opens the meeting.",
                    },
                ],
                corrections: [],
                facts: [],
            });

            await expect(runJob(runId)).resolves.toMatchObject({
                status: "ready",
                items: 1,
            });
            const answer = createCompletion.mock.calls.at(-1)?.[0] as {
                messages: { role: string; content: string }[];
            };
            expect(answer.messages[0]?.content).toContain("recorder");
            expect(answer.messages[1]?.content).toContain(
                JSON.stringify({ personId: me.id, name: "Jan Novák" }),
            );
            const [item] = await db().select().from(learnReviewItems);
            expect(decryptJsonField(item?.payload)).toMatchObject({
                label: "speaker_1",
                personId: me.id,
                recorder: true,
            });
        });

        it("measures finished personal and Organization reviews from real backups", async () => {
            await db()
                .update(transcriptions)
                .set({
                    detectedLanguage: "cs",
                    turns: encryptJsonField([
                        ...TURNS,
                        {
                            speaker: "speaker_1",
                            startMs: 5000,
                            endMs: 9000,
                            text: "Tak začneme.",
                        },
                    ]),
                })
                .where(eq(transcriptions.id, transcriptId));

            const person = await createPerson({
                userId: orgUserId,
                primaryEmail: "o@example.test",
                displayName: "Jitka Dvořáková",
            });
            async function finishRecorder(view: "private" | "org") {
                const actor = view === "private" ? OWNER : orgUserId;
                const runId = await run(view, "queued");
                reply({ mentions: [] });
                reply({
                    speakers: [
                        {
                            label: "speaker_1",
                            personId: person.id,
                            evidence: ["00:05"],
                            reason: "Opens the meeting.",
                        },
                    ],
                    corrections: [],
                    facts: [],
                });
                await expect(runJob(runId)).resolves.toMatchObject({
                    status: "ready",
                });
                const access = await requireRecordingView(actor, REC, view);
                const { items } = await loadReview(access);
                const [proposal] = items;
                expect(proposal).toMatchObject({
                    kind: "speaker",
                    preTicked: true,
                });
                if (!proposal) throw new Error("Missing recorder proposal");
                const { version } =
                    view === "private"
                        ? await decideReviewItem(access, proposal.id, {
                              decision: "rejected",
                              version: proposal.version,
                              choice: null,
                          })
                        : proposal;
                await expect(
                    finishReview(access, actor, {
                        versions: { [proposal.id]: version },
                        quick: view === "private",
                    }),
                ).resolves.toMatchObject({ status: "finished" });
            }

            await finishRecorder("private");
            const [folder] = await db()
                .select({ id: recordingFolders.id })
                .from(recordingFolders)
                .where(eq(recordingFolders.userId, orgUserId));
            if (!folder) throw new Error("Missing Organization folder");
            await db().insert(recordingFolderAssignments).values({
                userId: orgUserId,
                itemId: REC,
                folderId: folder.id,
            });
            await provider(orgUserId);
            await finishRecorder("org");

            const directory = await mkdtemp(
                join(tmpdir(), "learn-measurement-"),
            );
            try {
                const archives = [];
                for (const scope of [
                    { kind: "personal", userId: OWNER },
                    { kind: "organization", orgUserId },
                ] as const) {
                    const storage = new ArchiveStorage();
                    await buildAndUploadExportArchive({
                        scope,
                        sourceStorage: storage,
                        mailStorage: storage,
                        destinationStorage: storage,
                        storageKey: "exports/speaker.zip",
                    });
                    const path = join(directory, `${scope.kind}.zip`);
                    await writeFile(path, storage.uploaded);
                    archives.push(await readSpeakerMeasurementArchive(path));
                }
                expect(archives[0]?.items).toContainEqual(
                    expect.objectContaining({
                        decision: "rejected",
                        outcome: "not_now",
                    }),
                );
                expect(archives[1]?.people).toContainEqual(
                    expect.objectContaining({
                        id: person.id,
                        createdAt: person.createdAt.toISOString(),
                    }),
                );
                const report = measureSpeakerCandidates(archives);
                expect(report.organizationArchiveSupplied).toBe(true);
                expect(report.personal).toMatchObject({
                    runs: { finished: 1 },
                    recorder: { cleared: 1, kept: 0, precision: 0 },
                    reviewAnswer: {
                        rank: { recorder: { noAnswer: 1 } },
                        exclusions: { evaluated: 0 },
                    },
                    finalAttribution: {
                        rank: { recorder: { eligible: 1, top1: 1 } },
                        exclusions: { evaluated: 1 },
                    },
                });
                expect(report.organization).toMatchObject({
                    runs: { finished: 1 },
                    recorder: {
                        cleared: 0,
                        kept: 1,
                        appliedUntouched: 1,
                        changedAfterReview: 0,
                        precision: 1,
                    },
                    reviewAnswer: {
                        rank: { recorder: { eligible: 1, top1: 1 } },
                        exclusions: { evaluated: 1 },
                    },
                    finalAttribution: {
                        rank: { recorder: { eligible: 1, top1: 1 } },
                        exclusions: { evaluated: 1 },
                    },
                });
                expect(report.combined).toMatchObject({
                    runs: { finished: 2 },
                    recorder: { cleared: 1, kept: 1, precision: 0.5 },
                    reviewAnswer: {
                        rank: {
                            recorder: { eligible: 1, top1: 1, noAnswer: 1 },
                        },
                        exclusions: { evaluated: 1 },
                    },
                    finalAttribution: {
                        rank: { recorder: { eligible: 2, top1: 2 } },
                        exclusions: { evaluated: 2 },
                    },
                    transcriptRevisionMismatches: 0,
                    missingTranscripts: 0,
                });
            } finally {
                await rm(directory, { recursive: true, force: true });
            }
        });

        it.each([
            {
                view: "private",
                finish: "default",
                decision: null,
                outcome: "applied",
                named: true,
            },
            {
                view: "private",
                finish: "untick",
                decision: "rejected",
                outcome: "rejected",
                named: false,
            },
            {
                view: "private",
                finish: "quick",
                decision: null,
                outcome: "applied",
                named: true,
            },
            {
                view: "org",
                finish: "confirm",
                decision: "accepted",
                outcome: "applied",
                named: true,
            },
        ] as const)("backs up the recorder pre-tick and $finish decision in the $view view", async ({
            view,
            finish,
            decision,
            outcome,
            named,
        }) => {
            const scopeUserId = view === "org" ? orgUserId : OWNER;
            const recorder = await createPerson({
                userId: scopeUserId,
                displayName: "Jitka Dvořáková",
                primaryEmail: "o@example.test",
            });
            const previousSpeaker = await createPerson({
                userId: scopeUserId,
                displayName: "Petr Novák",
            });
            const previous = "previous-recording";
            const endTime = new Date(Date.now() - 86_400_000);
            await insertRecordings(db(), {
                id: previous,
                userId: OWNER,
                filename: encryptText("Previous meeting"),
                duration: 5000,
                startTime: new Date(endTime.getTime() - 5_000),
                endTime,
                deviceSn: "SN-1",
                plaudFileId: "previous",
                filesize: 11,
                fileMd5: "0".repeat(32),
                storageType: "local",
                storagePath: `${OWNER}/previous.mp3`,
                plaudVersion: "1",
            });
            const [pastTranscript] = await db()
                .insert(transcriptions)
                .values({
                    userId: OWNER,
                    recordingId: previous,
                    text: encryptText("Dobrý den."),
                    provider: "openai",
                    model: "fixture",
                    source: "riffado",
                })
                .returning();
            if (!pastTranscript) throw new Error("Missing previous transcript");
            await db()
                .insert(transcriptSpeakers)
                .values(
                    ["speaker_0", "speaker_1"].map((label) => ({
                        label,
                        userId: OWNER,
                        transcriptionId: pastTranscript.id,
                        personId: previousSpeaker.id,
                        status: "confirmed" as const,
                        source: "user" as const,
                        updatedAt: endTime,
                    })),
                );
            expect(await recentLearnSpeakers(OWNER, REC, new Date())).toEqual(
                new Map([[previousSpeaker.id, 1]]),
            );
            let historyPersonId = previousSpeaker.id;
            if (view === "org") {
                await share();
                await provider(orgUserId);
                const [root] = await db()
                    .select()
                    .from(recordingFolders)
                    .where(eq(recordingFolders.userId, orgUserId));
                if (!root) throw new Error("Missing Organization folder");
                const [restricted] = await db()
                    .insert(recordingFolders)
                    .values({
                        userId: orgUserId,
                        name: "Restricted",
                        nameHash: "restricted-history",
                        parentId: root.id,
                        restrictedAt: new Date(),
                    })
                    .returning();
                if (!restricted) throw new Error("Missing restricted folder");
                for (const kind of [
                    "published",
                    "withheld",
                    "restricted",
                ] as const) {
                    const itemId = `history-${kind}`;
                    const person = await createPerson({
                        userId: orgUserId,
                        displayName: `Alex ${kind}`,
                    });
                    await insertRecordings(db(), {
                        id: itemId,
                        userId: OWNER,
                        filename: encryptText("Previous meeting"),
                        duration: 5000,
                        startTime: new Date(endTime.getTime() - 5000),
                        endTime,
                        deviceSn: "SN-1",
                        plaudFileId: itemId,
                        filesize: 11,
                        fileMd5: "0".repeat(32),
                        storageType: "local",
                        storagePath: `${OWNER}/${itemId}.mp3`,
                        plaudVersion: "1",
                    });
                    const [prior] = await db()
                        .insert(transcriptions)
                        .values({
                            userId: OWNER,
                            recordingId: itemId,
                            text: encryptText("Dobrý den."),
                            provider: "openai",
                            model: "fixture",
                            source: "riffado",
                        })
                        .returning();
                    if (!prior) throw new Error("Missing previous transcript");
                    await db().insert(transcriptSpeakers).values({
                        label: "speaker_0",
                        userId: OWNER,
                        transcriptionId: prior.id,
                        personId: person.id,
                        status: "confirmed",
                        source: "user",
                        updatedAt: endTime,
                    });
                    await db()
                        .insert(recordingFolderAssignments)
                        .values({
                            userId: orgUserId,
                            itemId,
                            folderId:
                                kind === "restricted" ? restricted.id : root.id,
                            withheld: kind === "withheld",
                        });
                    if (kind === "published") historyPersonId = person.id;
                }
            }
            await db()
                .update(transcriptions)
                .set({
                    detectedLanguage: "cs",
                    turns: encryptJsonField([
                        ...TURNS,
                        {
                            speaker: "speaker_1",
                            startMs: 5000,
                            endMs: 9000,
                            text: "Tak začneme.",
                        },
                    ]),
                })
                .where(eq(transcriptions.id, transcriptId));

            const runId = await run(view, "queued");
            reply({ mentions: [] });
            reply({
                speakers: [
                    {
                        label: "speaker_1",
                        personId: recorder.id,
                        evidence: ["00:05"],
                        reason: "Opens the meeting.",
                    },
                ],
                corrections: [],
                facts: [],
            });
            await expect(runJob(runId)).resolves.toMatchObject({
                status: "ready",
            });
            const [item] = await db()
                .select()
                .from(learnReviewItems)
                .where(eq(learnReviewItems.runId, runId));
            expect(item).toMatchObject({
                kind: "speaker",
                preTicked: true,
                decision: null,
            });
            expect(decryptJsonField(item?.payload)).toMatchObject({
                recorder: true,
                candidates: [
                    { personId: recorder.id, reasons: ["recorder"], score: 8 },
                    {
                        personId: historyPersonId,
                        reasons: ["history"],
                        score: 2,
                    },
                ],
            });
            if (!item) throw new Error("Missing recorder item");

            const actor = scopeUserId;
            const query = view === "org" ? "?view=org" : "";
            const otherSpeaker =
                finish === "quick"
                    ? (
                          await db()
                              .insert(learnReviewItems)
                              .values({
                                  runId,
                                  userId: scopeUserId,
                                  kind: "speaker",
                                  fingerprintHmac: "other-speaker",
                                  preTicked: true,
                                  payload: encryptJsonField({
                                      label: "speaker_2",
                                      personId: previousSpeaker.id,
                                      reason: "",
                                      evidenceMs: [],
                                  }),
                              })
                              .returning()
                      )[0]
                    : undefined;
            let version = item.version;
            if (decision) {
                const patched = await patchItemRoute(
                    new Request(
                        `http://localhost/api/recordings/${REC}/review/items/${item.id}${query}`,
                        {
                            method: "PATCH",
                            headers: {
                                "content-type": "application/json",
                                "x-test-user": actor,
                            },
                            body: JSON.stringify({
                                decision,
                                version,
                                choice: null,
                            }),
                        },
                    ),
                    { params: Promise.resolve({ id: REC, itemId: item.id }) },
                );
                expect(patched.status, await patched.clone().text()).toBe(200);
                version++;
            }
            if (view === "org")
                await finishReview(
                    await requireRecordingView(actor, REC, view),
                    actor,
                    { versions: { [item.id]: version } },
                );
            else
                await finishReview(
                    await requireRecordingView(actor, REC, view),
                    actor,
                    {
                        versions: {
                            [item.id]: version,
                            ...(otherSpeaker
                                ? { [otherSpeaker.id]: otherSpeaker.version }
                                : {}),
                        },
                        quick: finish === "quick",
                    },
                );
            const [speaker] = await db()
                .select()
                .from(transcriptSpeakers)
                .where(
                    and(
                        eq(transcriptSpeakers.transcriptionId, transcriptId),
                        eq(transcriptSpeakers.label, "speaker_1"),
                    ),
                );
            expect(speaker?.personId ?? null).toBe(named ? recorder.id : null);
            if (otherSpeaker) {
                const [saved] = await db()
                    .select({ outcome: learnReviewItems.outcome })
                    .from(learnReviewItems)
                    .where(eq(learnReviewItems.id, otherSpeaker.id));
                expect(saved?.outcome).toBe("not_now");
            }

            const storage = new ArchiveStorage();
            await buildAndUploadExportArchive({
                scope:
                    view === "org"
                        ? { kind: "organization", orgUserId }
                        : { kind: "personal", userId: OWNER },
                sourceStorage: storage,
                mailStorage: storage,
                destinationStorage: storage,
                storageKey: "exports/speaker.zip",
            });
            const directory = await unzipper.Open.buffer(storage.uploaded);
            const file = directory.files.find(
                (entry) => entry.path === "knowledge/learn.json",
            );
            const archived = JSON.parse(
                (await file?.buffer())?.toString("utf-8") ?? "{}",
            );
            expect(archived.items).toContainEqual(
                expect.objectContaining({
                    runId,
                    kind: "speaker",
                    preTicked: true,
                    decision,
                    outcome,
                    payload: expect.objectContaining({
                        recorder: true,
                        personId: recorder.id,
                    }),
                }),
            );
        });

        it.each([
            { merged: false, quick: false },
            { merged: true, quick: false },
            { merged: false, quick: true },
            { merged: true, quick: true },
        ])("skips a pre-ticked recorder when validation races with an answer (merged: $merged, quick: $quick)", async ({
            merged,
            quick,
        }) => {
            const recorder = await createPerson({
                userId: OWNER,
                displayName: "Jitka Dvořáková",
                primaryEmail: "o@example.test",
            });
            await db()
                .update(transcriptions)
                .set({
                    turns: encryptJsonField([
                        ...TURNS,
                        {
                            speaker: "speaker_1",
                            startMs: 5000,
                            endMs: 9000,
                            text: "Tak začneme.",
                        },
                    ]),
                })
                .where(eq(transcriptions.id, transcriptId));
            const runId = await run("private", "queued");
            let reads = 0;
            const afterFrame = async () => {
                if (++reads < 3) {
                    await db().transaction((tx) => bumpScopeInTx(tx, [OWNER]));
                    afterSightings.current = afterFrame;
                } else {
                    await db()
                        .update(transcriptSpeakers)
                        .set({ markedUnknown: false, personId: recorder.id })
                        .where(
                            eq(
                                transcriptSpeakers.transcriptionId,
                                transcriptId,
                            ),
                        );
                }
            };
            reply({ mentions: [] });
            reply({
                speakers: [
                    {
                        label: "speaker_1",
                        personId: recorder.id,
                        evidence: ["00:05"],
                        reason: "Opens the meeting.",
                    },
                ],
                corrections: [],
                facts: [],
            });
            afterSightings.current = afterFrame;
            try {
                await expect(runJob(runId)).resolves.toMatchObject({
                    status: "ready",
                });
            } finally {
                afterSightings.current = null;
            }
            let answeredPersonId = recorder.id;
            if (merged) {
                const remaining = await createPerson({
                    userId: OWNER,
                    displayName: "Jitka Malíková",
                });
                await mergePeople(OWNER, remaining.id, recorder.id);
                answeredPersonId = remaining.id;
            }
            const [item] = await db()
                .select()
                .from(learnReviewItems)
                .where(eq(learnReviewItems.runId, runId));
            expect(reads).toBe(3);
            expect(item?.preTicked).toBe(true);
            if (!item) throw new Error("Missing recorder item");
            const result = await finishReview(
                await requireRecordingView(OWNER, REC, "private"),
                OWNER,
                { versions: { [item.id]: item.version }, quick },
            );
            expect(result).toMatchObject({
                applied: 0,
                skipped: [{ itemId: item.id, code: "answered_since" }],
            });
            const speakers = await db()
                .select()
                .from(transcriptSpeakers)
                .where(eq(transcriptSpeakers.transcriptionId, transcriptId));
            expect(
                speakers.map(({ label, personId }) => ({ label, personId })),
            ).toEqual([{ label: "speaker_0", personId: answeredPersonId }]);
        });

        it.each([
            true,
            false,
        ])("finishes a stored padded label canonically (already answered: %s)", async (answered) => {
            const person = await createPerson({
                userId: OWNER,
                displayName: "Petr Novák",
            });
            await db()
                .update(transcriptions)
                .set({
                    turns: encryptJsonField([
                        ...TURNS,
                        {
                            speaker: " A ",
                            startMs: 5000,
                            endMs: 9000,
                            text: "Tak začneme.",
                        },
                    ]),
                })
                .where(eq(transcriptions.id, transcriptId));
            if (answered)
                await db().insert(transcriptSpeakers).values({
                    userId: OWNER,
                    transcriptionId: transcriptId,
                    label: "A",
                    source: "user",
                    status: "confirmed",
                    markedUnknown: true,
                });
            const runId = await run("private", "ready");
            const [item] = await db()
                .insert(learnReviewItems)
                .values({
                    runId,
                    userId: OWNER,
                    kind: "speaker",
                    fingerprintHmac: "speaker",
                    payload: encryptJsonField({
                        label: " A ",
                        personId: person.id,
                        evidenceMs: [],
                        reason: "",
                    }),
                    decision: "accepted",
                })
                .returning();
            if (!item) throw new Error("Missing review item");
            const result = await finishReview(
                await requireRecordingView(OWNER, REC, "private"),
                OWNER,
                { versions: { [item.id]: item.version } },
            );
            expect(result.applied).toBe(answered ? 0 : 1);
            const speakers = await db()
                .select()
                .from(transcriptSpeakers)
                .where(eq(transcriptSpeakers.transcriptionId, transcriptId));
            expect(
                speakers
                    .filter(({ label }) => label.trim() === "A")
                    .map(({ label, personId }) => ({ label, personId })),
            ).toEqual([{ label: "A", personId: answered ? null : person.id }]);
        });

        it.each([
            "private",
            "org",
        ] as const)("filters stale and out-of-scope shortlist candidates from the %s review and archive", async (view) => {
            if (view === "org") await share();
            const scopeUserId = view === "org" ? orgUserId : OWNER;
            const removed = await createPerson({
                userId: scopeUserId,
                displayName: "Petr Novák",
            });
            const merged = await createPerson({
                userId: scopeUserId,
                displayName: "Marek Dvořák",
            });
            const otherScope = await createPerson({
                userId: view === "org" ? OWNER : BOB,
                displayName: "Anna Veselá",
            });
            const current = await createPerson({
                userId: orgUserId,
                displayName: "Jana Horáková",
            });
            const runId = await run(view, "ready");
            const candidate = (personId: string) => ({
                personId,
                reasons: ["history"],
                score: 2,
            });
            await db()
                .insert(learnReviewItems)
                .values({
                    runId,
                    userId: scopeUserId,
                    kind: "speaker",
                    fingerprintHmac: "speaker",
                    payload: encryptJsonField({
                        label: "speaker_0",
                        personId: null,
                        evidenceMs: [],
                        reason: "",
                        candidates: [removed, merged, otherScope, current].map(
                            ({ id }) => candidate(id),
                        ),
                    }),
                });
            await deletePerson(scopeUserId, removed.id);
            await mergePeople(scopeUserId, current.id, merged.id);
            const access = await requireRecordingView(scopeUserId, REC, view);
            expect((await loadReview(access)).items[0]?.payload).toMatchObject({
                candidates: [candidate(current.id)],
            });
            const storage = new ArchiveStorage();
            await buildAndUploadExportArchive({
                scope:
                    view === "org"
                        ? { kind: "organization", orgUserId }
                        : { kind: "personal", userId: OWNER },
                sourceStorage: storage,
                mailStorage: storage,
                destinationStorage: storage,
                storageKey: "exports/speaker.zip",
            });
            const directory = await unzipper.Open.buffer(storage.uploaded);
            const file = directory.files.find(
                (entry) => entry.path === "knowledge/learn.json",
            );
            expect(
                JSON.parse((await file?.buffer())?.toString("utf-8") ?? "{}"),
            ).toMatchObject({
                items: [
                    { runId, payload: { candidates: [candidate(current.id)] } },
                ],
            });
        });

        async function runWithChangeOnFinalStorePass(
            runId: string,
            scopeUserId: string,
            change: () => Promise<unknown>,
        ) {
            let passes = 0;
            const lock = orgPeople.lockOrgPeopleShared;
            const storeLock = vi
                .spyOn(orgPeople, "lockOrgPeopleShared")
                .mockImplementation(async (tx) => {
                    if (++passes < 3)
                        await db().transaction((other) =>
                            bumpScopeInTx(other, [scopeUserId]),
                        );
                    else if (passes === 3) await change();
                    await lock(tx);
                });
            try {
                const result = await runJob(runId);
                expect(passes).toBe(3);
                expect(await statusAndStats(runId)).toMatchObject({
                    stats: { fence_retries: 2 },
                });
                return result;
            } finally {
                storeLock.mockRestore();
            }
        }

        it.each([
            "quick",
            "explicit",
        ])("keeps a recorder deleted on the final store pass unticked (%s Finish)", async (finish) => {
            await share();
            await provider(orgUserId);
            const recorder = await createPerson({
                userId: orgUserId,
                displayName: "Jitka Dvořáková",
                primaryEmail: "o@example.test",
            });
            await db()
                .update(transcriptions)
                .set({
                    detectedLanguage: "cs",
                    turns: encryptJsonField([
                        ...TURNS,
                        {
                            speaker: "speaker_1",
                            startMs: 5_000,
                            endMs: 9_000,
                            text: "Tak začneme.",
                        },
                    ]),
                })
                .where(eq(transcriptions.id, transcriptId));
            const runId = await run("org", "queued");
            const reason = "Opens the meeting.";
            reply({ mentions: [] });
            reply({
                speakers: [
                    {
                        label: "speaker_1",
                        personId: recorder.id,
                        evidence: ["00:05"],
                        reason,
                    },
                ],
                corrections: [],
                facts: [],
            });

            const result = await runWithChangeOnFinalStorePass(
                runId,
                orgUserId,
                () => deletePerson(orgUserId, recorder.id),
            );
            expect(result).toMatchObject({ status: "ready", items: 1 });
            const stats = (await statusAndStats(runId))?.stats;
            expect(stats?.dropped_outOfScope).toBeUndefined();

            const access = await requireRecordingView(orgUserId, REC, "org");
            const { items, names } = await loadReview(access);
            expect(items).toHaveLength(1);
            const [item] = items;
            if (!item) throw new Error("Missing recorder review item");
            expect(item).toMatchObject({
                kind: "speaker",
                preTicked: false,
                payload: {
                    label: "speaker_1",
                    personId: recorder.id,
                    evidenceMs: [5_000],
                    reason,
                    recorder: true,
                },
            });
            expect(item.payload).not.toHaveProperty("unmentioned");
            expect(item.payload).not.toHaveProperty("candidates");
            expect(names[recorder.id]).toBeUndefined();

            const quick = finish === "quick";
            const { version } = quick
                ? item
                : await decideReviewItem(access, item.id, {
                      decision: "accepted",
                      version: item.version,
                  });
            const done = await finishReview(access, orgUserId, {
                quick,
                versions: { [item.id]: version },
            });
            const outcome = quick ? "not_now" : "no_longer_fits";
            expect(done).toMatchObject({
                status: "finished",
                applied: 0,
                skipped: [{ itemId: item.id, code: outcome }],
            });
            const [saved] = await db()
                .select({ outcome: learnReviewItems.outcome })
                .from(learnReviewItems)
                .where(
                    and(
                        eq(learnReviewItems.id, item.id),
                        eq(learnReviewItems.userId, orgUserId),
                    ),
                );
            expect(saved?.outcome).toBe(outcome);
            const confirmed = await db()
                .select()
                .from(transcriptSpeakers)
                .where(
                    and(
                        eq(transcriptSpeakers.transcriptionId, transcriptId),
                        eq(transcriptSpeakers.userId, OWNER),
                        eq(transcriptSpeakers.label, "speaker_1"),
                        eq(transcriptSpeakers.status, "confirmed"),
                    ),
                );
            expect(confirmed).toEqual([]);
        });

        it("keeps a legacy recorder answer in the first validation pass", async () => {
            await share();
            await provider(orgUserId);
            const recorder = await createPerson({
                userId: orgUserId,
                displayName: "Robin Vale",
                primaryEmail: "o@example.test",
            });
            await db()
                .update(transcriptions)
                .set({
                    detectedLanguage: "en",
                    turns: encryptJsonField([
                        { ...TURNS[0], speaker: " A ", text: "Welcome." },
                        {
                            speaker: "B",
                            startMs: 5_000,
                            endMs: 8_000,
                            text: "Let's begin.",
                        },
                    ]),
                })
                .where(eq(transcriptions.id, transcriptId));
            const answer = {
                userId: OWNER,
                transcriptionId: transcriptId,
                source: "user",
                status: "confirmed",
                confirmedByUserId: OWNER,
            } as const;
            await db()
                .insert(transcriptSpeakers)
                .values([
                    { ...answer, label: " A ", personId: recorder.id },
                    { ...answer, label: "A", markedUnknown: true },
                ]);
            const runId = await run("org", "queued");
            reply({ mentions: [] });
            reply({
                speakers: [
                    {
                        label: "B",
                        personId: recorder.id,
                        evidence: ["00:05"],
                        reason: "Opens the meeting.",
                    },
                ],
                facts: [],
                corrections: [],
            });

            await expect(runJob(runId)).resolves.toMatchObject({
                status: "finished",
                items: 0,
            });
            const { items } = await loadReview(
                await requireRecordingView(orgUserId, REC, "org"),
            );
            expect(items).toEqual([]);
            const stats = (await statusAndStats(runId))?.stats;
            expect(stats).toMatchObject({ dropped_conflicting: 1 });
            expect(stats?.fence_retries).toBeUndefined();
        });

        it("applies an accepted replacement after a final-pass person merge preserves the current fact ID", async () => {
            const makePerson = (displayName: string) =>
                createPerson({ userId: OWNER, displayName });
            const employee = await makePerson("Leslie Stone");
            const manager = await makePerson("Jules Fox");
            const mergedManager = await makePerson("Jules Park");
            const proposedManager = await makePerson("Riley Vale");
            const subject = { personId: employee.id };
            const relationKey = "reports_to";
            const factId = await confirmManualFact(OWNER, {
                subject,
                relationKey,
                object: { personId: manager.id },
                expectedCurrentFactId: null,
            });
            await db()
                .update(transcriptions)
                .set({
                    detectedLanguage: "en",
                    turns: encryptJsonField([
                        {
                            ...TURNS[0],
                            text: "Leslie Stone now reports to Riley Vale.",
                        },
                    ]),
                })
                .where(eq(transcriptions.id, transcriptId));
            const runId = await run("private", "queued");
            reply({ mentions: [] });
            reply({
                speakers: [],
                corrections: [],
                facts: [
                    {
                        subject,
                        relationKey,
                        object: { personId: proposedManager.id },
                        start: "00:00",
                        end: "00:05",
                        speakerLabel: null,
                        sensitivity: "none",
                    },
                ],
            });

            await expect(
                runWithChangeOnFinalStorePass(runId, OWNER, () =>
                    mergePeople(OWNER, mergedManager.id, manager.id),
                ),
            ).resolves.toMatchObject({ status: "ready", items: 1 });
            const currentFact = async () =>
                (
                    await db()
                        .select()
                        .from(knowledgeFacts)
                        .where(
                            and(
                                eq(knowledgeFacts.userId, OWNER),
                                eq(knowledgeFacts.subjectPersonId, employee.id),
                            ),
                        )
                ).find((fact) => fact.replacedByFactId === null);
            expect(await currentFact()).toMatchObject({
                id: factId,
                objectPersonId: mergedManager.id,
            });

            const access = await requireRecordingView(OWNER, REC, "private");
            const { items } = await loadReview(access);
            expect(items).toHaveLength(1);
            const [item] = items;
            if (!item) throw new Error("Missing fact review item");
            expect(item.kind).toBe("fact");
            const { version } = await decideReviewItem(access, item.id, {
                decision: "accepted",
                version: item.version,
            });
            await expect(
                finishReview(access, OWNER, {
                    versions: { [item.id]: version },
                }),
            ).resolves.toMatchObject({
                status: "finished",
                applied: 1,
                skipped: [],
            });
            expect(item.payload).toHaveProperty("replaces.factId", factId);
            expect(await currentFact()).toMatchObject({
                objectPersonId: proposedManager.id,
            });
        });

        it.each([
            { view: "org", change: "delete" },
            { view: "org", change: "merge" },
            { view: "private", change: "delete" },
            { view: "private", change: "merge" },
        ] as const)("excludes a $change on the final $view store pass before scoring", async ({
            view,
            change,
        }) => {
            const scopeUserId = view === "org" ? orgUserId : OWNER;
            if (view === "org") {
                await share();
                await provider(orgUserId);
            }
            const recorder = await createPerson({
                userId: scopeUserId,
                displayName: "Jitka Dvořáková",
                primaryEmail: "o@example.test",
            });
            const stale = await createPerson({
                userId: scopeUserId,
                displayName: "Marek Novák",
            });
            const current = await createPerson({
                userId: scopeUserId,
                displayName: "Petr Veselý",
            });
            await db()
                .update(transcriptions)
                .set({
                    detectedLanguage: "cs",
                    turns: encryptJsonField([
                        ...TURNS,
                        {
                            speaker: "speaker_1",
                            startMs: 5_000,
                            endMs: 9_000,
                            text: "Marek Novák to říkal.",
                        },
                    ]),
                })
                .where(eq(transcriptions.id, transcriptId));
            const runId = await run(view, "queued");
            reply({ mentions: [] });
            reply({
                speakers: [
                    {
                        label: "speaker_1",
                        personId: recorder.id,
                        evidence: ["00:05"],
                        reason: "Opens the meeting.",
                    },
                ],
                corrections: [],
                facts: [],
            });
            let passes = 0;
            const changePeople = async () => {
                if (++passes < 3) {
                    await db().transaction((tx) =>
                        bumpScopeInTx(tx, [scopeUserId]),
                    );
                    afterSightings.current = changePeople;
                } else if (change === "delete") {
                    await deletePerson(scopeUserId, stale.id);
                } else {
                    await mergePeople(scopeUserId, current.id, stale.id);
                }
            };
            const history = vi
                .spyOn(speakerHistory, "recentLearnSpeakers")
                .mockResolvedValue(
                    new Map([
                        [stale.id, 9],
                        [current.id, 1],
                    ]),
                );
            afterSightings.current = changePeople;
            try {
                await expect(runJob(runId)).resolves.toMatchObject({
                    status: "ready",
                });
            } finally {
                history.mockRestore();
                afterSightings.current = null;
            }
            expect(passes).toBe(3);
            const [item] = await db()
                .select()
                .from(learnReviewItems)
                .where(eq(learnReviewItems.runId, runId));
            expect(decryptJsonField(item?.payload)).toMatchObject({
                candidates: [
                    { personId: recorder.id, reasons: ["recorder"], score: 8 },
                    { personId: current.id, reasons: ["history"], score: 2 },
                ],
            });
        });

        it.each([
            { change: "publish", attempts: 2, initialWithheld: true },
            { change: "withdraw", attempts: 3, initialWithheld: false },
        ] as const)("uses Organization history after a $change during validation ($attempts attempts)", async ({
            change,
            attempts,
            initialWithheld,
        }) => {
            await share();
            await provider(orgUserId);
            const recorder = await createPerson({
                userId: orgUserId,
                displayName: "Jitka Dvořáková",
                primaryEmail: "o@example.test",
            });
            const previousSpeaker = await createPerson({
                userId: orgUserId,
                displayName: "Petr Novák",
            });
            const previous = "history-source";
            const endTime = new Date(Date.now() - 86_400_000);
            await insertRecordings(db(), {
                id: previous,
                userId: OWNER,
                filename: encryptText("Previous meeting"),
                duration: 5000,
                startTime: new Date(endTime.getTime() - 5000),
                endTime,
                deviceSn: "SN-1",
                plaudFileId: "history",
                filesize: 11,
                fileMd5: "0".repeat(32),
                storageType: "local",
                storagePath: `${OWNER}/history.mp3`,
                plaudVersion: "1",
            });
            const [pastTranscript] = await db()
                .insert(transcriptions)
                .values({
                    userId: OWNER,
                    recordingId: previous,
                    text: encryptText("Dobrý den."),
                    provider: "openai",
                    model: "fixture",
                    source: "riffado",
                })
                .returning();
            if (!pastTranscript) throw new Error("Missing history transcript");
            await db().insert(transcriptSpeakers).values({
                label: "speaker_0",
                userId: OWNER,
                transcriptionId: pastTranscript.id,
                personId: previousSpeaker.id,
                status: "confirmed",
                source: "user",
                updatedAt: endTime,
            });
            const [folder] = await db()
                .select()
                .from(recordingFolders)
                .where(eq(recordingFolders.userId, orgUserId));
            if (!folder) throw new Error("Missing Organization folder");
            await db().insert(recordingFolderAssignments).values({
                userId: orgUserId,
                itemId: previous,
                folderId: folder.id,
                withheld: initialWithheld,
            });
            await db()
                .update(transcriptions)
                .set({
                    turns: encryptJsonField([
                        ...TURNS,
                        {
                            speaker: "speaker_1",
                            startMs: 5000,
                            endMs: 9000,
                            text: "Tak začneme.",
                        },
                    ]),
                })
                .where(eq(transcriptions.id, transcriptId));

            const runId = await run("org", "queued");
            reply({ mentions: [] });
            reply({
                speakers: [
                    {
                        label: "speaker_1",
                        personId: recorder.id,
                        evidence: ["00:05"],
                        reason: "Opens the meeting.",
                    },
                ],
                corrections: [],
                facts: [],
            });
            let validations = 0;
            const updatePublication = async () => {
                validations++;
                if (change === "publish" && validations > 1) return;
                await db().transaction(async (tx) => {
                    const assignment = and(
                        eq(recordingFolderAssignments.itemId, previous),
                        eq(recordingFolderAssignments.userId, orgUserId),
                    );
                    if (change === "publish") {
                        await tx
                            .update(recordingFolderAssignments)
                            .set({ withheld: false })
                            .where(assignment);
                    } else if (validations === attempts) {
                        await tx
                            .delete(recordingFolderAssignments)
                            .where(assignment);
                    }
                    await bumpScopeInTx(tx, [orgUserId]);
                });
                if (validations < attempts)
                    afterSightings.current = updatePublication;
            };
            afterSightings.current = updatePublication;
            try {
                await expect(runJob(runId)).resolves.toMatchObject({
                    status: "ready",
                });
            } finally {
                afterSightings.current = null;
            }
            expect(validations).toBe(attempts);
            const [item] = await db()
                .select()
                .from(learnReviewItems)
                .where(eq(learnReviewItems.runId, runId));
            expect(decryptJsonField(item?.payload)).toMatchObject({
                candidates:
                    change === "publish"
                        ? [
                              {
                                  personId: recorder.id,
                                  reasons: ["recorder"],
                                  score: 8,
                              },
                              {
                                  personId: previousSpeaker.id,
                                  reasons: ["history"],
                                  score: 2,
                              },
                          ]
                        : [
                              {
                                  personId: recorder.id,
                                  reasons: ["recorder"],
                                  score: 4,
                              },
                          ],
            });
        });

        it.each([
            { recorderFirst: true, explicitRecorder: false, quick: false },
            { recorderFirst: false, explicitRecorder: false, quick: false },
            { recorderFirst: true, explicitRecorder: true, quick: false },
            { recorderFirst: false, explicitRecorder: true, quick: false },
            { recorderFirst: true, explicitRecorder: false, quick: true },
            { recorderFirst: false, explicitRecorder: false, quick: true },
        ])("finishes explicit speakers before defaults (recorder first: $recorderFirst, recorder accepted: $explicitRecorder, quick: $quick)", async ({
            recorderFirst,
            explicitRecorder,
            quick,
        }) => {
            const person = await createPerson({
                userId: OWNER,
                displayName: "Jitka Dvořáková",
                primaryEmail: "o@example.test",
            });
            await db()
                .update(transcriptions)
                .set({
                    turns: encryptJsonField([
                        ...TURNS,
                        {
                            speaker: "speaker_1",
                            startMs: 5000,
                            endMs: 9000,
                            text: "Tak začneme.",
                        },
                        {
                            speaker: "speaker_2",
                            startMs: 9000,
                            endMs: 10000,
                            text: "Dobré ráno.",
                        },
                    ]),
                })
                .where(eq(transcriptions.id, transcriptId));
            const runId = await run("private", "ready");
            const recorderRow = {
                runId,
                userId: OWNER,
                kind: "speaker" as const,
                fingerprintHmac: "recorder",
                preTicked: true,
                decision: explicitRecorder ? ("accepted" as const) : null,
                payload: encryptJsonField({
                    label: "speaker_1",
                    personId: person.id,
                    recorder: true,
                    evidenceMs: [],
                    reason: "",
                }),
            };
            const chosenRow = {
                runId,
                userId: OWNER,
                kind: "speaker" as const,
                fingerprintHmac: "chosen",
                decision: "accepted" as const,
                choice: encryptJsonField({ personId: person.id }),
                payload: encryptJsonField({
                    label: "speaker_2",
                    personId: null,
                    evidenceMs: [],
                    reason: "",
                }),
            };
            const rows = await db()
                .insert(learnReviewItems)
                .values(
                    recorderFirst
                        ? [recorderRow, chosenRow]
                        : [chosenRow, recorderRow],
                )
                .returning();
            const access = await requireRecordingView(OWNER, REC, "private");
            const result = await finishReview(access, OWNER, {
                quick,
                versions: Object.fromEntries(
                    rows.map(({ id, version }) => [id, version]),
                ),
            });
            expect(result.applied).toBe(explicitRecorder ? 2 : 1);
            expect(result.skipped.map(({ code }) => code)).toEqual(
                explicitRecorder ? [] : ["answered_since"],
            );
            const speakers = await db()
                .select()
                .from(transcriptSpeakers)
                .where(
                    and(
                        eq(transcriptSpeakers.transcriptionId, transcriptId),
                        eq(transcriptSpeakers.personId, person.id),
                        eq(transcriptSpeakers.status, "confirmed"),
                    ),
                );
            expect(speakers.map(({ label }) => label).sort()).toEqual(
                explicitRecorder ? ["speaker_1", "speaker_2"] : ["speaker_2"],
            );
        });

        it.each([
            false,
            true,
        ])("keeps a legacy recorder answer when another spelling is unknown (quick: %s)", async (quick) => {
            const recorder = await createPerson({
                userId: OWNER,
                displayName: "Robin Vale",
            });
            await db()
                .update(transcriptions)
                .set({
                    turns: encryptJsonField([
                        { ...TURNS[0], speaker: " A " },
                        {
                            speaker: "B",
                            startMs: 5_000,
                            endMs: 9_000,
                            text: "Tak začneme.",
                        },
                    ]),
                })
                .where(eq(transcriptions.id, transcriptId));
            const confirmed = {
                userId: OWNER,
                transcriptionId: transcriptId,
                source: "user",
                status: "confirmed",
                confirmedByUserId: OWNER,
            } as const;
            await db()
                .insert(transcriptSpeakers)
                .values([
                    {
                        ...confirmed,
                        label: " A ",
                        personId: recorder.id,
                        updatedAt: new Date("2026-01-02T00:00:00Z"),
                    },
                    {
                        ...confirmed,
                        label: "A",
                        markedUnknown: true,
                        updatedAt: new Date("2026-01-01T00:00:00Z"),
                    },
                ]);
            const runId = await run("private", "ready");
            const [item] = await db()
                .insert(learnReviewItems)
                .values({
                    runId,
                    userId: OWNER,
                    kind: "speaker",
                    preTicked: true,
                    fingerprintHmac: "recorder",
                    payload: encryptJsonField({
                        label: "B",
                        personId: recorder.id,
                        recorder: true,
                        evidenceMs: [5_000],
                        reason: "",
                    }),
                })
                .returning();
            if (!item) throw new Error("Missing recorder review item");
            const access = await requireRecordingView(OWNER, REC, "private");
            const result = await finishReview(access, OWNER, {
                quick,
                versions: { [item.id]: item.version },
            });
            expect(result).toMatchObject({
                status: "finished",
                applied: 0,
                skipped: [{ itemId: item.id, code: "answered_since" }],
            });
            const saved = await db()
                .select({ label: transcriptSpeakers.label })
                .from(transcriptSpeakers)
                .where(
                    and(
                        eq(transcriptSpeakers.userId, OWNER),
                        eq(transcriptSpeakers.transcriptionId, transcriptId),
                        eq(transcriptSpeakers.personId, recorder.id),
                        eq(transcriptSpeakers.status, "confirmed"),
                    ),
                );
            expect(saved).toEqual([{ label: " A " }]);
        });

        it("proposes a new thing it heard, and not one rejected on another recording", async () => {
            await db()
                .update(transcriptions)
                .set({
                    detectedLanguage: "cs",
                    turns: encryptJsonField([
                        {
                            speaker: "speaker_0",
                            startMs: 0,
                            endMs: 5_000,
                            text: "Dobrý den, pro firmu Veltrix chystáme Lumenku. Veltrix chce znát rozpočet. Lumenka roste. Veltrix na Lumenku počká.",
                        },
                    ]),
                })
                .where(eq(transcriptions.id, transcriptId));
            const answer = {
                newRecords: [
                    {
                        ref: "n1",
                        kind: "entity",
                        typeKey: "organization",
                        name: "Veltrix",
                        speakerLabel: null,
                        evidence: ["00:00"],
                        reason: "the client",
                    },
                    {
                        ref: "n2",
                        kind: "entity",
                        typeKey: "project",
                        name: "Lumenka",
                        speakerLabel: null,
                        evidence: ["00:00"],
                        reason: "the project",
                    },
                ],
                speakers: [],
                corrections: [],
                facts: [],
            };
            const { runId } = (await (await learn(OWNER)).json()) as {
                runId: string;
            };
            reply({ mentions: [{ text: "Veltrix", turn: 0 }] });
            reply(answer);
            await expect(runJob(runId)).resolves.toMatchObject({
                status: "ready",
                items: 2,
            });
            expect(await statusAndStats(runId)).toMatchObject({
                stats: expect.objectContaining({ items_new_record: 2 }),
            });
            const prompt = JSON.stringify(createCompletion.mock.calls[1]?.[0]);
            expect(prompt).toContain("newRecords");
            expect(prompt).toContain('\\"notFound\\":[\\"Veltrix\\"]');

            // Veltrix rejected on another recording of the owner's.
            await insertRecordings(db(), {
                id: "rec-other",
                userId: OWNER,
                deviceSn: "SN-1",
                plaudFileId: "plaud-2",
                filename: encryptText("Other"),
                duration: 5_000,
                startTime: new Date("2026-09-02T10:00:00Z"),
                endTime: new Date("2026-09-02T10:00:05Z"),
                filesize: 11,
                fileMd5: "1".repeat(32),
                storageType: "local",
                storagePath: `${OWNER}/other.mp3`,
                plaudVersion: "1",
            });
            await db()
                .insert(learnDismissals)
                .values({
                    userId: OWNER,
                    itemId: "rec-other",
                    fingerprintHmac: learnFingerprintHmac(
                        newRecordFingerprint(
                            "entity",
                            "organization",
                            "Veltrix",
                        ),
                    ),
                    scopeWide: true,
                });
            await db().delete(learnRuns);
            const again = (await (await learn(OWNER)).json()) as {
                runId: string;
            };
            reply({ mentions: [] });
            reply(answer);
            await expect(runJob(again.runId)).resolves.toMatchObject({
                status: "ready",
                items: 1,
            });
            const items = await db().select().from(learnReviewItems);
            expect(
                items.map(
                    (item) =>
                        decryptJsonField<{ name: string }>(item.payload)?.name,
                ),
            ).toEqual(["Lumenka"]);
        });

        it("remembers a cold name, proposes it on a different item, and forgets its purged sources", async () => {
            const name = {
                name: "Pathfinder",
                kind: "entity",
                typeKey: "product",
            } as const;
            const turns = [
                {
                    ...(TURNS[0] as TranscriptTurn),
                    text: "Mluvíme o Pathfinderu.",
                },
            ];
            const answer = {
                newRecords: [
                    {
                        ...name,
                        ref: "n1",
                        speakerLabel: null,
                        evidence: ["00:00"],
                        reason: "Named in the recording",
                    },
                ],
                speakers: [],
                corrections: [],
                facts: [],
            };
            const next = "rec-next";
            await insertRecordings(db(), {
                id: next,
                userId: OWNER,
                deviceSn: "SN-1",
                plaudFileId: "plaud-next",
                filename: encryptText("Later recording"),
                duration: 5_000,
                startTime: new Date("2026-09-02T10:00:00Z"),
                endTime: new Date("2026-09-02T10:00:05Z"),
                filesize: 11,
                fileMd5: "1".repeat(32),
                storageType: "local",
                storagePath: `${OWNER}/later.mp3`,
                plaudVersion: "1",
            });
            await db()
                .update(transcriptions)
                .set({ turns: encryptJsonField(turns) })
                .where(eq(transcriptions.id, transcriptId));
            const [later] = await db()
                .insert(transcriptions)
                .values({
                    recordingId: next,
                    userId: OWNER,
                    text: encryptText(turns[0]?.text ?? ""),
                    turns: encryptJsonField(turns),
                    provider: "openai",
                    model: "gpt-4o-transcribe-diarize",
                    source: "riffado",
                })
                .returning();
            if (!later) throw new Error("Missing transcript");
            await db().insert(transcriptSpeakers).values({
                userId: OWNER,
                transcriptionId: later.id,
                label: "speaker_0",
                personId: null,
                status: "confirmed",
                source: "user",
                markedUnknown: true,
                confirmedByUserId: OWNER,
            });
            async function learnName(itemId: string) {
                const { runId } = await (await learn(OWNER, { itemId })).json();
                reply({ mentions: [] });
                reply(answer);
                return runJob(runId);
            }
            await expect(learnName(REC)).resolves.toMatchObject({
                status: "finished",
                items: 0,
            });
            await expect(learnName(REC)).resolves.toMatchObject({
                status: "finished",
                items: 0,
            });
            const [seen] = await db().select().from(learnSeenNames);
            expect(seen).toMatchObject({
                seenCount: 1,
                firstItemId: REC,
                lastItemId: REC,
            });
            expect(seen?.name).not.toBe(name.name);
            expect(decryptText(seen?.name)).toBe(name.name);
            await expect(
                listLearnNameSightings(orgUserId, next, "org", [name]),
            ).resolves.toEqual([]);
            await expect(
                listLearnNameSightings(OWNER, next, "private", [
                    { ...name, name: "Pathfinderu" },
                ]),
            ).resolves.toMatchObject([{ ...name, itemId: REC }]);
            await expect(learnName(next)).resolves.toMatchObject({
                status: "ready",
                items: 1,
            });
            expect(await db().select().from(learnSeenNames)).toMatchObject([
                { seenCount: 2, firstItemId: REC, lastItemId: next },
            ]);

            async function purge(itemId: string) {
                return deleteRecordingRoute(
                    new Request(`http://localhost/api/recordings/${itemId}`, {
                        method: "DELETE",
                        headers: { "x-test-user": OWNER },
                    }),
                    { params: Promise.resolve({ id: itemId }) },
                );
            }
            expect((await purge(REC)).status).toBe(200);
            expect(await db().select().from(learnSeenNames)).toMatchObject([
                { seenCount: 1, firstItemId: next, lastItemId: next },
            ]);
            expect((await purge(next)).status).toBe(200);
            expect(await db().select().from(learnSeenNames)).toEqual([]);
        }, 20_000);

        it("rejects a withdrawn Organization witness while the private sighting survives", async () => {
            const earlier = "org-owned-mail";
            const now = new Date("2026-09-02T10:00:00Z");
            const name = {
                kind: "entity",
                typeKey: "product",
                name: "Talvex",
            } as const;
            const sighting = {
                firstSeenAt: now.toISOString(),
                lastSeenAt: now.toISOString(),
            };
            await db()
                .insert(chatterItems)
                .values({
                    id: earlier,
                    kind: "mail",
                    userId: orgUserId,
                    occurredAt: now,
                    title: encryptText("Early mail"),
                });
            await db().transaction((tx) =>
                upsertLearnSeenNamesInTx(tx, orgUserId, [
                    {
                        ...name,
                        itemSources: {
                            [earlier]: { org: sighting, private: sighting },
                        },
                    },
                ]),
            );
            const witness = { ...name, itemId: earlier };
            await expect(
                listLearnNameSightings(orgUserId, REC, "org", [name]),
            ).resolves.toEqual([witness]);
            await db().transaction((tx) =>
                removeLearnSeenSourcesInTx(tx, orgUserId, [earlier], "org"),
            );

            await db().transaction(async (tx) => {
                await expect(
                    lockLearnNameSightingsInTx(tx, orgUserId, "private", [
                        witness,
                    ]),
                ).resolves.toBe(true);
                await expect(
                    lockLearnNameSightingsInTx(tx, orgUserId, "org", [witness]),
                ).resolves.toBe(false);
            });
            await expect(
                listLearnNameSightings(orgUserId, REC, "org", [name]),
            ).resolves.toEqual([]);
        });

        it("locks a recurrence witness against erasure and retries when the witness has already gone", async () => {
            const earlier = "earlier-mail";
            const name = {
                kind: "entity",
                typeKey: "product",
                name: "Talvex",
            } as const;
            const now = new Date();
            await db()
                .insert(chatterItems)
                .values({
                    id: earlier,
                    kind: "mail",
                    userId: OWNER,
                    occurredAt: now,
                    title: encryptText("Early mail"),
                });
            await db().transaction((tx) =>
                upsertLearnSeenNamesInTx(tx, OWNER, [
                    {
                        ...name,
                        itemSources: {
                            [earlier]: {
                                private: {
                                    firstSeenAt: now.toISOString(),
                                    lastSeenAt: now.toISOString(),
                                },
                            },
                        },
                    },
                ]),
            );
            await db().transaction(async (tx) => {
                expect(
                    await lockLearnNameSightingsInTx(tx, OWNER, "private", [
                        { ...name, itemId: earlier },
                    ]),
                ).toBe(true);
                await expect(
                    db().transaction(async (eraser) => {
                        await eraser.execute(
                            sql`set local lock_timeout = '150ms'`,
                        );
                        await removeLearnSeenSourcesInTx(eraser, OWNER, [
                            earlier,
                        ]);
                    }),
                ).rejects.toMatchObject({ cause: { code: "55P03" } });
            });
            await db()
                .update(transcriptions)
                .set({
                    turns: encryptJsonField([
                        { ...TURNS[0], text: "Mluvíme o Talvexu." },
                    ]),
                })
                .where(eq(transcriptions.id, transcriptId));
            const { runId } = await (await learn(OWNER)).json();
            reply({ mentions: [] });
            reply({
                newRecords: [
                    {
                        ...name,
                        ref: "n1",
                        speakerLabel: null,
                        evidence: ["00:00"],
                        reason: "Named in the item",
                    },
                ],
                speakers: [],
                corrections: [],
                facts: [],
            });
            afterSightings.current = () => eraseLearnResults(OWNER, earlier);
            try {
                await expect(runJob(runId)).resolves.toMatchObject({
                    status: "finished",
                    items: 0,
                });
                expect(await statusAndStats(runId)).toMatchObject({
                    stats: { fence_retries: 1 },
                });
                expect(await db().select().from(learnSeenNames)).toMatchObject([
                    { firstItemId: REC, seenCount: 1 },
                ]);
            } finally {
                afterSightings.current = null;
            }
        });

        it("commits two concurrent workers with opposite recurrence witnesses on their first attempts", async () => {
            const next = "rec-opposite";
            const now = new Date("2026-09-02T10:00:00Z");
            const first = {
                name: "Talvex",
                kind: "entity",
                typeKey: "product",
            } as const;
            const second = { ...first, name: "Talvexu" };
            await insertRecordings(db(), {
                id: next,
                userId: OWNER,
                deviceSn: "SN-1",
                plaudFileId: "plaud-opposite",
                filename: encryptText("Later recording"),
                duration: 5_000,
                startTime: now,
                endTime: new Date(now.getTime() + 5_000),
                filesize: 11,
                fileMd5: "1".repeat(32),
                storageType: "local",
                storagePath: `${OWNER}/opposite.mp3`,
                plaudVersion: "1",
            });
            const turnsFor = (name: string) => [
                { ...TURNS[0], text: `Mluvíme o ${name}.` },
            ];
            await db()
                .update(transcriptions)
                .set({
                    detectedLanguage: "cs",
                    turns: encryptJsonField(turnsFor(first.name)),
                })
                .where(eq(transcriptions.id, transcriptId));
            const [later] = await db()
                .insert(transcriptions)
                .values({
                    recordingId: next,
                    userId: OWNER,
                    text: encryptText(`Mluvíme o ${second.name}.`),
                    turns: encryptJsonField(turnsFor(second.name)),
                    detectedLanguage: "cs",
                    provider: "openai",
                    model: "gpt-4o-transcribe-diarize",
                    source: "riffado",
                })
                .returning({ id: transcriptions.id });
            if (!later) throw new Error("Missing transcript");
            await db().insert(transcriptSpeakers).values({
                userId: OWNER,
                transcriptionId: later.id,
                label: "speaker_0",
                personId: null,
                status: "confirmed",
                source: "user",
                markedUnknown: true,
            });
            const time = now.toISOString();
            const sighting = { firstSeenAt: time, lastSeenAt: time };
            await db().transaction((tx) =>
                upsertLearnSeenNamesInTx(tx, OWNER, [
                    { ...first, itemSources: { [REC]: { private: sighting } } },
                    {
                        ...second,
                        itemSources: { [next]: { private: sighting } },
                    },
                ]),
            );
            expect(
                await listLearnNameSightings(OWNER, REC, "private", [first]),
            ).toEqual([{ ...second, itemId: next }]);
            expect(
                await listLearnNameSightings(OWNER, next, "private", [second]),
            ).toEqual([{ ...first, itemId: REC }]);
            const { runId: firstRun } = await (await learn(OWNER)).json();
            const { runId: secondRun } = await (
                await learn(OWNER, { itemId: next })
            ).json();
            for (const name of [first, second]) {
                reply({ mentions: [] });
                reply({
                    newRecords: [
                        {
                            ...name,
                            ref: "n1",
                            speakerLabel: null,
                            evidence: ["00:00"],
                            reason: "Název zazněl v nahrávce",
                        },
                    ],
                    speakers: [],
                    corrections: [],
                    facts: [],
                });
            }

            const firstRead = Promise.withResolvers<void>();
            const secondRead = Promise.withResolvers<void>();
            afterSightings.current = async () => {
                afterSightings.current = async () => {
                    secondRead.resolve();
                };
                firstRead.resolve();
                await secondRead.promise;
            };
            const attempts: number[] = [];
            const retry = transactionRetry.retryOnDeadlock;
            const retries = vi
                .spyOn(transactionRetry, "retryOnDeadlock")
                .mockImplementation(async (write, options) => {
                    let count = 0;
                    try {
                        return await retry(() => {
                            count++;
                            return write();
                        }, options);
                    } finally {
                        attempts.push(count);
                    }
                });
            const jobs: ReturnType<typeof runJob>[] = [];
            try {
                await db().transaction(async (barrier) => {
                    const [firstKey] = await barrier
                        .select({ hash: learnSeenNames.nameHash })
                        .from(learnSeenNames)
                        .where(eq(learnSeenNames.userId, OWNER))
                        .orderBy(sql`${learnSeenNames.nameHash} collate "C"`)
                        .limit(1)
                        .for("update");
                    expect(firstKey).toBeDefined();
                    const firstJob = runJob(firstRun);
                    jobs.push(firstJob);
                    await Promise.race([
                        firstRead.promise,
                        firstJob.then(() => {
                            throw new Error(
                                "First worker completed before reading its witness",
                            );
                        }),
                    ]);
                    jobs.push(runJob(secondRun));
                    await vi.waitFor(
                        async () => {
                            const waiting = await db().execute<{
                                pid: number;
                            }>(sql`
                            select pid from pg_stat_activity
                            where datname = current_database()
                              and wait_event_type = 'Lock'
                              and query like '%learn_seen_names%'
                        `);
                            expect(waiting).toHaveLength(2);
                        },
                        { timeout: 5000, interval: 25 },
                    );
                    expect(attempts).toEqual([]);
                });
                const results = await Promise.all(jobs);
                expect(results).toMatchObject([
                    { status: "ready", items: 1 },
                    { status: "ready", items: 1 },
                ]);
                expect(attempts).toEqual([1, 1]);
            } finally {
                secondRead.resolve();
                await Promise.allSettled(jobs);
                afterSightings.current = null;
                retries.mockRestore();
            }
        }, 30_000);

        it("validates again when knowledge changed after it validated, and keeps what the tools counted", async () => {
            const tavesi = (
                await createEntity(OWNER, {
                    typeKey: "organization",
                    name: "Tavesi",
                })
            ).id;
            const { runId } = (await (await learn(OWNER)).json()) as {
                runId: string;
            };
            reply({ mentions: [{ text: "Tavesy", turn: 0 }] });
            createCompletion.mockImplementationOnce(async () => {
                // What the MCP route counts on the run meanwhile.
                await db()
                    .update(learnRuns)
                    .set({ stats: { tool_calls: 3 } })
                    .where(eq(learnRuns.id, runId));
                // Deleted after the final frame read the knowledge, before
                // the items are written.
                beforeVocabulary.current = () => deleteEntity(OWNER, tavesi);
                return {
                    choices: [
                        {
                            message: {
                                content: JSON.stringify({
                                    speakers: [],
                                    corrections: [
                                        {
                                            turnIndex: 0,
                                            charStart: 19,
                                            charEnd: 25,
                                            heard: "Tavesy",
                                            kind: "correct",
                                            target: { entityId: tavesi },
                                            replacement: "Tavesi",
                                        },
                                    ],
                                    facts: [],
                                }),
                            },
                        },
                    ],
                };
            });

            await expect(runJob(runId)).resolves.toMatchObject({
                status: "finished",
                items: 0,
            });
            expect(await db().select().from(learnReviewItems)).toEqual([]);
            expect((await statusAndStats(runId))?.stats).toMatchObject({
                tool_calls: 3,
                fence_retries: 1,
                dropped_outOfScope: 1,
            });
        });

        it("waits for a change about to commit before it writes, and validates again", async () => {
            const tavesi = (
                await createEntity(OWNER, {
                    typeKey: "organization",
                    name: "Tavesi",
                })
            ).id;
            const { runId } = (await (await learn(OWNER)).json()) as {
                runId: string;
            };
            let writer: Promise<unknown> = Promise.resolve();
            reply({ mentions: [{ text: "Tavesy", turn: 0 }] });
            createCompletion.mockImplementationOnce(async () => {
                // A change that has bumped its scope, and commits only
                // after the run's final transaction read the generations.
                beforeVocabulary.current = async () => {
                    let bumped = () => {};
                    const didBump = new Promise<void>((resolve) => {
                        bumped = resolve;
                    });
                    writer = db().transaction(async (tx) => {
                        await bumpScopeInTx(tx, [OWNER]);
                        bumped();
                        await new Promise((resolve) =>
                            setTimeout(resolve, 300),
                        );
                    });
                    await didBump;
                };
                return {
                    choices: [
                        {
                            message: {
                                content: JSON.stringify({
                                    speakers: [],
                                    corrections: [
                                        {
                                            turnIndex: 0,
                                            charStart: 19,
                                            charEnd: 25,
                                            heard: "Tavesy",
                                            kind: "correct",
                                            target: { entityId: tavesi },
                                            replacement: "Tavesi",
                                        },
                                    ],
                                    facts: [],
                                }),
                            },
                        },
                    ],
                };
            });
            await runJob(runId);
            await writer;
            expect((await statusAndStats(runId))?.stats).toMatchObject({
                fence_retries: 1,
            });
        });

        it("takes the vocabulary before the scopes, as writers do, so a type changing meanwhile deadlocks nothing", async () => {
            const tavesi = (
                await createEntity(OWNER, {
                    typeKey: "organization",
                    name: "Tavesi",
                })
            ).id;
            const { runId } = (await (await learn(OWNER)).json()) as {
                runId: string;
            };
            let writer: Promise<unknown> = Promise.resolve();
            reply({ mentions: [{ text: "Tavesy", turn: 0 }] });
            createCompletion.mockImplementationOnce(async () => {
                beforeVocabulary.current = async () => {
                    let bumped = () => {};
                    const didBump = new Promise<void>((resolve) => {
                        bumped = resolve;
                    });
                    // A type created, renamed or deleted: the vocabulary's
                    // version first, the scope generations last.
                    writer = db().transaction(async (tx) => {
                        await bumpVocabularyVersionInTx(tx);
                        bumped();
                        await new Promise((resolve) =>
                            setTimeout(resolve, 400),
                        );
                        await bumpScopeInTx(tx, [OWNER]);
                    });
                    await didBump;
                };
                return {
                    choices: [
                        {
                            message: {
                                content: JSON.stringify({
                                    speakers: [],
                                    corrections: [
                                        {
                                            turnIndex: 0,
                                            charStart: 19,
                                            charEnd: 25,
                                            heard: "Tavesy",
                                            kind: "correct",
                                            target: { entityId: tavesi },
                                            replacement: "Tavesi",
                                        },
                                    ],
                                    facts: [],
                                }),
                            },
                        },
                    ],
                };
            });
            await expect(runJob(runId)).resolves.toMatchObject({
                status: "finished",
            });
            await expect(writer).resolves.toBeUndefined();
            expect((await statusAndStats(runId))?.stats).toMatchObject({
                fence_retries: 1,
            });
        }, 30_000);

        it("writes the same words again elsewhere, whatever form a person confirmed before", async () => {
            const tavesi = (
                await createEntity(OWNER, {
                    typeKey: "organization",
                    name: "Tavesi",
                })
            ).id;
            await db()
                .update(transcriptions)
                .set({
                    turns: encryptJsonField([
                        {
                            speaker: "speaker_0",
                            startMs: 0,
                            endMs: 5_000,
                            text: "Máme tu Tavesy a Tavesy zase.",
                        },
                    ]),
                })
                .where(eq(transcriptions.id, transcriptId));
            await acceptCorrection({
                userId: OWNER,
                transcriptionId: transcriptId,
                revision: 0,
                actorUserId: OWNER,
                orgUserId,
                anchor: {
                    turnIndex: 0,
                    charStart: 8,
                    charEnd: 14,
                    heard: "Tavesy",
                },
                kind: "correct",
                target: { entityId: tavesi },
                replacement: "Tavesiho",
            });
            const { runId } = (await (await learn(OWNER)).json()) as {
                runId: string;
            };
            reply({ mentions: [{ text: "Tavesy", turn: 0 }] });
            reply({
                speakers: [],
                corrections: [
                    {
                        turnIndex: 0,
                        charStart: 17,
                        charEnd: 23,
                        heard: "Tavesy",
                        kind: "correct",
                        target: { entityId: tavesi },
                        replacement: "Tavesi",
                    },
                ],
                facts: [],
            });
            await runJob(runId);
            expect(
                (await listCorrections(OWNER, transcriptId)).map((row) => [
                    row.charStart,
                    row.kind,
                    row.replacement,
                ]),
            ).toEqual([
                [8, "correct", "Tavesiho"],
                [17, "fix", "Tavesi"],
            ]);
        });

        it("writes, pre-ticking nothing, when knowledge keeps moving", async () => {
            const tavesi = (
                await createEntity(OWNER, {
                    typeKey: "organization",
                    name: "Tavesi",
                })
            ).id;
            const { runId } = (await (await learn(OWNER)).json()) as {
                runId: string;
            };
            let made = 0;
            const again = async () => {
                made++;
                await createEntity(OWNER, {
                    typeKey: "organization",
                    name: `Busy ${made}`,
                });
                beforeVocabulary.current = again;
            };
            reply({ mentions: [{ text: "Tavesy", turn: 0 }] });
            createCompletion.mockImplementationOnce(async () => {
                beforeVocabulary.current = again;
                return {
                    choices: [
                        {
                            message: {
                                content: JSON.stringify({
                                    speakers: [],
                                    corrections: [
                                        {
                                            turnIndex: 0,
                                            charStart: 19,
                                            charEnd: 25,
                                            heard: "Tavesy",
                                            kind: "correct",
                                            target: { entityId: tavesi },
                                            replacement: "Tavesi",
                                        },
                                    ],
                                    facts: [],
                                }),
                            },
                        },
                    ],
                };
            });
            try {
                await expect(runJob(runId)).resolves.toMatchObject({
                    status: "ready",
                    items: 1,
                });
            } finally {
                beforeVocabulary.current = null;
            }
            expect(
                (await db().select().from(learnReviewItems)).map(
                    (item) => item.preTicked,
                ),
            ).toEqual([false]);
            expect((await statusAndStats(runId))?.stats).toMatchObject({
                fence_retries: 2,
            });
        });

        it("reads a ticked correction at every occurrence, whatever its case, as finishing applies it", async () => {
            await db()
                .update(transcriptions)
                .set({
                    turns: encryptJsonField([
                        {
                            speaker: "speaker_0",
                            startMs: 0,
                            endMs: 5_000,
                            text: "Dobrý den, máme tu Tavesy a tavesy znovu.",
                        },
                    ]),
                })
                .where(eq(transcriptions.id, transcriptId));
            const tavesi = (
                await createPerson({
                    userId: OWNER,
                    displayName: "Jan Tavesi",
                })
            ).id;
            const { runId } = (await (await learn(OWNER)).json()) as {
                runId: string;
            };
            const correction = (charStart: number, heard: string) => ({
                turnIndex: 0,
                charStart,
                charEnd: charStart + 6,
                heard,
                kind: "correct",
                target: { personId: tavesi },
                replacement: "Tavesi",
            });
            reply({ mentions: [{ text: "Tavesy", turn: 0 }] });
            reply({
                speakers: [],
                corrections: [
                    correction(19, "Tavesy"),
                    correction(28, "tavesy"),
                ],
                facts: [],
            });
            await runJob(runId);
            const [item] = await db().select().from(learnReviewItems);
            await db()
                .update(learnReviewItems)
                .set({ decision: "accepted", version: 1 })
                .where(eq(learnReviewItems.id, item?.id ?? ""));
            const during = await llmRendering(transcriptId);
            expect(during?.text).toBe(
                "speaker_0: Dobrý den, máme tu Tavesi a Tavesi znovu.",
            );
            await finishReview(
                await requireRecordingView(OWNER, REC, "private"),
                OWNER,
                { versions: { [item?.id ?? ""]: 1 } },
            );
            expect((await llmRendering(transcriptId))?.fingerprint).toBe(
                during?.fingerprint,
            );
        });

        it("keeps the status a rewrite set while a provider call was out, when that call then fails", async () => {
            const { runId } = (await (await learn(OWNER)).json()) as {
                runId: string;
            };
            createCompletion.mockImplementationOnce(async () => {
                // What the rewrite hook does, meanwhile.
                await db()
                    .update(learnRuns)
                    .set({ status: "superseded" })
                    .where(eq(learnRuns.id, runId));
                throw Object.assign(new Error("bad request"), { status: 400 });
            });
            await expect(runJob(runId)).rejects.toThrow();
            expect((await statusAndStats(runId))?.status).toBe("superseded");
        });

        it("finishes a run that found nothing new", async () => {
            const { runId } = (await (await learn(OWNER)).json()) as {
                runId: string;
            };
            reply({ mentions: [] });
            reply({
                speakers: [],
                corrections: [],
                facts: [],
            });
            await runJob(runId);
            expect((await statusAndStats(runId))?.status).toBe("finished");
        });

        it("is superseded when its transcript changed, and cancelled when its recording was shared since", async () => {
            const { runId } = (await (await learn(OWNER)).json()) as {
                runId: string;
            };
            await db()
                .update(transcriptions)
                .set({ revision: 5 })
                .where(eq(transcriptions.id, transcriptId));
            await runJob(runId);
            expect((await statusAndStats(runId))?.status).toBe("superseded");
            expect(createCompletion).not.toHaveBeenCalled();

            await db().delete(learnRuns);
            await db().delete(asyncJobs);
            const second = (await (await learn(OWNER)).json()) as {
                runId: string;
            };
            // Shared meanwhile (the gate would wait for the run; a share
            // from before the gate existed, or local mode switched off, would
            // not).
            const [root] = await db()
                .select({ id: recordingFolders.id })
                .from(recordingFolders)
                .where(eq(recordingFolders.userId, orgUserId));
            await db()
                .insert(recordingFolderAssignments)
                .values({
                    userId: orgUserId,
                    itemId: REC,
                    folderId: root?.id ?? "",
                });
            await runJob(second.runId);
            expect((await statusAndStats(second.runId))?.status).toBe(
                "cancelled",
            );
            expect(createCompletion).not.toHaveBeenCalled();
        });

        describe("reviewing", () => {
            type Handler = (
                request: Request,
                context: { params: Promise<Record<string, string>> },
            ) => Promise<Response>;
            const route = (
                handler: unknown,
                user: string,
                path: string,
                {
                    method = "GET",
                    body,
                    params = {},
                }: {
                    method?: string;
                    body?: object;
                    params?: Record<string, string>;
                } = {},
            ) =>
                (handler as Handler)(
                    new Request(
                        `http://localhost/api/recordings/${REC}/${path}`,
                        {
                            method,
                            headers: {
                                "content-type": "application/json",
                                "x-test-user": user,
                            },
                            ...(body ? { body: JSON.stringify(body) } : {}),
                        },
                    ),
                    { params: Promise.resolve({ id: REC, ...params }) },
                );

            async function readyRun() {
                const tavesi = (
                    await createEntity(OWNER, {
                        typeKey: "organization",
                        name: "Tavesi",
                    })
                ).id;
                const jitka = await createPerson({
                    userId: OWNER,
                    displayName: "Jitka Dvořáková",
                });
                // A person's name is asked about; a thing's would be written.
                const jan = await createPerson({
                    userId: OWNER,
                    displayName: "Jan Tavesi",
                });
                const { runId } = (await (await learn(OWNER)).json()) as {
                    runId: string;
                };
                reply({ mentions: [{ text: "Tavesy", turn: 0 }] });
                reply({
                    speakers: [],
                    corrections: [
                        {
                            turnIndex: 0,
                            charStart: 19,
                            charEnd: 25,
                            heard: "Tavesy",
                            kind: "correct",
                            target: { personId: jan.id },
                            replacement: "Tavesi",
                        },
                    ],
                    facts: [
                        {
                            relationKey: "works_for",
                            subject: { personId: jitka.id },
                            object: { entityId: tavesi },
                            speakerLabel: null,
                            start: "00:00",
                            end: "00:05",
                            sensitivity: "none",
                        },
                    ],
                });
                await runJob(runId);
                return { runId, tavesi, jitka, jan };
            }

            /** A run whose model answers with these corrections and facts. */
            async function runWith(
                corrections: object[],
                facts: object[] = [],
            ) {
                const { runId } = (await (await learn(OWNER)).json()) as {
                    runId: string;
                };
                reply({ mentions: [{ text: "Tavesy", turn: 0 }] });
                reply({ speakers: [], corrections, facts });
                await runJob(runId);
                return runId;
            }
            const misheard = (target: object, over: object = {}) => ({
                turnIndex: 0,
                charStart: 19,
                charEnd: 25,
                heard: "Tavesy",
                kind: "correct",
                target,
                replacement: "Tavesi",
                ...over,
            });
            const thing = async (owner = OWNER) =>
                (
                    await createEntity(owner, {
                        typeKey: "organization",
                        name: "Tavesi",
                    })
                ).id;
            const undoAt = async (index = 0) => {
                const listed = await listCorrections(OWNER, transcriptId);
                const correctionId = listed[index]?.id ?? "";
                const undone = await route(
                    deleteCorrectionRoute,
                    OWNER,
                    `corrections/${correctionId}`,
                    { method: "DELETE", params: { correctionId } },
                );
                expect(undone.status).toBe(200);
            };

            it("asks only about the fact once the thing's name is written", async () => {
                const tavesi = await thing();
                const jitka = await createPerson({
                    userId: OWNER,
                    displayName: "Jitka Dvořáková",
                });
                const runId = await runWith(
                    [misheard({ entityId: tavesi })],
                    [
                        {
                            relationKey: "works_for",
                            subject: { personId: jitka.id },
                            object: { entityId: tavesi },
                            speakerLabel: null,
                            start: "00:00",
                            end: "00:05",
                            sensitivity: "none",
                        },
                    ],
                );
                expect(await statusAndStats(runId)).toMatchObject({
                    status: "ready",
                    stats: { fixed: 1, items: 1, items_fact: 1 },
                });
                expect((await llmRendering(transcriptId))?.text).toBe(
                    "speaker_0: Dobrý den, máme tu Tavesi.",
                );
            });

            it("still asks about a person's name and a nickname", async () => {
                const jan = await createPerson({
                    userId: OWNER,
                    displayName: "Jan Tavesi",
                });
                await runWith([misheard({ personId: jan.id })]);
                expect(await db().select().from(transcriptCorrections)).toEqual(
                    [],
                );
                expect(await db().select().from(learnReviewItems)).toHaveLength(
                    1,
                );
                await db().delete(learnRuns);
                await runWith([
                    misheard(
                        { entityId: await thing() },
                        { kind: "link", replacement: null },
                    ),
                ]);
                expect(await db().select().from(transcriptCorrections)).toEqual(
                    [],
                );
                expect(await db().select().from(learnReviewItems)).toHaveLength(
                    1,
                );
            });

            it("corrects a private recording by the Organization's thing", async () => {
                const tavesi = await thing(orgUserId);
                await runWith([misheard({ entityId: tavesi })]);
                expect(
                    await db().select().from(transcriptCorrections),
                ).toMatchObject([
                    { userId: OWNER, kind: "fix", targetEntityId: tavesi },
                ]);
            });

            it("keeps an undone correction undone, until rejections are forgotten", async () => {
                const tavesi = await thing();
                await db()
                    .update(transcriptions)
                    .set({
                        turns: encryptJsonField([
                            {
                                speaker: "speaker_0",
                                startMs: 0,
                                endMs: 5_000,
                                text: "Dobrý den, máme tu Tavesy a tavesy.",
                            },
                        ]),
                    })
                    .where(eq(transcriptions.id, transcriptId));
                const both = [
                    misheard({ entityId: tavesi }),
                    misheard(
                        { entityId: tavesi },
                        { charStart: 28, charEnd: 34, heard: "tavesy" },
                    ),
                ];
                await runWith(both);
                expect(await listCorrections(OWNER, transcriptId)).toHaveLength(
                    2,
                );
                await undoAt(1);

                await runWith(both);
                // The other place stands; the undone one is neither written
                // nor asked about.
                expect(
                    (await listCorrections(OWNER, transcriptId)).map(
                        (row) => row.charStart,
                    ),
                ).toEqual([19]);
                expect(await db().select().from(learnReviewItems)).toEqual([]);

                // Nor under another record of the same name.
                const twin = await thing(orgUserId);
                await runWith([
                    misheard(
                        { entityId: twin },
                        { charStart: 28, charEnd: 34, heard: "tavesy" },
                    ),
                ]);
                expect(await listCorrections(OWNER, transcriptId)).toHaveLength(
                    1,
                );
                expect(await db().select().from(learnReviewItems)).toEqual([]);

                await forgetDismissals(
                    await requireRecordingView(OWNER, REC, "private"),
                );
                await runWith(both);
                expect(await listCorrections(OWNER, transcriptId)).toHaveLength(
                    2,
                );
            });

            it("makes an earlier summary again once, when the review beside the correction ends", async () => {
                await setAutomaticSummary({ correctAfterLearn: false });
                const tavesi = await thing();
                const jitka = await createPerson({
                    userId: OWNER,
                    displayName: "Jitka Dvořáková",
                });
                reply({
                    summary: "Tavesy came.",
                    keyPoints: [],
                    actionItems: [],
                });
                await generateSummaryForRecording(OWNER, REC);
                createCompletion.mockReset();
                const summaryJobs = () =>
                    db()
                        .select()
                        .from(asyncJobs)
                        .where(eq(asyncJobs.kind, "summary"));
                await runWith(
                    [misheard({ entityId: tavesi })],
                    [
                        {
                            relationKey: "works_for",
                            subject: { personId: jitka.id },
                            object: { entityId: tavesi },
                            speakerLabel: null,
                            start: "00:00",
                            end: "00:05",
                            sensitivity: "none",
                        },
                    ],
                );
                await advance();
                expect(await summaryJobs()).toEqual([]);

                const [fact] = await db().select().from(learnReviewItems);
                const finished = await route(
                    postFinishRoute,
                    OWNER,
                    "review/finish",
                    {
                        method: "POST",
                        body: { versions: { [fact?.id ?? ""]: 0 } },
                    },
                );
                expect(finished.status).toBe(200);
                await advance();
                expect(await summaryJobs()).toMatchObject([
                    { userId: OWNER, status: "pending" },
                ]);
            });

            it("makes an earlier summary again from the corrected words", async () => {
                await setAutomaticSummary({ correctAfterLearn: false });
                const tavesi = await thing();
                reply({
                    summary: "Tavesy came.",
                    keyPoints: [],
                    actionItems: [],
                });
                await generateSummaryForRecording(OWNER, REC);
                createCompletion.mockReset();
                await runWith([misheard({ entityId: tavesi })]);
                expect(
                    await db()
                        .select()
                        .from(asyncJobs)
                        .where(eq(asyncJobs.kind, "summary")),
                ).toMatchObject([{ userId: OWNER, status: "pending" }]);
            });

            it("finishes a ready review after its personal profile is permanently deleted", async () => {
                await setAutomaticSummary({ correctAfterLearn: false });
                const { runId } = await readyRun();
                const original = await resolveDefaultProfile(OWNER, "audio");
                await expect(
                    deletePersonalProfile({
                        ownerUserId: OWNER,
                        profileId: original.profile.id,
                        actor: {
                            kind: "user",
                            actorId: OWNER,
                            issuer: null,
                            subject: null,
                            capabilities: new Set(["use"]),
                            clientId: null,
                            clientPermissions: new Set(),
                            verifiedAt: null,
                        },
                    }),
                ).resolves.toEqual({ disposition: "tombstone" });
                const response = await route(getReviewRoute, OWNER, "review");
                const review = (await response.json()) as {
                    items: { id: string; version: number }[];
                };
                const finished = await route(
                    postFinishRoute,
                    OWNER,
                    "review/finish",
                    {
                        method: "POST",
                        body: {
                            versions: Object.fromEntries(
                                review.items.map((item) => [
                                    item.id,
                                    item.version,
                                ]),
                            ),
                        },
                    },
                );
                expect(finished.status).toBe(200);
                expect((await finished.json()).status).toBe("finished");
                expect(await statusOf(runId)).toBe("finished");
                const [retained] = await db()
                    .select()
                    .from(learnRuns)
                    .where(eq(learnRuns.id, runId));
                expect(retained?.profileRevisionId).toBe(original.revisionId);
            });

            it("shows its items to the owner with the names they refer to, and to nobody else", async () => {
                const { tavesi, jitka, jan } = await readyRun();
                const review = await route(getReviewRoute, OWNER, "review");
                const body = (await review.json()) as {
                    run: { status: string };
                    items: { kind: string; preTicked: boolean }[];
                    names: Record<string, string>;
                };
                expect(body.run.status).toBe("ready");
                expect(body.items.map((item) => item.kind).sort()).toEqual([
                    "correction",
                    "fact",
                ]);
                expect(body.names).toEqual({
                    [tavesi]: "Tavesi",
                    [jitka.id]: "Jitka Dvořáková",
                    [jan.id]: "Jan Tavesi",
                });
                expect(
                    (await route(getReviewRoute, BOB, "review")).status,
                ).toBe(404);
            });

            it("keeps drafts by version, and finishing applies what is ticked and remembers what is not", async () => {
                await readyRun();
                const { items } = (await (
                    await route(getReviewRoute, OWNER, "review")
                ).json()) as {
                    items: { id: string; kind: string; version: number }[];
                };
                const correction = items.find(
                    (item) => item.kind === "correction",
                );
                const fact = items.find((item) => item.kind === "fact");
                const patch = (id: string, body: object) =>
                    route(patchItemRoute, OWNER, `review/items/${id}`, {
                        method: "PATCH",
                        body,
                        params: { itemId: id },
                    });
                expect(
                    (
                        await patch(correction?.id ?? "", {
                            decision: "accepted",
                            version: 5,
                        })
                    ).status,
                ).toBe(409);
                const decided = await patch(correction?.id ?? "", {
                    decision: "accepted",
                    version: 0,
                });
                await expect(decided.json()).resolves.toEqual({ version: 1 });

                const finished = await route(
                    postFinishRoute,
                    OWNER,
                    "review/finish",
                    {
                        method: "POST",
                        body: {
                            versions: {
                                [correction?.id ?? ""]: 1,
                                [fact?.id ?? ""]: 0,
                            },
                        },
                    },
                );
                await expect(finished.json()).resolves.toMatchObject({
                    status: "finished",
                    applied: 1,
                    dismissed: 1,
                    skipped: [],
                });
                const corrections = await db()
                    .select({
                        userId: transcriptCorrections.userId,
                        charStart: transcriptCorrections.charStart,
                    })
                    .from(transcriptCorrections);
                expect(corrections).toEqual([{ userId: OWNER, charStart: 19 }]);
                expect(await db().select().from(learnDismissals)).toHaveLength(
                    1,
                );
                expect(
                    (await route(getReviewRoute, OWNER, "review")).status,
                ).toBe(200);
            });

            it("feeds the model the ticked corrections of an unfinished review, then the confirmed ones", async () => {
                await readyRun();
                const before = await llmRendering(transcriptId);
                expect(before?.text).toBe(
                    "speaker_0: Dobrý den, máme tu Tavesy.",
                );
                const { items } = (await (
                    await route(getReviewRoute, OWNER, "review")
                ).json()) as {
                    items: { id: string; kind: string; version: number }[];
                };
                const correction = items.find(
                    (item) => item.kind === "correction",
                );
                const fact = items.find((item) => item.kind === "fact");
                const id = correction?.id ?? "";
                await route(patchItemRoute, OWNER, `review/items/${id}`, {
                    method: "PATCH",
                    body: { decision: "accepted", version: 0, choice: null },
                    params: { itemId: id },
                });
                const ticked = await llmRendering(transcriptId);
                expect(ticked?.text).toBe(
                    "speaker_0: Dobrý den, máme tu Tavesi.",
                );
                expect(ticked?.fingerprint).not.toBe(before?.fingerprint);

                await route(postFinishRoute, OWNER, "review/finish", {
                    method: "POST",
                    body: {
                        versions: { [id]: 1, [fact?.id ?? ""]: 0 },
                    },
                });
                const finished = await llmRendering(transcriptId);
                expect(finished?.text).toBe(ticked?.text);
                expect(finished?.fingerprint).toBe(ticked?.fingerprint);
                expect(finished?.turns[0]?.text).toBe(
                    "Dobrý den, máme tu Tavesi.",
                );
            });

            it("lists a transcript's corrections with what they mean, and undoes one for whoever may change it", async () => {
                const { tavesi } = await readyRun();
                const { items } = (await (
                    await route(getReviewRoute, OWNER, "review")
                ).json()) as {
                    items: { id: string; kind: string }[];
                };
                const id =
                    items.find((item) => item.kind === "correction")?.id ?? "";
                const fact =
                    items.find((item) => item.kind === "fact")?.id ?? "";
                await route(patchItemRoute, OWNER, `review/items/${id}`, {
                    method: "PATCH",
                    body: { decision: "accepted", version: 0, choice: null },
                    params: { itemId: id },
                });
                await route(postFinishRoute, OWNER, "review/finish", {
                    method: "POST",
                    body: { versions: { [id]: 1, [fact]: 0 } },
                });

                const listed = await route(
                    getCorrectionsRoute,
                    OWNER,
                    "corrections?source=riffado",
                );
                expect(listed.status).toBe(200);
                const body = (await listed.json()) as {
                    transcriptionId: string;
                    canUndo: boolean;
                    corrections: {
                        id: string;
                        turnIndex: number;
                        charStart: number;
                        heard: string;
                        kind: string;
                        replacement: string | null;
                        meaning: string;
                    }[];
                };
                expect(body).toMatchObject({
                    transcriptionId: transcriptId,
                    canUndo: true,
                    corrections: [
                        {
                            turnIndex: 0,
                            charStart: 19,
                            heard: "Tavesy",
                            kind: "correct",
                            replacement: "Tavesi",
                            meaning: "Jan Tavesi",
                        },
                    ],
                });
                expect(tavesi).toBeTruthy();
                expect(
                    (
                        await route(
                            getCorrectionsRoute,
                            BOB,
                            "corrections?source=riffado",
                        )
                    ).status,
                ).toBe(404);

                const correctionId = body.corrections[0]?.id ?? "";
                const undo = (user: string) =>
                    route(
                        deleteCorrectionRoute,
                        user,
                        `corrections/${correctionId}`,
                        {
                            method: "DELETE",
                            params: { correctionId },
                        },
                    );
                expect((await undo(BOB)).status).toBe(404);
                expect((await undo(OWNER)).status).toBe(200);
                expect(await db().select().from(transcriptCorrections)).toEqual(
                    [],
                );
                expect((await undo(OWNER)).status).toBe(404);
            });

            it("summarizes the corrected transcript, and says when the corrections moved on", async () => {
                await readyRun();
                const { items } = (await (
                    await route(getReviewRoute, OWNER, "review")
                ).json()) as { items: { id: string; kind: string }[] };
                const id =
                    items.find((item) => item.kind === "correction")?.id ?? "";
                const fact =
                    items.find((item) => item.kind === "fact")?.id ?? "";
                await route(patchItemRoute, OWNER, `review/items/${id}`, {
                    method: "PATCH",
                    body: { decision: "accepted", version: 0, choice: null },
                    params: { itemId: id },
                });
                await route(postFinishRoute, OWNER, "review/finish", {
                    method: "POST",
                    body: { versions: { [id]: 1, [fact]: 0 } },
                });

                createCompletion.mockReset();
                reply({
                    summary: "Tavesi came.",
                    keyPoints: [],
                    actionItems: [],
                });
                await generateSummaryForRecording(OWNER, REC);
                const sent = JSON.stringify(
                    createCompletion.mock.calls[0]?.[0],
                );
                expect(sent).toContain("máme tu Tavesi.");
                expect(sent).not.toContain("Tavesy");
                const summary = async () =>
                    (await (
                        await route(getSummaryRoute, OWNER, "summary")
                    ).json()) as { summary: string; stale?: boolean };
                expect(await summary()).toMatchObject({
                    summary: expect.stringContaining("Tavesi"),
                    stale: false,
                });

                const [correction] = await db()
                    .select({ id: transcriptCorrections.id })
                    .from(transcriptCorrections);
                await route(
                    deleteCorrectionRoute,
                    OWNER,
                    `corrections/${correction?.id}`,
                    {
                        method: "DELETE",
                        params: { correctionId: correction?.id ?? "" },
                    },
                );
                expect((await summary()).stale).toBe(true);
                // Auto-summarize is off: nothing is summarized again.
                expect(
                    await db()
                        .select()
                        .from(asyncJobs)
                        .where(eq(asyncJobs.kind, "summary")),
                ).toEqual([]);
            });

            it("summarizes again when the corrections change and auto-summarize is on", async () => {
                await setAutomaticSummary({ correctAfterLearn: false });
                await readyRun();
                const { items } = (await (
                    await route(getReviewRoute, OWNER, "review")
                ).json()) as { items: { id: string; kind: string }[] };
                const id =
                    items.find((item) => item.kind === "correction")?.id ?? "";
                const fact =
                    items.find((item) => item.kind === "fact")?.id ?? "";
                await route(patchItemRoute, OWNER, `review/items/${id}`, {
                    method: "PATCH",
                    body: { decision: "accepted", version: 0, choice: null },
                    params: { itemId: id },
                });
                await route(postFinishRoute, OWNER, "review/finish", {
                    method: "POST",
                    body: { versions: { [id]: 1, [fact]: 0 } },
                });
                createCompletion.mockReset();
                reply({
                    summary: "Tavesi came.",
                    keyPoints: [],
                    actionItems: [],
                });
                await generateSummaryForRecording(OWNER, REC);
                const summaryJobs = () =>
                    db()
                        .select()
                        .from(asyncJobs)
                        .where(eq(asyncJobs.kind, "summary"));
                const undoLast = async () => {
                    const [correction] = await db()
                        .select({ id: transcriptCorrections.id })
                        .from(transcriptCorrections);
                    await route(
                        deleteCorrectionRoute,
                        OWNER,
                        `corrections/${correction?.id}`,
                        {
                            method: "DELETE",
                            params: { correctionId: correction?.id ?? "" },
                        },
                    );
                };

                await undoLast();
                expect(await summaryJobs()).toMatchObject([
                    { userId: OWNER, status: "pending" },
                ]);
            });

            it("exports the transcript as people read it: its confirmed corrections applied", async () => {
                await readyRun();
                const { items } = (await (
                    await route(getReviewRoute, OWNER, "review")
                ).json()) as { items: { id: string; kind: string }[] };
                const id =
                    items.find((item) => item.kind === "correction")?.id ?? "";
                const fact =
                    items.find((item) => item.kind === "fact")?.id ?? "";
                const exported = async () =>
                    (
                        await getRecordingMarkdownDocument(
                            OWNER,
                            REC,
                            "transcript",
                            { source: "riffado" },
                        )
                    )?.content;
                // Ticked in a review not yet finished: not in an export.
                await route(patchItemRoute, OWNER, `review/items/${id}`, {
                    method: "PATCH",
                    body: { decision: "accepted", version: 0, choice: null },
                    params: { itemId: id },
                });
                expect(await exported()).not.toContain("Tavesi");
                await route(postFinishRoute, OWNER, "review/finish", {
                    method: "POST",
                    body: { versions: { [id]: 1, [fact]: 0 } },
                });
                const content = await exported();
                expect(content).toContain("máme tu Tavesi.");
                expect(content).not.toContain("Tavesy");
            });

            it("says at share time whether the summary reads as the Organization will", async () => {
                await readyRun();
                const { items } = (await (
                    await route(getReviewRoute, OWNER, "review")
                ).json()) as { items: { id: string; kind: string }[] };
                const id =
                    items.find((item) => item.kind === "correction")?.id ?? "";
                const fact =
                    items.find((item) => item.kind === "fact")?.id ?? "";
                await route(patchItemRoute, OWNER, `review/items/${id}`, {
                    method: "PATCH",
                    body: { decision: "accepted", version: 0, choice: null },
                    params: { itemId: id },
                });
                await route(postFinishRoute, OWNER, "review/finish", {
                    method: "POST",
                    body: { versions: { [id]: 1, [fact]: 0 } },
                });
                createCompletion.mockReset();
                reply({
                    summary: "Tavesi came.",
                    keyPoints: [],
                    actionItems: [],
                });
                await generateSummaryForRecording(OWNER, REC);

                const [root] = await db()
                    .select({ id: recordingFolders.id })
                    .from(recordingFolders)
                    .where(eq(recordingFolders.userId, orgUserId));
                const shared = await route(shareRoute, OWNER, "folders", {
                    method: "POST",
                    body: { folderId: root?.id ?? "" },
                });
                // The owner's corrections are published with it, so the
                // Organization reads what the summary read.
                expect(await shared.json()).toEqual({
                    assigned: true,
                    summaryStale: false,
                    placement: "shared",
                    processing: expect.objectContaining({
                        access: {
                            role: "owner",
                            shared: true,
                            contentView: "org",
                        },
                    }),
                });
                const orgSummary = async () =>
                    (
                        (await (
                            await route(
                                getSummaryRoute,
                                OWNER,
                                "summary?view=org",
                            )
                        ).json()) as { stale?: boolean }
                    ).stale;
                expect(await orgSummary()).toBe(false);
                // The Organization takes the correction back: it now reads
                // otherwise than the summary did.
                const [correction] = await db()
                    .select({ id: transcriptCorrections.id })
                    .from(transcriptCorrections);
                await route(
                    deleteCorrectionRoute,
                    orgUserId,
                    `corrections/${correction?.id}?view=org`,
                    {
                        method: "DELETE",
                        params: { correctionId: correction?.id ?? "" },
                    },
                );
                expect(await orgSummary()).toBe(true);
            });

            it("summarizes again after a finish that applied nothing but took back what the summary read", async () => {
                // Seed this choice into the immutable profile before Learn
                // records the revision it will use through review finish.
                await setAutomaticSummary({ correctAfterLearn: false });
                await readyRun();
                const { items } = (await (
                    await route(getReviewRoute, OWNER, "review")
                ).json()) as { items: { id: string; kind: string }[] };
                const id =
                    items.find((item) => item.kind === "correction")?.id ?? "";
                const fact =
                    items.find((item) => item.kind === "fact")?.id ?? "";
                await route(patchItemRoute, OWNER, `review/items/${id}`, {
                    method: "PATCH",
                    body: { decision: "accepted", version: 0, choice: null },
                    params: { itemId: id },
                });
                // Summarized while the review waits: the tick is read.
                createCompletion.mockReset();
                reply({
                    summary: "Tavesi came.",
                    keyPoints: [],
                    actionItems: [],
                });
                await generateSummaryForRecording(OWNER, REC);
                // No correction pass: it would refresh the summary itself,
                // once it ends.
                // Unticked after all, and finished: nothing applied.
                await route(patchItemRoute, OWNER, `review/items/${id}`, {
                    method: "PATCH",
                    body: { decision: "rejected", version: 1, choice: null },
                    params: { itemId: id },
                });
                const finished = await route(
                    postFinishRoute,
                    OWNER,
                    "review/finish",
                    {
                        method: "POST",
                        body: { versions: { [id]: 2, [fact]: 0 } },
                    },
                );
                await expect(finished.json()).resolves.toMatchObject({
                    status: "finished",
                    applied: 0,
                });
                expect(
                    await db()
                        .select()
                        .from(asyncJobs)
                        .where(eq(asyncJobs.kind, "summary")),
                ).toMatchObject([{ userId: OWNER, status: "pending" }]);
            });

            it("supersedes instead of finishing when the transcript changed", async () => {
                const { runId } = await readyRun();
                await db()
                    .update(transcriptions)
                    .set({ revision: 9 })
                    .where(eq(transcriptions.id, transcriptId));
                const finished = await route(
                    postFinishRoute,
                    OWNER,
                    "review/finish",
                    { method: "POST", body: {} },
                );
                await expect(finished.json()).resolves.toMatchObject({
                    status: "superseded",
                });
                expect((await statusAndStats(runId))?.status).toBe(
                    "superseded",
                );
                expect(await db().select().from(transcriptCorrections)).toEqual(
                    [],
                );
            });
        });
    });

    it("lists the owner’s reviews in both views, where currently accessible", async () => {
        await run("private", "ready");
        expect(await reviewQueue(OWNER)).toMatchObject([
            { id: REC, filename: "Weekly" },
        ]);
        // An Organization run on a recording no longer shared (a
        // withdrawal landing between two reads).
        await db().delete(learnRuns);
        await run("org", "ready");
        expect(await reviewQueue(OWNER)).toEqual([]);
        const [root] = await db()
            .select({ id: recordingFolders.id })
            .from(recordingFolders)
            .where(eq(recordingFolders.userId, orgUserId));
        await db()
            .insert(recordingFolderAssignments)
            .values({
                userId: orgUserId,
                itemId: REC,
                folderId: root?.id ?? "",
            });
        expect(await reviewQueue(OWNER)).toMatchObject([
            { id: REC, filename: "Weekly", view: "org" },
        ]);
        expect(await reviewQueue(orgUserId)).toEqual([]);
        expect(await reviewQueue(BOB)).toEqual([]);
    });

    it("hands a member none of the owner's private corrections when a withdrawal lands mid-request", async () => {
        await db()
            .update(transcriptions)
            .set({
                turns: encryptJsonField([
                    {
                        speaker: "speaker_0",
                        startMs: 0,
                        endMs: 5_000,
                        text: "Dobrý den, máme tu Tavesy.",
                    },
                ]),
            })
            .where(eq(transcriptions.id, transcriptId));
        const typeKey = await createPrivateType(OWNER, {
            kind: "entity",
            label: "Secret project",
        });
        const secret = (
            await createEntity(OWNER, { typeKey, name: "Project Nightjar" })
        ).id;
        await acceptCorrection({
            userId: OWNER,
            transcriptionId: transcriptId,
            revision: 0,
            actorUserId: OWNER,
            orgUserId,
            anchor: {
                turnIndex: 0,
                charStart: 19,
                charEnd: 25,
                heard: "Tavesy",
            },
            kind: "correct",
            target: { entityId: secret },
            replacement: "Nightjar-Private",
        });
        const [root] = await db()
            .select({ id: recordingFolders.id })
            .from(recordingFolders)
            .where(eq(recordingFolders.userId, orgUserId));
        await addRecordingToFolder({
            userId: OWNER,
            recordingId: REC,
            folderId: root?.id ?? "",
        });
        knowledgeStore().invalidateAll();
        const withdrawMidRequest = () => {
            afterAuthorize.current = async () => {
                await unshareRecording(OWNER, REC, { withdraw: true });
            };
        };

        withdrawMidRequest();
        const markdown = await getMarkdownRoute(
            new Request(
                `http://localhost/api/recordings/${REC}/markdown/transcript?view=org&source=riffado`,
                { headers: { "x-test-user": BOB } },
            ),
            { params: Promise.resolve({ id: REC, kind: "transcript" }) },
        );
        expect(await markdown.text()).not.toContain("Nightjar");
        expect(markdown.status).toBe(404);
    });

    it("counts a ready review only for the item owner", async () => {
        await run("private", "ready");
        await run("private", "finished");
        await run("org", "ready");
        expect(await pendingReviewCount(OWNER)).toBe(1);
        expect([...(await recordingsNeedingReview(OWNER))]).toEqual([REC]);
        expect(await pendingReviewCount(BOB)).toBe(0);
        expect(await pendingReviewCount(orgUserId)).toBe(0);
        const answer = await getPending(
            new Request("http://localhost/api/learn/pending", {
                headers: { "x-test-user": OWNER },
            }),
            { params: Promise.resolve({}) },
        );
        await expect(answer.json()).resolves.toEqual({ count: 1 });
    });

    it("goes into its owner's archive with what it proposed, and the Organization's runs do not", async () => {
        const mine = await run("private", "ready");
        await db()
            .insert(learnReviewItems)
            .values({
                runId: mine,
                userId: OWNER,
                kind: "correction",
                fingerprintHmac: "f",
                payload: encryptJsonField({ heard: "Tavesy" }),
                preTicked: true,
            });
        await run("org", "ready");

        const storage = new ArchiveStorage();
        await buildAndUploadExportArchive({
            scope: { kind: "personal", userId: OWNER },
            sourceStorage: storage,
            mailStorage: storage,
            destinationStorage: storage,
            storageKey: "exports/owner.zip",
        });
        const directory = await unzipper.Open.buffer(storage.uploaded);
        const file = directory.files.find(
            (entry) => entry.path === "knowledge/learn.json",
        );
        const learnJson = JSON.parse(
            (await file?.buffer())?.toString("utf-8") ?? "{}",
        );
        expect(learnJson.runs.map((row: { id: string }) => row.id)).toEqual([
            mine,
        ]);
        expect(learnJson.items).toEqual([
            {
                runId: mine,
                kind: "correction",
                preTicked: true,
                decision: null,
                choice: null,
                outcome: null,
                version: 0,
                dependsOnLabel: null,
                payload: { heard: "Tavesy" },
            },
        ]);
    });
});

/** Captures the archive; the recording's audio is not there. */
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
