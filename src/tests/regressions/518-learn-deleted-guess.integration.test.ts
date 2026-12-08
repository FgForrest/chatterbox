import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
    learnRuns,
    transcriptions,
    transcriptSpeakers,
    users,
} from "@/db/schema";
import { sanitizeDatabaseError } from "@/lib/database-error";
import { encryptJsonField, encryptText } from "@/lib/encryption/fields";
import * as orgPeople from "@/lib/knowledge/org-people";
import { createPerson, deletePerson } from "@/lib/knowledge/people";
import { bumpScopeInTx } from "@/lib/knowledge/scope-generation";
import { seedCoreVocabulary } from "@/lib/knowledge/vocabulary";
import { learnJobHandler } from "@/lib/learn/learn-job-handler";
import { decideReviewItem, finishReview, loadReview } from "@/lib/learn/review";
import type { LearnChat } from "@/lib/learn/run-fallback";
import { ensureOrgAccount } from "@/lib/org/account";
import { requireRecordingView } from "@/lib/sharing/access";
import type { TranscriptTurn } from "@/lib/transcription/turns";
import { insertRecordings } from "@/tests/integration/items";
import {
    createMigratedTestDatabase,
    getTestDatabaseUrl,
    type TestPostgresDatabase,
} from "@/tests/integration/postgres";
import { seedExistingPersonalProfiles } from "@/tests/integration/profile-fixtures";

const OWNER = "guess-owner";
const RECORDING = "guess-recording";
const TURNS: TranscriptTurn[] = [
    { speaker: "speaker_0", startMs: 0, endMs: 5_000, text: "Welcome." },
    {
        speaker: "speaker_1",
        startMs: 5_000,
        endMs: 9_000,
        text: "Let's begin.",
    },
];

const { dbProxy, dbRef, complete, mockEnv } = vi.hoisted(() => {
    const ref: { current: Record<PropertyKey, unknown> | null } = {
        current: null,
    };
    return {
        dbRef: ref,
        dbProxy: new Proxy(
            {},
            {
                get: (_target, key) => {
                    if (!ref.current)
                        throw new Error("Test database not initialized");
                    const value = ref.current[key];
                    return typeof value === "function"
                        ? value.bind(ref.current)
                        : value;
                },
            },
        ),
        complete: vi.fn<LearnChat["complete"]>(),
        mockEnv: {
            IS_HOSTED: false,
            SELF_HOST_MODE: "shared",
            ORG_ACCOUNT_EMAIL: "org@example.test",
            ORG_ACCOUNT_PASSWORD: "test-password",
            ENCRYPTION_KEY: "0123456789abcdef".repeat(4),
            BETTER_AUTH_SECRET: "test-secret-test-secret-test-secret-00",
            DATABASE_URL: "postgres://unused",
        },
    };
});

vi.mock("@/db", () => ({ db: dbProxy, sqlClient: null }));
vi.mock("@/lib/env", () => ({ env: mockEnv }));
vi.mock("@/lib/jobs/nudge", () => ({ nudge: vi.fn() }));
vi.mock("@/lib/posthog-server", () => ({
    captureServerEvent: vi.fn(),
    captureServerException: vi.fn(),
}));
vi.mock("@/lib/learn/chat-clients", () => ({
    learnChatClients: async () => ({
        chat: { complete },
        bridge: { complete: vi.fn() },
        provider: "fixture",
        baseUrl: null,
        model: "fixture",
        payerUserId: OWNER,
    }),
}));

const testDatabaseUrl = getTestDatabaseUrl();
const describeWithDatabase = testDatabaseUrl ? describe : describe.skip;

