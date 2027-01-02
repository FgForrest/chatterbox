import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type * as LearnMemoryQueries from "@/db/queries/learn-seen-names";
import { upsertLearnSeenNamesInTx } from "@/db/queries/learn-seen-names";
import { removeLearnSeenSourcesInTx } from "@/db/queries/learn-seen-sources";
import {
    chatterItems,
    learnReviewItems,
    learnRuns,
    learnSeenNames,
    mailContents,
    mailMessages,
    mailParticipants,
    transcriptions,
    users,
} from "@/db/schema";
import {
    decryptJsonField,
    decryptText,
    encryptJsonField,
    encryptText,
} from "@/lib/encryption/fields";
import type { MeetingRoster } from "@/lib/integrations/google/meeting-roster";
import { confirmManualFact, deleteFact } from "@/lib/knowledge/facts";
import {
    createPerson,
    deletePerson,
    mergePeople,
} from "@/lib/knowledge/people";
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

const { dbProxy, dbRef, complete, mockEnv, afterSightings, roster, stores } =
    vi.hoisted(() => {
        const ref: { current: Record<PropertyKey, unknown> | null } = {
            current: null,
        };
        const hook: { current: null | (() => Promise<void>) } = {
            current: null,
        };
        return {
            afterSightings: hook,
            roster: { current: null as MeetingRoster | null },
            /** Store transactions that got to the sightings. */
            stores: { count: 0 },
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
vi.mock("@/lib/integrations/google/meeting-roster", () => ({
    resolveMeetingRoster: async () => roster.current,
}));
vi.mock("@/lib/jobs/nudge", () => ({ nudge: vi.fn() }));
vi.mock("@/lib/learn/chat-clients", () => ({
    learnChatClients: async ({ ownerUserId }: { ownerUserId: string }) => ({
        chat: { complete },
        bridge: { complete: vi.fn() },
        provider: "fixture",
        baseUrl: null,
        model: "fixture",
        payerUserId: ownerUserId,
    }),
}));
// Runs at the end of each frame read, before the items are stored.
vi.mock("@/db/queries/learn-seen-names", async (importOriginal) => {
    const actual = await importOriginal<typeof LearnMemoryQueries>();
    return {
        ...actual,
        writeLearnNameMemoryInTx: (
            ...args: Parameters<typeof actual.writeLearnNameMemoryInTx>
        ) => {
            stores.count++;
            return actual.writeLearnNameMemoryInTx(...args);
        },
        listLearnNameSightings: async (
            ...args: Parameters<typeof actual.listLearnNameSightings>
        ) => {
            const sightings = await actual.listLearnNameSightings(...args);
            await afterSightings.current?.();
            return sightings;
        },
    };
});

const testDatabaseUrl = getTestDatabaseUrl();
const describeWithDatabase = testDatabaseUrl ? describe : describe.skip;

type Change = () => Promise<unknown>;
interface World {
    owner: string;
    item: string;
    /** A person of the owner's, found again in the review by name. */
    person: (name: string) => Promise<string>;
    /** A single-valued fact: who `subject` reports to. */
    reportsTo: (
        subject: string,
        object: string,
        expected?: string,
    ) => Promise<string>;
}
interface Scenario {
    /** What was said, each line by its own speaker. */
    lines?: string[];
    /** Read a mail from this person instead of a recording. */
    mailFrom?: string;
    prepare: (
        world: World,
    ) => Promise<{ output: Record<string, unknown>; change: Change }>;
}

describeWithDatabase(
    "Learn's final store pass reads the Almanac again (PostgreSQL)",
    () => {
        let database: TestPostgresDatabase;
        let worlds = 0;

        beforeAll(async () => {
            database = await createMigratedTestDatabase(
                testDatabaseUrl ?? "",
                "learn_final_frame",
            );
            dbRef.current = database.db as unknown as Record<
                PropertyKey,
                unknown
            >;
            await ensureOrgAccount();
            await seedCoreVocabulary();
        }, 120_000);

        afterAll(async () => {
            dbRef.current = null;
            await database?.dispose();
        }, 30_000);

        async function insertRecording(
            owner: string,
            item: string,
            lines: string[],
        ) {
            const { db } = database;
            const turns: TranscriptTurn[] = lines.map((text, index) => ({
                speaker: `speaker_${index}`,
                startMs: index * 5_000,
                endMs: (index + 1) * 5_000,
                text,
            }));
            const at = new Date("2026-09-01T10:00:00Z");
            await insertRecordings(db, {
                id: item,
                userId: owner,
                deviceSn: "fixture-device",
                plaudFileId: `file-${item}`,
                filename: encryptText("Weekly meeting"),
                duration: lines.length * 5_000,
                startTime: at,
                endTime: at,
                filesize: 1,
                fileMd5: "0".repeat(32),
                storageType: "local",
                storagePath: `${owner}/recording.mp3`,
                plaudVersion: "1",
            });
            const [transcript] = await db
                .insert(transcriptions)
                .values({
                    userId: owner,
                    recordingId: item,
                    source: "riffado",
                    provider: "fixture-stt",
                    model: "fixture-stt-model",
                    detectedLanguage: "en",
                    text: encryptText(lines.join("\n")),
                    turns: encryptJsonField(turns),
                })
                .returning({ id: transcriptions.id });
            return transcript?.id ?? null;
        }

        async function insertMail(
            owner: string,
            item: string,
            personId: string,
        ) {
            const { db } = database;
            const receivedAt = new Date("2026-09-01T10:00:00Z");
            await db.insert(chatterItems).values({
                id: item,
                userId: owner,
                kind: "mail",
                title: encryptText("Weekly update"),
                occurredAt: receivedAt,
            });
            await db.insert(mailMessages).values({
                id: item,
                userId: owner,
                rawHash: `hash-${item}`,
                receivedAt,
                sizeBytes: 120,
                auth: encryptJsonField({}),
                senderVerified: true,
            });
            await db.insert(mailParticipants).values({
                itemId: item,
                userId: owner,
                ref: "p1",
                roles: ["from"],
                address: encryptText("nora@example.test"),
                name: encryptText("Nora Vance"),
                authenticated: true,
                personId,
            });
            await db.insert(mailContents).values({
                itemId: item,
                userId: owner,
                revision: 0,
                parserVersion: 1,
                segments: encryptJsonField([
                    {
                        index: 0,
                        role: "body",
                        participantRef: "p1",
                        text: "The weekly update is ready.",
                    },
                ]),
            });
        }

        /** One run through all three passes, the change before it or at the last. */
        async function runWith(scenario: Scenario, when: "early" | "late") {
            const { db } = database;
            const owner = `owner-${++worlds}`;
            const item = `item-${worlds}`;
            await db
                .insert(users)
                .values({ id: owner, email: `${owner}@example.test` });
            await seedExistingPersonalProfiles(owner, mockEnv);
            const names = new Map([[item, "<item>"]]);
            const { output, change } = await scenario.prepare({
                owner,
                item,
                person: async (displayName) => {
                    const { id } = await createPerson({
                        userId: owner,
                        displayName,
                    });
                    names.set(id, displayName);
                    return id;
                },
                reportsTo: async (subject, object, expected) => {
                    const id = await confirmManualFact(owner, {
                        subject: { personId: subject },
                        relationKey: "reports_to",
                        object: { personId: object },
                        expectedCurrentFactId: expected ?? null,
                    });
                    names.set(id, `<${names.get(object)}'s fact>`);
                    return id;
                },
            });
            let transcriptionId: string | null = null;
            if (scenario.mailFrom) {
                const sender = [...names].find(
                    ([, name]) => name === scenario.mailFrom,
                );
                await insertMail(owner, item, sender?.[0] ?? "");
            } else {
                transcriptionId = await insertRecording(
                    owner,
                    item,
                    scenario.lines ?? [],
                );
            }
            const [run] = await db
                .insert(learnRuns)
                .values({
                    userId: owner,
                    scopeUserId: owner,
                    actorUserId: owner,
                    itemId: item,
                    transcriptionId,
                    transcriptRevision: 0,
                    vocabularyVersion: 0,
                    view: "private",
                    trigger: "manual",
                    status: "queued",
                })
                .returning({ id: learnRuns.id });
            if (!run) throw new Error("Test Learn run missing");
            if (when === "early") await change();

            complete.mockReset();
            complete.mockResolvedValueOnce(JSON.stringify({ mentions: [] }));
            complete.mockResolvedValueOnce(
                JSON.stringify({
                    speakers: [],
                    facts: [],
                    corrections: [],
                    newRecords: [],
                    ...output,
                }),
            );
            let frames = 0;
            afterSightings.current = async () => {
                frames++;
                if (frames < 3)
                    await db.transaction((tx) => bumpScopeInTx(tx, [owner]));
                else if (frames === 3 && when === "late") await change();
            };
            try {
                await learnJobHandler.run({
                    payload: { runId: run.id },
                    userId: owner,
                    jobId: "fixture-job",
                    attempt: 1,
                    maxAttempts: 2,
                    signal: new AbortController().signal,
                    reportProgress: () => {},
                });
            } finally {
                afterSightings.current = null;
                roster.current = null;
            }
            expect(complete).toHaveBeenCalledTimes(2);

            const [stored] = await db
                .select()
                .from(learnRuns)
                .where(eq(learnRuns.id, run.id));
            expect(stored?.stats).toMatchObject({ fence_retries: 2 });
            const rows = await db
                .select()
                .from(learnReviewItems)
                .where(eq(learnReviewItems.runId, run.id));
            const seen = await db
                .select()
                .from(learnSeenNames)
                .where(eq(learnSeenNames.userId, owner));
            let review = JSON.stringify({
                status: stored?.status,
                stats: stored?.stats,
                items: rows
                    .map((row) => ({
                        kind: row.kind,
                        preTicked: row.preTicked,
                        dependsOnLabel: row.dependsOnLabel,
                        payload: decryptJsonField(row.payload),
                    }))
                    .sort((a, b) =>
                        JSON.stringify(a).localeCompare(JSON.stringify(b)),
                    ),
                seenNames: seen.map((row) => decryptText(row.name)).sort(),
            });
            for (const [id, name] of names)
                review = review.replaceAll(id, name);
            return { owner, item, frames, review: JSON.parse(review) };
        }

        async function runBoth(scenario: Scenario) {
            const early = await runWith(scenario, "early");
            const late = await runWith(scenario, "late");
            expect(late.review).toEqual(early.review);
            // The late change is read once more, within the last store pass.
            expect([early.frames, late.frames]).toEqual([3, 4]);
            return late;
        }

        async function acceptFact(owner: string, item: string) {
            const access = await requireRecordingView(owner, item, "private");
            const { items } = await loadReview(access);
            const proposal = items.find(({ kind }) => kind === "fact");
            if (!proposal) throw new Error("Test fact proposal missing");
            const { version } = await decideReviewItem(access, proposal.id, {
                version: proposal.version,
                decision: "accepted",
            });
            return finishReview(access, owner, {
                versions: {
                    ...Object.fromEntries(
                        items.map((one) => [one.id, one.version]),
                    ),
                    [proposal.id]: version,
                },
            });
        }

        const newPerson = (name: string) => ({
            newRecords: [
                {
                    ref: "n1",
                    kind: "person",
                    typeKey: null,
                    name,
                    speakerLabel: null,
                    evidence: ["00:00"],
                    reason: "Named in the recording.",
                },
            ],
        });

        const factsIn = (review: { items: { kind: string }[] }) =>
            review.items.filter(({ kind }) => kind === "fact");

        const reportsToRiley = (subject: string, object: string) => ({
            facts: [
                {
                    subject: { personId: subject },
                    relationKey: "reports_to",
                    object: { personId: object },
                    start: "00:00",
                    end: "00:05",
                    speakerLabel: null,
                    sensitivity: "none",
                },
            ],
        });

        it("offers the other name when one of two conflicting people is deleted", async () => {
            const { review } = await runBoth({
                lines: ["Welcome.", "Nora Vance and Mira Ford are here."],
                prepare: async ({ owner, person }) => {
                    const nora = await person("Nora Vance");
                    const mira = await person("Mira Ford");
                    return {
                        output: {
                            speakers: [nora, mira].map((personId) => ({
                                label: "speaker_1",
                                personId,
                                evidence: ["00:05"],
                                reason: "Named here.",
                            })),
                        },
                        change: () => deletePerson(owner, nora),
                    };
                },
            });
            expect(review.items).toContainEqual(
                expect.objectContaining({
                    kind: "speaker",
                    payload: expect.objectContaining({
                        label: "speaker_1",
                        personId: "Mira Ford",
                        evidenceMs: [5_000],
                    }),
                }),
            );
        });

        it("proposes a new person once the one of that name is deleted, and remembers the name", async () => {
            const { review } = await runBoth({
                lines: ["Nora Vance will send the plan."],
                prepare: async ({ owner, person }) => {
                    const nora = await person("Nora Vance");
                    return {
                        output: newPerson("Nora Vance"),
                        change: () => deletePerson(owner, nora),
                    };
                },
            });
            expect(review.seenNames).toEqual(["Nora Vance"]);
            expect(review.items).toContainEqual(
                expect.objectContaining({
                    kind: "new_record",
                    payload: expect.objectContaining({ name: "Nora Vance" }),
                }),
            );
        });

        it("replaces the merged person a fact names now", async () => {
            const { owner, item, review } = await runBoth({
                lines: ["Leslie Stone now reports to Riley Vale."],
                prepare: async ({ owner, person, reportsTo }) => {
                    const leslie = await person("Leslie Stone");
                    const former = await person("Jules Fox");
                    const kept = await person("Jules Park");
                    const riley = await person("Riley Vale");
                    await reportsTo(leslie, former);
                    return {
                        output: reportsToRiley(leslie, riley),
                        change: () => mergePeople(owner, kept, former),
                    };
                },
            });
            expect(factsIn(review)).toMatchObject([
                {
                    kind: "fact",
                    payload: {
                        replaces: {
                            factId: "<Jules Fox's fact>",
                            object: { personId: "Jules Park" },
                        },
                    },
                },
            ]);
            await expect(acceptFact(owner, item)).resolves.toMatchObject({
                applied: 1,
                skipped: [],
            });
        });

        it("replaces the preceding fact once the current one is erased", async () => {
            const { owner, item, review } = await runBoth({
                lines: ["Leslie Stone now reports to Riley Vale."],
                prepare: async ({ owner, person, reportsTo }) => {
                    const leslie = await person("Leslie Stone");
                    const first = await person("Jules Fox");
                    const second = await person("Mira Ford");
                    const riley = await person("Riley Vale");
                    const preceding = await reportsTo(leslie, first);
                    const current = await reportsTo(leslie, second, preceding);
                    return {
                        output: reportsToRiley(leslie, riley),
                        change: () => deleteFact(owner, current),
                    };
                },
            });
            expect(factsIn(review)).toMatchObject([
                {
                    payload: {
                        replaces: {
                            factId: "<Jules Fox's fact>",
                            object: { personId: "Jules Fox" },
                        },
                    },
                },
            ]);
            await expect(acceptFact(owner, item)).resolves.toMatchObject({
                applied: 1,
                skipped: [],
            });
        });

        it("proposes nothing about a person who no longer exists", async () => {
            const { review } = await runBoth({
                lines: ["Leslie Stone now reports to Riley Vale."],
                prepare: async ({ owner, person }) => {
                    const leslie = await person("Leslie Stone");
                    const riley = await person("Riley Vale");
                    return {
                        output: reportsToRiley(leslie, riley),
                        change: () => deletePerson(owner, riley),
                    };
                },
            });
            expect(review).toMatchObject({ status: "finished", items: [] });
        });

        it.each([
            "recording",
            "mail",
        ])("waits for an erasure that takes the name's sighting first, without a deadlock (%s)", async (kind) => {
            const mail = kind === "mail";
            const { db } = database;
            let erasure: Promise<unknown> = Promise.resolve();
            // Taken once per store transaction: a deadlock would run one again.
            stores.count = 0;
            const { review } = await runWith(
                {
                    ...(mail
                        ? { mailFrom: "Nora Vance" }
                        : { lines: ["Nora Vance will send the plan."] }),
                    prepare: async ({ owner, person }) => {
                        const nora = mail ? await person("Nora Vance") : null;
                        const time = "2026-08-01T10:00:00.000Z";
                        const earlier = `earlier-${owner}`;
                        await insertRecording(owner, earlier, ["Hello."]);
                        await db.transaction((tx) =>
                            upsertLearnSeenNamesInTx(tx, owner, [
                                {
                                    kind: "person",
                                    typeKey: null,
                                    name: "Nora Vance",
                                    itemSources: {
                                        [earlier]: {
                                            private: {
                                                firstSeenAt: time,
                                                lastSeenAt: time,
                                            },
                                        },
                                    },
                                },
                            ]),
                        );
                        return {
                            output: mail ? {} : newPerson("Nora Vance"),
                            change: async () => {
                                if (nora) await deletePerson(owner, nora);
                                await new Promise<void>((locked) => {
                                    erasure = db.transaction(async (tx) => {
                                        await removeLearnSeenSourcesInTx(
                                            tx,
                                            owner,
                                            [earlier],
                                        );
                                        locked();
                                        await new Promise((resolve) =>
                                            setTimeout(resolve, 300),
                                        );
                                        await bumpScopeInTx(tx, [owner]);
                                    });
                                });
                            },
                        };
                    },
                },
                "late",
            );
            await expect(erasure).resolves.toBeUndefined();
            expect(stores.count).toBe(3);
            expect(review.seenNames).toEqual(["Nora Vance"]);
        });

        it.each([
            "deleted",
            "merged",
        ])("reads an attendee's %s person again", async (gone) => {
            const { review } = await runBoth({
                lines: ["Welcome everyone."],
                prepare: async ({ owner, person }) => {
                    const linked = await person("Nora Vance");
                    const kept = await person("Mira Ford");
                    const merged = gone === "merged";
                    const link = (personId?: string) => {
                        roster.current = {
                            eventId: "event",
                            attendees: [
                                {
                                    name: "Nora Vance",
                                    source: "calendar",
                                    ...(personId ? { personId } : {}),
                                },
                            ],
                            likelyPersonIds: personId ? [personId] : [],
                        };
                    };
                    link(linked);
                    return {
                        output: {
                            speakers: [
                                {
                                    label: "speaker_0",
                                    personId: null,
                                    rosterName: "Nora Vance",
                                    evidence: [],
                                    reason: "Invited.",
                                    guess: {
                                        confidence: 0.4,
                                        clues: ["calendar"],
                                    },
                                },
                            ],
                        },
                        change: async () => {
                            if (merged) await mergePeople(owner, kept, linked);
                            else await deletePerson(owner, linked);
                            // What a run started after the change resolves.
                            link(merged ? kept : undefined);
                        },
                    };
                },
            });
            expect(review.items).toContainEqual(
                expect.objectContaining({
                    kind: "speaker",
                    payload: expect.objectContaining({
                        label: "speaker_0",
                        personId: gone === "merged" ? "Mira Ford" : null,
                        guess: expect.anything(),
                    }),
                }),
            );
        });

        it("proposes a mail's sender once their record is deleted", async () => {
            const { review } = await runBoth({
                mailFrom: "Nora Vance",
                prepare: async ({ owner, person }) => {
                    const nora = await person("Nora Vance");
                    return {
                        output: {},
                        change: () => deletePerson(owner, nora),
                    };
                },
            });
            expect(review).toMatchObject({
                status: "ready",
                items: [
                    { kind: "new_record", payload: { name: "Nora Vance" } },
                ],
                seenNames: ["Nora Vance"],
            });
        });
    },
);
