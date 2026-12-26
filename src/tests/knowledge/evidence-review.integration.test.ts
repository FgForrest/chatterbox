/**
 * Facts whose evidence changed, against a real PostgreSQL: which wait for
 * whom, what the list says about them, and what keeping or dropping one
 * does, on private recordings, shared ones and ones shared meanwhile.
 *
 * Skipped unless `TEST_DATABASE_URL` points at a PostgreSQL the harness may
 * create scratch databases on.
 */

import { eq } from "drizzle-orm";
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
    knowledgeFactEvidence,
    knowledgeFacts,
    people,
    recordingFolders,
    transcriptions,
    users,
} from "@/db/schema";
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
        },
    };
});

vi.mock("@/db", () => ({ db: dbProxy, sqlClient: null }));
vi.mock("@/lib/env", () => ({ env: mockEnv }));
vi.mock("@/lib/folder-exports/jobs", () => ({
    enqueueExportPlansForUser: vi.fn().mockResolvedValue(undefined),
}));
vi.mock("@/lib/export/document-sidecars", () => ({
    exportRecordingSidecarsIfEnabled: vi.fn().mockResolvedValue(undefined),
    refreshExistingRecordingSidecars: vi.fn().mockResolvedValue(undefined),
    removeRecordingSidecar: vi.fn().mockResolvedValue(undefined),
}));
vi.mock("@/lib/webhooks/emit", () => ({
    emitEvent: vi.fn().mockResolvedValue(undefined),
}));
vi.mock("@/lib/jobs/nudge", () => ({ nudge: vi.fn() }));
vi.mock("@/lib/auth-server", () => ({
    requireApiSession: vi.fn(async (request: Request) => {
        const id = request.headers.get("x-test-user");
        return { user: { id, email: `${id}@example.test` } };
    }),
}));

import { DELETE, PUT } from "@/app/api/knowledge/evidence/[id]/route";
import { GET as getPending } from "@/app/api/learn/pending/route";
import { decryptText, encryptText } from "@/lib/encryption/fields";
import { addRecordingToFolder, unshareRecording } from "@/lib/folders/folders";
import { createEntity } from "@/lib/knowledge/entities";
import {
    changedFactCount,
    changedFactsFor,
    dropChangedFact,
    keepChangedFact,
    organizationChangedFactCount,
} from "@/lib/knowledge/evidence-review";
import { confirmManualFact } from "@/lib/knowledge/facts";
import { readScopeGenerations } from "@/lib/knowledge/scope-generation";
import {
    changeTranscriptSpeaker,
    type SpeakerAnswer,
} from "@/lib/knowledge/speaker-changes";
import { seedCoreVocabulary } from "@/lib/knowledge/vocabulary";
import type { McpRole } from "@/lib/mcp/roles";
import { listAlmanacCare } from "@/lib/mcp/tools/almanac-care";
import { ensureOrgAccount } from "@/lib/org/account";
import { upsertTranscription } from "@/lib/transcription/persist";
import type { TranscriptTurn } from "@/lib/transcription/turns";
import {
    confirmFactFromRecording,
    shownFacts,
} from "@/tests/helpers/knowledge";
import { insertRecordings } from "@/tests/integration/items";
import { tombstoneRecording } from "@/tests/integration/tombstone-recording";
import { userCaller } from "@/tests/mcp/fixtures";

const testDatabaseUrl = getTestDatabaseUrl();
const describeWithDatabase = testDatabaseUrl ? describe : describe.skip;

const OWNER = "user-owner";
const MEMBER = "user-member";
const REC = "rec-weekly";
const LATER = "rec-later";

const SAID = "Já vedu projekt Orion už od března.";
const OTHER_WORDS = "Zítra bude pršet, vezmu si deštník.";
const TURNS: TranscriptTurn[] = [
    {
        speaker: "speaker_0",
        startMs: 0,
        endMs: 10_000,
        text: "Dobrý den, začneme.",
    },
    { speaker: "speaker_1", startMs: 10_000, endMs: 25_000, text: SAID },
];
const reworded = [
    TURNS[0] as TranscriptTurn,
    { ...(TURNS[1] as TranscriptTurn), text: OTHER_WORDS },
];