describeWithDatabase(
    "Learn stores a guess for a deleted person (PostgreSQL)",
    () => {
        let database: TestPostgresDatabase;

        beforeAll(async () => {
            database = await createMigratedTestDatabase(
                testDatabaseUrl ?? "",
                "learn_deleted_guess",
            );
            dbRef.current = database.db as unknown as Record<
                PropertyKey,
                unknown
            >;
        }, 120_000);

        afterAll(async () => {
            dbRef.current = null;
            await database?.dispose();
        }, 30_000);

        it("keeps the guess unticked in review and skips it if accepted at Finish", async () => {
            const { db } = database;
            await db
                .insert(users)
                .values({ id: OWNER, email: "owner@example.test" });
            await ensureOrgAccount();
            await seedExistingPersonalProfiles(OWNER, mockEnv);
            await seedCoreVocabulary();
            await insertRecordings(db, {
                id: RECORDING,
                userId: OWNER,
                deviceSn: "fixture-device",
                plaudFileId: "fixture-file",
                filename: encryptText("Weekly meeting"),
                duration: 9_000,
                startTime: new Date("2026-09-01T10:00:00Z"),
                endTime: new Date("2026-09-01T10:00:09Z"),
                filesize: 1,
                fileMd5: "0".repeat(32),
                storageType: "local",
                storagePath: `${OWNER}/recording.mp3`,
                plaudVersion: "1",
            });
            const [transcript] = await db
                .insert(transcriptions)
                .values({
                    userId: OWNER,
                    recordingId: RECORDING,
                    source: "riffado",
                    provider: "fixture-stt",
                    model: "fixture-stt-model",
                    detectedLanguage: "en",
                    text: encryptText(
                        TURNS.map((turn) => turn.text).join("\n"),
                    ),
                    turns: encryptJsonField(TURNS),
                })
                .returning({ id: transcriptions.id });
            if (!transcript) throw new Error("Test transcript missing");
            await db.insert(transcriptSpeakers).values({
                userId: OWNER,
                transcriptionId: transcript.id,
                label: "speaker_0",
                source: "user",
                status: "confirmed",
                markedUnknown: true,
                confirmedByUserId: OWNER,
            });
            const [run] = await db
                .insert(learnRuns)
                .values({
                    userId: OWNER,
                    scopeUserId: OWNER,
                    actorUserId: OWNER,
                    itemId: RECORDING,
                    transcriptionId: transcript.id,
                    transcriptRevision: 0,
                    vocabularyVersion: 0,
                    view: "private",
                    trigger: "manual",
                    status: "queued",
                })
                .returning({ id: learnRuns.id });
            if (!run) throw new Error("Test Learn run missing");
            const person = await createPerson({
                userId: OWNER,
                displayName: "Mira Ford",
            });
            complete.mockResolvedValueOnce(JSON.stringify({ mentions: [] }));
            complete.mockResolvedValueOnce(
                JSON.stringify({
                    speakers: [
                        {
                            label: "speaker_1",
                            personId: person.id,
                            evidence: [],
                            reason: "Likely from the Almanac.",
                            guess: { confidence: 0.45, clues: ["almanac"] },
                        },
                    ],
                    facts: [],
                    corrections: [],
                }),
            );

            const lock = orgPeople.lockOrgPeopleShared;
            let passes = 0;
            const storeLock = vi
                .spyOn(orgPeople, "lockOrgPeopleShared")
                .mockImplementation(async (tx) => {
                    passes++;
                    if (passes < 3) {
                        await db.transaction((otherTx) =>
                            bumpScopeInTx(otherTx, [OWNER]),
                        );
                    } else if (passes === 3) {
                        await deletePerson(OWNER, person.id);
                    }
                    await lock(tx);
                });
            let storeError: unknown;
            try {
                await learnJobHandler.run({
                    payload: { runId: run.id },
                    userId: OWNER,
                    jobId: "fixture-job",
                    attempt: 1,
                    maxAttempts: 2,
                    signal: new AbortController().signal,
                    reportProgress: () => {},
                });
            } catch (error) {
                storeError = sanitizeDatabaseError(error);
            } finally {
                storeLock.mockRestore();
            }

            const access = await requireRecordingView(
                OWNER,
                RECORDING,
                "private",
            );
            const review = await loadReview(access);
            expect(passes).toBe(3);
            expect({
                status: review.run?.status,
                items: review.items.length,
                storeError,
            }).toEqual({
                status: "ready",
                items: 1,
                storeError: undefined,
            });
            const [guess] = review.items;
            if (!guess) throw new Error("Test speaker guess missing");
            expect(guess).toMatchObject({
                kind: "speaker",
                preTicked: false,
                decision: null,
                payload: {
                    label: "speaker_1",
                    personId: person.id,
                    guess: { confidence: 0.45 },
                },
            });
            const speakerRows = () =>
                db
                    .select({ id: transcriptSpeakers.id })
                    .from(transcriptSpeakers)
                    .where(
                        and(
                            eq(transcriptSpeakers.userId, OWNER),
                            eq(
                                transcriptSpeakers.transcriptionId,
                                transcript.id,
                            ),
                            eq(transcriptSpeakers.label, "speaker_1"),
                        ),
                    );
            expect(await speakerRows()).toEqual([]);

            const draft = await decideReviewItem(access, guess.id, {
                version: guess.version,
                decision: "accepted",
            });
            await expect(
                finishReview(access, OWNER, {
                    versions: { [guess.id]: draft.version },
                }),
            ).resolves.toMatchObject({
                status: "finished",
                applied: 0,
                skipped: [{ itemId: guess.id, code: "no_longer_fits" }],
            });
            expect(await speakerRows()).toEqual([]);
        });
    },
);
