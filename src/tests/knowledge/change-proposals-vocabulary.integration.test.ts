/**
 * Changes an agent proposes that make something new, give a relation another
 * shape, allow a rejected name or take back what a share added, against a
 * real PostgreSQL: nothing changes before the curator applies them, what the
 * new shape has no place for is named first, members' facts go without a
 * word, and what anyone used since a share stays.
 *
 * Skipped unless `TEST_DATABASE_URL` points at a PostgreSQL the harness may
 * create scratch databases on.
 */

import { and, eq, isNull, sql } from "drizzle-orm";
import {
    afterAll,
    beforeAll,
    beforeEach,
    describe,
    expect,
    it,
    vi,
} from "vitest";
import { z } from "zod";
import {
    almanacChangeProposals,
    almanacShareChanges,
    almanacShareEvents,
    chatterItems,
    knowledgeAliases,
    knowledgeEntities,
    knowledgeFacts,
    knowledgeRelationTypes,
    knowledgeVocabularyProposals,
    people,
    personEmails,
    personNotes,
    recordingChangeProposals,
    recordingFolders,
    transcriptSpeakers,
    userAccessStates,
    users,
} from "@/db/schema";
import {
    decryptJsonField,
    decryptText,
    encryptText,
} from "@/lib/encryption/fields";
import {
    createMigratedTestDatabase,
    getTestDatabaseUrl,
    type TestPostgresDatabase,
} from "@/tests/integration/postgres";
import {
    insertRecording,
    insertTask,
    insertTranscript,
    userCaller,
} from "@/tests/mcp/fixtures";

const { dbProxy, dbRef, mockEnv, previewing } = vi.hoisted(() => {
    const ref: { current: Record<PropertyKey, unknown> | null } = {
        current: null,
    };
    return {
        /** Runs before each reading of what an undo would take. */
        previewing: { before: null as (() => Promise<void>) | null },
        dbRef: ref,
        dbProxy: new Proxy(
            {},
            {
                get: (_target, key) => {
                    const value = ref.current?.[key];
                    return typeof value === "function"
                        ? value.bind(ref.current)
                        : value;
                },
            },
        ),
        mockEnv: {
            SELF_HOST_MODE: "shared",
            ORG_ACCOUNT_EMAIL: "org@example.test",
            ORG_ACCOUNT_PASSWORD: undefined,
            AUTHZ_MODE: "idp",
            OIDC_ISSUER_URL: "https://identity.example.test/realms/test",
            OIDC_CLIENT_ID: "chatterbox",
            OIDC_CLIENT_SECRET: "test-secret",
            AUTHZ_VERIFICATION_MAX_AGE: 1800,
            ENCRYPTION_KEY:
                "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
            BETTER_AUTH_SECRET: "test-secret-test-secret-test-secret-00",
            DATABASE_URL: "postgres://unused",
            APP_URL: "https://chatterbox.example.test",
        },
    };
});

vi.mock("@/db", () => ({ db: dbProxy, sqlClient: null }));
vi.mock("@/lib/env", () => ({ env: mockEnv }));
vi.mock("@/lib/folder-exports/jobs", () => ({
    enqueueExportPlansForUser: vi.fn().mockResolvedValue(undefined),
}));
vi.mock("@/lib/jobs/nudge", () => ({ nudge: vi.fn() }));
vi.mock("@/lib/knowledge/share-review", async (original) => {
    const actual =
        await original<typeof import("@/lib/knowledge/share-review")>();
    return {
        ...actual,
        previewShareUndo: async (
            ...args: Parameters<typeof actual.previewShareUndo>
        ) => {
            await previewing.before?.();
            return actual.previewShareUndo(...args);
        },
    };
});

import { addRecordingToFolder } from "@/lib/folders/folders";
import { addAlias } from "@/lib/knowledge/aliases";
import {
    careArchiveSchema,
    collectCareArchive,
} from "@/lib/knowledge/care-archive";
import {
    decideProposalChanges,
    listChangeProposals,
    type ProposalScope,
    type ProposedChange,
    proposeAlmanacChanges,
} from "@/lib/knowledge/change-proposals";
import { createEntity } from "@/lib/knowledge/entities";
import { confirmManualFact } from "@/lib/knowledge/facts";
import {
    createPerson,
    deletePerson,
    deletePersonInTx,
    updatePerson,
} from "@/lib/knowledge/people";
import { listRejectedThings } from "@/lib/knowledge/rejected-things";
import {
    restoreCareArchive,
    restoreMemberProposals,
} from "@/lib/knowledge/restore-care";
import { shareRowsInTx } from "@/lib/knowledge/share-provenance";
import { undoShareAdditions } from "@/lib/knowledge/share-review";
import {
    createOrgType,
    createPrivateType,
    seedCoreVocabulary,
} from "@/lib/knowledge/vocabulary";
import type { McpRole } from "@/lib/mcp/roles";
import { CURATION_TOOLS } from "@/lib/mcp/tools/curation";
import { storedChanges } from "@/lib/recordings/change-proposal-store";

const testDatabaseUrl = getTestDatabaseUrl();
const describeWithDatabase = testDatabaseUrl ? describe : describe.skip;

const ORG = "org";
const CURATOR = "curator";
const MEMBER = "member";

async function callTool(
    user: string,
    roles: readonly McpRole[],
    name: string,
    args: Record<string, unknown>,
): Promise<Record<string, unknown>> {
    const tool = CURATION_TOOLS.find((candidate) => candidate.name === name);
    if (!tool) throw new Error(`no tool ${name}`);
    const caller = {
        ...userCaller(user, `${user}@example.test`, [...roles], ORG),
        isCurator: user === CURATOR,
    };
    return tool.run(
        { caller, touched: [] },
        z.object(tool.input(caller)).parse(args),
    );
}

