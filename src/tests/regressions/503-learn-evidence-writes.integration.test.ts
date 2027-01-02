/**
 * What finishing a Learn review does to evidence that is there already
 * (#503), and two finishes writing the same facts at once (#505).
 *
 * Skipped unless `TEST_DATABASE_URL` points at a PostgreSQL the harness may
 * create scratch databases on.
 */

import { eq, sql } from "drizzle-orm";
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
    knowledgeEntities,
    knowledgeFactEvidence,
    knowledgeFacts,
    learnDismissals,
    learnReviewItems,
    learnRuns,
    transcriptions,
    transcriptSpeakers,
    users,
} from "@/db/schema";
import {
    createMigratedTestDatabase,
    getTestDatabaseUrl,
    type TestPostgresDatabase,
} from "@/tests/integration/postgres";

const { attempts, dbProxy, dbRef, mockEnv } = vi.hoisted(() => {
    const ref: { current: Record<PropertyKey, unknown> | null } = {
        current: null,
    };
    const proxy = new Proxy(
        {},
        {
            get: (_target, property: string | symbol) => {
                const current = ref.current;
                if (!current)
                    throw new Error("test database was not initialized");
                const value = current[property];
                return typeof value === "function"
                    ? value.bind(current)
                    : value;
            },
        },
    );
    return {
        attempts: { count: 0 },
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
        },
    };
});