async function refusal(promise: Promise<unknown>) {
    return promise.then(
        () => null,
        (caught: unknown) => (caught as { statusCode?: number }).statusCode,
    );
}

describeWithDatabase("facts whose evidence changed (PostgreSQL)", () => {
    let database: TestPostgresDatabase | null = null;
    let orgUserId = "";
    let jan = "";
    let pavel = "";
    let orion = "";

    function db() {
        if (!database) throw new Error("test database was not initialized");
        return database.db;
    }

    beforeAll(async () => {
        database = await createMigratedTestDatabase(
            testDatabaseUrl ?? "",
            "evidence_review",
        );
        dbRef.current = database.db as unknown as Record<PropertyKey, unknown>;
    }, 120_000);

    afterAll(async () => {
        dbRef.current = null;
        await database?.dispose();
    }, 30_000);

    function write(turns: TranscriptTurn[], recordingId = REC) {
        return upsertTranscription({
            userId: OWNER,
            recordingId,
            text: turns.map((turn) => turn.text).join("\n"),
            detectedLanguage: "cs",
            source: "riffado",
            provider: "openai",
            model: "gpt-4o-transcribe-diarize",
            turns,
        });
    }

    async function transcript(recordingId = REC) {
        const [row] = await db()
            .select({
                id: transcriptions.id,
                revision: transcriptions.revision,
            })
            .from(transcriptions)
            .where(eq(transcriptions.recordingId, recordingId));
        if (!row) throw new Error("no transcript");
        return row;
    }

    async function recording(id: string, startTime: string) {
        await insertRecordings(db(), {
            id,
            userId: OWNER,
            deviceSn: "SN-1",
            plaudFileId: `plaud-${id}`,
            filename: encryptText(`Meeting ${id}`),
            duration: 25_000,
            startTime: new Date(startTime),
            endTime: new Date(startTime),
            filesize: 11,
            fileMd5: "0".repeat(32),
            storageType: "local",
            storagePath: `${OWNER}/${id}.mp3`,
            plaudVersion: "1",
        });
        await write(TURNS, id);
        await answer({ kind: "name", personId: jan }, id);
    }

    async function answer(
        answered: SpeakerAnswer,
        recordingId = REC,
        label = "speaker_1",
    ) {
        const { id, revision } = await transcript(recordingId);
        await changeTranscriptSpeaker({
            userId: OWNER,
            transcriptionId: id,
            revision,
            label,
            answer: answered,
            actorUserId: OWNER,
            orgUserId: orgUserId || null,
        });
    }

    /** Jan leads Orion, as Jan says it on the recording. */
    async function confirm({
        recordingId = REC,
        actorUserId = OWNER,
        speakerLabel = "speaker_1",
    }: {
        recordingId?: string;
        actorUserId?: string;
        speakerLabel?: string | null;
    } = {}) {
        const { id, revision } = await transcript(recordingId);
        return confirmFactFromRecording({
            subject: { personId: jan },
            relationKey: "leads",
            object: { entityId: orion },
            ownerUserId: OWNER,
            transcriptionId: id,
            revision,
            actorUserId,
            orgUserId: orgUserId || null,
            startMs: 10_000,
            endMs: 25_000,
            speakerLabel,
        });
    }

    async function share(recordingId = REC) {
        // Everyone must be answered for before a share.
        await answer({ kind: "unknown" }, recordingId, "speaker_0");
        const [root] = await db()
            .select({ id: recordingFolders.id })
            .from(recordingFolders)
            .where(eq(recordingFolders.userId, orgUserId));
        await addRecordingToFolder({
            userId: OWNER,
            recordingId,
            folderId: root?.id ?? "",
        });
    }

    const own = async (viewer = OWNER) =>
        (await changedFactsFor(viewer)).own.facts;

    async function only(viewer = OWNER) {
        const { own: mine, organization } = await changedFactsFor(viewer);
        const facts = [...mine.facts, ...organization.facts];
        expect(facts).toHaveLength(1);
        return facts[0] as (typeof facts)[number];
    }

    const keep = async (viewer = OWNER) => {
        const fact = await only(viewer);
        await keepChangedFact(viewer, fact.evidenceId, fact.revision);
    };

    const evidence = () =>
        db()
            .select({
                scope: knowledgeFactEvidence.userId,
                status: knowledgeFactEvidence.status,
            })
            .from(knowledgeFactEvidence)
            .orderBy(knowledgeFactEvidence.userId);

    const factCount = async () =>
        (await db().select({ id: knowledgeFacts.id }).from(knowledgeFacts))
            .length;

    beforeEach(async () => {
        await db().delete(users);
        await db()
            .insert(users)
            .values([
                { id: OWNER, email: "owner@example.test" },
                { id: MEMBER, email: "member@example.test" },
            ]);
        orgUserId = (await ensureOrgAccount()) ?? "";
        await seedCoreVocabulary();
        const inserted = await db()
            .insert(people)
            .values([
                { userId: OWNER, displayName: encryptText("Jan Dvořák") },
                { userId: OWNER, displayName: encryptText("Pavel Malý") },
            ])
            .returning({ id: people.id });
        jan = inserted[0]?.id ?? "";
        pavel = inserted[1]?.id ?? "";
        orion = (
            await createEntity(OWNER, { typeKey: "project", name: "Orion" })
        ).id;
        await recording(REC, "2026-03-03T12:04:00Z");
    });

    describe("what waits", () => {
        it("is a fact whose words changed, with what was said and what is there now", async () => {
            await confirm();
            expect(await own()).toEqual([]);
            expect(await changedFactCount(OWNER)).toBe(0);

            await write(reworded);
            expect(await own()).toEqual([
                {
                    evidenceId: expect.any(String),
                    revision: (await transcript()).revision,
                    subject: { kind: "person", id: jan, text: "Jan Dvořák" },
                    relation: { key: "leads", label: "leads" },
                    object: { kind: "entity", id: orion, text: "Orion" },
                    scope: "personal",
                    recording: {
                        id: REC,
                        title: "Meeting rec-weekly",
                        recordedAt: "2026-03-03T12:04:00.000Z",
                        audioAvailable: true,
                        view: "private",
                    },
                    startMs: 10_000,
                    change: "words",
                    speaker: null,
                    before: SAID,
                    now: OTHER_WORDS,
                    keepable: true,
                },
            ]);
            expect(await changedFactCount(OWNER)).toBe(1);
            expect(await shownFacts(OWNER, { personId: jan })).toEqual([]);
        });

        it("is listed to the person's agent, what was said only with transcript access", async () => {
            await confirm();
            await write(reworded);
            const list = async (roles: McpRole[], user = OWNER) =>
                listAlmanacCare.run(
                    {
                        caller: userCaller(
                            user,
                            `${user}@example.test`,
                            roles,
                            orgUserId,
                        ),
                        touched: [],
                    } as never,
                    { kind: "changed_fact" } as never,
                );
            const bare = await list(["knowledge:curate"]);
            expect(bare).toMatchObject({
                scope: "personal",
                items: [
                    {
                        kind: "changed_fact",
                        subject: "Jan Dvořák",
                        object: "Orion",
                        change: "words",
                        recording: null,
                    },
                ],
            });
            expect(JSON.stringify(bare)).not.toContain(OTHER_WORDS);
            expect(
                await list(["knowledge:curate", "transcripts:read"]),
            ).toMatchObject({
                items: [
                    {
                        recording: {
                            id: REC,
                            title: `Meeting ${REC}`,
                            before: SAID,
                            now: OTHER_WORDS,
                        },
                    },
                ],
            });
            expect(
                await list(["knowledge:curate", "transcripts:read"], MEMBER),
            ).toMatchObject({ items: [] });
        });

        it("is nobody else's", async () => {
            await confirm();
            await write(reworded);
            for (const viewer of [MEMBER, orgUserId]) {
                expect(await changedFactsFor(viewer)).toEqual({
                    own: { facts: [], more: 0 },
                    organization: { facts: [], more: 0 },
                });
                expect(await changedFactCount(viewer)).toBe(0);
            }
            const { evidenceId, revision } = await only();
            expect(
                await refusal(keepChangedFact(MEMBER, evidenceId, revision)),
            ).toBe(404);
            expect(await refusal(dropChangedFact(MEMBER, evidenceId))).toBe(
                404,
            );
            expect(await changedFactCount(OWNER)).toBe(1);
        });

        it("is listed, kept and dropped the same where there is no Organization", async () => {
            await db().delete(users).where(eq(users.id, orgUserId));
            orgUserId = "";
            await confirm();
            await write(reworded);
            expect(await changedFactsFor(OWNER)).toMatchObject({
                own: { facts: [{ scope: "personal", change: "words" }] },
                organization: { facts: [], more: 0 },
            });
            expect(await changedFactCount(OWNER)).toBe(1);
            expect(await changedFactCount(MEMBER)).toBe(0);

            await keep();
            expect(await changedFactCount(OWNER)).toBe(0);
            expect(await shownFacts(OWNER, { personId: jan })).toHaveLength(1);

            await write(TURNS);
            await dropChangedFact(OWNER, (await only()).evidenceId);
            expect(await changedFactCount(OWNER)).toBe(0);
            expect(await factCount()).toBe(0);
        });

        it("leaves out a fact that another recording still supports, until that goes", async () => {
            await recording(LATER, "2026-06-14T09:00:00Z");
            await confirm();
            await confirm({ recordingId: LATER });
            await write(reworded);
            expect(await own()).toEqual([]);
            expect(await changedFactCount(OWNER)).toBe(0);

            await write(reworded, LATER);
            expect((await own()).map((fact) => fact.recording.id)).toEqual([
                LATER,
                REC,
            ]);
            expect(await changedFactCount(OWNER)).toBe(2);
        });

        it("leaves out what someone entered by hand, a replaced value and a deleted recording", async () => {
            const factId = await confirm();
            await write(reworded);
            const replacement = await confirmManualFact(OWNER, {
                subject: { personId: pavel },
                relationKey: "leads",
                object: { entityId: orion },
            });
            await db()
                .update(knowledgeFacts)
                .set({ replacedByFactId: replacement })
                .where(eq(knowledgeFacts.id, factId));
            expect(await changedFactCount(OWNER)).toBe(0);
            await db()
                .update(knowledgeFacts)
                .set({ replacedByFactId: null })
                .where(eq(knowledgeFacts.id, factId));
            expect(await changedFactCount(OWNER)).toBe(1);

            await confirmManualFact(OWNER, {
                subject: { personId: jan },
                relationKey: "leads",
                object: { entityId: orion },
            });
            expect(await own()).toEqual([]);
            expect(await changedFactCount(OWNER)).toBe(0);

            await db()
                .update(knowledgeFacts)
                .set({ origin: "recording" })
                .where(eq(knowledgeFacts.id, factId));
            await tombstoneRecording(db(), { id: REC, userId: OWNER });
            expect(await own()).toEqual([]);
            expect(await changedFactCount(OWNER)).toBe(0);
        });

        it("shows the newest fifty and says how many more wait", async () => {
            await confirm({ speakerLabel: null });
            await write(reworded);
            const [row] = await db().select().from(knowledgeFactEvidence);
            if (!row) throw new Error("no evidence");
            const facts = await db()
                .insert(knowledgeFacts)
                .values(
                    Array.from({ length: 51 }, (_, index) => ({
                        userId: OWNER,
                        subjectPersonId: jan,
                        subjectKey: `p:${jan}`,
                        relationKey: "has_role",
                        objectLiteral: encryptText(`Role ${index}`),
                        objectKey: `l:role-${index}`,
                        origin: "recording" as const,
                    })),
                )
                .returning({ id: knowledgeFacts.id });
            await db()
                .insert(knowledgeFactEvidence)
                .values(
                    facts.map((fact) => ({
                        ...row,
                        id: undefined,
                        factId: fact.id,
                    })),
                );
            const { own: mine } = await changedFactsFor(OWNER);
            expect(mine.facts).toHaveLength(50);
            expect(mine.more).toBe(2);
            expect(await changedFactCount(OWNER)).toBe(52);
        });

        it("cuts the quotes of a transcript without times", async () => {
            const untimed = (text: string) => [
                { speaker: "speaker_1", startMs: 0, endMs: 0, text },
            ];
            await write(untimed("slovo ".repeat(500)));
            const { id, revision } = await transcript();
            await confirmFactFromRecording({
                subject: { personId: jan },
                relationKey: "leads",
                object: { entityId: orion },
                ownerUserId: OWNER,
                transcriptionId: id,
                revision,
                actorUserId: OWNER,
                orgUserId: orgUserId || null,
                startMs: 0,
                endMs: 0,
            });
            await write(untimed("jiné ".repeat(500)));
            const fact = await only();
            expect(fact.before.length).toBeLessThanOrEqual(401);
            expect(fact.now).toMatch(/^jiné .*…$/);
        });
    });

    describe("keeping", () => {
        it("takes over the words there now and shows the fact again", async () => {
            const factId = await confirm();
            await write(reworded);
            const before = await readScopeGenerations(db(), [OWNER]);
            await keep();
            expect(await shownFacts(OWNER, { personId: jan })).toEqual([
                expect.objectContaining({ id: factId }),
            ]);
            expect(await changedFactCount(OWNER)).toBe(0);
            const [row] = await db().select().from(knowledgeFactEvidence);
            expect(row).toMatchObject({
                status: "supported",
                speakerLabel: "speaker_1",
                transcriptRevision: (await transcript()).revision,
                confirmedByUserId: OWNER,
            });
            expect(decryptText(row?.quote ?? "")).toBe(OTHER_WORDS);
            expect(
                (await readScopeGenerations(db(), [OWNER])).get(OWNER),
            ).toBeGreaterThan(before.get(OWNER) ?? 0);
            // The kept words are the ones compared from now on.
            await write(reworded);
            expect(await evidence()).toEqual([
                { scope: OWNER, status: "supported" },
            ]);
        });

        it("refuses a transcript the person did not read, and a decision made already", async () => {
            await confirm();
            await write(reworded);
            const fact = await only();
            await write([
                TURNS[0] as TranscriptTurn,
                {
                    ...(TURNS[1] as TranscriptTurn),
                    text: "Něco docela jiného.",
                },
            ]);
            expect(
                await refusal(
                    keepChangedFact(OWNER, fact.evidenceId, fact.revision),
                ),
            ).toBe(409);
            await keep();
            const { revision } = await transcript();
            expect(
                await refusal(
                    keepChangedFact(OWNER, fact.evidenceId, revision),
                ),
            ).toBe(404);
            expect(await refusal(dropChangedFact(OWNER, fact.evidenceId))).toBe(
                404,
            );
            expect(await factCount()).toBe(1);
        });

        it("is not offered when someone else speaks there, until the speaker is in the fact again", async () => {
            await confirm();
            await answer({ kind: "name", personId: pavel });
            const renamed = await only();
            expect(renamed).toMatchObject({
                change: "other_speaker",
                speaker: "Pavel Malý",
                before: SAID,
                now: SAID,
                keepable: false,
            });
            expect(
                await refusal(
                    keepChangedFact(
                        OWNER,
                        renamed.evidenceId,
                        renamed.revision,
                    ),
                ),
            ).toBe(400);

            await answer({ kind: "clear" });
            expect(await only()).toMatchObject({
                change: "unnamed",
                speaker: null,
                keepable: false,
            });

            await answer({ kind: "name", personId: jan });
            expect(await only()).toMatchObject({
                change: "speaker",
                speaker: null,
                keepable: true,
            });
            await keep();
            expect(await shownFacts(OWNER, { personId: jan })).toHaveLength(1);
        });

        it("is not offered when the words and the speaker both changed", async () => {
            await confirm();
            await write(reworded);
            await answer({ kind: "name", personId: pavel });
            expect(await only()).toMatchObject({
                change: "other_speaker",
                speaker: "Pavel Malý",
                keepable: false,
            });
        });

        it("depends on the voice heard there now when the rewrite numbered voices anew", async () => {
            await confirm();
            await write(reworded);
            await db()
                .update(knowledgeFactEvidence)
                .set({ speakerLabel: "speaker_7" });
            await keep();
            const [row] = await db().select().from(knowledgeFactEvidence);
            expect(row?.speakerLabel).toBe("speaker_1");
            await answer({ kind: "name", personId: pavel });
            expect(await changedFactCount(OWNER)).toBe(1);
        });

        it("is not offered when nothing is said there any more", async () => {
            await confirm();
            await write([TURNS[0] as TranscriptTurn]);
            const fact = await only();
            expect(fact).toMatchObject({
                change: "silent",
                now: null,
                keepable: false,
            });
            expect(
                await refusal(
                    keepChangedFact(OWNER, fact.evidenceId, fact.revision),
                ),
            ).toBe(400);
            await dropChangedFact(OWNER, fact.evidenceId);
            expect(await factCount()).toBe(0);
        });
    });

    describe("dropping", () => {
        it("takes the fact with its last evidence", async () => {
            await confirm();
            await write(reworded);
            await dropChangedFact(OWNER, (await only()).evidenceId);
            expect(await factCount()).toBe(0);
            expect(await changedFactCount(OWNER)).toBe(0);
        });

        it("leaves the fact its other evidence under review, and its supported evidence alone", async () => {
            await recording(LATER, "2026-06-14T09:00:00Z");
            await confirm();
            await confirm({ recordingId: LATER });
            await write(reworded);
            await write(reworded, LATER);
            const [later, earlier] = await own();
            await dropChangedFact(OWNER, later?.evidenceId ?? "");
            expect((await only()).evidenceId).toBe(earlier?.evidenceId);

            await keep();
            expect(
                await refusal(
                    dropChangedFact(OWNER, earlier?.evidenceId ?? ""),
                ),
            ).toBe(404);
            expect(await shownFacts(OWNER, { personId: jan })).toHaveLength(1);
        });
    });

    describe("over HTTP", () => {
        const headers = { "x-test-user": OWNER };

        async function call(
            handler: typeof PUT,
            evidenceId: string,
            body?: unknown,
        ) {
            const response = await handler(
                new Request(
                    `http://localhost/api/knowledge/evidence/${evidenceId}`,
                    {
                        method: body === undefined ? "DELETE" : "PUT",
                        headers,
                        body:
                            body === undefined
                                ? undefined
                                : JSON.stringify(body),
                    },
                ),
                { params: Promise.resolve({ id: evidenceId }) },
            );
            return { status: response.status, body: await response.json() };
        }

        const pending = async () =>
            (
                await getPending(
                    new Request("http://localhost/api/learn/pending", {
                        headers,
                    }),
                )
            ).json();

        it("counts, keeps and drops", async () => {
            await confirm();
            await write(reworded);
            expect(await pending()).toEqual({ count: 1 });
            const { evidenceId, revision } = await only();
            for (const body of [{}, { revision: "1" }, { revision: 1.5 }]) {
                expect(await call(PUT, evidenceId, body)).toMatchObject({
                    status: 400,
                    body: { details: { field: "revision" } },
                });
            }
            expect(await call(PUT, evidenceId, { revision })).toEqual({
                status: 200,
                body: { kept: true },
            });
            expect(await pending()).toEqual({ count: 0 });

            await write(TURNS);
            expect(await call(DELETE, (await only()).evidenceId)).toEqual({
                status: 200,
                body: { dropped: true },
            });
            expect(await factCount()).toBe(0);
        });
    });

    describe("on a shared recording", () => {
        it("is one decision for the owner's fact and the Organization's copy of it", async () => {
            await confirm();
            await share();
            await write(reworded);
            expect(await evidence()).toHaveLength(2);
            expect(await only()).toMatchObject({
                scope: "org",
                recording: expect.objectContaining({ view: "private" }),
            });
            expect(await changedFactCount(OWNER)).toBe(1);

            await keep();
            expect((await evidence()).map((row) => row.status)).toEqual([
                "supported",
                "supported",
            ]);
            expect(await changedFactCount(OWNER)).toBe(0);

            await write(TURNS);
            await dropChangedFact(OWNER, (await only()).evidenceId);
            expect(await evidence()).toEqual([]);
            expect(await factCount()).toBe(0);
        });

        it("waits for curators too, apart from their own, and settles only the Organization's", async () => {
            await confirm();
            await share();
            await write(reworded);
            const { own: theirs, organization } =
                await changedFactsFor(orgUserId);
            expect(theirs.facts).toEqual([]);
            expect(organization.facts).toEqual([
                expect.objectContaining({
                    scope: "org",
                    recording: expect.objectContaining({ view: "org" }),
                }),
            ]);
            expect(await changedFactCount(orgUserId)).toBe(0);
            expect(await organizationChangedFactCount(orgUserId)).toBe(1);
            expect(await organizationChangedFactCount(OWNER)).toBe(0);

            await dropChangedFact(
                orgUserId,
                organization.facts[0]?.evidenceId ?? "",
            );
            expect(await evidence()).toEqual([
                { scope: OWNER, status: "wording_changed" },
            ]);
            // The owner's own copy still waits for the owner.
            expect(await only()).toMatchObject({ scope: "personal" });
            expect(
                (await changedFactsFor(orgUserId)).organization.facts,
            ).toEqual([]);
        });

        it("is not a member's to see or decide", async () => {
            await confirm();
            await share();
            await write(reworded);
            expect(await organizationChangedFactCount(MEMBER)).toBe(0);
            expect(await changedFactsFor(MEMBER)).toEqual({
                own: { facts: [], more: 0 },
                organization: { facts: [], more: 0 },
            });
            const { evidenceId, revision } = await only();
            expect(
                await refusal(keepChangedFact(MEMBER, evidenceId, revision)),
            ).toBe(409);
            expect(await refusal(dropChangedFact(MEMBER, evidenceId))).toBe(
                409,
            );
            expect(await factCount()).toBe(2);
        });

        it.each([
            "keep",
            "drop",
        ] as const)("stays the owner's to %s when it went to review before the share", async (decision) => {
            await confirm();
            await write(reworded);
            await share();
            const fact = await only();
            expect(fact.scope).toBe("personal");
            if (decision === "keep") {
                await keepChangedFact(OWNER, fact.evidenceId, fact.revision);
                expect(await evidence()).toEqual([
                    { scope: OWNER, status: "supported" },
                ]);
                expect(await factCount()).toBe(1);
            } else {
                await dropChangedFact(OWNER, fact.evidenceId);
                expect(await factCount()).toBe(0);
            }
            expect(await changedFactCount(OWNER)).toBe(0);
        });

        it("is the owner's alone again after a withdrawal", async () => {
            await confirm();
            await share();
            await write(reworded);
            await unshareRecording(OWNER, REC, { withdraw: true });
            expect(await only()).toMatchObject({ scope: "personal" });
            expect(
                (await changedFactsFor(orgUserId)).organization.facts,
            ).toEqual([]);
            await keep();
            expect(
                await db()
                    .select({ scope: knowledgeFactEvidence.userId })
                    .from(knowledgeFactEvidence)
                    .where(eq(knowledgeFactEvidence.status, "supported")),
            ).toEqual([{ scope: OWNER }]);
        });

        it("cannot be changed while the Organization is read-only", async () => {
            await confirm();
            await share();
            await write(reworded);
            const fact = await only();
            const password = mockEnv.ORG_ACCOUNT_PASSWORD;
            mockEnv.ORG_ACCOUNT_PASSWORD = "";
            try {
                expect(
                    await refusal(dropChangedFact(OWNER, fact.evidenceId)),
                ).toBe(403);
            } finally {
                mockEnv.ORG_ACCOUNT_PASSWORD = password;
            }
            expect(await factCount()).toBe(2);
        });
    });
});