interface Issue {
    reason: string;
    change?: number;
    facts?: { id: string; value: string | null }[];
    record?: string;
}

async function issuesOf(promise: Promise<unknown>): Promise<Issue[]> {
    try {
        await promise;
    } catch (error) {
        return (
            (error as { details?: { issues?: Issue[] } }).details?.issues ?? []
        );
    }
    throw new Error("The proposal was stored");
}

describeWithDatabase(
    "agent proposals that make and reshape (PostgreSQL)",
    () => {
        let database: TestPostgresDatabase | null = null;
        function db() {
            if (!database) throw new Error("test database was not initialized");
            return database.db;
        }

        beforeAll(async () => {
            database = await createMigratedTestDatabase(
                testDatabaseUrl ?? "",
                "change_proposals_vocabulary",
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
            await db().delete(knowledgeVocabularyProposals);
            await db().delete(knowledgeRelationTypes);
            await db().delete(users);
            await db()
                .insert(users)
                .values([
                    { id: ORG, email: "org@example.test", role: "org" },
                    { id: CURATOR, email: "curator@example.test" },
                    { id: MEMBER, email: "member@example.test" },
                ]);
            await db()
                .insert(userAccessStates)
                .values(
                    [CURATOR, MEMBER].map((userId) => ({
                        userId,
                        issuer: mockEnv.OIDC_ISSUER_URL,
                        subject: userId,
                        capabilities:
                            userId === MEMBER ? ["use"] : ["use", "org.curate"],
                        verifiedAt: new Date(),
                        source: "login" as const,
                    })),
                );
            await seedCoreVocabulary();
        });

        const propose = (
            changes: ProposedChange[],
            author = CURATOR,
            scope: ProposalScope = "org",
        ) =>
            proposeAlmanacChanges({
                authorUserId: author,
                scope,
                clientId: "claude",
                title: "Put the vocabulary right",
                changes,
            });
        const apply = async (id: string, author = CURATOR, indexes = [0]) =>
            (await decideProposalChanges(author, id, "apply", indexes)).map(
                ({ outcome }) => outcome,
            );
        const shown = async (
            id: string,
            author = CURATOR,
            scope: ProposalScope = "org",
        ) =>
            (await listChangeProposals(author, scope)).find(
                (proposal) => proposal.id === id,
            )?.changes[0];

        async function person(userId: string, name: string) {
            const [row] = await db()
                .insert(people)
                .values({ userId, displayName: encryptText(name) })
                .returning({ id: people.id });
            return row?.id ?? "";
        }
        const relationRow = async (key: string) => {
            const [row] = await db()
                .select()
                .from(knowledgeRelationTypes)
                .where(eq(knowledgeRelationTypes.key, key));
            return row;
        };
        const facts = (userId: string) =>
            db()
                .select()
                .from(knowledgeFacts)
                .where(eq(knowledgeFacts.userId, userId));
        const states = async (
            actor: string,
            subject: { personId: string } | { entityId: string },
            relationKey: string,
            literal: string,
        ) =>
            (await confirmManualFact(actor, {
                subject,
                relationKey,
                object: { literal },
            })) as string;

        /**
         * Run `run` while a transaction that did `hold` keeps its locks, and end
         * that one once `run` waits for it.
         */
        async function overtaken<T>(
            hold: (
                tx: Parameters<
                    Parameters<ReturnType<typeof db>["transaction"]>[0]
                >[0],
            ) => Promise<unknown>,
            run: () => Promise<T>,
        ): Promise<T> {
            let running: Promise<T> | undefined;
            await db().transaction(async (tx) => {
                await hold(tx);
                running = run();
                running.catch(() => {});
                await expect
                    .poll(
                        async () =>
                            (
                                await db().execute(
                                    sql`select 1 from pg_locks l join pg_stat_activity a on a.pid = l.pid where not l.granted and a.datname = current_database()`,
                                )
                            ).length,
                        { timeout: 3000 },
                    )
                    .toBeGreaterThan(0);
            });
            if (!running) throw new Error("nothing ran");
            return running;
        }

        describe("something new", () => {
            const relation: ProposedChange = {
                op: "create_relation",
                label: "  is   certified for ",
                subjectTypes: ["person"],
                objectTypes: [],
                cardinality: "many",
                reason: "Nothing says it",
            };

            it("makes a relation, a type and a thing once applied, and says their keys", async () => {
                const { id } = await propose([
                    relation,
                    { op: "create_type", label: "standard", reason: "Missing" },
                    {
                        op: "create_thing",
                        type: "organization",
                        name: "Velnaro",
                        description: "An invented supplier",
                        reason: "Missing",
                    },
                ]);
                expect(
                    await db()
                        .select()
                        .from(knowledgeEntities)
                        .where(eq(knowledgeEntities.userId, ORG)),
                ).toEqual([]);
                expect(await shown(id)).toMatchObject({
                    into: {
                        key: null,
                        label: "is certified for",
                        layer: "new",
                        objectKind: "literal",
                        subjectTypes: [{ key: "person" }],
                    },
                    cardinality: "many",
                });
                const outcomes = await apply(id, CURATOR, [0, 1, 2]);
                expect(outcomes.map(({ state }) => state)).toEqual([
                    "applied",
                    "applied",
                    "applied",
                ]);
                expect(
                    await relationRow(outcomes[0]?.into ?? ""),
                ).toMatchObject({
                    userId: ORG,
                    createdByUserId: CURATOR,
                    cardinality: "many",
                });
                const [thing] = await db()
                    .select()
                    .from(knowledgeEntities)
                    .where(eq(knowledgeEntities.userId, ORG));
                expect(thing).toMatchObject({
                    id: outcomes[2]?.into,
                    createdByUserId: CURATOR,
                });
                expect(decryptText(thing?.name ?? "")).toBe("Velnaro");
                const views = (await listChangeProposals(CURATOR))[0]?.changes;
                expect(views?.map(({ into }) => into?.layer)).toEqual([
                    "org",
                    "org",
                    "org",
                ]);
                const [listed] = (
                    (await callTool(
                        CURATOR,
                        ["knowledge:curate"],
                        "list_almanac_proposals",
                        { scope: "org", state: "decided" },
                    )) as { proposals: { changes: { into: unknown }[] }[] }
                ).proposals;
                expect(listed?.changes[1]?.into).toEqual({
                    key: outcomes[1]?.into,
                    label: "standard",
                    new: false,
                });
            });

            it("refuses a taken name, an unknown type, a person, and one name twice", async () => {
                await createEntity(ORG, {
                    typeKey: "organization",
                    name: "Velnaro",
                });
                const thing = (type: string, name: string): ProposedChange => ({
                    op: "create_thing",
                    type,
                    name,
                    description: null,
                    reason: "Missing",
                });
                const issues = await issuesOf(
                    propose([
                        thing("organization", "velnaro"),
                        thing("nonsense", "Orbit"),
                        thing("person", "Jitka Dvořáková"),
                        thing("product", "Lumen"),
                        thing("product", "lumen"),
                        { op: "create_type", label: "standard", reason: "x" },
                        { op: "create_type", label: "Standard", reason: "x" },
                        relation,
                        relation,
                    ]),
                );
                expect(
                    issues.map(({ change, reason }) => [change, reason]).sort(),
                ).toEqual([
                    [0, "label_taken"],
                    [1, "unknown_type"],
                    [2, "unknown_type"],
                    [4, "label_taken"],
                    [6, "label_taken"],
                    [8, "label_taken"],
                ]);
            });

            it("goes stale when someone takes the name first", async () => {
                const { id } = await propose([relation]);
                await createOrgType(CURATOR, {
                    kind: "relation",
                    label: "is certified for",
                    subjectTypes: ["person"],
                    objectTypes: [],
                    objectKind: "literal",
                    cardinality: "many",
                });
                expect(await apply(id)).toMatchObject([
                    { state: "stale", reason: "conflict" },
                ]);
            });

            it("makes a member's own in their Almanac only", async () => {
                const { id } = await propose([relation], MEMBER, "personal");
                const [outcome] = await apply(id, MEMBER);
                expect(await relationRow(outcome?.into ?? "")).toMatchObject({
                    userId: MEMBER,
                });
                expect(outcome?.into).toMatch(/^u_/);
            });
        });

        describe("a relation of another shape", () => {
            const reshape = (
                key: string,
                shape: Partial<
                    Extract<ProposedChange, { op: "reshape_relation" }>
                > = {},
            ): ProposedChange => ({
                op: "reshape_relation",
                relation: key,
                subjectTypes: ["person", "organization"],
                objectTypes: [],
                cardinality: "many",
                dropFacts: [],
                reason: "Only people have it",
                ...shape,
            });
            const knownFor = () =>
                createOrgType(CURATOR, {
                    kind: "relation",
                    label: "known for",
                    subjectTypes: ["person", "organization"],
                    objectTypes: [],
                    objectKind: "literal",
                    cardinality: "many",
                });
            const organization = async (owner: string, name: string) =>
                (await createEntity(owner, { typeKey: "organization", name }))
                    .id;

            it("keeps key and facts when widened, and refuses text to things or no change", async () => {
                const key = await knownFor();
                const jitka = await person(ORG, "Jitka Dvořáková");
                await states(CURATOR, { personId: jitka }, key, "testing");
                expect(
                    (await issuesOf(propose([reshape(key)])))[0]?.reason,
                ).toBe("nothing_changes");
                expect(
                    (
                        await issuesOf(
                            propose([
                                reshape(key, { objectTypes: ["product"] }),
                            ]),
                        )
                    )[0]?.reason,
                ).toBe("object_kind");
                const { id } = await propose([
                    reshape(key, {
                        subjectTypes: ["person", "organization", "product"],
                    }),
                ]);
                expect(await apply(id)).toMatchObject([{ state: "applied" }]);
                expect((await relationRow(key))?.subjectTypes).toEqual([
                    "person",
                    "organization",
                    "product",
                ]);
                expect(await facts(ORG)).toHaveLength(1);
            });

            it("names the facts that do not fit, deletes the named and members' silently", async () => {
                const key = await knownFor();
                const acme = await organization(ORG, "Acme");
                const jitka = await person(ORG, "Jitka Dvořáková");
                const going = await states(
                    CURATOR,
                    { entityId: acme },
                    key,
                    "cranes",
                );
                await states(CURATOR, { personId: jitka }, key, "testing");
                await states(
                    MEMBER,
                    { entityId: acme },
                    key,
                    "member's secret",
                );
                await states(
                    MEMBER,
                    { personId: jitka },
                    key,
                    "member's praise",
                );
                const narrow = { subjectTypes: ["person"] };
                const issues = await issuesOf(propose([reshape(key, narrow)]));
                expect(issues).toMatchObject([
                    {
                        reason: "does_not_fit",
                        facts: [
                            { id: going, value: "Acme: known for: cranes" },
                        ],
                    },
                ]);
                expect(JSON.stringify(issues)).not.toContain("secret");

                const { id } = await propose([
                    reshape(key, { ...narrow, dropFacts: [going] }),
                ]);
                const view = await shown(id);
                expect(view).toMatchObject({
                    reshape: {
                        from: {
                            subjectTypes: [
                                { key: "person" },
                                { key: "organization" },
                            ],
                        },
                        to: { subjectTypes: [{ key: "person" }] },
                    },
                    affected: [{ id: going }],
                    restored: [],
                });
                // A member's further misfit changes nothing of the proposal.
                await states(MEMBER, { entityId: acme }, key, "another secret");
                expect(await apply(id)).toMatchObject([{ state: "applied" }]);
                expect(await facts(ORG)).toHaveLength(1);
                const mine = await facts(MEMBER);
                expect(mine.map((row) => row.subjectPersonId)).toEqual([jitka]);
            });

            it("asks which value stays when one is kept, and settles members' to the latest", async () => {
                const key = await knownFor();
                const jitka = {
                    personId: await person(ORG, "Jitka Dvořáková"),
                };
                const first = await states(CURATOR, jitka, key, "testing");
                const second = await states(CURATOR, jitka, key, "design");
                await states(MEMBER, jitka, key, "older");
                await states(MEMBER, jitka, key, "newer");
                const [clash] = await issuesOf(
                    propose([reshape(key, { cardinality: "one" })]),
                );
                expect(clash?.reason).toBe("clash");
                expect(clash?.facts?.map(({ id }) => id).sort()).toEqual(
                    [first, second].sort(),
                );
                const { id } = await propose([
                    reshape(key, { cardinality: "one", dropFacts: [first] }),
                ]);
                expect(await apply(id)).toMatchObject([{ state: "applied" }]);
                expect((await facts(ORG)).map((row) => row.id)).toEqual([
                    second,
                ]);
                const current = await db()
                    .select()
                    .from(knowledgeFacts)
                    .where(
                        and(
                            eq(knowledgeFacts.userId, MEMBER),
                            isNull(knowledgeFacts.replacedByFactId),
                        ),
                    );
                expect(
                    current.map((row) => decryptText(row.objectLiteral ?? "")),
                ).toEqual(["newer"]);
                expect(await facts(MEMBER)).toHaveLength(2);
            });

            it("does not take every value of a subject, and goes stale when the one that stays is swapped", async () => {
                const key = await knownFor();
                const jitka = {
                    personId: await person(ORG, "Jitka Dvořáková"),
                };
                const first = await states(CURATOR, jitka, key, "testing");
                const second = await states(CURATOR, jitka, key, "design");
                const one = (...dropFacts: string[]) =>
                    reshape(key, { cardinality: "one", dropFacts });
                expect(
                    (await issuesOf(propose([one(first, second)])))[0]?.reason,
                ).toBe("clash");
                const { id } = await propose([one(first)]);
                await db()
                    .delete(knowledgeFacts)
                    .where(eq(knowledgeFacts.id, second));
                await states(CURATOR, jitka, key, "teaching");
                expect(await apply(id)).toMatchObject([
                    { state: "stale", reason: "changed" },
                ]);
                expect(await facts(ORG)).toHaveLength(2);
            });

            it("lets an earlier value go that a dropped one would bring back", async () => {
                const key = await knownFor();
                const jitka = {
                    personId: await person(ORG, "Jitka Dvořáková"),
                };
                const earlier = await states(CURATOR, jitka, key, "drawing");
                const first = await states(CURATOR, jitka, key, "testing");
                const second = await states(CURATOR, jitka, key, "design");
                await db()
                    .update(knowledgeFacts)
                    .set({ replacedByFactId: first })
                    .where(eq(knowledgeFacts.id, earlier));
                const one = (...dropFacts: string[]) =>
                    reshape(key, { cardinality: "one", dropFacts });
                expect(
                    (await issuesOf(propose([one(first)])))[0]?.facts
                        ?.map(({ id }) => id)
                        .sort(),
                ).toEqual([earlier, second].sort());
                expect(
                    (await issuesOf(propose([one(second, earlier)])))[0]
                        ?.reason,
                ).toBe("refused");
                const { id } = await propose([one(first, earlier)]);
                expect(await apply(id)).toMatchObject([{ state: "applied" }]);
                expect((await facts(ORG)).map((row) => row.id)).toEqual([
                    second,
                ]);
            });

            it("is not stored when a person it drops a fact of is erased meanwhile", async () => {
                const key = await knownFor();
                const jitka = await person(ORG, "Jitka Dvořáková");
                const dropped = await states(
                    CURATOR,
                    { personId: jitka },
                    key,
                    "testing",
                );
                await expect(
                    overtaken(
                        (tx) => deletePersonInTx(tx, CURATOR, jitka),
                        () =>
                            propose([
                                reshape(key, {
                                    subjectTypes: ["organization"],
                                    dropFacts: [dropped],
                                    reason: "Jitka is known for nothing",
                                }),
                            ]),
                    ),
                ).rejects.toMatchObject({ statusCode: 409 });
                expect(
                    await db().select().from(almanacChangeProposals),
                ).toEqual([]);
            });

            it("goes stale when the Organization gains a fact that does not fit, and refuses needless deletions", async () => {
                const key = await knownFor();
                const acme = await organization(ORG, "Acme");
                const jitka = await person(ORG, "Jitka Dvořáková");
                const fits = await states(
                    CURATOR,
                    { personId: jitka },
                    key,
                    "testing",
                );
                const narrow = { subjectTypes: ["person"] };
                expect(
                    (
                        await issuesOf(
                            propose([
                                reshape(key, { ...narrow, dropFacts: [fits] }),
                            ]),
                        )
                    )[0]?.reason,
                ).toBe("refused");
                const { id } = await propose([reshape(key, narrow)]);
                await states(CURATOR, { entityId: acme }, key, "cranes");
                expect(await apply(id)).toMatchObject([
                    { state: "stale", reason: "changed" },
                ]);
                expect(await facts(ORG)).toHaveLength(2);
            });

            it("is refused beside a change to the relation's facts, and for another's relation", async () => {
                const key = await knownFor();
                const jitka = await person(ORG, "Jitka Dvořáková");
                const issues = await issuesOf(
                    propose([
                        reshape(key, { subjectTypes: ["person"] }),
                        {
                            op: "add_fact",
                            subject: { kind: "person", id: jitka },
                            relation: key,
                            object: { text: "testing" },
                            reason: "x",
                        },
                    ]),
                );
                expect(issues).toMatchObject([
                    { change: 1, reason: "target_changed" },
                ]);
                expect(
                    (
                        await issuesOf(
                            propose([reshape(key)], MEMBER, "personal"),
                        )
                    )[0]?.reason,
                ).toBe("unknown_relation");
            });

            it("comes back from a member's own backup with the restored key", async () => {
                const key = await createPrivateType(MEMBER, {
                    kind: "relation",
                    label: "likes",
                    subjectTypes: ["person"],
                    objectTypes: [],
                    objectKind: "literal",
                    cardinality: "many",
                });
                await propose(
                    [
                        reshape(key, { cardinality: "one" }),
                        {
                            op: "create_type",
                            label: "standard",
                            reason: "Missing",
                        },
                    ],
                    MEMBER,
                    "personal",
                );
                const archive = careArchiveSchema.parse(
                    JSON.parse(
                        JSON.stringify(
                            await collectCareArchive({
                                kind: "personal",
                                userId: MEMBER,
                            }),
                        ),
                    ),
                );
                await db().delete(almanacChangeProposals);
                await restoreMemberProposals(MEMBER, archive, {
                    [key]: "u_new",
                });
                const [restored] = await listChangeProposals(
                    MEMBER,
                    "personal",
                );
                expect(
                    restored?.changes.map(({ op, state, subjects, into }) => [
                        op,
                        state,
                        subjects[0]?.key ?? into?.label,
                    ]),
                ).toEqual([
                    ["reshape_relation", "stale", "u_new"],
                    ["create_type", "stale", "standard"],
                ]);
            });

            it("reshapes a member's own relation", async () => {
                const key = await createPrivateType(MEMBER, {
                    kind: "relation",
                    label: "likes",
                    subjectTypes: ["person"],
                    objectTypes: [],
                    objectKind: "literal",
                    cardinality: "many",
                });
                const { id } = await propose(
                    [reshape(key, { cardinality: "one" })],
                    MEMBER,
                    "personal",
                );
                expect(await apply(id, MEMBER)).toMatchObject([
                    { state: "applied" },
                ]);
                expect((await relationRow(key))?.cardinality).toBe("one");
            });

            it("forgets the reason once a person a dropped fact was about is erased", async () => {
                const key = await knownFor();
                const jitka = await person(ORG, "Jitka Dvořáková");
                const dropped = await states(
                    CURATOR,
                    { personId: jitka },
                    key,
                    "testing",
                );
                const { id } = await propose([
                    reshape(key, {
                        subjectTypes: ["organization"],
                        dropFacts: [dropped],
                        reason: "Jitka is known for nothing",
                    }),
                ]);
                await apply(id);
                await deletePerson(CURATOR, jitka);
                expect((await shown(id))?.reason).toBe("");
            });
        });

        describe("a rejected name", () => {
            it("is allowed by the id Care lists, and made only after that", async () => {
                const { id: thing } = await createEntity(ORG, {
                    typeKey: "organization",
                    name: "Velnaro",
                });
                const { id: rejection } = await propose([
                    {
                        op: "reject_record",
                        kind: "entity",
                        record: thing,
                        reason: "Misheard",
                    },
                ]);
                await apply(rejection);
                const create: ProposedChange = {
                    op: "create_thing",
                    type: "organization",
                    name: "Velnaro",
                    description: null,
                    reason: "It exists",
                };
                expect((await issuesOf(propose([create])))[0]?.reason).toBe(
                    "refused",
                );
                const { items } = (await callTool(
                    CURATOR,
                    ["knowledge:curate"],
                    "list_almanac_care",
                    { scope: "org", kind: "rejected" },
                )) as { items: { id: string; name: string }[] };
                expect(items).toMatchObject([{ name: "Velnaro" }]);
                const allow: ProposedChange = {
                    op: "allow_rejected",
                    rejected: items[0]?.id ?? "",
                    reason: "It exists",
                };
                const { id } = await propose([allow]);
                expect((await shown(id))?.subjects).toMatchObject([
                    {
                        label: "Velnaro",
                        layer: "org",
                        type: { key: "organization" },
                    },
                ]);
                expect(await listRejectedThings(CURATOR)).toHaveLength(1);
                expect(await apply(id)).toMatchObject([{ state: "applied" }]);
                expect(await listRejectedThings(CURATOR)).toEqual([]);
                expect((await shown(id))?.subjects[0]?.label).toBe("Velnaro");
                expect((await issuesOf(propose([allow])))[0]?.reason).toBe(
                    "unknown_rejected",
                );
                await propose([create]);
            });

            it("comes back from a backup by name, applied or out of date", async () => {
                const rejected: string[] = [];
                for (const name of ["Velnaro", "Orbitalis"]) {
                    const { id: record } = await createEntity(ORG, {
                        typeKey: "organization",
                        name,
                    });
                    const { id } = await propose([
                        {
                            op: "reject_record",
                            kind: "entity",
                            record,
                            reason: "Misheard",
                        },
                    ]);
                    await apply(id);
                }
                for (const { id } of await listRejectedThings(CURATOR)) {
                    rejected.push(id);
                }
                await db().delete(almanacChangeProposals);
                const { id } = await propose(
                    rejected.map((one) => ({
                        op: "allow_rejected",
                        rejected: one,
                        reason: "It exists",
                    })),
                );
                await apply(id);
                const archive = careArchiveSchema.parse(
                    JSON.parse(
                        JSON.stringify(
                            await collectCareArchive({
                                kind: "organization",
                                orgUserId: ORG,
                            }),
                        ),
                    ),
                );
                await db().delete(almanacChangeProposals);
                await restoreCareArchive(CURATOR, archive);
                const [restored] = await listChangeProposals(CURATOR);
                expect(restored?.changes.map(({ state }) => state)).toEqual([
                    "applied",
                    "stale",
                ]);
                expect(
                    restored?.changes
                        .map(({ subjects }) => subjects[0]?.label)
                        .sort(),
                ).toEqual(["Orbitalis", "Velnaro"]);
            });

            it("is not offered to a member", async () => {
                for (const change of [
                    { op: "allow_rejected", rejected: "x", reason: "x" },
                    {
                        op: "undo_share_additions",
                        share: "x",
                        additions: null,
                        reason: "x",
                    },
                ] as ProposedChange[]) {
                    expect(
                        (
                            await issuesOf(
                                propose([change], MEMBER, "personal"),
                            )
                        )[0]?.reason,
                    ).toBe("not_offered");
                }
            });
        });

        describe("what a share added", () => {
            /** A member's recording with two people assigned tasks, shared. */
            async function share(emails: (string | null)[] = [null, null]) {
                await db()
                    .insert(recordingFolders)
                    .values({
                        id: "org-root",
                        userId: ORG,
                        name: encryptText("Organization"),
                        nameHash: "root",
                        kind: "public",
                    });
                await insertRecording(db(), { id: "audio", userId: MEMBER });
                const transcriptionId = await insertTranscript(
                    db(),
                    "audio",
                    MEMBER,
                );
                await db().insert(transcriptSpeakers).values({
                    userId: MEMBER,
                    transcriptionId,
                    label: "speaker_0",
                    source: "user",
                    status: "confirmed",
                    markedUnknown: true,
                });
                const names = ["Nela Starling", "Jitka Dvořáková"];
                const persons: string[] = [];
                for (const [index, displayName] of names.entries()) {
                    const { id } = await createPerson({
                        userId: MEMBER,
                        displayName,
                        primaryEmail: emails[index] ?? undefined,
                    });
                    persons.push(id);

                    await insertTask(db(), {
                        userId: MEMBER,
                        recordingId: "audio",
                        assigneePersonId: id,
                    });
                }
                await addRecordingToFolder({
                    userId: MEMBER,
                    recordingId: "audio",
                    folderId: "org-root",
                });
                const [event] = await db().select().from(almanacShareEvents);
                const additions = await db()
                    .select()
                    .from(almanacShareChanges)
                    .where(eq(almanacShareChanges.added, true));
                return {
                    share: event?.id ?? "",
                    additionOf: (person: string) =>
                        additions.find((row) => row.targetId === person)?.id ??
                        "",
                    persons: persons as [string, string],
                };
            }
            const undo = (
                share: string,
                additions: string[] | null = null,
            ): ProposedChange => ({
                op: "undo_share_additions",
                share,
                additions,
                reason: "The recording was a test",
            });
            const names = async () =>
                (await db().select().from(people).where(eq(people.userId, ORG)))
                    .map((row) => decryptText(row.displayName))
                    .sort();

            it("lists it on request only, and takes back what nobody used", async () => {
                const { share: id, persons } = await share();
                const roles: McpRole[] = ["knowledge:curate"];
                const overview = (await callTool(
                    CURATOR,
                    roles,
                    "list_almanac_care",
                    { scope: "org" },
                )) as { counts: { kind: string }[] };
                expect(overview.counts.map(({ kind }) => kind)).not.toContain(
                    "share_additions",
                );
                const list = async (granted: McpRole[]) =>
                    (
                        (await callTool(CURATOR, granted, "list_almanac_care", {
                            scope: "org",
                            kind: "share_additions",
                        })) as { items: Record<string, unknown>[] }
                    ).items;
                expect(await list(roles)).toMatchObject([
                    { share: id, item: null, total: 2 },
                ]);
                const [item] = await list([...roles, "transcripts:read"]);
                expect(item).toMatchObject({
                    item: { id: "audio", kind: "recording" },
                });
                expect(
                    (item?.additions as { record: string; label: string }[])
                        .map(({ record, label }) => [record, label])
                        .sort(),
                ).toEqual(
                    [
                        [persons[0], "Nela Starling"],
                        [persons[1], "Jitka Dvořáková"],
                    ].sort(),
                );

                const { id: proposal } = await propose([undo(id)]);
                expect(await names()).toHaveLength(2);
                expect(await shown(proposal)).toMatchObject({
                    share: { removed: 2, kept: [], item: { id: "audio" } },
                });
                expect(await apply(proposal)).toMatchObject([
                    { state: "applied" },
                ]);
                expect(await names()).toEqual([]);
                const [event] = await db().select().from(almanacShareEvents);
                expect(event?.undoneByUserId).toBe(CURATOR);
                expect(await list(roles)).toEqual([]);
                expect((await shown(proposal))?.share).toEqual({ removed: 2 });
                expect((await issuesOf(propose([undo(id)])))[0]?.reason).toBe(
                    "nothing_changes",
                );
            });

            it("names a shared mail and what it taught to a reader of mail only", async () => {
                const { share: id, persons } = await share();
                await addAlias(CURATOR, { personId: persons[0] }, "Hvězdička");
                const [alias] = await db().select().from(knowledgeAliases);
                await db()
                    .insert(almanacShareChanges)
                    .values({
                        userId: ORG,
                        eventId: id,
                        kind: "alias",
                        targetId: alias?.id ?? "",
                        recordPersonId: persons[0],
                        fingerprint: "f",
                        added: true,
                    });
                await db()
                    .insert(chatterItems)
                    .values({
                        id: "mail",
                        userId: CURATOR,
                        kind: "mail",
                        title: encryptText("Invented subject"),
                        occurredAt: new Date(),
                    });
                await db().update(almanacShareEvents).set({ itemId: "mail" });
                const read = async (role: McpRole) => {
                    const { items } = (await callTool(
                        CURATOR,
                        ["knowledge:curate", role],
                        "list_almanac_care",
                        { scope: "org", kind: "share_additions" },
                    )) as {
                        items: {
                            item: unknown;
                            additions: { kind: string; label: string | null }[];
                        }[];
                    };
                    return {
                        item: items[0]?.item,
                        alias: items[0]?.additions.find(
                            ({ kind }) => kind === "alias",
                        )?.label,
                    };
                };
                expect(await read("transcripts:read")).toEqual({
                    item: null,
                    alias: null,
                });
                expect(await read("mail:read")).toMatchObject({
                    item: {
                        id: "mail",
                        kind: "mail",
                        title: "Invented subject",
                    },
                    alias: "Hvězdička",
                });
            });

            it("keeps what was edited since, and goes stale when that happens after proposing", async () => {
                const { share: id, persons } = await share();
                await updatePerson(CURATOR, persons[0], {
                    displayName: "Nela S.",
                });
                const { id: proposal } = await propose([undo(id)]);
                expect(await shown(proposal)).toMatchObject({
                    share: {
                        removed: 1,
                        kept: [{ reason: "changed", count: 1 }],
                    },
                });
                await updatePerson(CURATOR, persons[1], {
                    displayName: "Jitka D.",
                });
                expect(await apply(proposal)).toMatchObject([
                    { state: "stale", reason: "changed" },
                ]);
                expect(await names()).toEqual(["Jitka D.", "Nela S."]);
            });

            it("takes back a named addition only, and refuses an unknown one", async () => {
                const { share: id, persons, additionOf } = await share();
                expect(
                    (await issuesOf(propose([undo(id, ["nothing"])])))[0]
                        ?.reason,
                ).toBe("unknown_share");
                const { id: proposal } = await propose([
                    undo(id, [additionOf(persons[0])]),
                ]);
                await apply(proposal);
                expect(await names()).toEqual(["Jitka Dvořáková"]);
                const [event] = await db().select().from(almanacShareEvents);
                expect(event?.undoneAt).toBeNull();
            });

            it("never takes a person who has an account, nor their address", async () => {
                const {
                    share: id,
                    persons,
                    additionOf,
                } = await share([null, "member@example.test"]);
                const issues = await issuesOf(propose([undo(id)]));
                expect(issues).toMatchObject([
                    { reason: "refused", record: persons[1] },
                ]);
                await propose([undo(id, [additionOf(persons[0])])]);
            });

            it("checks the account again when applied", async () => {
                const { share: id, persons } = await share([
                    null,
                    "newcomer@example.test",
                ]);
                const { id: proposal } = await propose([undo(id)]);
                await db()
                    .insert(users)
                    .values({ id: "newcomer", email: "newcomer@example.test" });
                expect(await apply(proposal)).toMatchObject([
                    { state: "stale", reason: "conflict" },
                ]);
                expect(await names()).toHaveLength(2);
                await db()
                    .delete(personEmails)
                    .where(eq(personEmails.personId, persons[1]));
            });

            it("is refused beside another change to what it takes back", async () => {
                const { share: id, persons } = await share();
                const issues = await issuesOf(
                    propose([
                        undo(id),
                        {
                            op: "update_record",
                            kind: "person",
                            record: persons[0],
                            name: "Nela S.",
                            reason: "x",
                        },
                    ]),
                );
                expect(issues).toMatchObject([
                    { change: 0, reason: "target_changed", record: persons[0] },
                ]);
            });

            it("does not take more than was shown when a use ends while applying", async () => {
                const { share: id, persons } = await share();
                await db()
                    .insert(personNotes)
                    .values({
                        personId: persons[0],
                        userId: MEMBER,
                        notes: encryptText("Mine"),
                    });
                const { id: proposal } = await propose([undo(id)]);
                const outcome = await overtaken(
                    async (tx) => {
                        await tx
                            .select()
                            .from(almanacShareEvents)
                            .where(eq(almanacShareEvents.id, id))
                            .for("update");
                        await tx.delete(personNotes);
                    },
                    () => apply(proposal),
                );
                expect(outcome).toMatchObject([
                    { state: "stale", reason: "changed" },
                ]);
                expect(await names()).toHaveLength(2);
            });

            it("does not take more than was proposed when a use ends right after the check", async () => {
                const { share: id, persons } = await share();
                await db()
                    .insert(personNotes)
                    .values({
                        personId: persons[0],
                        userId: MEMBER,
                        notes: encryptText("Mine"),
                    });
                const { id: proposal } = await propose([undo(id)]);
                let readings = 0;
                previewing.before = async () => {
                    readings += 1;
                    if (readings === 2) await db().delete(personNotes);
                };
                try {
                    expect(await apply(proposal)).toMatchObject([
                        { state: "stale", reason: "changed" },
                    ]);
                } finally {
                    previewing.before = null;
                }
                expect(readings).toBeGreaterThan(1);
                expect(await names()).toHaveLength(2);
            });

            it.each([
                "folder",
                "proposal",
            ])("clears a title that names a person taken back in the %s by the nickname that goes with them", async (way) => {
                const { share: id, persons } = await share();
                // A nickname the Organization got with the share.
                await addAlias(CURATOR, { personId: persons[0] }, "Hvězdička");
                await db().transaction(async (tx) => {
                    const added = await shareRowsInTx(tx, ORG, {
                        personId: persons[0],
                    });
                    for (const row of added.filter(
                        ({ kind }) => kind === "alias",
                    )) {
                        await tx.insert(almanacShareChanges).values({
                            userId: ORG,
                            eventId: id,
                            kind: row.kind,
                            targetId: row.id,
                            recordPersonId: persons[0],
                            fingerprint: row.fingerprint,
                            added: true,
                        });
                    }
                });
                const { id: about } = await proposeAlmanacChanges({
                    authorUserId: CURATOR,
                    clientId: "claude",
                    title: "An address for Hvězdička",
                    changes: [
                        {
                            op: "set_email",
                            kind: "person",
                            record: persons[0],
                            email: "nela@example.test",
                            reason: "x",
                        },
                    ],
                });
                await db()
                    .insert(recordingChangeProposals)
                    .values({
                        userId: MEMBER,
                        title: encryptText("Speaker 1 is Hvězdička"),
                        changes: storedChanges([
                            {
                                change: {
                                    op: "name_speaker",
                                    recording: "talk",
                                    transcript: "transcript",
                                    revision: 0,
                                    label: "speaker_1",
                                    person: { id: persons[0] },
                                    quote: "Tady Hvězdička",
                                    reason: null,
                                },
                            },
                        ]),
                        recordingIds: ["talk"],
                        openChanges: 1,
                    });
                if (way === "folder") await undoShareAdditions(CURATOR, id);
                else await apply((await propose([undo(id)])).id);
                expect(await names()).toEqual([]);
                const [row] = await db()
                    .select()
                    .from(almanacChangeProposals)
                    .where(eq(almanacChangeProposals.id, about));
                expect(decryptText(row?.title ?? "")).toBe("…");
                const [talk] = await db()
                    .select()
                    .from(recordingChangeProposals);
                expect(decryptText(talk?.title ?? "")).toBe("…");
                expect(talk?.openChanges).toBe(0);
                expect(
                    JSON.stringify(decryptJsonField(talk?.changes)),
                ).not.toContain("Hvězdička");
            });

            it("comes back from a backup with the restored ids, open changes out of date", async () => {
                const { share: id, additionOf, persons } = await share();
                const key = await createOrgType(CURATOR, {
                    kind: "relation",
                    label: "known for",
                    subjectTypes: ["person", "organization"],
                    objectTypes: [],
                    objectKind: "literal",
                    cardinality: "many",
                });
                const jitka = await person(ORG, "Jitka Malá");
                const fact = await states(
                    CURATOR,
                    { personId: jitka },
                    key,
                    "testing",
                );
                const { id: made } = await propose([
                    {
                        op: "create_thing",
                        type: "organization",
                        name: "Velnaro",
                        description: null,
                        reason: "Missing",
                    },
                ]);
                const [outcome] = await apply(made);
                await propose([
                    {
                        op: "reshape_relation",
                        relation: key,
                        subjectTypes: ["organization"],
                        objectTypes: [],
                        cardinality: "many",
                        dropFacts: [fact],
                        reason: "Jitka is known for nothing",
                    },
                    undo(id, [additionOf(persons[0])]),
                ]);
                const archive = careArchiveSchema.parse(
                    JSON.parse(
                        JSON.stringify(
                            await collectCareArchive({
                                kind: "organization",
                                orgUserId: ORG,
                            }),
                        ),
                    ),
                );
                await db().delete(almanacChangeProposals);
                const copy = await person(ORG, "Jitka Malá");
                await restoreCareArchive(CURATOR, archive, {
                    [jitka]: copy,
                    [fact]: "new-fact",
                    [outcome?.into ?? ""]: "new-thing",
                });
                const views = await listChangeProposals(CURATOR);
                const changes = views.flatMap((proposal) => proposal.changes);
                expect(
                    changes.map(({ op, state }) => [op, state]).sort(),
                ).toEqual([
                    ["create_thing", "applied"],
                    ["reshape_relation", "stale"],
                    ["undo_share_additions", "stale"],
                ]);
                expect(
                    changes.find(({ op }) => op === "create_thing")?.into
                        ?.label,
                ).toBe("Velnaro");
                const stored = async () =>
                    JSON.stringify(
                        (await db().select().from(almanacChangeProposals)).map(
                            (row) => decryptJsonField(row.changes),
                        ),
                    );
                expect(await stored()).toContain('"dropFacts":["new-fact"]');
                expect(
                    changes.find(({ op }) => op === "create_thing")?.into?.key,
                ).toBe("new-thing");
                await deletePerson(CURATOR, copy);
                expect(await stored()).not.toContain("known for nothing");
            });

            it("lets erasing a person find a proposal about their addition", async () => {
                const { share: id, persons } = await share();
                const { id: proposal } = await propose([
                    {
                        ...undo(id),
                        reason: "Nela is not ours",
                    } as ProposedChange,
                ]);
                await deletePerson(CURATOR, persons[0]);
                const [row] = await db()
                    .select()
                    .from(almanacChangeProposals)
                    .where(eq(almanacChangeProposals.id, proposal));
                expect(
                    JSON.stringify(decryptJsonField(row?.changes)),
                ).not.toContain("Nela");
            });
        });
    },
);