vi.mock("@/db", () => ({ db: dbProxy, sqlClient: null }));
vi.mock("@/lib/env", () => ({ env: mockEnv }));
vi.mock("@/lib/folder-exports/jobs", () => ({
    enqueueExportPlansForUser: vi.fn().mockResolvedValue(undefined),
}));
vi.mock("@/lib/deadlock-retry", async (importOriginal) => {
    const actual =
        await importOriginal<typeof import("@/lib/deadlock-retry")>();
    return {
        ...actual,
        retryOnDeadlock: (run: () => Promise<unknown>) =>
            actual.retryOnDeadlock(() => {
                attempts.count++;
                return run();
            }),
    };
});
vi.mock("@/lib/jobs/nudge", () => ({ nudge: vi.fn() }));
vi.mock("@/lib/storage/factory", () => {
    const createStorage = vi.fn().mockReturnValue({
        deleteFile: vi.fn().mockResolvedValue(undefined),
    });
    return {
        createMediaStorage: createStorage,
        createPlainStorage: createStorage,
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

import { POST as postFinishRoute } from "@/app/api/recordings/[id]/review/finish/route";
import { encryptJsonField, encryptText } from "@/lib/encryption/fields";
import { createEntity } from "@/lib/knowledge/entities";
import { knowledgeStore } from "@/lib/knowledge/knowledge-loader";
import { createPerson } from "@/lib/knowledge/people";
import { seedCoreVocabulary } from "@/lib/knowledge/vocabulary";
import { ensureOrgAccount } from "@/lib/org/account";
import type { TranscriptTurn } from "@/lib/transcription/turns";
import { confirmFactFromRecording } from "@/tests/helpers/knowledge";
import { insertRecordings } from "@/tests/integration/items";

const testDatabaseUrl = getTestDatabaseUrl();
const describeWithDatabase = testDatabaseUrl ? describe : describe.skip;

const OWNER = "user-owner";
const REC = "rec-evidence";
const TURNS: TranscriptTurn[] = [
    {
        speaker: "speaker_0",
        startMs: 0,
        endMs: 5_000,
        text: "Tavesy a tavesy.",
    },
    {
        speaker: "speaker_1",
        startMs: 5_000,
        endMs: 10_000,
        text: "Já vedu Orion.",
    },
];

const EARLIER = { startMs: 0, endMs: 5_000 };
const LATER = { startMs: 5_000, endMs: 10_000 };

describeWithDatabase(
    "facts a finished Learn review writes (PostgreSQL)",
    () => {
        let database: TestPostgresDatabase | null = null;
        let transcriptId = "";
        const db = () => {
            if (!database) throw new Error("no db");
            return database.db;
        };

        beforeAll(async () => {
            database = await createMigratedTestDatabase(
                testDatabaseUrl ?? "",
                "review_evidence",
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

        beforeEach(async () => {
            knowledgeStore().invalidateAll();
            await db().delete(users);
            await db()
                .insert(users)
                .values([{ id: OWNER, email: "o@example.test" }]);
            await ensureOrgAccount();
            await seedCoreVocabulary();
            await insertRecordings(db(), {
                id: REC,
                userId: OWNER,
                deviceSn: "SN-1",
                plaudFileId: "plaud-1",
                filename: encryptText("Weekly"),
                duration: 10_000,
                startTime: new Date("2026-09-01T10:00:00Z"),
                endTime: new Date("2026-09-01T10:00:10Z"),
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
                    text: encryptText(TURNS.map((t) => t.text).join("\n")),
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

        type Item = {
            kind: "speaker" | "known_fact" | "fact" | "new_record";
            payload: object;
            decision?: "accepted" | "rejected" | null;
        };

        /** A ready run; its items in the given order, one second apart. */
        const readyRun = async (
            items: Item[],
            transcriptionId = transcriptId,
        ) => {
            const [run] = await db()
                .insert(learnRuns)
                .values({
                    userId: OWNER,
                    scopeUserId: OWNER,
                    itemId: REC,
                    transcriptionId,
                    view: "private",
                    actorUserId: OWNER,
                    trigger: "manual",
                    transcriptRevision: 0,
                    vocabularyVersion: 0,
                    status: "ready",
                })
                .returning({ id: learnRuns.id });
            const runId = run?.id ?? "";
            await db()
                .insert(learnReviewItems)
                .values(
                    items.map((item, n) => ({
                        runId,
                        userId: OWNER,
                        kind: item.kind,
                        fingerprintHmac: `fp-${runId}-${n}`,
                        payload: encryptJsonField(item.payload),
                        decision: item.decision ?? null,
                        createdAt: new Date(Date.UTC(2026, 8, 1, 10, 0, n)),
                    })),
                );
            return runId;
        };

        const finish = async (runId: string, source = "riffado") => {
            const items = await db()
                .select({
                    id: learnReviewItems.id,
                    version: learnReviewItems.version,
                })
                .from(learnReviewItems)
                .where(eq(learnReviewItems.runId, runId));
            const response = await postFinishRoute(
                new Request(
                    `http://localhost/api/recordings/${REC}/review/finish?source=${source}`,
                    {
                        method: "POST",
                        headers: {
                            "content-type": "application/json",
                            "x-test-user": OWNER,
                        },
                        body: JSON.stringify({
                            versions: Object.fromEntries(
                                items.map((item) => [item.id, item.version]),
                            ),
                        }),
                    },
                ),
                { params: Promise.resolve({ id: REC }) },
            );
            return {
                status: response.status,
                body: (await response.json()) as Record<string, unknown>,
            };
        };

        const janAndOrion = async () => ({
            jan: (await createPerson({ userId: OWNER, displayName: "Jan" })).id,
            orion: (
                await createEntity(OWNER, { typeKey: "project", name: "Orion" })
            ).id,
        });

        const nameSpeaker = (personId: string) =>
            db().insert(transcriptSpeakers).values({
                userId: OWNER,
                transcriptionId: transcriptId,
                label: "speaker_1",
                personId,
                source: "user",
                status: "confirmed",
                confirmedByUserId: OWNER,
            });

        const speaker = (personId: string): Item => ({
            kind: "speaker",
            payload: {
                label: "speaker_1",
                personId,
                evidenceMs: [5000],
                reason: "x",
            },
            decision: "accepted",
        });

        /** "Já vedu Orion", said at `at`. */
        const leads = (
            subject: object,
            orion: string,
            at: { startMs: number; endMs: number } = LATER,
        ) => ({
            subject,
            relationKey: "leads",
            object: { entityId: orion },
            ...at,
            speakerLabel: "speakerLabel" in subject ? "speaker_1" : null,
        });

        /** Jan leads Orion, confirmed at each of these passages. */
        const confirmed = async (
            jan: string,
            orion: string,
            places: { startMs: number; endMs: number; speakerLabel?: string }[],
        ) => {
            let factId = "";
            for (const place of places) {
                factId = await confirmFactFromRecording({
                    ownerUserId: OWNER,
                    actorUserId: OWNER,
                    orgUserId: null,
                    transcriptionId: transcriptId,
                    revision: 0,
                    subject: { personId: jan },
                    relationKey: "leads",
                    object: { entityId: orion },
                    ...place,
                });
            }
            return factId;
        };

        const evidence = () =>
            db()
                .select({
                    startMs: knowledgeFactEvidence.startMs,
                    status: knowledgeFactEvidence.status,
                    speakerLabel: knowledgeFactEvidence.speakerLabel,
                    dependsOnSpeaker: knowledgeFactEvidence.dependsOnSpeaker,
                })
                .from(knowledgeFactEvidence)
                .orderBy(knowledgeFactEvidence.startMs);

        const outcomes = async (runId: string) =>
            (
                await db()
                    .select({ outcome: learnReviewItems.outcome })
                    .from(learnReviewItems)
                    .where(eq(learnReviewItems.runId, runId))
                    .orderBy(learnReviewItems.createdAt)
            ).map((item) => item.outcome);

        const dispute = () =>
            db()
                .update(knowledgeFactEvidence)
                .set({ status: "wording_changed" })
                .where(eq(knowledgeFactEvidence.startMs, LATER.startMs));

        it("leaves a disputed passage disputed when only its speaker is answered", async () => {
            const { jan, orion } = await janAndOrion();
            await confirmed(jan, orion, [EARLIER, LATER]);
            await dispute();
            const run = await readyRun([
                speaker(jan),
                {
                    kind: "fact",
                    payload: leads({ speakerLabel: "speaker_1" }, orion),
                },
            ]);
            expect((await finish(run)).body).toMatchObject({ skipped: [] });
            expect(await evidence()).toMatchObject([
                { status: "supported" },
                { status: "wording_changed", speakerLabel: null },
            ]);
        });

        it("supports a disputed passage the reviewer ticked", async () => {
            const { jan, orion } = await janAndOrion();
            await confirmed(jan, orion, [EARLIER, LATER]);
            await dispute();
            const run = await readyRun([
                speaker(jan),
                {
                    kind: "fact",
                    payload: leads({ speakerLabel: "speaker_1" }, orion),
                    decision: "accepted",
                },
            ]);
            await finish(run);
            expect(await evidence()).toMatchObject([
                { status: "supported" },
                {
                    status: "supported",
                    speakerLabel: "speaker_1",
                    dependsOnSpeaker: true,
                },
            ]);
        });

        it("keeps whom a passage depends on when the known fact is heard again, and adds a new passage", async () => {
            const { jan, orion } = await janAndOrion();
            await nameSpeaker(jan);
            const factId = await confirmed(jan, orion, [
                { ...LATER, speakerLabel: "speaker_1" },
            ]);
            const run = await readyRun(
                [LATER, EARLIER].map((at) => ({
                    kind: "known_fact" as const,
                    payload: { ...leads({ personId: jan }, orion, at), factId },
                })),
            );
            await finish(run);
            expect(await evidence()).toEqual([
                {
                    startMs: EARLIER.startMs,
                    status: "supported",
                    speakerLabel: null,
                    dependsOnSpeaker: false,
                },
                {
                    startMs: LATER.startMs,
                    status: "supported",
                    speakerLabel: "speaker_1",
                    dependsOnSpeaker: true,
                },
            ]);
        });

        it.each([
            "first",
            "last",
        ])("writes nothing where the same fact is rejected, the rejection %s", async (order) => {
            const { jan, orion } = await janAndOrion();
            const factId = await confirmed(jan, orion, [EARLIER]);
            const rejection: Item = {
                kind: "fact",
                payload: leads({ speakerLabel: "speaker_1" }, orion),
                decision: "rejected",
            };
            const repeat: Item = {
                kind: "known_fact",
                payload: { ...leads({ personId: jan }, orion), factId },
            };
            const run = await readyRun([
                speaker(jan),
                ...(order === "first"
                    ? [rejection, repeat]
                    : [repeat, rejection]),
            ]);
            expect((await finish(run)).body).toMatchObject({
                applied: 1,
                dismissed: 1,
                skipped: [],
            });
            expect(await evidence()).toMatchObject([
                { startMs: EARLIER.startMs, status: "supported" },
            ]);
            expect(await outcomes(run)).toEqual([
                "applied",
                ...(order === "first"
                    ? ["rejected", "not_now"]
                    : ["not_now", "rejected"]),
            ]);
            // The known fact itself is not dismissed on the recording.
            expect(await db().select().from(learnDismissals)).toHaveLength(1);
        });

        it("says why a ticked fact was not written where it is also rejected", async () => {
            const { jan, orion } = await janAndOrion();
            const run = await readyRun([
                speaker(jan),
                {
                    kind: "fact",
                    payload: leads({ personId: jan }, orion),
                    decision: "accepted",
                },
                {
                    kind: "fact",
                    payload: leads({ speakerLabel: "speaker_1" }, orion),
                    decision: "rejected",
                },
            ]);
            expect((await finish(run)).body).toMatchObject({
                applied: 1,
                dismissed: 1,
                skipped: [{ code: "rejected_here" }],
            });
            expect(await evidence()).toEqual([]);
            expect(await outcomes(run)).toEqual([
                "applied",
                "rejected_here",
                "rejected",
            ]);
        });

        it("still writes a rejected fact's other passage", async () => {
            const { jan, orion } = await janAndOrion();
            const factId = await confirmed(jan, orion, [EARLIER]);
            await db().delete(knowledgeFactEvidence);
            const run = await readyRun([
                speaker(jan),
                {
                    kind: "fact",
                    payload: leads({ speakerLabel: "speaker_1" }, orion),
                    decision: "rejected",
                },
                {
                    kind: "known_fact",
                    payload: {
                        ...leads({ personId: jan }, orion, EARLIER),
                        factId,
                    },
                },
            ]);
            await finish(run);
            expect(await evidence()).toMatchObject([
                { startMs: EARLIER.startMs },
            ]);
        });

        /** The recording's imported transcript, for a second review. */
        const importedTranscript = async () => {
            const [plaud] = await db()
                .insert(transcriptions)
                .values({
                    recordingId: REC,
                    userId: OWNER,
                    text: encryptText(
                        TURNS.map((turn) => turn.text).join("\n"),
                    ),
                    turns: encryptJsonField(TURNS),
                    provider: "plaud",
                    model: "plaud-native",
                    source: "plaud",
                })
                .returning({ id: transcriptions.id });
            return plaud?.id ?? "";
        };

        /**
         * Finish both reviews at once. Each insert into `table` takes a while,
         * so both hold their first row before either writes its second.
         */
        const finishTogether = async (
            table: "knowledge_fact_evidence" | "knowledge_entities",
            own: string,
            imported: string,
        ) => {
            const on = sql.identifier(table);
            await db().execute(sql`
            create or replace function slow_insert() returns trigger as $$
            begin perform pg_sleep(0.5); return new; end $$ language plpgsql`);
            await db().execute(
                sql`create trigger slow_insert after insert on ${on} for each row execute function slow_insert()`,
            );
            attempts.count = 0;
            try {
                return await Promise.all([
                    finish(own),
                    finish(imported, "plaud"),
                ]);
            } finally {
                await db().execute(sql`drop trigger slow_insert on ${on}`);
            }
        };

        it("finishes two reviews with the same facts in opposite order at once", async () => {
            const { jan, orion } = await janAndOrion();
            const eva = (
                await createPerson({ userId: OWNER, displayName: "Eva" })
            ).id;
            const known: Item[] = [];
            for (const person of [jan, eva]) {
                const factId = await confirmed(person, orion, [EARLIER]);
                known.push({
                    kind: "known_fact",
                    payload: { ...leads({ personId: person }, orion), factId },
                });
            }
            await db().delete(knowledgeFactEvidence);
            const finished = await finishTogether(
                "knowledge_fact_evidence",
                await readyRun(known),
                await readyRun(
                    [...known].reverse(),
                    await importedTranscript(),
                ),
            );
            for (const { status, body } of finished) {
                expect(status).toBe(200);
                expect(body).toMatchObject({ applied: 2, skipped: [] });
            }
            // Neither deadlocked and ran again.
            expect(attempts.count).toBe(2);
            expect(await evidence()).toHaveLength(4);
            expect(await db().select().from(knowledgeFacts)).toHaveLength(2);
        });

        it("finishes two reviews adding the same things in opposite order at once", async () => {
            const things: Item[] = ["Orion", "Apollo"].map((name) => ({
                kind: "new_record",
                payload: {
                    ref: name,
                    kind: "entity",
                    typeKey: "project",
                    name,
                    evidenceMs: [0],
                },
                decision: "accepted",
            }));
            const finished = await finishTogether(
                "knowledge_entities",
                await readyRun(things),
                await readyRun(
                    [...things].reverse(),
                    await importedTranscript(),
                ),
            );
            expect(finished.map(({ status }) => status)).toEqual([200, 200]);
            expect(await db().select().from(knowledgeEntities)).toHaveLength(2);
        });
    },
);
