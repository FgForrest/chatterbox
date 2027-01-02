/**
 * Changes to the Organization's vocabulary an agent proposes and a curator
 * decides in Care, against a real PostgreSQL: a merge keeps every fact of
 * every account, a change made on facts that moved since goes stale, a
 * decision is made once whoever submits it twice, the curator's role is
 * checked when deciding, and a backup brings proposals back as history.
 *
 * Skipped unless `TEST_DATABASE_URL` points at a PostgreSQL the harness may
 * create scratch databases on.
 */

import { and, eq, isNull } from "drizzle-orm";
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
    almanacDuplicateDismissals,
    knowledgeAliases,
    knowledgeEntities,
    knowledgeEntityNotes,
    knowledgeEntityTypes,
    knowledgeFactEvidence,
    knowledgeFacts,
    knowledgeRelationTypes,
    knowledgeScopeGenerations,
    knowledgeVocabularyProposals,
    people,
    personNotes,
    recordingFolderAssignments,
    recordingFolders,
    recordingTasks,
    transcriptCorrections,
    transcriptions,
    transcriptSpeakers,
    userAccessStates,
    users,
} from "@/db/schema";
import {
    decryptJsonField,
    decryptText,
    encryptJsonField,
    encryptText,
} from "@/lib/encryption/fields";
import { enqueueExportPlansForUser } from "@/lib/folder-exports/jobs";
import { insertRecordings } from "@/tests/integration/items";
import {
    createMigratedTestDatabase,
    getTestDatabaseUrl,
    type TestPostgresDatabase,
} from "@/tests/integration/postgres";

const { dbProxy, dbRef, mockEnv } = vi.hoisted(() => {
    const ref: { current: Record<PropertyKey, unknown> | null } = {
        current: null,
    };
    return {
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
vi.mock("@/lib/auth-server", async () => {
    const { AppError, ErrorCode } =
        await vi.importActual<typeof import("@/lib/errors")>("@/lib/errors");
    return {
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
    };
});

import { POST as restoreRoute } from "@/app/api/knowledge/care/restore/route";
import { GET as proposalFactsRoute } from "@/app/api/knowledge/change-proposals/[id]/facts/route";
import { POST as decideRoute } from "@/app/api/knowledge/change-proposals/[id]/route";
import { DELETE as allowRoute } from "@/app/api/knowledge/rejected-things/[id]/route";
import { addAlias } from "@/lib/knowledge/aliases";
import {
    careArchiveSchema,
    collectCareArchive,
} from "@/lib/knowledge/care-archive";
import { proposalFacts } from "@/lib/knowledge/change-proposal-facts";
import { mapStatement } from "@/lib/knowledge/change-proposal-statements";
import {
    decideProposalChanges,
    listChangeProposals,
    listProposalsPage,
    MAX_OPEN_PROPOSALS,
    MAX_REJECTED_FACTS,
    openChangeCount,
    type ProposedChange,
    proposeAlmanacChanges,
} from "@/lib/knowledge/change-proposals";
import {
    createEntity,
    entityNameHmac,
    mergeEntities,
    promoteEntityInTx,
    updateEntity,
} from "@/lib/knowledge/entities";
import { readWordings } from "@/lib/knowledge/fact-wordings";
import { confirmManualFact } from "@/lib/knowledge/facts";
import { deletePerson, updatePerson } from "@/lib/knowledge/people";
import {
    isNameRejected,
    listRejectedThings,
} from "@/lib/knowledge/rejected-things";
import { restoreCareArchive } from "@/lib/knowledge/restore-care";
import {
    adoptPhrase,
    createOrgType,
    createPrivateType,
    deleteOwnType,
    listVocabularyProposals,
    proposePhrase,
    renameOwnType,
    seedCoreVocabulary,
} from "@/lib/knowledge/vocabulary";
import type { McpCaller } from "@/lib/mcp/caller";
import { McpToolError } from "@/lib/mcp/errors";
import { allowedTools } from "@/lib/mcp/registry";
import { CURATION_TOOLS } from "@/lib/mcp/tools/curation";
import { userCaller } from "@/tests/mcp/fixtures";

const testDatabaseUrl = getTestDatabaseUrl();
const describeWithDatabase = testDatabaseUrl ? describe : describe.skip;

const ORG = "org";
const CURATOR = "curator";
const SECOND = "curator-two";
const MEMBER = "member";

const mentorsSpec = {
    kind: "relation" as const,
    label: "mentors",
    subjectTypes: ["person"],
    objectTypes: ["person"],
    objectKind: "entity" as const,
    cardinality: "many" as const,
};

/** Run a curation tool as the MCP server would: arguments parsed first. */
async function callTool(
    caller: McpCaller,
    name: string,
    args: Record<string, unknown>,
): Promise<Record<string, unknown>> {
    const tool = CURATION_TOOLS.find((candidate) => candidate.name === name);
    if (!tool) throw new Error(`no tool ${name}`);
    return tool.run(
        { caller, touched: [] },
        z.object(tool.input(caller)).parse(args),
    );
}

type Handler = (
    request: Request,
    context: { params: Promise<Record<string, string>> },
) => Promise<Response>;

/** Call a route as `user`; its status and JSON body. */
async function call(
    handler: unknown,
    user: string,
    method: string,
    params: Record<string, string>,
    { body, query = "" }: { body?: unknown; query?: string } = {},
) {
    const response = await (handler as Handler)(
        new Request(`http://localhost/api/test${query}`, {
            method,
            headers: {
                "x-test-user": user,
                ...(body === undefined
                    ? {}
                    : { "content-type": "application/json" }),
            },
            body: body === undefined ? undefined : JSON.stringify(body),
        }),
        { params: Promise.resolve(params) },
    );
    return {
        status: response.status,
        body: (await response.json()) as Record<string, unknown>,
    };
}

/** A recording `userId` owns, kept private. */
function recording(id: string, userId: string) {
    return {
        id,
        userId,
        deviceSn: "SN-1",
        plaudFileId: `plaud-${id}`,
        filename: encryptText(`Meeting ${id}`),
        duration: 30_000,
        startTime: new Date("2026-03-03T12:04:00Z"),
        endTime: new Date("2026-03-03T12:04:30Z"),
        filesize: 11,
        fileMd5: "0".repeat(32),
        storageType: "local",
        storagePath: `${userId}/${id}.mp3`,
        plaudVersion: "1",
    };
}

async function refusal(promise: Promise<unknown>) {
    return promise.then(
        () => null,
        (caught: unknown) =>
            caught as {
                statusCode?: number;
                details?: { issues?: { reason: string; change?: number }[] };
            },
    );
}

describeWithDatabase(
    "agent proposals to the Organization vocabulary (PostgreSQL)",
    () => {
        let database: TestPostgresDatabase | null = null;

        function db() {
            if (!database) throw new Error("test database was not initialized");
            return database.db;
        }

        beforeAll(async () => {
            database = await createMigratedTestDatabase(
                testDatabaseUrl ?? "",
                "change_proposals",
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
                    {
                        id: CURATOR,
                        email: "curator@example.test",
                        name: "Dana Nováková",
                    },
                    { id: SECOND, email: "second@example.test" },
                    { id: MEMBER, email: "member@example.test" },
                ]);
            await db()
                .insert(userAccessStates)
                .values(
                    [CURATOR, SECOND, MEMBER].map((userId) => ({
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

        async function person(userId: string, name: string) {
            const [row] = await db()
                .insert(people)
                .values({ userId, displayName: encryptText(name) })
                .returning({ id: people.id });
            return row?.id ?? "";
        }

        /** A fact `actor` states between two of `owner`'s people. */
        async function fact(
            actor: string,
            relationKey: string,
            subject: string,
            object: string,
        ) {
            return confirmManualFact(actor, {
                subject: { personId: subject },
                relationKey,
                object: { personId: object },
            });
        }

        async function factsOf(userId: string) {
            return db()
                .select({
                    id: knowledgeFacts.id,
                    relationKey: knowledgeFacts.relationKey,
                    earlierWordings: knowledgeFacts.earlierWordings,
                })
                .from(knowledgeFacts)
                .where(
                    and(
                        eq(knowledgeFacts.userId, userId),
                        isNull(knowledgeFacts.replacedByFactId),
                    ),
                );
        }

        async function relationKeys() {
            return (
                await db()
                    .select({ key: knowledgeRelationTypes.key })
                    .from(knowledgeRelationTypes)
                    .where(eq(knowledgeRelationTypes.userId, ORG))
            ).map((row) => row.key);
        }

        function propose(changes: ProposedChange[], author = CURATOR) {
            return proposeAlmanacChanges({
                authorUserId: author,
                clientId: "claude",
                title: "Tidy the relations",
                changes,
            });
        }

        it("merges relations into a new one, moving every account's facts and keeping how they were worded", async () => {
            const mentors = await createOrgType(CURATOR, mentorsSpec);
            const coaches = await createOrgType(CURATOR, {
                ...mentorsSpec,
                label: "coaches",
            });
            const [jan, pavel] = [
                await person(ORG, "Jan Novák"),
                await person(ORG, "Pavel Dvořák"),
            ];
            const [eva, olga] = [
                await person(MEMBER, "Eva Malá"),
                await person(MEMBER, "Olga Velká"),
            ];
            await fact(CURATOR, mentors, jan, pavel);
            await fact(CURATOR, coaches, jan, pavel);
            const membersOwn = await fact(MEMBER, coaches, eva, olga);
            // A member's own relation adopted as one that goes follows it.
            const alicesKey = await createPrivateType(MEMBER, {
                ...mentorsSpec,
                label: "guides",
            });
            await proposePhrase(MEMBER, "guides");
            const [phrase] = await listVocabularyProposals(CURATOR);
            const guides = await adoptPhrase(CURATOR, phrase?.id ?? "", {
                subjectTypes: ["person"],
                objectTypes: ["person"],
                objectKind: "entity",
                cardinality: "many",
            });

            const receipt = await propose([
                {
                    op: "merge_relations",
                    from: [mentors, coaches, guides],
                    into: { label: "develops" },
                    reason: "The same thing said three ways",
                },
            ]);
            // Only the Organization's facts are counted: the member's are not.
            expect(receipt.changes).toEqual([{ index: 0, orgFacts: 2 }]);
            expect(await openChangeCount(CURATOR, ORG)).toBe(1);

            const [decided] = await decideProposalChanges(
                CURATOR,
                receipt.id,
                "apply",
                [0],
            );
            expect(decided?.outcome).toMatchObject({
                state: "applied",
                by: CURATOR,
            });
            const into = decided?.outcome.into ?? "";
            expect(into).toMatch(/^o_/);
            const keys = await relationKeys();
            expect(keys).toContain(into);
            for (const gone of [mentors, coaches, guides])
                expect(keys).not.toContain(gone);

            // The two Organization facts said the same: combined, both names kept.
            const orgFacts = await factsOf(ORG);
            expect(orgFacts).toHaveLength(1);
            expect(orgFacts[0]?.relationKey).toBe(into);
            expect(
                readWordings(orgFacts[0]?.earlierWordings ?? null).sort(),
            ).toEqual(["coaches", "mentors"]);
            const members = await factsOf(MEMBER);
            expect(members.map((row) => row.id)).toEqual([membersOwn]);
            expect(members[0]?.relationKey).toBe(into);
            expect(readWordings(members[0]?.earlierWordings ?? null)).toEqual([
                "coaches",
            ]);
            const [adopter] = await db()
                .select({ adoptedAsKey: knowledgeRelationTypes.adoptedAsKey })
                .from(knowledgeRelationTypes)
                .where(eq(knowledgeRelationTypes.key, alicesKey));
            expect(adopter?.adoptedAsKey).toBe(into);
            const [suggestion] = await db()
                .select({
                    adoptedAsKey: knowledgeVocabularyProposals.adoptedAsKey,
                })
                .from(knowledgeVocabularyProposals);
            expect(suggestion?.adoptedAsKey).toBe(into);

            expect(await openChangeCount(CURATOR, ORG)).toBe(0);
            const [view] = await listChangeProposals(CURATOR);
            expect(view?.changes[0]).toMatchObject({
                state: "applied",
                decidedBy: "Dana Nováková",
                into: { key: into, label: "develops", layer: "org" },
            });
        });

        it("refuses at once what could not be applied, naming each change", async () => {
            const mentors = await createOrgType(CURATOR, mentorsSpec);
            const single = await createOrgType(CURATOR, {
                ...mentorsSpec,
                label: "answers to",
                cardinality: "one",
            });
            const privateKey = await createPrivateType(MEMBER, {
                ...mentorsSpec,
                label: "admires",
            });
            const refused = await refusal(
                propose([
                    {
                        op: "merge_relations",
                        from: [mentors],
                        into: single,
                        reason: "Narrower",
                    },
                    { op: "reject_relation", relation: "is_a", reason: "Core" },
                    {
                        op: "reject_relation",
                        relation: privateKey,
                        reason: "Private",
                    },
                    {
                        op: "rename_relation",
                        relation: single,
                        label: "Mentors",
                        reason: "Taken",
                    },
                ]),
            );
            expect(refused?.statusCode).toBe(400);
            const reasons = (refused?.details?.issues ?? []).map(
                (issue) => `${issue.change}:${issue.reason}`,
            );
            expect(reasons).toContain("0:single_valued");
            expect(reasons).toContain("1:unknown_relation");
            expect(reasons).toContain("2:unknown_relation");
            expect(reasons).toContain("3:label_taken");
            expect(await db().select().from(almanacChangeProposals)).toEqual(
                [],
            );
        });

        it("lets only a curator propose, and checks the role again when deciding", async () => {
            const mentors = await createOrgType(CURATOR, mentorsSpec);
            expect(
                (
                    await refusal(
                        propose(
                            [
                                {
                                    op: "keep_relation",
                                    relation: mentors,
                                    reason: null,
                                },
                            ],
                            MEMBER,
                        ),
                    )
                )?.statusCode,
            ).toBe(403);
            const receipt = await propose([
                {
                    op: "rename_relation",
                    relation: mentors,
                    label: "guides",
                    reason: "Clearer",
                },
            ]);
            await db()
                .update(userAccessStates)
                .set({ capabilities: ["use"] })
                .where(eq(userAccessStates.userId, CURATOR));
            expect(
                (
                    await refusal(
                        decideProposalChanges(
                            CURATOR,
                            receipt.id,
                            "apply",
                            [0],
                        ),
                    )
                )?.statusCode,
            ).toBe(403);
            expect(
                (await refusal(listChangeProposals(MEMBER)))?.statusCode,
            ).toBe(403);
            await db()
                .update(userAccessStates)
                .set({ capabilities: ["use", "org.curate"] })
                .where(eq(userAccessStates.userId, CURATOR));
            const [decided] = await decideProposalChanges(
                CURATOR,
                receipt.id,
                "apply",
                [0],
            );
            expect(decided?.outcome.state).toBe("applied");
        });

        it("shows another curator nothing of a proposal but what was applied", async () => {
            const mentors = await createOrgType(CURATOR, mentorsSpec);
            const coaches = await createOrgType(CURATOR, {
                ...mentorsSpec,
                label: "coaches",
            });
            const teaches = await createOrgType(CURATOR, {
                ...mentorsSpec,
                label: "teaches",
            });
            const receipt = await propose(
                [mentors, coaches, teaches].map((relation, index) => ({
                    op: "keep_relation" as const,
                    relation,
                    reason: `Reason ${index}`,
                })),
            );
            const pages = async (actor: string) =>
                Promise.all(
                    (["open", "decided", "all"] as const).map(
                        async (state) =>
                            (
                                await listProposalsPage(actor, {
                                    state,
                                    offset: 0,
                                    limit: 10,
                                })
                            ).proposals.length,
                    ),
                );
            expect(await listChangeProposals(SECOND)).toEqual([]);
            expect(await pages(SECOND)).toEqual([0, 0, 0]);
            expect(await pages(CURATOR)).toEqual([1, 0, 1]);
            expect(await openChangeCount(SECOND, ORG)).toBe(0);
            expect(await openChangeCount(CURATOR, ORG)).toBe(3);
            for (const attempt of [
                () => decideProposalChanges(SECOND, receipt.id, "apply", [0]),
                () => decideProposalChanges(SECOND, receipt.id, "decline", [0]),
                () =>
                    proposalFacts(
                        SECOND,
                        receipt.id,
                        { relation: mentors },
                        10,
                    ),
            ]) {
                expect((await refusal(attempt()))?.statusCode).toBe(404);
            }

            await decideProposalChanges(CURATOR, receipt.id, "decline", [1]);
            expect(await listChangeProposals(SECOND)).toEqual([]);
            await decideProposalChanges(CURATOR, receipt.id, "apply", [0]);
            const seen = await listChangeProposals(SECOND);
            expect(seen).toMatchObject([
                {
                    id: receipt.id,
                    openChanges: 0,
                    changes: [{ index: 0, state: "applied" }],
                },
            ]);
            expect(seen[0]?.changes).toHaveLength(1);
            expect(await pages(SECOND)).toEqual([0, 1, 1]);
            expect(
                (await listChangeProposals(CURATOR))[0]?.changes,
            ).toHaveLength(3);
        });

        it("keeps a change a newer version stored, which can only be declined", async () => {
            const mentors = await createOrgType(CURATOR, mentorsSpec);
            const receipt = await propose([
                { op: "keep_relation", relation: mentors, reason: null },
            ]);
            const newer = {
                change: { op: "split_record", record: "p1", parts: [1, 2] },
                extra: "kept",
            };
            const [row] = await db()
                .select({ changes: almanacChangeProposals.changes })
                .from(almanacChangeProposals);
            const stored = decryptJsonField(row?.changes) as {
                version: number;
                changes: unknown[];
            };
            stored.changes.push(newer);
            await db()
                .update(almanacChangeProposals)
                .set({ changes: encryptJsonField(stored), openChanges: 2 });

            const [view] = await listChangeProposals(CURATOR);
            expect(view?.changes).toMatchObject([
                { op: "keep_relation", state: "open" },
                { op: "unknown", state: "open", subjects: [] },
            ]);
            expect(
                (
                    await refusal(
                        decideProposalChanges(
                            CURATOR,
                            receipt.id,
                            "apply",
                            [1],
                        ),
                    )
                )?.statusCode,
            ).toBe(400);
            const [applied] = await decideProposalChanges(
                CURATOR,
                receipt.id,
                "apply",
                [0],
            );
            expect(applied?.outcome.state).toBe("applied");
            const [declined] = await decideProposalChanges(
                CURATOR,
                receipt.id,
                "decline",
                [1],
            );
            expect(declined?.outcome.state).toBe("declined");

            const archive = careArchiveSchema.parse(
                await collectCareArchive({
                    kind: "organization",
                    orgUserId: ORG,
                }),
            );
            expect(archive.proposals?.[0]?.changes[1]).toEqual(newer);
            await db().delete(almanacChangeProposals);
            await restoreCareArchive(CURATOR, archive);
            expect(
                (await listChangeProposals(CURATOR))[0]?.changes[1],
            ).toMatchObject({ op: "unknown", state: "declined" });
        });

        it("does not delete facts added since a rejection was proposed, even when as many went", async () => {
            const mentors = await createOrgType(CURATOR, mentorsSpec);
            const [jan, pavel, eva] = [
                await person(ORG, "Jan Novák"),
                await person(ORG, "Pavel Dvořák"),
                await person(ORG, "Eva Malá"),
            ];
            const first = await fact(CURATOR, mentors, jan, pavel);
            const receipt = await propose([
                { op: "reject_relation", relation: mentors, reason: "Unused" },
            ]);
            // One fact goes and another comes: the count is the same.
            await db()
                .delete(knowledgeFacts)
                .where(eq(knowledgeFacts.id, first));
            const second = await fact(CURATOR, mentors, jan, eva);

            const [decided] = await decideProposalChanges(
                CURATOR,
                receipt.id,
                "apply",
                [0],
            );
            expect(decided?.outcome).toMatchObject({
                state: "stale",
                reason: "changed",
            });
            expect((await factsOf(ORG)).map((row) => row.id)).toEqual([second]);
            expect(await relationKeys()).toContain(mentors);
        });

        it("rejects a relation the curator applies, with its facts", async () => {
            const mentors = await createOrgType(CURATOR, mentorsSpec);
            const [jan, pavel] = [
                await person(ORG, "Jan Novák"),
                await person(ORG, "Pavel Dvořák"),
            ];
            await fact(CURATOR, mentors, jan, pavel);
            const receipt = await propose([
                { op: "reject_relation", relation: mentors, reason: "Unused" },
            ]);
            const [decided] = await decideProposalChanges(
                CURATOR,
                receipt.id,
                "apply",
                [0],
            );
            expect(decided?.outcome.state).toBe("applied");
            expect(await factsOf(ORG)).toEqual([]);
            expect(await relationKeys()).not.toContain(mentors);
        });

        it("marks a change that no longer fits the vocabulary as a conflict, changing nothing", async () => {
            const mentors = await createOrgType(CURATOR, mentorsSpec);
            const receipt = await propose([
                {
                    op: "rename_relation",
                    relation: mentors,
                    label: "guides",
                    reason: "Clearer",
                },
            ]);
            await createOrgType(CURATOR, { ...mentorsSpec, label: "guides" });
            const [decided] = await decideProposalChanges(
                CURATOR,
                receipt.id,
                "apply",
                [0],
            );
            expect(decided?.outcome).toMatchObject({
                state: "stale",
                reason: "conflict",
            });
            const [row] = await db()
                .select({ key: knowledgeRelationTypes.key })
                .from(knowledgeRelationTypes)
                .where(eq(knowledgeRelationTypes.key, mentors));
            expect(row).toBeDefined();
        });

        it("decides each change once: a second submit gets the first outcome", async () => {
            const mentors = await createOrgType(CURATOR, mentorsSpec);
            const coaches = await createOrgType(CURATOR, {
                ...mentorsSpec,
                label: "coaches",
            });
            const kept = await createOrgType(CURATOR, {
                ...mentorsSpec,
                label: "teaches",
            });
            const receipt = await propose([
                {
                    op: "merge_relations",
                    from: [coaches],
                    into: mentors,
                    reason: "Same",
                },
                { op: "keep_relation", relation: kept, reason: null },
            ]);
            const [first, second] = await Promise.all([
                decideProposalChanges(CURATOR, receipt.id, "apply", [0]),
                decideProposalChanges(CURATOR, receipt.id, "decline", [0]),
            ]);
            expect(first?.[0]?.outcome).toEqual(second?.[0]?.outcome);
            const again = await decideProposalChanges(
                CURATOR,
                receipt.id,
                "apply",
                [0],
            );
            expect(again[0]?.outcome).toEqual(first?.[0]?.outcome);
            expect(await openChangeCount(CURATOR, ORG)).toBe(1);

            await decideProposalChanges(CURATOR, receipt.id, "decline", [1]);
            expect(await openChangeCount(CURATOR, ORG)).toBe(0);
            const [view] = await listChangeProposals(CURATOR);
            expect(view?.changes.map((change) => change.state)).toEqual([
                first?.[0]?.outcome.state,
                "declined",
            ]);
            expect(
                (
                    await refusal(
                        decideProposalChanges(
                            CURATOR,
                            receipt.id,
                            "apply",
                            [2],
                        ),
                    )
                )?.statusCode,
            ).toBe(400);
            expect(
                (
                    await refusal(
                        decideProposalChanges(CURATOR, "nope", "apply", [0]),
                    )
                )?.statusCode,
            ).toBe(404);
        });

        it("keeps at most a set number of proposals waiting", async () => {
            const mentors = await createOrgType(CURATOR, mentorsSpec);
            for (let i = 0; i < MAX_OPEN_PROPOSALS; i++)
                await propose([
                    { op: "keep_relation", relation: mentors, reason: null },
                ]);
            const refused = await refusal(
                propose([
                    { op: "keep_relation", relation: mentors, reason: null },
                ]),
            );
            expect(refused?.statusCode).toBe(409);
            expect(refused?.details?.issues?.[0]?.reason).toBe("too_many_open");
            // Another curator's agent is not held up by them.
            await propose(
                [{ op: "keep_relation", relation: mentors, reason: null }],
                SECOND,
            );
        });

        it("lists the facts a change moves as the curator may read them, for a relation the proposal names only", async () => {
            const mentors = await createOrgType(CURATOR, mentorsSpec);
            const coaches = await createOrgType(CURATOR, {
                ...mentorsSpec,
                label: "coaches",
            });
            const [jan, pavel] = [
                await person(ORG, "Jan Novák"),
                await person(ORG, "Pavel Dvořák"),
            ];
            await fact(CURATOR, mentors, jan, pavel);
            const receipt = await propose([
                { op: "reject_relation", relation: mentors, reason: "Unused" },
            ]);
            const listed = await proposalFacts(
                CURATOR,
                receipt.id,
                { relation: mentors },
                10,
            );
            expect(listed.total).toBe(1);
            expect(listed.facts[0]).toMatchObject({
                subject: { kind: "person", id: jan, text: "Jan Novák" },
                object: { kind: "person", id: pavel, text: "Pavel Dvořák" },
                origin: "manual",
            });
            expect(
                (
                    await refusal(
                        proposalFacts(
                            CURATOR,
                            receipt.id,
                            { relation: coaches },
                            10,
                        ),
                    )
                )?.statusCode,
            ).toBe(404);
            expect(
                (
                    await refusal(
                        proposalFacts(
                            MEMBER,
                            receipt.id,
                            { relation: mentors },
                            10,
                        ),
                    )
                )?.statusCode,
            ).toBe(404);
        });

        it("brings proposals back from the Organization's backup as history, once", async () => {
            const mentors = await createOrgType(CURATOR, mentorsSpec);
            const coaches = await createOrgType(CURATOR, {
                ...mentorsSpec,
                label: "coaches",
            });
            const receipt = await propose([
                { op: "keep_relation", relation: mentors, reason: null },
                {
                    op: "rename_relation",
                    relation: coaches,
                    label: "trains",
                    reason: "Clearer",
                },
            ]);
            await decideProposalChanges(CURATOR, receipt.id, "decline", [0]);
            const archive = await collectCareArchive({
                kind: "organization",
                orgUserId: ORG,
            });
            expect(archive?.proposals).toHaveLength(1);
            expect(JSON.stringify(archive)).toContain("Tidy the relations");
            await db().delete(almanacChangeProposals);

            // A restored vocabulary may key the relations differently.
            const renamed = "o_restored_coaches";
            const restored = await restoreCareArchive(
                CURATOR,
                archive ?? {
                    version: 1,
                    provenance: "not-included",
                    duplicates: [],
                    problems: [],
                },
                { [coaches]: renamed },
            );
            expect(restored.proposals).toBe(1);
            expect(await openChangeCount(CURATOR, ORG)).toBe(0);
            const [row] = await db()
                .select({ id: almanacChangeProposals.id })
                .from(almanacChangeProposals);
            expect(row?.id).toBe(receipt.id);
            const [view] = await listChangeProposals(CURATOR);
            expect(view?.changes).toMatchObject([
                { state: "declined", decidedBy: "Dana Nováková" },
                {
                    state: "stale",
                    staleReason: "restored",
                    subjects: [
                        { key: renamed, label: "coaches", layer: "gone" },
                    ],
                },
            ]);
            // Run again (a retried chunk), it adds nothing.
            expect(
                (
                    await restoreCareArchive(
                        CURATOR,
                        archive ?? {
                            version: 1,
                            provenance: "not-included",
                            duplicates: [],
                            problems: [],
                        },
                        { [coaches]: renamed },
                    )
                ).proposals,
            ).toBe(0);
        });

        it("lists only the Organization's facts the curator may read, a batch at a time", async () => {
            const mentors = await createOrgType(CURATOR, mentorsSpec);
            const jan = await person(ORG, "Jan Novák");
            const [eva, olga] = [
                await person(MEMBER, "Eva Malá"),
                await person(MEMBER, "Olga Velká"),
            ];
            // A member's own fact with the relation is not the Organization's.
            await fact(MEMBER, mentors, eva, olga);
            await insertRecordings(db(), [
                recording("rec-member", MEMBER),
                recording("rec-curator", CURATOR),
            ]);
            const others = await db()
                .insert(people)
                .values(
                    Array.from({ length: 250 }, (_, index) => ({
                        userId: ORG,
                        displayName: encryptText(`Person ${index}`),
                    })),
                )
                .returning({ id: people.id });
            // The first 230 by id were said only on a member's private
            // recording, more than one batch; 20 on the curator's own.
            const rows = others.map((other, index) => ({
                id: `${index < 230 ? "a" : "b"}${String(index).padStart(3, "0")}`,
                userId: ORG,
                subjectPersonId: jan,
                relationKey: mentors,
                objectPersonId: other.id,
                subjectKey: `p:${jan}`,
                objectKey: `p:${other.id}`,
                origin: "recording" as const,
            }));
            await db().insert(knowledgeFacts).values(rows);
            await db()
                .insert(knowledgeFactEvidence)
                .values(
                    rows.map((row, index) => ({
                        userId: ORG,
                        factId: row.id,
                        itemId: index < 230 ? "rec-member" : "rec-curator",
                        transcriptRevision: 0,
                        segmentIndex: 0,
                        charStart: 0,
                        charEnd: 4,
                        quote: encryptText("mentor"),
                    })),
                );
            const receipt = await propose([
                { op: "reject_relation", relation: mentors, reason: "Unused" },
            ]);
            expect(receipt.changes).toEqual([{ index: 0, orgFacts: 250 }]);
            const listed = await proposalFacts(
                CURATOR,
                receipt.id,
                { relation: mentors },
                10,
            );
            expect(listed.total).toBe(250);
            expect(listed.facts.map((shown) => shown.id)).toEqual(
                rows.slice(230, 240).map((row) => row.id),
            );
            expect(listed.facts[0]?.evidence).toMatchObject([
                { recordingId: "rec-curator", view: "private" },
            ]);
        });

        it("leaves no relation behind when a merge into a new one is refused, and does not merge a relation renamed since", async () => {
            const mentors = await createOrgType(CURATOR, mentorsSpec);
            const coaches = await createOrgType(CURATOR, {
                ...mentorsSpec,
                label: "coaches",
            });
            const teaches = await createOrgType(CURATOR, {
                ...mentorsSpec,
                label: "teaches",
            });
            const [jan, pavel] = [
                await person(ORG, "Jan Novák"),
                await person(ORG, "Pavel Dvořák"),
            ];
            const coached = await fact(CURATOR, coaches, jan, pavel);
            const receipt = await propose([
                {
                    op: "merge_relations",
                    from: [mentors],
                    into: { label: "develops" },
                    reason: "Clearer",
                },
                {
                    op: "merge_relations",
                    from: [coaches],
                    into: teaches,
                    reason: "Same",
                },
            ]);
            const develops = await createOrgType(CURATOR, {
                ...mentorsSpec,
                label: "develops",
            });
            await renameOwnType(CURATOR, "relation", coaches, "trains");

            const decided = await decideProposalChanges(
                CURATOR,
                receipt.id,
                "apply",
                [0, 1],
            );
            expect(decided.map(({ outcome }) => outcome)).toMatchObject([
                { state: "stale", reason: "conflict" },
                { state: "stale", reason: "changed" },
            ]);
            expect((await relationKeys()).sort()).toEqual(
                [mentors, coaches, teaches, develops].sort(),
            );
            expect(await factsOf(ORG)).toMatchObject([
                { id: coached, relationKey: coaches },
            ]);
        });

        it("does not make a new relation for a type of thing deleted since the merge was proposed", async () => {
            const crew = await createOrgType(CURATOR, {
                kind: "entity",
                label: "crew",
            });
            const mentors = await createOrgType(CURATOR, mentorsSpec);
            // The new relation also takes crews; no relation relates them yet.
            const receipt = await propose([
                {
                    op: "merge_relations",
                    from: [mentors],
                    into: { label: "develops", subjectTypes: ["person", crew] },
                    reason: "Teams mentor too",
                },
            ]);
            await deleteOwnType(CURATOR, "entity", crew, 0);
            const [decided] = await decideProposalChanges(
                CURATOR,
                receipt.id,
                "apply",
                [0],
            );
            expect(decided?.outcome).toMatchObject({
                state: "stale",
                reason: "conflict",
            });
            expect(await relationKeys()).toEqual([mentors]);
        });

        it("merges into an existing relation, combining what says the same, keeps and renames; history reads as proposed", async () => {
            const mentors = await createOrgType(CURATOR, mentorsSpec);
            const coaches = await createOrgType(CURATOR, {
                ...mentorsSpec,
                label: "coaches",
            });
            const teaches = await createOrgType(CURATOR, {
                ...mentorsSpec,
                label: "teaches",
            });
            const guides = await createOrgType(CURATOR, {
                ...mentorsSpec,
                label: "guides",
            });
            await db()
                .update(knowledgeRelationTypes)
                .set({ adoptedFromShare: true })
                .where(eq(knowledgeRelationTypes.key, teaches));
            const [jan, pavel, eva] = [
                await person(ORG, "Jan Novák"),
                await person(ORG, "Pavel Dvořák"),
                await person(ORG, "Eva Malá"),
            ];
            const both = await fact(CURATOR, mentors, jan, pavel);
            await fact(CURATOR, coaches, jan, pavel);
            const moved = await fact(CURATOR, coaches, jan, eva);
            const receipt = await propose([
                {
                    op: "merge_relations",
                    from: [coaches],
                    into: mentors,
                    reason: "Same",
                },
                { op: "keep_relation", relation: teaches, reason: null },
                {
                    op: "rename_relation",
                    relation: guides,
                    label: "advises",
                    reason: "Clearer",
                },
            ]);
            const decided = await decideProposalChanges(
                CURATOR,
                receipt.id,
                "apply",
                [0, 1, 2],
            );
            expect(decided.map(({ outcome }) => outcome.state)).toEqual([
                "applied",
                "applied",
                "applied",
            ]);
            const orgFacts = await factsOf(ORG);
            expect(orgFacts.map((row) => row.relationKey)).toEqual([
                mentors,
                mentors,
            ]);
            const combined = orgFacts.find((row) => row.id !== moved);
            expect(combined?.id).toBe(both);
            expect(readWordings(combined?.earlierWordings ?? null)).toEqual([
                "coaches",
            ]);
            expect(
                readWordings(
                    orgFacts.find((row) => row.id === moved)?.earlierWordings ??
                        null,
                ),
            ).toEqual(["coaches"]);
            const [kept] = await db()
                .select({
                    adoptedFromShare: knowledgeRelationTypes.adoptedFromShare,
                })
                .from(knowledgeRelationTypes)
                .where(eq(knowledgeRelationTypes.key, teaches));
            expect(kept?.adoptedFromShare).toBe(false);
            const [view] = await listChangeProposals(CURATOR);
            expect(view?.changes[2]).toMatchObject({
                state: "applied",
                label: "advises",
                subjects: [{ key: guides, label: "guides", layer: "org" }],
            });
        });

        it("restores merges into a new relation with their types, relations and the relation made keyed anew", async () => {
            const team = await createOrgType(CURATOR, {
                kind: "entity",
                label: "crew",
            });
            const memberOf = await createOrgType(CURATOR, {
                ...mentorsSpec,
                label: "serves in",
                objectTypes: [team],
            });
            const advises = await createOrgType(CURATOR, {
                ...mentorsSpec,
                label: "advises",
            });
            await propose([
                {
                    op: "merge_relations",
                    from: [memberOf],
                    into: { label: "works in", objectTypes: [team] },
                    reason: "Clearer",
                },
            ]);
            const applied = await propose([
                {
                    op: "merge_relations",
                    from: [advises],
                    into: { label: "counsels" },
                    reason: "Clearer",
                },
            ]);
            const [merged] = await decideProposalChanges(
                CURATOR,
                applied.id,
                "apply",
                [0],
            );
            const counsels = merged?.outcome.into ?? "";
            expect(counsels).toMatch(/^o_/);
            const archive = await collectCareArchive({
                kind: "organization",
                orgUserId: ORG,
            });
            await db().delete(almanacChangeProposals);
            const restored = await restoreCareArchive(
                CURATOR,
                archive ?? {
                    version: 1,
                    provenance: "not-included",
                    duplicates: [],
                    problems: [],
                },
                {
                    [team]: "o_restored_team",
                    [memberOf]: "o_restored_rel",
                    [advises]: "o_restored_advises",
                    [counsels]: "o_restored_counsels",
                },
            );
            expect(restored.proposals).toBe(2);
            const views = await listChangeProposals(CURATOR);
            const view = views.find((proposal) => proposal.id !== applied.id);
            expect(
                views.find((proposal) => proposal.id === applied.id)
                    ?.changes[0],
            ).toMatchObject({
                state: "applied",
                subjects: [{ key: "o_restored_advises", label: "advises" }],
                into: { key: "o_restored_counsels", label: "counsels" },
            });
            expect(view?.changes[0]).toMatchObject({
                state: "stale",
                staleReason: "restored",
                subjects: [{ key: "o_restored_rel", label: "serves in" }],
                into: {
                    key: null,
                    label: "works in",
                    subjectTypes: [{ key: "person" }],
                    objectTypes: [{ key: "o_restored_team" }],
                },
            });
        });

        describe("people, things and types of thing", () => {
            async function thing(
                userId: string,
                typeKey: string,
                name: string,
                description?: string,
            ) {
                return (
                    await createEntity(userId, { typeKey, name, description })
                ).id;
            }
            async function thingRow(id: string) {
                const [row] = await db()
                    .select()
                    .from(knowledgeEntities)
                    .where(eq(knowledgeEntities.id, id));
                return row;
            }
            async function personRow(id: string) {
                const [row] = await db()
                    .select()
                    .from(people)
                    .where(eq(people.id, id));
                return row;
            }
            async function apply(change: ProposedChange) {
                const receipt = await propose([change]);
                const [decided] = await decideProposalChanges(
                    CURATOR,
                    receipt.id,
                    "apply",
                    [0],
                );
                return { id: receipt.id, outcome: decided?.outcome };
            }
            /** A relation of people to people that keeps one value. */
            function singleRelation() {
                return createOrgType(CURATOR, {
                    ...mentorsSpec,
                    label: "answers to",
                    cardinality: "one",
                });
            }

            it("changes nothing when proposing, then merges several people at once with the name and facts chosen", async () => {
                const reportsTo = await singleRelation();
                const [jan, honza, novak] = [
                    await person(ORG, "Jan Novák"),
                    await person(ORG, "Honza Novák"),
                    await person(ORG, "Novák Jan"),
                ];
                const [eva, olga] = [
                    await person(ORG, "Eva Malá"),
                    await person(ORG, "Olga Velká"),
                ];
                const toEva = await fact(CURATOR, reportsTo, jan, eva);
                const toOlga = await fact(CURATOR, reportsTo, honza, olga);
                const change: ProposedChange = {
                    op: "merge_records",
                    kind: "person",
                    from: [honza, novak],
                    into: jan,
                    nameFrom: honza,
                    keepFacts: [],
                    reason: "The same person",
                };
                // Which value stays has to be said, and both are offered.
                const clash = await refusal(propose([change]));
                expect(clash?.details?.issues).toEqual([
                    expect.objectContaining({
                        change: 0,
                        reason: "clash",
                        relation: reportsTo,
                        facts: expect.arrayContaining([
                            { id: toEva, value: "Eva Malá" },
                            { id: toOlga, value: "Olga Velká" },
                        ]),
                    }),
                ]);

                const receipt = await propose([
                    { ...change, keepFacts: [toOlga] },
                ]);
                expect(receipt.changes).toEqual([{ index: 0, orgFacts: 1 }]);
                expect((await personRow(honza))?.mergedIntoId).toBeNull();
                expect(await factsOf(ORG)).toHaveLength(2);
                const [open] = await listChangeProposals(CURATOR);
                expect(open?.changes[0]).toMatchObject({
                    recordKind: "person",
                    label: "Honza Novák",
                    into: { key: jan, label: "Jan Novák", layer: "org" },
                    kept: [
                        {
                            factId: toOlga,
                            relation: { key: reportsTo },
                            value: "Olga Velká",
                            replaced: ["Eva Malá"],
                        },
                    ],
                });
                expect(
                    (
                        await proposalFacts(
                            CURATOR,
                            receipt.id,
                            { record: honza },
                            10,
                        )
                    ).facts,
                ).toMatchObject([
                    { id: toOlga, relation: { label: "answers to" } },
                ]);

                const [decided] = await decideProposalChanges(
                    CURATOR,
                    receipt.id,
                    "apply",
                    [0],
                );
                expect(decided?.outcome.state).toBe("applied");
                for (const gone of [honza, novak])
                    expect((await personRow(gone))?.mergedIntoId).toBe(jan);
                expect(
                    decryptText((await personRow(jan))?.displayName ?? ""),
                ).toBe("Honza Novák");
                const current = await factsOf(ORG);
                expect(current.map((row) => row.id)).toEqual([toOlga]);
                // The value that went stays as an earlier one.
                const [replaced] = await db()
                    .select({ by: knowledgeFacts.replacedByFactId })
                    .from(knowledgeFacts)
                    .where(eq(knowledgeFacts.id, toEva));
                expect(replaced?.by).toBe(toOlga);
                const aliases = await db()
                    .select({ text: knowledgeAliases.text })
                    .from(knowledgeAliases)
                    .where(eq(knowledgeAliases.personId, jan));
                expect(
                    aliases.map((row) => decryptText(row.text)).sort(),
                ).toEqual(["Jan Novák", "Novák Jan"]);
            });

            it("does not merge records renamed, or newly in disagreement, since the proposal, but takes new facts along", async () => {
                const reportsTo = await singleRelation();
                const mentors = await createOrgType(CURATOR, mentorsSpec);
                const pairs = [];
                for (const name of ["Jan", "Petr", "Ivan"]) {
                    pairs.push([
                        await person(ORG, `${name} Novák`),
                        await person(ORG, `${name} Nowak`),
                    ]);
                }
                const eva = await person(ORG, "Eva Malá");
                const olga = await person(ORG, "Olga Velká");
                const receipt = await propose(
                    pairs.map(([into = "", from = ""]) => ({
                        op: "merge_records" as const,
                        kind: "person" as const,
                        from: [from],
                        into,
                        nameFrom: null,
                        keepFacts: [],
                        reason: "The same person",
                    })),
                );
                await updatePerson(CURATOR, pairs[0]?.[1] ?? "", {
                    displayName: "Jana Nowaková",
                });
                await fact(CURATOR, reportsTo, pairs[1]?.[0] ?? "", eva);
                await fact(CURATOR, reportsTo, pairs[1]?.[1] ?? "", olga);
                const added = await fact(
                    CURATOR,
                    mentors,
                    pairs[2]?.[1] ?? "",
                    eva,
                );
                const decided = await decideProposalChanges(
                    CURATOR,
                    receipt.id,
                    "apply",
                    [0, 1, 2],
                );
                expect(decided.map(({ outcome }) => outcome.state)).toEqual([
                    "stale",
                    "stale",
                    "applied",
                ]);
                const [moved] = await db()
                    .select({ subject: knowledgeFacts.subjectPersonId })
                    .from(knowledgeFacts)
                    .where(eq(knowledgeFacts.id, added));
                expect(moved?.subject).toBe(pairs[2]?.[0]);
            });

            it("merges things with their descriptions and a member's facts about them", async () => {
                const into = await thing(ORG, "project", "Atlas", "A map");
                const from = await thing(ORG, "project", "Atlas 2", "Drawn");
                const eva = await person(MEMBER, "Eva Malá");
                const works = await createOrgType(CURATOR, {
                    ...mentorsSpec,
                    label: "studies",
                    objectTypes: ["project"],
                });
                const members = await confirmManualFact(MEMBER, {
                    subject: { personId: eva },
                    relationKey: works,
                    object: { entityId: from },
                });
                const { outcome } = await apply({
                    op: "merge_records",
                    kind: "entity",
                    from: [from],
                    into,
                    nameFrom: null,
                    keepFacts: [],
                    reason: "The same project",
                });
                expect(outcome?.state).toBe("applied");
                const row = await thingRow(into);
                expect(decryptText(row?.description ?? "")).toBe(
                    "A map\n\nDrawn",
                );
                const [moved] = await db()
                    .select({ object: knowledgeFacts.objectEntityId })
                    .from(knowledgeFacts)
                    .where(eq(knowledgeFacts.id, members));
                expect(moved?.object).toBe(into);
            });

            it("refuses what is not the Organization's, without saying whether a member has it", async () => {
                const org = await thing(ORG, "project", "Atlas");
                const private_ = await thing(MEMBER, "project", "Secret");
                const own = await thing(CURATOR, "project", "Mine");
                const issuesOf = async (record: string) =>
                    (
                        await refusal(
                            propose([
                                {
                                    op: "update_record",
                                    kind: "entity",
                                    record,
                                    name: "Renamed",
                                    reason: "Better",
                                },
                                {
                                    op: "merge_records",
                                    kind: "entity",
                                    from: [org],
                                    into: record,
                                    nameFrom: null,
                                    keepFacts: [],
                                    reason: "Same",
                                },
                            ]),
                        )
                    )?.details?.issues?.map(({ change, reason }) => ({
                        change,
                        reason,
                    }));
                const unknown = await issuesOf("nobody-has-this");
                expect(unknown).toContainEqual({
                    change: 0,
                    reason: "unknown_record",
                });
                expect(await issuesOf(private_)).toEqual(unknown);
                // The curator's own private thing is not the Organization's.
                expect(await issuesOf(own)).toEqual(unknown);
            });

            it("updates a thing's name, description and type as a curator, for everyone", async () => {
                const id = await thing(ORG, "project", "Atlsa", "Old text");
                const change = {
                    op: "update_record" as const,
                    kind: "entity" as const,
                    record: id,
                    reason: "A typo",
                };
                expect(
                    (await refusal(propose([{ ...change, name: "Atlsa" }])))
                        ?.details?.issues?.[0]?.reason,
                ).toBe("nothing_changes");
                await thing(ORG, "project", "Taken");
                expect(
                    (await refusal(propose([{ ...change, name: "Taken" }])))
                        ?.details?.issues?.[0]?.reason,
                ).toBe("refused");
                const { outcome } = await apply({
                    ...change,
                    name: "Atlas",
                    description: "New text",
                    type: "product",
                });
                expect(outcome?.state).toBe("applied");
                const row = await thingRow(id);
                expect(decryptText(row?.name ?? "")).toBe("Atlas");
                expect(row?.typeKey).toBe("product");
                // The Organization's description, not the curator's own note.
                expect(decryptText(row?.description ?? "")).toBe("New text");
            });

            it("keeps a pair apart for good, and not one its own proposal merges away", async () => {
                const [a, b, c] = [
                    await thing(ORG, "project", "Atlas"),
                    await thing(ORG, "project", "Atlas Pro"),
                    await thing(ORG, "project", "Atlas Max"),
                ];
                const apart: ProposedChange = {
                    op: "not_duplicates",
                    kind: "entity",
                    records: [a, b],
                    reason: "Two editions",
                };
                const merged = await refusal(
                    propose([
                        apart,
                        {
                            op: "merge_records",
                            kind: "entity",
                            from: [b],
                            into: c,
                            nameFrom: null,
                            keepFacts: [],
                            reason: "Same",
                        },
                    ]),
                );
                expect(merged?.details?.issues?.[0]?.reason).toBe(
                    "target_changed",
                );
                expect((await apply(apart)).outcome?.state).toBe("applied");
                const dismissed = await db()
                    .select()
                    .from(almanacDuplicateDismissals);
                expect(dismissed).toHaveLength(1);
                expect(
                    [
                        dismissed[0]?.leftEntityId,
                        dismissed[0]?.rightEntityId,
                    ].sort(),
                ).toEqual([a, b].sort());
            });

            it("merges types of thing without losing anyone's things, and renames one", async () => {
                const typeSpec = { kind: "entity" as const };
                const tool = await createOrgType(CURATOR, {
                    ...typeSpec,
                    label: "Tool",
                });
                const gadget = await createOrgType(CURATOR, {
                    ...typeSpec,
                    label: "Gadget",
                });
                const orgThing = await thing(ORG, tool, "Hammer");
                const members = await thing(MEMBER, gadget, "Phone");
                const renamed = await apply({
                    op: "rename_type",
                    type: tool,
                    label: "Instrument",
                    reason: "Clearer",
                });
                expect(renamed.outcome?.state).toBe("applied");
                const receipt = await propose([
                    {
                        op: "merge_types",
                        from: [tool, gadget],
                        into: "product",
                        reason: "All products",
                    },
                ]);
                // Only the Organization's things are counted.
                expect(receipt.changes).toEqual([{ index: 0, orgFacts: 1 }]);
                const [decided] = await decideProposalChanges(
                    CURATOR,
                    receipt.id,
                    "apply",
                    [0],
                );
                expect(decided?.outcome.state).toBe("applied");
                expect((await thingRow(orgThing))?.typeKey).toBe("product");
                expect((await thingRow(members))?.typeKey).toBe("product");
                const history = await listChangeProposals(CURATOR);
                expect(
                    history
                        .find((proposal) => proposal.id === receipt.id)
                        ?.changes[0]?.subjects.map((subject) => subject.label),
                ).toEqual(["Instrument", "Gadget"]);
            });

            it("joins no things that disagree when merging types, nor a namesake added since", async () => {
                const tool = await createOrgType(CURATOR, {
                    kind: "entity",
                    label: "Tool",
                });
                const madeBy = await createOrgType(CURATOR, {
                    ...mentorsSpec,
                    label: "looked after by",
                    subjectTypes: [tool, "product"],
                    cardinality: "one",
                });
                const asTool = await thing(ORG, tool, "Atlas");
                const merge: ProposedChange = {
                    op: "merge_types",
                    from: [tool],
                    into: "product",
                    reason: "All products",
                };
                const early = await propose([merge]);
                const asProduct = await thing(ORG, "product", "Atlas");
                const [late] = await decideProposalChanges(
                    CURATOR,
                    early.id,
                    "apply",
                    [0],
                );
                expect(late?.outcome).toMatchObject({
                    state: "stale",
                    reason: "changed",
                });

                await propose([merge]);
                const [open] = await listChangeProposals(CURATOR);
                expect(open?.changes[0]?.joined).toBe(1);

                for (const [subject, name] of [
                    [asTool, "Eva Malá"],
                    [asProduct, "Olga Velká"],
                ] as const) {
                    await confirmManualFact(CURATOR, {
                        subject: { entityId: subject },
                        relationKey: madeBy,
                        object: { personId: await person(ORG, name) },
                    });
                }
                const refused = await refusal(propose([merge]));
                expect(refused?.details?.issues).toEqual([
                    expect.objectContaining({
                        reason: "clash",
                        // The database's order of ids, not JavaScript's.
                        records: expect.toSatisfy(
                            (ids: string[]) =>
                                ids.length === 2 &&
                                ids.includes(asTool) &&
                                ids.includes(asProduct),
                        ),
                    }),
                ]);
            });

            it("refuses changes of one proposal that would undo each other", async () => {
                const tool = await createOrgType(CURATOR, {
                    kind: "entity",
                    label: "Tool",
                });
                const gadget = await createOrgType(CURATOR, {
                    kind: "entity",
                    label: "Gadget",
                });
                const hammer = await thing(ORG, tool, "Hammer");
                const [a, b] = [
                    await thing(ORG, "project", "Alpha"),
                    await thing(ORG, "project", "Beta"),
                ];
                const update = (record: string, name: string) => ({
                    op: "update_record" as const,
                    kind: "entity" as const,
                    record,
                    name,
                    reason: "Better",
                });
                const reasons = async (changes: ProposedChange[]) =>
                    (await refusal(propose(changes)))?.details?.issues?.map(
                        ({ change, reason }) => [change, reason],
                    );
                expect(
                    await reasons([
                        {
                            op: "merge_types",
                            from: [tool],
                            into: "product",
                            reason: "All products",
                        },
                        update(hammer, "Big hammer"),
                    ]),
                ).toEqual([[1, "target_changed"]]);
                expect(
                    await reasons([update(a, "Gamma"), update(b, "Gamma")]),
                ).toEqual([[1, "label_taken"]]);
                expect(
                    await reasons(
                        [tool, gadget].map((type) => ({
                            op: "rename_type" as const,
                            type,
                            label: "Device",
                            reason: "Clearer",
                        })),
                    ),
                ).toEqual([[1, "label_taken"]]);
            });

            it("merges things of different types when their facts fit, and refuses when not", async () => {
                const asProject = await thing(ORG, "project", "Atlas");
                const asProduct = await thing(ORG, "product", "Atlas app");
                const merge: ProposedChange = {
                    op: "merge_records",
                    kind: "entity",
                    from: [asProject],
                    into: asProduct,
                    nameFrom: null,
                    keepFacts: [],
                    reason: "The same thing",
                };
                const leads = await createOrgType(CURATOR, {
                    ...mentorsSpec,
                    label: "steers",
                    objectTypes: ["project"],
                });
                const jan = await person(ORG, "Jan Novák");
                const steers = await confirmManualFact(CURATOR, {
                    subject: { personId: jan },
                    relationKey: leads,
                    object: { entityId: asProject },
                });
                expect(
                    (await refusal(propose([merge])))?.details?.issues,
                ).toEqual([
                    expect.objectContaining({
                        reason: "refused",
                        relation: leads,
                    }),
                ]);
                await db()
                    .delete(knowledgeFacts)
                    .where(eq(knowledgeFacts.id, steers));
                expect((await apply(merge)).outcome?.state).toBe("applied");
                expect((await thingRow(asProject))?.typeKey).toBe("product");
            });

            it("plans the exports again of a member who only names a merged person as a speaker", async () => {
                const [jan, honza] = [
                    await person(ORG, "Jan Novák"),
                    await person(ORG, "Honza Novák"),
                ];
                await insertRecordings(db(), [recording("rec-m", MEMBER)]);
                await db()
                    .insert(transcriptions)
                    .values({
                        id: "tr-m",
                        recordingId: "rec-m",
                        userId: MEMBER,
                        text: encryptText("Hello"),
                        provider: "test",
                        model: "test",
                    });
                await db().insert(transcriptSpeakers).values({
                    transcriptionId: "tr-m",
                    userId: MEMBER,
                    label: "speaker_0",
                    personId: honza,
                    source: "user",
                    status: "confirmed",
                });
                vi.mocked(enqueueExportPlansForUser).mockClear();
                const receipt = await propose([
                    {
                        op: "merge_records",
                        kind: "person",
                        from: [honza],
                        into: jan,
                        nameFrom: null,
                        keepFacts: [],
                        reason: "The same person",
                    },
                ]);
                expect(enqueueExportPlansForUser).not.toHaveBeenCalled();
                await decideProposalChanges(CURATOR, receipt.id, "apply", [0]);
                expect(
                    vi
                        .mocked(enqueueExportPlansForUser)
                        .mock.calls.map(([userId]) => userId),
                ).toContain(MEMBER);
            });

            it("lists a record's Organization facts to a curator only, and for a record the proposal names", async () => {
                const mentors = await createOrgType(CURATOR, mentorsSpec);
                const [jan, eva, other] = [
                    await person(ORG, "Jan Novak"),
                    await person(ORG, "Eva Malá"),
                    await person(ORG, "Olga Velká"),
                ];
                const shared = await fact(CURATOR, mentors, jan, eva);
                await fact(MEMBER, mentors, jan, other);
                const { id } = await propose([
                    {
                        op: "update_record",
                        kind: "person",
                        record: jan,
                        name: "Jan Novák",
                        reason: "Diacritics",
                    },
                ]);
                const read = (user: string, record: string) =>
                    call(
                        proposalFactsRoute,
                        user,
                        "GET",
                        { id },
                        {
                            query: `?record=${record}`,
                        },
                    );
                const listed = await read(CURATOR, jan);
                expect(listed.status).toBe(200);
                expect(listed.body).toMatchObject({
                    total: 1,
                    facts: [{ id: shared }],
                });
                expect((await read(CURATOR, eva)).status).toBe(404);
                expect((await read(MEMBER, jan)).status).toBe(404);
            });

            const reject = (record: string): ProposedChange => ({
                op: "reject_record",
                kind: "entity",
                record,
                reason: "A misheard word",
            });
            const rejected = (name: string) =>
                isNameRejected(db(), ORG, entityNameHmac(name));
            async function generation() {
                const [row] = await db()
                    .select({ now: knowledgeScopeGenerations.generation })
                    .from(knowledgeScopeGenerations)
                    .where(eq(knowledgeScopeGenerations.userId, ORG));
                return row?.now ?? 0;
            }

            it("rejects a thing for good: it goes with its facts, its names are remembered, members keep their own", async () => {
                const id = await thing(ORG, "project", "Atlsa", "Noise");
                const folded = await thing(ORG, "project", "Atlasa");
                await mergeEntities(CURATOR, id, folded);
                const own = await thing(MEMBER, "project", "Atlsa");
                const ota = await person(ORG, "Ota Zelinka");
                for (const actor of [ORG, MEMBER]) {
                    await confirmManualFact(actor, {
                        subject: { personId: ota },
                        relationKey: "leads",
                        object: { entityId: id },
                    });
                }
                const before = await generation();
                const receipt = await propose([reject(id)]);
                expect(await generation()).toBe(before);
                expect(await thingRow(id)).toBeDefined();
                expect(await rejected("Atlsa")).toBe(false);

                const [decided] = await decideProposalChanges(
                    CURATOR,
                    receipt.id,
                    "apply",
                    [0],
                );
                expect(decided?.outcome.state).toBe("applied");
                expect(await generation()).toBeGreaterThan(before);
                expect(await thingRow(id)).toBeUndefined();
                expect(await thingRow(own)).toBeDefined();
                expect(await factsOf(ORG)).toEqual([]);
                expect(await factsOf(MEMBER)).toEqual([]);
                expect(await rejected(" atlsa ")).toBe(true);
                expect(await rejected("Atlasa")).toBe(true);
                expect(
                    (await listRejectedThings(CURATOR)).map(
                        ({ name, typeKey, rejectedBy }) => [
                            name,
                            typeKey,
                            rejectedBy,
                        ],
                    ),
                ).toEqual(
                    expect.arrayContaining([
                        ["Atlsa", "project", "Dana Nováková"],
                        ["Atlasa", "project", "Dana Nováková"],
                    ]),
                );
                // Encrypted at rest, and history still says what it was.
                expect(
                    JSON.stringify(
                        await db().select().from(almanacDuplicateDismissals),
                    ),
                ).not.toContain("Atlsa");
                const [view] = await listChangeProposals(CURATOR);
                expect(view?.changes[0]).toMatchObject({
                    state: "applied",
                    subjects: [{ label: "Atlsa", layer: "gone" }],
                });

                // Sharing does not bring it back, a curator by hand does.
                await expect(
                    db().transaction((tx) => promoteEntityInTx(tx, own, ORG)),
                ).rejects.toMatchObject({
                    details: { reason: "entityRejected" },
                });
                await thing(ORG, "product", "Atlsa");
                expect(await rejected("Atlsa")).toBe(false);
                expect(await rejected("Atlasa")).toBe(true);
            });

            it("does not reject a thing that has facts the proposal did not know, nor one renamed since", async () => {
                const ota = await person(ORG, "Ota Zelinka");
                const [a, b] = [
                    await thing(ORG, "project", "Alpha"),
                    await thing(ORG, "project", "Beta"),
                ];
                const receipt = await propose([reject(a), reject(b)]);
                await confirmManualFact(ORG, {
                    subject: { personId: ota },
                    relationKey: "leads",
                    object: { entityId: a },
                });
                await apply({
                    op: "update_record",
                    kind: "entity",
                    record: b,
                    name: "Beta 2",
                    reason: "Clearer",
                });
                const decided = await decideProposalChanges(
                    CURATOR,
                    receipt.id,
                    "apply",
                    [0, 1],
                );
                expect(
                    decided.map(({ outcome }) => [
                        outcome.state,
                        outcome.reason,
                    ]),
                ).toEqual([
                    ["stale", "changed"],
                    ["stale", "changed"],
                ]);
                expect(await thingRow(a)).toBeDefined();
                expect(await rejected("Alpha")).toBe(false);
            });

            it("rejects the survivor's own name too when a merge took the other's", async () => {
                const [a, b] = [
                    await thing(ORG, "project", "Atlsa"),
                    await thing(ORG, "project", "Atlasa"),
                ];
                const merged = await apply({
                    op: "merge_records",
                    kind: "entity",
                    from: [b],
                    into: a,
                    nameFrom: b,
                    keepFacts: [],
                    reason: "Same",
                });
                expect(merged.outcome?.state).toBe("applied");
                await propose([reject(a)]);
                const views = await listChangeProposals(CURATOR);
                expect(
                    views
                        .flatMap((view) => view.changes)
                        .find((change) => change.op === "reject_record"),
                ).toMatchObject({
                    subjects: [{ label: "Atlasa" }],
                    alsoNamed: ["Atlsa"],
                });
                await apply(reject(a));
                expect(await rejected("Atlsa")).toBe(true);
                expect(await rejected("Atlasa")).toBe(true);
            });

            it("does not reject a thing another was merged into since", async () => {
                const [a, b] = [
                    await thing(ORG, "project", "Alpha"),
                    await thing(ORG, "project", "Beta"),
                ];
                const receipt = await propose([reject(a)]);
                await mergeEntities(CURATOR, a, b);
                const [decided] = await decideProposalChanges(
                    CURATOR,
                    receipt.id,
                    "apply",
                    [0],
                );
                expect(decided?.outcome).toMatchObject({
                    state: "stale",
                    reason: "changed",
                });
                expect(await rejected("Beta")).toBe(false);
            });

            it("gives no rejected name on an agent's proposal, before or after the rejection, but by hand", async () => {
                const [a, b] = [
                    await thing(ORG, "project", "Atlsa"),
                    await thing(ORG, "product", "Beta"),
                ];
                const rename: ProposedChange = {
                    op: "update_record",
                    kind: "entity",
                    record: b,
                    name: "atlsa",
                    reason: "Clearer",
                };
                for (const changes of [
                    [reject(a), rename],
                    [rename, reject(a)],
                ]) {
                    expect(
                        (await refusal(propose(changes)))?.details?.issues,
                    ).toMatchObject([
                        {
                            change: changes.indexOf(rename),
                            reason: "target_changed",
                        },
                    ]);
                }
                const early = await propose([rename]);
                await apply(reject(a));
                const [decided] = await decideProposalChanges(
                    CURATOR,
                    early.id,
                    "apply",
                    [0],
                );
                expect(decided?.outcome).toMatchObject({
                    state: "stale",
                    reason: "conflict",
                });
                expect(await refusal(propose([rename]))).not.toBeNull();
                expect(await rejected("Atlsa")).toBe(true);

                // A member's own thing of that name allows nothing.
                const own = await thing(MEMBER, "project", "Atlsa");
                await updateEntity(MEMBER, own, { name: "Atlsa 2" });
                await updateEntity(MEMBER, own, { name: "Atlsa" });
                expect(await rejected("Atlsa")).toBe(true);
                await updateEntity(CURATOR, b, { name: "Atlsa" });
                expect(await rejected("Atlsa")).toBe(false);
            });

            it("keeps no name of a thing whose rejection was declined, and counts earlier values it would delete", async () => {
                const status = await createOrgType(CURATOR, {
                    ...mentorsSpec,
                    label: "led by",
                    subjectTypes: ["project"],
                    cardinality: "one",
                });
                const id = await thing(ORG, "project", "Atlsa");
                let expectedCurrentFactId: string | null = null;
                for (const name of ["Ota Zelinka", "Eva Malá"]) {
                    expectedCurrentFactId = await confirmManualFact(ORG, {
                        subject: { entityId: id },
                        relationKey: status,
                        object: { personId: await person(ORG, name) },
                        expectedCurrentFactId,
                    });
                }
                const receipt = await propose([reject(id)]);
                expect(receipt.changes[0]?.orgFacts).toBe(2);
                const [open] = await listChangeProposals(CURATOR);
                expect(open?.changes[0]?.subjects[0]?.orgFacts).toBe(2);
                await decideProposalChanges(
                    CURATOR,
                    receipt.id,
                    "decline",
                    [0],
                );
                expect(
                    JSON.stringify(
                        await collectCareArchive({
                            kind: "organization",
                            orgUserId: ORG,
                        }),
                    ),
                ).not.toContain("Atlsa");
            });

            it("refuses to reject a thing with too many facts", async () => {
                const id = await thing(ORG, "project", "Atlsa");
                const ota = await person(ORG, "Ota Zelinka");
                await confirmManualFact(ORG, {
                    subject: { personId: ota },
                    relationKey: "leads",
                    object: { entityId: id },
                });
                const [fact] = await db().select().from(knowledgeFacts);
                if (!fact) throw new Error("no fact");
                await db()
                    .insert(knowledgeFacts)
                    .values(
                        Array.from(
                            { length: MAX_REJECTED_FACTS },
                            (_, index) => ({
                                ...fact,
                                id: `copy-${index}`,
                                subjectKey: `copy-${index}`,
                                replacedByFactId: fact.id,
                            }),
                        ),
                    );
                expect(
                    (await refusal(propose([reject(id)])))?.details?.issues,
                ).toMatchObject([{ reason: "refused" }]);
            });

            it("rejects two things that share a fact in one proposal", async () => {
                const [a, b] = [
                    await thing(ORG, "project", "Alpha"),
                    await thing(ORG, "project", "Beta"),
                ];
                const relation = await createOrgType(CURATOR, {
                    ...mentorsSpec,
                    label: "builds on",
                    subjectTypes: ["project"],
                    objectTypes: ["project"],
                });
                await confirmManualFact(ORG, {
                    subject: { entityId: a },
                    relationKey: relation,
                    object: { entityId: b },
                });
                const receipt = await propose([reject(a), reject(b)]);
                const decided = await decideProposalChanges(
                    CURATOR,
                    receipt.id,
                    "apply",
                    [0, 1],
                );
                expect(decided.map(({ outcome }) => outcome.state)).toEqual([
                    "applied",
                    "applied",
                ]);
            });

            it("refuses a rejection another change of the proposal gets in the way of, and one of a person or a member's thing", async () => {
                const ota = await person(ORG, "Ota Zelinka");
                const [a, b] = [
                    await thing(ORG, "project", "Alpha"),
                    await thing(ORG, "project", "Beta"),
                ];
                const relation = await createOrgType(CURATOR, {
                    ...mentorsSpec,
                    label: "watches",
                    objectTypes: ["project"],
                });
                await confirmManualFact(ORG, {
                    subject: { personId: ota },
                    relationKey: relation,
                    object: { entityId: a },
                });
                const reasons = async (changes: ProposedChange[]) =>
                    (await refusal(propose(changes)))?.details?.issues?.map(
                        ({ reason }) => reason,
                    ) ?? [];
                const merge = (from: string, into: string): ProposedChange => ({
                    op: "merge_records",
                    kind: "entity",
                    from: [from],
                    into,
                    nameFrom: null,
                    keepFacts: [],
                    reason: "Same",
                });
                const others: ProposedChange[] = [
                    reject(a),
                    {
                        op: "update_record",
                        kind: "entity",
                        record: a,
                        name: "Gamma",
                        reason: "Clearer",
                    },
                    merge(a, b),
                    merge(b, a),
                    {
                        op: "not_duplicates",
                        kind: "entity",
                        records: [a, b],
                        reason: "Two things",
                    },
                    {
                        op: "reject_relation",
                        relation,
                        reason: "Not useful",
                    } as ProposedChange,
                ];
                for (const other of others) {
                    expect(await reasons([reject(a), other])).not.toEqual([]);
                }
                const own = await thing(MEMBER, "project", "Private");
                expect(await reasons([reject(own)])).not.toEqual([]);
                expect(await reasons([reject(ota)])).not.toEqual([]);
            });

            it("carries rejected things through a backup, and lets a curator only allow one again", async () => {
                const id = await thing(ORG, "project", "Atlsa");
                await apply(reject(id));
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
                expect(archive.rejectedThings).toMatchObject([
                    { name: "Atlsa", typeKey: "project" },
                ]);
                expect(archive.problems).toEqual([]);
                await db().delete(almanacDuplicateDismissals);
                expect(await rejected("Atlsa")).toBe(false);
                // Archives made before rejections carry none.
                const { rejectedThings: _none, ...older } = archive;
                await restoreCareArchive(
                    CURATOR,
                    careArchiveSchema.parse(older),
                );
                expect(await rejected("Atlsa")).toBe(false);
                const ids = { project: "o_restored" };
                await restoreCareArchive(CURATOR, archive, ids);
                await restoreCareArchive(CURATOR, archive, ids);
                expect(await rejected("Atlsa")).toBe(true);

                const [row, ...more] = await listRejectedThings(CURATOR);
                expect(more).toEqual([]);
                expect(row?.typeKey).toBe("o_restored");
                const params = { id: row?.id ?? "" };
                expect(
                    (await call(allowRoute, MEMBER, "DELETE", params)).status,
                ).toBe(403);
                expect(await rejected("Atlsa")).toBe(true);
                const before = await generation();
                expect(
                    (await call(allowRoute, CURATOR, "DELETE", params)).status,
                ).toBe(200);
                expect(await rejected("Atlsa")).toBe(false);
                expect(await generation()).toBeGreaterThan(before);
                expect(
                    (await call(allowRoute, CURATOR, "DELETE", params)).status,
                ).toBe(404);
            });

            it("takes record changes over MCP, an empty description clearing it", async () => {
                const id = await thing(ORG, "project", "Atlas", "Old");
                const curator = {
                    ...userCaller(
                        CURATOR,
                        "curator@example.test",
                        ["knowledge:curate"],
                        ORG,
                    ),
                    isCurator: true,
                };
                const answer = await callTool(
                    curator,
                    "propose_almanac_changes",
                    {
                        title: "Tidy",
                        changes: [
                            {
                                op: "update_record",
                                kind: "entity",
                                record: id,
                                description: "",
                                reason: "Out of date",
                            },
                        ],
                    },
                );
                expect(answer).toMatchObject({
                    changes: [{ index: 0, op: "update_record", org_facts: 0 }],
                });
                await decideProposalChanges(
                    CURATOR,
                    String(answer.id),
                    "apply",
                    [0],
                );
                expect((await thingRow(id))?.description).toBeNull();

                const rejection = (kind: string) =>
                    callTool(curator, "propose_almanac_changes", {
                        title: "Tidy",
                        changes: [
                            {
                                op: "reject_record",
                                kind,
                                record: id,
                                reason: "A misheard word",
                            },
                        ],
                    });
                expect(await rejection("entity")).toMatchObject({
                    changes: [{ index: 0, op: "reject_record", org_facts: 0 }],
                });
                await expect(rejection("person")).rejects.toThrow();
            });

            it("applies over MCP what the curator agreed to, a deletion only with consent to what it does", async () => {
                const kept = await thing(ORG, "project", "Atlas", "Old");
                const wrong = await thing(ORG, "project", "Atlsa");
                const receipt = await propose([
                    {
                        op: "update_record",
                        kind: "entity",
                        record: kept,
                        description: "New",
                        reason: "Out of date",
                    },
                    {
                        op: "reject_record",
                        kind: "entity",
                        record: wrong,
                        reason: "A misheard word",
                    },
                ]);
                const curator = {
                    ...userCaller(
                        CURATOR,
                        "curator@example.test",
                        ["knowledge:curate"],
                        ORG,
                    ),
                    isCurator: true,
                };
                const decide = (
                    changes: number[],
                    more: Record<string, unknown> = {},
                    caller: McpCaller = curator,
                ) =>
                    callTool(caller, "decide_almanac_changes", {
                        proposal_id: receipt.id,
                        decision: "apply",
                        changes,
                        explicit_user_consent: true,
                        ...more,
                    });
                await expect(
                    decide([0], { explicit_user_consent: false }),
                ).rejects.toThrow();
                await expect(
                    decide([0], {}, { ...curator, isCurator: false }),
                ).rejects.toMatchObject({ outcome: "denied" });
                await expect(
                    decide(
                        [0],
                        {},
                        {
                            ...userCaller(
                                SECOND,
                                "second@example.test",
                                ["knowledge:curate"],
                                ORG,
                            ),
                            isCurator: true,
                        },
                    ),
                ).rejects.toThrow("Proposal not found");
                expect((await thingRow(wrong))?.id).toBe(wrong);

                const first = await decide([0, 1]);
                expect(first).toMatchObject({
                    decided: [{ index: 0, state: "applied" }],
                    not_decided: [
                        { index: 1, because: "needs_consent_to_effects" },
                    ],
                });
                expect(JSON.stringify(first.not_decided)).toContain(
                    "This cannot be undone.",
                );
                expect((await thingRow(wrong))?.id).toBe(wrong);

                expect(
                    await decide([1], { explicit_consent_to_effects: true }),
                ).toMatchObject({
                    decided: [{ index: 1, state: "applied" }],
                    not_decided: [],
                });
                expect(await thingRow(wrong)).toBeUndefined();
                const [proposal] = await listChangeProposals(CURATOR);
                expect(
                    proposal?.changes.map((change) => change.decidedVia),
                ).toEqual([curator.clientId, curator.clientId]);
            });

            it("decides none when one of the changes is not there", async () => {
                const id = await thing(ORG, "project", "Atlas", "Old");
                const receipt = await propose([
                    {
                        op: "update_record",
                        kind: "entity",
                        record: id,
                        description: "New",
                        reason: "Out of date",
                    },
                ]);
                await expect(
                    decideProposalChanges(CURATOR, receipt.id, "apply", [0, 9]),
                ).rejects.toMatchObject({ statusCode: 400 });
                expect(
                    (await listChangeProposals(CURATOR))[0]?.changes[0]?.state,
                ).toBe("open");
            });

            it("refuses people as a type to merge into", async () => {
                const tool = await createOrgType(CURATOR, {
                    kind: "entity",
                    label: "Tool",
                });
                const refused = await refusal(
                    propose([
                        {
                            op: "merge_types",
                            from: [tool],
                            into: "person",
                            reason: "No",
                        },
                    ]),
                );
                expect(refused?.details?.issues?.[0]?.reason).toBe(
                    "unknown_type",
                );
            });

            it("keeps no name of an erased person in the proposal's history", async () => {
                const jan = await person(ORG, "Jan Novak");
                await apply({
                    op: "update_record",
                    kind: "person",
                    record: jan,
                    name: "Jan Novák",
                    reason: "Diacritics",
                });
                await deletePerson(CURATOR, jan);
                const [shown] = await listChangeProposals(CURATOR);
                expect(shown?.changes[0]?.subjects[0]?.layer).toBe("gone");
                expect(JSON.stringify(shown)).not.toMatch(/Nov[aá]k"/);
                // Nor in what is stored, which a backup would carry.
                const archive = await collectCareArchive({
                    kind: "organization",
                    orgUserId: ORG,
                });
                expect(JSON.stringify(archive)).not.toMatch(/Nov[aá]k/);
            });

            it("restores changes to records and types with their ids mapped", async () => {
                const [jan, honza] = [
                    await person(ORG, "Jan Novák"),
                    await person(ORG, "Honza Novák"),
                ];
                await propose([
                    {
                        op: "merge_records",
                        kind: "person",
                        from: [honza],
                        into: jan,
                        nameFrom: honza,
                        keepFacts: [],
                        reason: "The same person",
                    },
                ]);
                const archive = await collectCareArchive({
                    kind: "organization",
                    orgUserId: ORG,
                });
                await db().delete(almanacChangeProposals);
                const eva = await person(ORG, "Restored Honza");
                if (!archive) throw new Error("no archive");
                await restoreCareArchive(CURATOR, archive, { [honza]: eva });
                const [back] = await listChangeProposals(CURATOR);
                expect(back?.changes[0]).toMatchObject({
                    state: "stale",
                    staleReason: "restored",
                    subjects: [{ key: eva, label: "Restored Honza" }],
                    label: "Restored Honza",
                });
            });
        });

        it("decides and lists facts over HTTP for a curator only, checking the body", async () => {
            const mentors = await createOrgType(CURATOR, mentorsSpec);
            const receipt = await propose([
                { op: "keep_relation", relation: mentors, reason: null },
            ]);
            const params = { id: receipt.id };
            expect(
                (
                    await call(decideRoute, MEMBER, "POST", params, {
                        body: { decision: "apply", changes: [0] },
                    })
                ).status,
            ).toBe(404);
            for (const body of [
                { decision: "approve", changes: [0] },
                { decision: "apply", changes: [] },
                { decision: "apply", changes: [50] },
                { decision: "apply" },
            ]) {
                expect(
                    (await call(decideRoute, CURATOR, "POST", params, { body }))
                        .status,
                ).toBe(400);
            }
            expect(
                (
                    await call(decideRoute, CURATOR, "POST", params, {
                        body: { decision: "apply", changes: [3] },
                    })
                ).status,
            ).toBe(400);
            const applied = await call(decideRoute, CURATOR, "POST", params, {
                body: { decision: "apply", changes: [0] },
            });
            expect(applied).toMatchObject({
                status: 200,
                body: {
                    decided: [{ index: 0, outcome: { state: "applied" } }],
                },
            });

            expect(
                (await call(proposalFactsRoute, CURATOR, "GET", params)).status,
            ).toBe(400);
            expect(
                await call(proposalFactsRoute, CURATOR, "GET", params, {
                    query: `?relation=${mentors}`,
                }),
            ).toEqual({ status: 200, body: { facts: [], total: 0 } });
            expect(
                (
                    await call(proposalFactsRoute, MEMBER, "GET", params, {
                        query: `?relation=${mentors}`,
                    })
                ).status,
            ).toBe(404);
        });

        describe("facts, conflicts and suggestions", () => {
            /** What people act as: a relation to text that keeps one value. */
            const roleRelation = (keeps: "one" | "many" = "one") =>
                createOrgType(CURATOR, {
                    kind: "relation",
                    label: keeps === "one" ? "acts as" : "helps with",
                    subjectTypes: ["person"],
                    objectTypes: [],
                    objectKind: "literal",
                    cardinality: keeps,
                });

            async function state(
                actor: string,
                subject: string,
                relationKey: string,
                text: string,
                expectedCurrentFactId?: string,
            ) {
                return confirmManualFact(actor, {
                    subject: { personId: subject },
                    relationKey,
                    object: { literal: text },
                    expectedCurrentFactId,
                });
            }

            const careCaller = (userId: string, isCurator: boolean) => ({
                ...userCaller(
                    userId,
                    `${userId}@example.test`,
                    ["knowledge:curate"],
                    ORG,
                ),
                isCurator,
            });

            /** Current values of the owner's facts, in order. */
            async function values(owner: string) {
                const rows = await db()
                    .select({ text: knowledgeFacts.objectLiteral })
                    .from(knowledgeFacts)
                    .where(
                        and(
                            eq(knowledgeFacts.userId, owner),
                            isNull(knowledgeFacts.replacedByFactId),
                        ),
                    );
                return rows.map((row) => decryptText(row.text ?? "")).sort();
            }

            async function view(id: string) {
                const found = (await listChangeProposals(CURATOR)).find(
                    (proposal) => proposal.id === id,
                );
                return found?.changes[0];
            }

            async function decideFirst(id: string, author = CURATOR) {
                const [decided] = await decideProposalChanges(
                    author,
                    id,
                    "apply",
                    [0],
                );
                return decided?.outcome;
            }

            const add = (
                subject: string,
                relation: string,
                text: string,
            ): ProposedChange => ({
                op: "add_fact",
                subject: { kind: "person", id: subject },
                relation,
                object: { text },
                reason: "Said by the curator",
            });

            it("adds a fact stated by hand, showing the value it replaces", async () => {
                const role = await roleRelation();
                const jitka = await person(ORG, "Jitka Dvořáková");
                const old = await state(CURATOR, jitka, role, "tester");
                const { id } = await propose([
                    add(jitka, role, " team  lead "),
                ]);
                expect(await values(ORG)).toEqual(["tester"]);
                expect(await view(id)).toMatchObject({
                    subjects: [{ label: "Jitka Dvořáková" }],
                    fact: {
                        relation: { label: "acts as" },
                        object: { text: "team lead" },
                    },
                    affected: [{ id: old, object: { text: "tester" } }],
                    restored: [],
                });
                expect(await decideFirst(id)).toMatchObject({
                    state: "applied",
                });
                expect(await values(ORG)).toEqual(["team lead"]);
                const [made] = await db()
                    .select()
                    .from(knowledgeFacts)
                    .where(isNull(knowledgeFacts.replacedByFactId));
                expect(made).toMatchObject({
                    origin: "manual",
                    userId: ORG,
                    createdByUserId: CURATOR,
                });
                expect(await db().select().from(knowledgeFactEvidence)).toEqual(
                    [],
                );
            });

            it("goes stale when the value it would replace changed meanwhile", async () => {
                const role = await roleRelation();
                const jitka = await person(ORG, "Jitka Dvořáková");
                const { id } = await propose([add(jitka, role, "lead")]);
                await state(CURATOR, jitka, role, "director");
                expect(await decideFirst(id)).toMatchObject({
                    state: "stale",
                    reason: "changed",
                });
                expect(await values(ORG)).toEqual(["director"]);
            });

            it("corrects a fact, and tells which value a deletion brings back", async () => {
                const role = await roleRelation();
                const jitka = await person(ORG, "Jitka Dvořáková");
                const first = await state(CURATOR, jitka, role, "intern");
                const second = await state(
                    CURATOR,
                    jitka,
                    role,
                    "tester",
                    first,
                );
                const third = await state(CURATOR, jitka, role, "leed", second);
                const fixed = await propose([
                    {
                        op: "replace_fact",
                        fact: third,
                        object: { text: "lead" },
                        reason: "A typo",
                    },
                ]);
                expect((await view(fixed.id))?.affected).toMatchObject([
                    { id: third, object: { text: "leed" } },
                ]);
                expect(await decideFirst(fixed.id)).toMatchObject({
                    state: "applied",
                });
                expect(await values(ORG)).toEqual(["lead"]);

                const [current] = await factsOf(ORG);
                const gone = await propose([
                    {
                        op: "delete_facts",
                        facts: [current?.id ?? "", second],
                        reason: "Never true",
                    },
                ]);
                const shown = await view(gone.id);
                expect(shown?.subjects).toMatchObject([
                    { label: "acts as", orgFacts: 2 },
                ]);
                expect(shown?.restored).toMatchObject([
                    { id: first, object: { text: "intern" } },
                ]);
                await decideFirst(gone.id);
                expect(await values(ORG)).toEqual(["intern"]);
                // History keeps how many went, never what they said.
                const history = await view(gone.id);
                expect(history?.affected).toBeUndefined();
                expect(history?.subjects).toMatchObject([{ orgFacts: 2 }]);
            });

            it("deletes nothing once the chain of the fact changed", async () => {
                const role = await roleRelation();
                const jitka = await person(ORG, "Jitka Dvořáková");
                const old = await state(CURATOR, jitka, role, "tester");
                const { id } = await propose([
                    { op: "delete_facts", facts: [old], reason: "Wrong" },
                ]);
                await state(CURATOR, jitka, role, "lead", old);
                expect(await decideFirst(id)).toMatchObject({
                    state: "stale",
                    reason: "changed",
                });
                expect(await values(ORG)).toEqual(["lead"]);
            });

            it("refuses what is not the Organization's, says nothing new, or no one may keep", async () => {
                const role = await roleRelation();
                const jitka = await person(ORG, "Jitka Dvořáková");
                const secret = await person(MEMBER, "Petr Malý");
                await state(CURATOR, jitka, role, "tester");
                const mine = await state(MEMBER, jitka, role, "friend");
                const caught = await refusal(
                    propose([
                        add(jitka, role, "tester"),
                        add(secret, role, "tester"),
                        add(jitka, "o_nothing", "tester"),
                        {
                            op: "delete_facts",
                            facts: [mine],
                            reason: "Not wanted",
                        },
                    ]),
                );
                expect(
                    caught?.details?.issues?.map(({ change, reason }) => [
                        change,
                        reason,
                    ]),
                ).toEqual([
                    [0, "nothing_changes"],
                    [1, "unknown_record"],
                    [2, "unknown_relation"],
                    [3, "unknown_fact"],
                ]);
                const denied = await refusal(
                    propose([add(jitka, role, "has a health problem")]),
                );
                expect(denied?.details?.issues).toMatchObject([
                    { change: 0, reason: "refused" },
                ]);
            });

            it("refuses a fact from a recording the curator cannot open", async () => {
                const role = await roleRelation();
                const jitka = await person(ORG, "Jitka Dvořáková");
                const hidden = await state(CURATOR, jitka, role, "tester");
                await db()
                    .update(knowledgeFacts)
                    .set({ origin: "recording" })
                    .where(eq(knowledgeFacts.id, hidden));
                const caught = await refusal(
                    propose([
                        { op: "delete_facts", facts: [hidden], reason: "No" },
                    ]),
                );
                expect(caught?.details?.issues).toMatchObject([
                    { reason: "refused", fact: hidden },
                ]);
            });

            it("takes no two changes about one value, nor one about what another merges or deletes", async () => {
                const role = await roleRelation();
                const helps = await roleRelation("many");
                const jitka = await person(ORG, "Jitka Dvořáková");
                const twin = await person(ORG, "Jitka Dvorakova");
                const two = await refusal(
                    propose([add(jitka, role, "a"), add(jitka, role, "b")]),
                );
                expect(two?.details?.issues).toMatchObject([
                    { change: 1, reason: "repeated" },
                ]);
                const merged = await refusal(
                    propose([
                        add(jitka, helps, "a"),
                        {
                            op: "merge_records",
                            kind: "person",
                            from: [twin],
                            into: jitka,
                            nameFrom: null,
                            keepFacts: [],
                            reason: "One person",
                        },
                    ]),
                );
                expect(merged?.details?.issues).toMatchObject([
                    { change: 0, reason: "target_changed", record: jitka },
                ]);
                const deleted = await refusal(
                    propose([
                        add(jitka, helps, "a"),
                        {
                            op: "reject_relation",
                            relation: helps,
                            reason: "Not used",
                        },
                    ]),
                );
                expect(deleted?.details?.issues).toMatchObject([
                    { change: 0, reason: "target_changed", relation: helps },
                ]);
                // Several values of a relation that keeps many are fine.
                const both = await propose([
                    add(jitka, helps, "a"),
                    add(jitka, helps, "b"),
                ]);
                const decided = await decideProposalChanges(
                    CURATOR,
                    both.id,
                    "apply",
                    [0, 1],
                );
                expect(decided.map(({ outcome }) => outcome.state)).toEqual([
                    "applied",
                    "applied",
                ]);
                expect(await values(ORG)).toEqual(["a", "b"]);
            });

            it("adds to a member's own facts about an Organization person, not to the Organization's", async () => {
                const role = await roleRelation();
                const jitka = await person(ORG, "Jitka Dvořáková");
                await state(CURATOR, jitka, role, "tester");
                const { id } = await proposeAlmanacChanges({
                    authorUserId: CURATOR,
                    scope: "personal",
                    clientId: "claude",
                    title: "My own notes",
                    changes: [add(jitka, role, "lead")],
                });
                expect(await decideFirst(id)).toMatchObject({
                    state: "applied",
                });
                expect(await values(ORG)).toEqual(["tester"]);
                expect(await values(CURATOR)).toEqual(["lead"]);
                const [org] = await factsOf(ORG);
                const caught = await refusal(
                    proposeAlmanacChanges({
                        authorUserId: CURATOR,
                        scope: "personal",
                        clientId: "claude",
                        title: "Wrong Almanac",
                        changes: [
                            {
                                op: "delete_facts",
                                facts: [org?.id ?? ""],
                                reason: "Wrong",
                            },
                        ],
                    }),
                );
                expect(caught?.details?.issues).toMatchObject([
                    { reason: "unknown_fact" },
                ]);
            });

            it("keeps no text of a fact proposed about someone erased", async () => {
                const role = await roleRelation();
                const jitka = await person(ORG, "Jitka Dvořáková");
                const old = await state(CURATOR, jitka, role, "tester");
                const added = await propose([add(jitka, role, "Jitka leads")]);
                const helps = await roleRelation("many");
                const helping = await propose([
                    add(jitka, helps, "Jitka helps"),
                ]);
                const replaced = await propose([
                    {
                        op: "replace_fact",
                        fact: old,
                        object: { text: "Jitka tests" },
                        reason: "Clearer",
                    },
                ]);
                await deletePerson(CURATOR, jitka);
                const rows = await db()
                    .select({ changes: almanacChangeProposals.changes })
                    .from(almanacChangeProposals);
                expect(
                    JSON.stringify(
                        rows.map((row) => decryptJsonField(row.changes)),
                    ),
                ).not.toContain("Jitka");
                for (const { id } of [added, helping, replaced]) {
                    expect(await view(id)).toMatchObject({
                        fact: { object: null },
                    });
                    expect(await decideFirst(id)).toMatchObject({
                        state: "stale",
                    });
                }
            });

            let scanned = 0;
            /** Two current values of a relation that keeps one, as an old import left them. */
            async function conflict() {
                const role = await roleRelation();
                const jitka = await person(ORG, "Jitka Dvořáková");
                const first = await state(CURATOR, jitka, role, "tester");
                const second = await state(CURATOR, jitka, role, "lead", first);
                await db()
                    .update(knowledgeFacts)
                    .set({ replacedByFactId: null })
                    .where(eq(knowledgeFacts.id, first));
                // Generations start over with each test's users; a scan kept
                // in memory from another test must not match.
                scanned += 1;
                await db()
                    .update(knowledgeScopeGenerations)
                    .set({ generation: scanned * 1000 })
                    .where(eq(knowledgeScopeGenerations.userId, ORG));
                const { items } = (await callTool(
                    careCaller(CURATOR, true),
                    "list_almanac_care",
                    { kind: "fact_conflict" },
                )) as {
                    items: {
                        problem: string;
                        options: { id: string; value: string }[];
                    }[];
                };
                return { role, jitka, first, second, item: items[0] };
            }

            it("states no value beside several current ones, and deletes only down to one", async () => {
                const { role, jitka, first, second } = await conflict();
                const caught = await refusal(
                    propose([add(jitka, role, "director")]),
                );
                expect(caught?.details?.issues).toMatchObject([
                    { reason: "refused", record: jitka },
                ]);
                const corrected = await refusal(
                    propose([
                        {
                            op: "replace_fact",
                            fact: second,
                            object: { text: "director" },
                            reason: "Wrong",
                        },
                    ]),
                );
                expect(corrected?.details?.issues).toMatchObject([
                    { reason: "refused" },
                ]);
                const { id } = await propose([
                    { op: "delete_facts", facts: [first], reason: "Wrong" },
                ]);
                expect((await view(id))?.restored).toEqual([]);
                await decideFirst(id);
                expect(await values(ORG)).toEqual(["lead"]);
            });

            it("corrects no fact on a relation the Organization took over, before or after proposing", async () => {
                const shared = await roleRelation("many");
                const jitka = await person(CURATOR, "Jitka Dvořáková");
                const own = await createPrivateType(CURATOR, {
                    kind: "relation",
                    label: "looks after",
                    subjectTypes: ["person"],
                    objectTypes: [],
                    objectKind: "literal",
                    cardinality: "many",
                });
                const mine = await state(CURATOR, jitka, own, "plants");
                const correct = () =>
                    proposeAlmanacChanges({
                        authorUserId: CURATOR,
                        scope: "personal",
                        clientId: "claude",
                        title: "My own notes",
                        changes: [
                            {
                                op: "replace_fact",
                                fact: mine,
                                object: { text: "gardens" },
                                reason: "Clearer",
                            },
                        ],
                    });
                const { id } = await correct();
                await db()
                    .update(knowledgeRelationTypes)
                    .set({ adoptedAsKey: shared })
                    .where(eq(knowledgeRelationTypes.key, own));
                expect(await decideFirst(id)).toMatchObject({
                    state: "stale",
                    reason: "changed",
                });
                expect(await values(CURATOR)).toEqual(["plants"]);
                expect(
                    (await refusal(correct()))?.details?.issues,
                ).toMatchObject([{ reason: "refused", relation: shared }]);
            });

            it("names a record merged later by the one that stayed", async () => {
                const helps = await roleRelation("many");
                const twin = await person(ORG, "Jitka Dvorakova");
                const jitka = await person(ORG, "Jitka Dvořáková");
                const { id } = await propose([add(twin, helps, "design")]);
                await decideFirst(id);
                await db()
                    .update(people)
                    .set({ mergedIntoId: jitka })
                    .where(eq(people.id, twin));
                expect((await view(id))?.subjects).toMatchObject([
                    { label: "Jitka Dvořáková", layer: "org" },
                ]);
            });

            it("settles a conflict it lists: the other value becomes an earlier one", async () => {
                const { first, second, item } = await conflict();
                expect(item?.options.map(({ value }) => value).sort()).toEqual([
                    "lead",
                    "tester",
                ]);
                const { id } = await propose([
                    {
                        op: "settle_conflict",
                        problem: item?.problem ?? "",
                        keep: first,
                        reason: "Still so",
                    },
                ]);
                expect((await view(id))?.conflict?.options).toHaveLength(2);
                expect(await decideFirst(id)).toMatchObject({
                    state: "applied",
                });
                expect(await values(ORG)).toEqual(["tester"]);
                const [earlier] = await db()
                    .select()
                    .from(knowledgeFacts)
                    .where(eq(knowledgeFacts.id, second));
                expect(earlier?.replacedByFactId).toBe(first);
            });

            it("settles no conflict that changed since", async () => {
                const { first, second, item } = await conflict();
                const { id } = await propose([
                    {
                        op: "settle_conflict",
                        problem: item?.problem ?? "",
                        keep: first,
                        reason: "Still so",
                    },
                ]);
                await db()
                    .update(knowledgeFacts)
                    .set({ updatedAt: new Date("2030-01-01T00:00:00Z") })
                    .where(eq(knowledgeFacts.id, second));
                expect(await decideFirst(id)).toMatchObject({
                    state: "stale",
                    reason: "changed",
                });
                expect(await values(ORG)).toEqual(["lead", "tester"]);
            });

            it("decides members' suggestions: one mapped, one created, one declined", async () => {
                const mentors = await createOrgType(CURATOR, mentorsSpec);
                for (const phrase of ["coaches", "tests", "likes"]) {
                    await proposePhrase(MEMBER, phrase);
                }
                const byPhrase = new Map(
                    (await listVocabularyProposals(CURATOR)).map((row) => [
                        row.phrase,
                        row.id,
                    ]),
                );
                const decide = (
                    phrase: string,
                    decision: Extract<
                        ProposedChange,
                        { op: "decide_suggestion" }
                    >["decision"],
                ): ProposedChange => ({
                    op: "decide_suggestion",
                    suggestion: byPhrase.get(phrase) ?? "",
                    decision,
                    reason: "Tidy",
                });
                const { id } = await propose([
                    decide("coaches", { action: "map", relation: mentors }),
                    decide("tests", {
                        action: "create",
                        label: "checks",
                        subjectTypes: ["person"],
                        objectTypes: ["project"],
                        cardinality: "many",
                    }),
                    decide("likes", { action: "decline" }),
                ]);
                const decided = await decideProposalChanges(
                    CURATOR,
                    id,
                    "apply",
                    [0, 1, 2],
                );
                expect(decided.map(({ outcome }) => outcome.state)).toEqual([
                    "applied",
                    "applied",
                    "applied",
                ]);
                const after = await listVocabularyProposals(CURATOR);
                expect(
                    Object.fromEntries(
                        after.map(({ phrase, status }) => [phrase, status]),
                    ),
                ).toEqual({
                    coaches: "adopted",
                    tests: "adopted",
                    likes: "rejected",
                });
                expect(await relationKeys()).toHaveLength(2);
                const again = await refusal(
                    propose([decide("likes", { action: "decline" })]),
                );
                expect(again?.details?.issues).toMatchObject([
                    { reason: "unknown_suggestion" },
                ]);
            });

            it("creates no relation on a type another change merges away", async () => {
                const gadget = await createOrgType(CURATOR, {
                    kind: "entity",
                    label: "Gadget",
                });
                await proposePhrase(MEMBER, "tests");
                const [suggestion] = await listVocabularyProposals(CURATOR);
                const caught = await refusal(
                    propose([
                        {
                            op: "merge_types",
                            from: [gadget],
                            into: "product",
                            reason: "All products",
                        },
                        {
                            op: "decide_suggestion",
                            suggestion: suggestion?.id ?? "",
                            decision: {
                                action: "create",
                                label: "checks",
                                subjectTypes: ["person"],
                                objectTypes: [gadget],
                                cardinality: "many",
                            },
                            reason: "Useful",
                        },
                    ]),
                );
                expect(caught?.details?.issues).toMatchObject([
                    { change: 1, reason: "target_changed", type: gadget },
                ]);
            });

            it("carries changes to facts through a backup as history, ids mapped", async () => {
                const role = await roleRelation();
                const jitka = await person(ORG, "Jitka Dvořáková");
                await propose([add(jitka, role, "lead")]);
                const archive = careArchiveSchema.parse(
                    JSON.parse(
                        JSON.stringify(
                            await collectCareArchive({
                                userId: ORG,
                                orgUserId: ORG,
                            } as never),
                        ),
                    ),
                );
                await db().delete(almanacChangeProposals);
                const copy = await person(ORG, "Jitka Dvořáková");
                await restoreCareArchive(CURATOR, archive, { [jitka]: copy });
                const [restored] = await listChangeProposals(CURATOR);
                expect(restored?.changes[0]).toMatchObject({
                    op: "add_fact",
                    subjects: [{ key: copy }],
                    fact: { object: { text: "lead" } },
                    state: "stale",
                    staleReason: "restored",
                });
            });

            it.each([
                ["old", "new"],
                ["person:old", "person:new"],
            ])("maps the option %s a restored conflict keeps", (keep, kept) => {
                expect(
                    mapStatement(
                        {
                            op: "settle_conflict",
                            problem: "problem",
                            keep,
                            reason: "Still so",
                        },
                        (id) => (id === "old" ? "new" : id),
                    ),
                ).toMatchObject({ keep: kept, problem: "problem" });
            });

            it("maps the types of a relation to create to the restored ones", () => {
                expect(
                    mapStatement(
                        {
                            op: "decide_suggestion",
                            suggestion: "s",
                            decision: {
                                action: "create",
                                label: "checks",
                                subjectTypes: ["person"],
                                objectTypes: ["o_gadget"],
                                cardinality: "many",
                            },
                            reason: "Useful",
                        },
                        (id) => (id === "o_gadget" ? "o_restored" : id),
                    ),
                ).toMatchObject({
                    decision: {
                        subjectTypes: ["person"],
                        objectTypes: ["o_restored"],
                    },
                });
            });

            it("takes every operation over MCP and lists what it states", async () => {
                const { jitka, first, item } = await conflict();
                const helps = await roleRelation("many");
                const knows = await createOrgType(CURATOR, {
                    ...mentorsSpec,
                    label: "knows",
                });
                const petr = await person(ORG, "Petr Malý");
                const wrong = await state(CURATOR, petr, helps, "desing");
                const gone = await state(CURATOR, petr, helps, "nothing");
                await proposePhrase(MEMBER, "tests");
                const [suggestion] = await listVocabularyProposals(CURATOR);
                const reason = "Tidy";
                const curator = careCaller(CURATOR, true);
                const subject = { kind: "person", id: jitka };
                await callTool(curator, "propose_almanac_changes", {
                    title: "Facts",
                    changes: [
                        {
                            op: "add_fact",
                            subject,
                            relation: helps,
                            object: { text: "design" },
                            reason,
                        },
                        {
                            op: "add_fact",
                            subject,
                            relation: knows,
                            object: { kind: "person", id: petr },
                            reason,
                        },
                        {
                            op: "replace_fact",
                            fact: wrong,
                            object: { text: "design" },
                            reason,
                        },
                        { op: "delete_facts", facts: [gone], reason },
                        {
                            op: "settle_conflict",
                            problem: item?.problem,
                            keep: first,
                            reason,
                        },
                        {
                            op: "decide_suggestion",
                            suggestion: suggestion?.id,
                            decision: {
                                action: "create",
                                label: "checks",
                                subject_types: ["person"],
                                object_types: ["project"],
                                cardinality: "many",
                            },
                            reason,
                        },
                    ],
                });
                const { proposals } = (await callTool(
                    curator,
                    "list_almanac_proposals",
                    {},
                )) as { proposals: { id: string; changes: unknown[] }[] };
                expect(proposals[0]?.changes).toMatchObject([
                    { fact: { relation: "helps with", value: "design" } },
                    { fact: { relation: "knows", value: "Petr Malý" } },
                    { fact: { relation: "helps with", value: "design" } },
                    { op: "delete_facts", fact: null },
                    { op: "settle_conflict", fact: null },
                    { op: "decide_suggestion", fact: null },
                ]);
                const decided = await decideProposalChanges(
                    CURATOR,
                    proposals[0]?.id ?? "",
                    "apply",
                    [0, 1, 2, 3, 4, 5],
                );
                expect(decided.map(({ outcome }) => outcome.state)).toEqual(
                    Array(6).fill("applied"),
                );
            });

            it("lists what needs care to its curator, and to a member only their own", async () => {
                const { item } = await conflict();
                const curator = careCaller(CURATOR, true);
                const overview = await callTool(
                    curator,
                    "list_almanac_care",
                    {},
                );
                expect(overview.items).toEqual([]);
                expect(overview.counts).toContainEqual({
                    kind: "fact_conflict",
                    open: 1,
                    more: false,
                });
                expect(item).toBeDefined();
                const member = careCaller(MEMBER, false);
                const own = await callTool(member, "list_almanac_care", {});
                expect(own.scope).toBe("personal");
                expect(own.counts).toEqual([
                    { kind: "changed_fact", open: 0, more: false },
                    { kind: "organization_twin", open: 0, more: false },
                ]);
                await expect(
                    callTool(member, "list_almanac_care", { scope: "org" }),
                ).rejects.toBeInstanceOf(McpToolError);
                await expect(
                    callTool(member, "list_almanac_care", {
                        kind: "fact_conflict",
                    }),
                ).rejects.toBeInstanceOf(McpToolError);
            });
        });

        describe("people, names and corrections", () => {
            const erase = (record: string): ProposedChange => ({
                op: "delete_person",
                kind: "person",
                record,
                reason: "Not someone we know",
            });
            const convert = (
                record: string,
                dropFacts: string[] = [],
                type = "organization",
            ): ProposedChange => ({
                op: "person_to_thing",
                kind: "person",
                record,
                type,
                dropFacts,
                reason: "Never a person",
            });
            const email = (
                record: string,
                to: string | null,
            ): ProposedChange => ({
                op: "set_email",
                kind: "person",
                record,
                email: to,
                reason: "From the signature",
            });
            const name = (
                op: "add_name" | "remove_name",
                id: string,
                text: string,
            ): ProposedChange => ({
                op,
                target: { kind: "person", id },
                name: text,
                reason: "What people say",
            });

            async function issues(changes: ProposedChange[], author = CURATOR) {
                return (await refusal(propose(changes, author)))?.details
                    ?.issues;
            }

            const personal = (changes: ProposedChange[], author = MEMBER) =>
                proposeAlmanacChanges({
                    authorUserId: author,
                    scope: "personal",
                    clientId: "claude",
                    title: "Mine",
                    changes,
                });

            async function first(id: string, author = CURATOR) {
                const [decided] = await decideProposalChanges(
                    author,
                    id,
                    "apply",
                    [0],
                );
                return decided?.outcome;
            }

            async function shown(
                id: string,
                author = CURATOR,
                scope: "org" | "personal" = "org",
            ) {
                return (await listChangeProposals(author, scope)).find(
                    (proposal) => proposal.id === id,
                )?.changes[0];
            }

            const setEmail = (id: string, address: string) =>
                updatePerson(CURATOR, id, { primaryEmail: address });

            const role = () =>
                createOrgType(CURATOR, {
                    kind: "relation",
                    label: "known for",
                    subjectTypes: ["person", "organization"],
                    objectTypes: [],
                    objectKind: "literal",
                    cardinality: "many",
                });

            async function states(
                actor: string,
                id: string,
                relationKey: string,
                text: string,
            ) {
                return confirmManualFact(actor, {
                    subject: { personId: id },
                    relationKey,
                    object: { literal: text },
                });
            }

            /** A member's recording, filed with the Organization when `shared`. */
            async function transcript(id: string, shared: boolean) {
                await insertRecordings(db(), [recording(id, MEMBER)]);
                await db()
                    .insert(transcriptions)
                    .values({
                        id: `tr-${id}`,
                        recordingId: id,
                        userId: MEMBER,
                        text: encryptText("Hello yitka"),
                        provider: "test",
                        model: "test",
                    });
                if (!shared) return;
                const [folder] = await db()
                    .insert(recordingFolders)
                    .values({
                        userId: ORG,
                        name: encryptText(`Team ${id}`),
                        nameHash: `team-${id}`,
                    })
                    .returning({ id: recordingFolders.id });
                await db()
                    .insert(recordingFolderAssignments)
                    .values({
                        itemId: id,
                        folderId: folder?.id ?? "",
                        userId: ORG,
                    });
            }

            async function correction(
                owner: string,
                recordingId: string,
                person: string,
            ) {
                const [row] = await db()
                    .insert(transcriptCorrections)
                    .values({
                        userId: owner,
                        transcriptionId: `tr-${recordingId}`,
                        transcriptRevision: 0,
                        turnIndex: 0,
                        charStart: 6,
                        charEnd: 11,
                        heard: encryptText("yitka"),
                        heardHmac: "h",
                        kind: "correct",
                        targetPersonId: person,
                        replacement: encryptText("Jitka"),
                    })
                    .returning({ id: transcriptCorrections.id });
                return row?.id ?? "";
            }

            async function speaks(
                recordingId: string,
                owner: string,
                id: string,
            ) {
                await db()
                    .insert(transcriptSpeakers)
                    .values({
                        transcriptionId: `tr-${recordingId}`,
                        userId: owner,
                        label: "speaker_0",
                        personId: id,
                        source: "user",
                        status: "confirmed",
                    });
            }

            it("deletes a person with everyone's facts, counting only what the Organization sees", async () => {
                const relation = await role();
                const jitka = await person(ORG, "Jitka Dvořáková");
                await states(CURATOR, jitka, relation, "testing");
                await states(MEMBER, jitka, relation, "secret of the member");
                await addAlias(CURATOR, { personId: jitka }, "Jituš");
                await transcript("rec-org", true);
                await transcript("rec-own", false);
                await speaks("rec-org", ORG, jitka);
                await speaks("rec-own", MEMBER, jitka);
                const [task] = await db()
                    .insert(recordingTasks)
                    .values({
                        itemId: "rec-org",
                        userId: MEMBER,
                        status: "open",
                        source: "manual",
                        text: encryptText("Call"),
                        assigneePersonId: jitka,
                    })
                    .returning({ id: recordingTasks.id });

                const { id, changes } = await propose([erase(jitka)]);
                expect(changes).toEqual([{ index: 0, orgFacts: 1 }]);
                expect(await shown(id)).toMatchObject({
                    subjects: [{ label: "Jitka Dvořáková", orgFacts: 1 }],
                    usage: {
                        names: 1,
                        corrections: 0,
                        recordings: 1,
                        tasks: 1,
                    },
                });
                expect(JSON.stringify(await shown(id))).not.toContain("secret");
                expect(await first(id)).toMatchObject({ state: "applied" });
                expect(await db().select().from(people)).toEqual([]);
                expect(await db().select().from(knowledgeFacts)).toEqual([]);
                const [kept] = await db()
                    .select()
                    .from(recordingTasks)
                    .where(eq(recordingTasks.id, task?.id ?? ""));
                expect(kept?.assigneePersonId).toBeNull();
                // Neither the name nor why is left behind.
                const [row] = await db().select().from(almanacChangeProposals);
                const stored = JSON.stringify(decryptJsonField(row?.changes));
                expect(stored).not.toContain("Jitka");
                expect(stored).not.toContain("Not someone");
                expect(await shown(id)).toMatchObject({
                    state: "applied",
                    subjects: [{ layer: "gone", label: "" }],
                });
            });

            it("does not delete a person who gained a fact, a merged record or an account since", async () => {
                const relation = await role();
                const [a, b, c, d] = [
                    await person(ORG, "Jitka Dvořáková"),
                    await person(ORG, "Ota Zelinka"),
                    await person(ORG, "Olga Velká"),
                    await person(ORG, "O. Velká"),
                ];
                const ids = [];
                for (const each of [a, b, c]) {
                    ids.push((await propose([erase(each)])).id);
                }
                await states(CURATOR, a, relation, "testing");
                await setEmail(b, "Member@example.test");
                const merge = await propose([
                    {
                        op: "merge_records",
                        kind: "person",
                        from: [d],
                        into: c,
                        nameFrom: null,
                        keepFacts: [],
                        reason: "The same",
                    },
                ]);
                expect(await first(merge.id)).toMatchObject({
                    state: "applied",
                });
                for (const id of ids) {
                    expect(await first(id)).toMatchObject({ state: "stale" });
                }
            });

            it("refuses all three for someone with an account, by any address the Almanac knows", async () => {
                const jitka = await person(ORG, "Jitka Dvořáková");
                await setEmail(jitka, "MEMBER@example.test");
                expect(await issues([erase(jitka)])).toMatchObject([
                    { reason: "refused" },
                ]);
                expect(await issues([convert(jitka)])).toMatchObject([
                    { reason: "refused" },
                ]);
                expect(await issues([email(jitka, null)])).toMatchObject([
                    { reason: "refused" },
                ]);
            });

            it("reaches only the Almanac's own people", async () => {
                const theirs = await person(MEMBER, "Eva Malá");
                const orgs = await person(ORG, "Jan Novák");
                for (const change of [
                    erase(theirs),
                    convert(theirs),
                    email(theirs, "eva@example.test"),
                    name("add_name", theirs, "Evka"),
                ]) {
                    expect(await issues([change])).toBeTruthy();
                }
                for (const change of [
                    erase(orgs),
                    convert(orgs),
                    email(orgs, "jan@example.test"),
                ]) {
                    expect(await refusal(personal([change]))).toBeTruthy();
                }
                const { id } = await personal([erase(theirs)]);
                expect(await first(id, MEMBER)).toMatchObject({
                    state: "applied",
                });
            });

            it("sets an e-mail, saying whose account it is, and refuses one that is taken or none", async () => {
                const jitka = await person(ORG, "Jitka Dvořáková");
                const ota = await person(ORG, "Ota Zelinka");
                await setEmail(ota, "ota@example.test");
                for (const [to, reason] of [
                    ["not an address", "refused"],
                    ["OTA@example.test", "label_taken"],
                    [null, "nothing_changes"],
                ] as const) {
                    expect(await issues([email(jitka, to)])).toMatchObject([
                        { reason },
                    ]);
                }
                const { id } = await propose([
                    email(jitka, "member@example.test"),
                ]);
                expect(await shown(id)).toMatchObject({
                    email: {
                        from: null,
                        to: "member@example.test",
                        account: true,
                    },
                });
                expect(await first(id)).toMatchObject({ state: "applied" });
                const [row] = await db()
                    .select({ email: people.primaryEmail })
                    .from(people)
                    .where(eq(people.id, jitka));
                expect(decryptText(row?.email ?? "")).toBe(
                    "member@example.test",
                );
            });

            it("makes a thing of a record that is no person, moving what fits of everyone's", async () => {
                const relation = await role();
                const acme = await person(ORG, "Acme");
                const boss = await person(ORG, "Ota Zelinka");
                await db()
                    .update(people)
                    .set({ notes: encryptText("A client") })
                    .where(eq(people.id, acme));
                await states(CURATOR, acme, relation, "printing");
                await states(MEMBER, acme, relation, "late payments");
                const unfit = await confirmManualFact(CURATOR, {
                    subject: { personId: acme },
                    relationKey: "reports_to",
                    object: { personId: boss },
                });
                const members = await confirmManualFact(MEMBER, {
                    subject: { personId: acme },
                    relationKey: "reports_to",
                    object: { personId: boss },
                });
                await addAlias(CURATOR, { personId: acme }, "Akme");
                await addAlias(MEMBER, { personId: acme }, "Ti z Acme");
                await db()
                    .insert(personNotes)
                    .values({
                        personId: acme,
                        userId: MEMBER,
                        notes: encryptText("Mine"),
                    });
                await transcript("rec-org", true);
                const corrected = await correction(ORG, "rec-org", acme);

                const refused = await issues([convert(acme)]);
                expect(refused).toMatchObject([
                    {
                        reason: "does_not_fit",
                        facts: [
                            {
                                id: unfit,
                                value: expect.stringContaining("Ota Zelinka"),
                            },
                        ],
                    },
                ]);
                expect(JSON.stringify(refused)).not.toContain(members);
                // Naming one that would move, or a member's, is refused alike.
                const [fits] = await factsOf(ORG);
                expect(
                    await issues([
                        convert(acme, [unfit, fits?.id ?? "", members]),
                    ]),
                ).toMatchObject([{ reason: "refused" }]);

                const { id } = await propose([convert(acme, [unfit])]);
                expect(await shown(id)).toMatchObject({
                    into: {
                        layer: "new",
                        label: "Acme",
                        type: { key: "organization" },
                    },
                    affected: [{ id: unfit }],
                });
                const outcome = await first(id);
                expect(outcome).toMatchObject({ state: "applied" });
                const into = outcome?.into ?? "";
                const [thing] = await db().select().from(knowledgeEntities);
                expect(thing).toMatchObject({
                    id: into,
                    userId: ORG,
                    typeKey: "organization",
                });
                expect(decryptText(thing?.name ?? "")).toBe("Acme");
                expect(decryptText(thing?.description ?? "")).toBe("A client");
                const facts = await db().select().from(knowledgeFacts);
                expect(facts.map((row) => row.subjectEntityId)).toEqual([
                    into,
                    into,
                ]);
                expect(facts.map((row) => row.userId).sort()).toEqual([
                    MEMBER,
                    ORG,
                ]);
                expect(
                    (await db().select().from(knowledgeAliases)).map(
                        (row) => row.entityId,
                    ),
                ).toEqual([into, into]);
                expect(
                    await db().select().from(knowledgeEntityNotes),
                ).toMatchObject([{ entityId: into, userId: MEMBER }]);
                expect(
                    await db().select().from(transcriptCorrections),
                ).toMatchObject([
                    {
                        id: corrected,
                        targetPersonId: null,
                        targetEntityId: into,
                    },
                ]);
                expect(
                    (await db().select().from(people)).map((row) => row.id),
                ).toEqual([boss]);
                expect(await shown(id)).toMatchObject({
                    into: { key: into, label: "Acme", layer: "org" },
                    reason: "Never a person",
                });
            });

            it("does not make a thing whose name is taken or rejected, or of an unknown type", async () => {
                const acme = await person(ORG, "Acme");
                expect(
                    await issues([convert(acme, [], "person")]),
                ).toMatchObject([{ reason: "unknown_type" }]);
                const { id: held } = await createEntity(ORG, {
                    typeKey: "organization",
                    name: "acme",
                });
                expect(await issues([convert(acme)])).toMatchObject([
                    { reason: "label_taken", record: held },
                ]);
                const rejected = await propose([
                    {
                        op: "reject_record",
                        kind: "entity",
                        record: held,
                        reason: "Noise",
                    },
                ]);
                expect(await first(rejected.id)).toMatchObject({
                    state: "applied",
                });
                expect(await issues([convert(acme)])).toMatchObject([
                    { reason: "refused" },
                ]);
            });

            it("makes a thing of a member's own record and sets an e-mail in their own Almanac", async () => {
                // The same thing of the Organization's is no obstacle: the twin sweep joins them later.
                await createEntity(ORG, {
                    typeKey: "organization",
                    name: "Acme",
                });
                const acme = await person(MEMBER, "Acme");
                const eva = await person(MEMBER, "Eva Malá");
                const { id } = await personal([
                    convert(acme),
                    email(eva, "eva@example.test"),
                ]);
                const decided = await decideProposalChanges(
                    MEMBER,
                    id,
                    "apply",
                    [0, 1],
                );
                expect(decided.map(({ outcome }) => outcome.state)).toEqual([
                    "applied",
                    "applied",
                ]);
                const own = await db()
                    .select()
                    .from(knowledgeEntities)
                    .where(eq(knowledgeEntities.userId, MEMBER));
                expect(own.map((row) => row.id)).toEqual([
                    decided[0]?.outcome.into,
                ]);
                const [row] = await db()
                    .select({ email: people.primaryEmail })
                    .from(people)
                    .where(eq(people.id, eva));
                expect(decryptText(row?.email ?? "")).toBe("eva@example.test");
            });

            it("lets nothing else in a proposal name who goes, nor two become one thing", async () => {
                const relation = await role();
                const acme = await person(ORG, "Acme");
                const other = await person(ORG, "ACME");
                expect(
                    await issues([convert(acme), convert(other)]),
                ).toMatchObject([{ reason: "label_taken" }]);
                for (const goes of [erase(acme), convert(acme)]) {
                    expect(
                        await issues([goes, name("add_name", acme, "Akme")]),
                    ).toMatchObject([{ reason: "target_changed" }]);
                    expect(
                        await issues([
                            goes,
                            {
                                op: "add_fact",
                                subject: { kind: "person", id: acme },
                                relation,
                                object: { text: "printing" },
                                reason: "x",
                            },
                        ]),
                    ).toMatchObject([{ reason: "target_changed" }]);
                }
            });

            it("adds a nickname and removes one or a misheard form by its text", async () => {
                const jitka = await person(ORG, "Jitka Dvořáková");
                expect(
                    await issues([name("add_name", jitka, "jitka  dvořáková")]),
                ).toMatchObject([{ reason: "nothing_changes" }]);
                expect(
                    await issues([name("remove_name", jitka, "Jituš")]),
                ).toMatchObject([{ reason: "unknown_name" }]);
                const added = await propose([
                    name("add_name", jitka, " Jituš "),
                ]);
                expect(await shown(added.id)).toMatchObject({
                    subjects: [{ label: "Jitka Dvořáková" }],
                    name: { text: "Jituš" },
                });
                expect(await first(added.id)).toMatchObject({
                    state: "applied",
                });
                const [alias] = await db().select().from(knowledgeAliases);
                expect(alias).toMatchObject({
                    userId: ORG,
                    kind: "alias",
                    createdByUserId: CURATOR,
                });
                // A member's nickname of the same text is theirs.
                await addAlias(MEMBER, { personId: jitka }, "Jituš");
                await transcript("rec-org", true);
                await db()
                    .update(knowledgeAliases)
                    .set({
                        kind: "heard_as",
                        correctionId: await correction(ORG, "rec-org", jitka),
                    })
                    .where(eq(knowledgeAliases.userId, ORG));
                const removed = await propose([
                    name("remove_name", jitka, "jituš"),
                ]);
                expect(await shown(removed.id)).toMatchObject({
                    name: { misheard: true },
                });
                expect(await first(removed.id)).toMatchObject({
                    state: "applied",
                });
                expect(
                    (await db().select().from(knowledgeAliases)).map(
                        (row) => row.userId,
                    ),
                ).toEqual([MEMBER]);
            });

            it("lets a member nickname one of the Organization's people for themselves", async () => {
                const jitka = await person(ORG, "Jitka Dvořáková");
                const { id } = await personal([
                    name("add_name", jitka, "Jituš"),
                ]);
                expect(await first(id, MEMBER)).toMatchObject({
                    state: "applied",
                });
                expect(
                    await db().select().from(knowledgeAliases),
                ).toMatchObject([{ userId: MEMBER, personId: jitka }]);
            });

            it("takes back a correction in a recording the reader may open, showing it only there", async () => {
                const jitka = await person(ORG, "Jitka Dvořáková");
                await transcript("rec-org", true);
                await transcript("rec-own", false);
                const shared = await correction(ORG, "rec-org", jitka);
                const own = await correction(MEMBER, "rec-own", jitka);
                const revert = (id: string): ProposedChange => ({
                    op: "revert_correction",
                    correction: id,
                    reason: "Someone else",
                });
                expect(await issues([revert(own)])).toMatchObject([
                    { reason: "unknown_correction" },
                ]);
                const { id } = await propose([revert(shared)]);
                expect(await shown(id)).toMatchObject({
                    subjects: [{ label: "Jitka Dvořáková" }],
                    correction: {
                        heard: "yitka",
                        replacement: "Jitka",
                        recording: { id: "rec-org", view: "org" },
                    },
                });
                // Words of a transcript are read when shown, never stored.
                const [row] = await db().select().from(almanacChangeProposals);
                expect(
                    JSON.stringify(decryptJsonField(row?.changes)),
                ).not.toContain("yitka");
                await db().delete(recordingFolderAssignments);
                expect((await shown(id))?.correction).toBeUndefined();
                expect(await first(id)).not.toMatchObject({
                    state: "applied",
                });

                const mine = await personal([revert(own)]);
                expect(await first(mine.id, MEMBER)).toMatchObject({
                    state: "applied",
                });
                expect(
                    (await db().select().from(transcriptCorrections)).map(
                        (each) => each.id,
                    ),
                ).toEqual([shared]);
            });

            it("takes back the Organization's correction in a member's shared recording", async () => {
                const jitka = await person(ORG, "Jitka Dvořáková");
                await transcript("rec-org", true);
                const shared = await correction(ORG, "rec-org", jitka);
                const { id } = await propose([
                    {
                        op: "revert_correction",
                        correction: shared,
                        reason: "Someone else",
                    },
                ]);
                expect(await first(id)).toMatchObject({ state: "applied" });
                expect(await db().select().from(transcriptCorrections)).toEqual(
                    [],
                );
            });

            it("forgets what other proposals said of a person who is erased, titles and reasons too", async () => {
                const relation = await role();
                const jitka = await person(ORG, "Jitka Dvořáková");
                const ota = await person(ORG, "Ota Zelinka");
                const gone = await states(CURATOR, jitka, relation, "testing");
                await proposeAlmanacChanges({
                    authorUserId: CURATOR,
                    clientId: "claude",
                    title: "Uklidit Jitku Dvořákovou",
                    changes: [
                        email(jitka, "jitka@example.test"),
                        name("add_name", jitka, "Jituš"),
                        {
                            op: "delete_facts",
                            facts: [gone],
                            reason: "She left",
                        },
                        {
                            ...name("add_name", ota, "Otík"),
                            reason: "Jitce říká takhle",
                        } as ProposedChange,
                    ],
                });
                // Its fact is gone before the person is.
                await db()
                    .delete(knowledgeFacts)
                    .where(eq(knowledgeFacts.id, gone));
                await deletePerson(CURATOR, jitka);
                const [row] = await db().select().from(almanacChangeProposals);
                const stored = JSON.stringify(decryptJsonField(row?.changes));
                for (const trace of ["Jit", "jitka", "She left", "signature"]) {
                    expect(stored).not.toContain(trace);
                }
                expect(stored).toContain("Otík");
                expect(decryptText(row?.title ?? "")).toBe("…");
                const [view] = await listChangeProposals(CURATOR);
                expect(view?.changes).toHaveLength(4);
            });

            it("goes stale when a deletion would bring back another value, or an unused record came into use", async () => {
                const relation = await createOrgType(CURATOR, {
                    ...mentorsSpec,
                    label: "sits with",
                    cardinality: "one",
                });
                const [eva, a, b, c] = [
                    await person(ORG, "Eva Malá"),
                    await person(ORG, "Jan Novák"),
                    await person(ORG, "Pavel Dvořák"),
                    await person(ORG, "Ota Zelinka"),
                ];
                const sits = (object: string, previous?: string) =>
                    confirmManualFact(CURATOR, {
                        subject: { personId: eva },
                        relationKey: relation,
                        object: { personId: object },
                        expectedCurrentFactId: previous,
                    });
                const oldest = await sits(a);
                const second = await sits(b, oldest);
                await sits(c, second);
                const { id } = await propose([erase(c)]);
                expect((await shown(id))?.restored).toMatchObject([
                    { id: second },
                ]);
                await db()
                    .delete(knowledgeFacts)
                    .where(eq(knowledgeFacts.id, second));
                expect(await first(id)).toMatchObject({ state: "stale" });

                await transcript("rec-org", true);
                const unused = await propose([erase(eva)]);
                await speaks("rec-org", ORG, eva);
                expect(await first(unused.id)).toMatchObject({
                    state: "stale",
                });
            });

            it("counts no task assigned directly and learns nothing of a member's twin", async () => {
                const jitka = await person(ORG, "Jitka Dvořáková");
                await db()
                    .insert(recordingTasks)
                    .values({
                        userId: MEMBER,
                        status: "open",
                        source: "direct",
                        text: encryptText("Call"),
                        assigneePersonId: jitka,
                    });
                const { id } = await propose([erase(jitka)]);
                expect(await shown(id)).toMatchObject({ usage: { tasks: 0 } });
                const twin = await person(MEMBER, "Jitka D.");
                await db()
                    .update(people)
                    .set({ mergedIntoId: jitka })
                    .where(eq(people.id, twin));
                expect(await first(id)).toMatchObject({ state: "applied" });
            });

            it("does not make a thing while a conflict would be settled on the way", async () => {
                const relation = await createOrgType(CURATOR, {
                    kind: "relation",
                    label: "based in",
                    subjectTypes: ["person", "organization"],
                    objectTypes: [],
                    objectKind: "literal",
                    cardinality: "one",
                });
                const acme = await person(ORG, "Acme");
                const one = await states(CURATOR, acme, relation, "Brno");
                await confirmManualFact(CURATOR, {
                    subject: { personId: acme },
                    relationKey: relation,
                    object: { literal: "Praha" },
                    expectedCurrentFactId: one,
                });
                expect(await issues([convert(acme)])).toBeUndefined();
                await db()
                    .update(knowledgeFacts)
                    .set({ replacedByFactId: null })
                    .where(eq(knowledgeFacts.id, one));
                expect(await issues([convert(acme)])).toMatchObject([
                    { reason: "refused", facts: [{}, {}] },
                ]);
            });

            it("gives one e-mail once, and a form once whichever change removes it", async () => {
                const [jitka, ota] = [
                    await person(ORG, "Jitka Dvořáková"),
                    await person(ORG, "Ota Zelinka"),
                ];
                expect(
                    await issues([
                        email(jitka, "new@example.test"),
                        email(ota, "New@example.test"),
                    ]),
                ).toMatchObject([{ change: 1, reason: "label_taken" }]);
                await transcript("rec-org", true);
                await transcript("rec-two", true);
                const taught = await correction(ORG, "rec-org", jitka);
                const again = await correction(ORG, "rec-two", jitka);
                await addAlias(CURATOR, { personId: jitka }, "yitka");
                await db()
                    .update(knowledgeAliases)
                    .set({ kind: "heard_as", correctionId: taught });
                const revert = (id: string): ProposedChange => ({
                    op: "revert_correction",
                    correction: id,
                    reason: "Wrong",
                });
                expect(
                    await issues([
                        revert(taught),
                        name("remove_name", jitka, "yitka"),
                    ]),
                ).toMatchObject([{ change: 1, reason: "repeated" }]);
                const { id } = await propose([revert(taught), revert(again)]);
                vi.mocked(enqueueExportPlansForUser).mockClear();
                expect(
                    (
                        await decideProposalChanges(
                            CURATOR,
                            id,
                            "apply",
                            [0, 1],
                        )
                    ).map(({ outcome }) => outcome.state),
                ).toEqual(["applied", "applied"]);
                expect(
                    vi
                        .mocked(enqueueExportPlansForUser)
                        .mock.calls.map(([userId]) => userId),
                ).toContain(MEMBER);
            });

            it("refuses taking back a member's own correction left in a recording shared since", async () => {
                const mine = await person(MEMBER, "Jitka D.");
                await transcript("rec-org", true);
                const own = await correction(MEMBER, "rec-org", mine);
                expect(
                    (
                        await refusal(
                            personal([
                                {
                                    op: "revert_correction",
                                    correction: own,
                                    reason: "x",
                                },
                            ]),
                        )
                    )?.details?.issues,
                ).toMatchObject([{ reason: "unknown_correction" }]);
            });

            it("takes a full name out of proposals about others, but no private nickname that only a member uses", async () => {
                const [jitka, ota] = [
                    await person(ORG, "Jitka Dvořáková"),
                    await person(ORG, "Ota Zelinka"),
                ];
                await addAlias(MEMBER, { personId: jitka }, "Falcon");
                const about = (title: string, reason: string) =>
                    proposeAlmanacChanges({
                        authorUserId: CURATOR,
                        clientId: "claude",
                        title,
                        changes: [
                            {
                                ...name("add_name", ota, "Otík"),
                                reason,
                            } as ProposedChange,
                        ],
                    });
                await about("Po Jitce Dvořákové", "Jitka to tak chce");
                await about("Falcon", "Převzal od Jitky Dvořákové");
                await propose([erase(jitka)]);
                await deletePerson(CURATOR, jitka);
                const rows = await db().select().from(almanacChangeProposals);
                const texts = rows.map((row) => [
                    decryptText(row.title),
                    (
                        decryptJsonField(row.changes) as {
                            changes: { change: { reason: string } }[];
                        }
                    ).changes[0]?.change.reason,
                ]);
                expect(texts).toContainEqual(["…", "Jitka to tak chce"]);
                expect(texts).toContainEqual(["Falcon", ""]);
            });

            it("does not delete a person whose going would settle a conflict between others", async () => {
                const relation = await createOrgType(CURATOR, {
                    ...mentorsSpec,
                    label: "sits with",
                    cardinality: "one",
                });
                const [eva, a, b, c] = [
                    await person(ORG, "Eva Malá"),
                    await person(ORG, "Jan Novák"),
                    await person(ORG, "Pavel Dvořák"),
                    await person(ORG, "Ota Zelinka"),
                ];
                let previous: string | undefined;
                for (const object of [c, a, b]) {
                    previous = await confirmManualFact(CURATOR, {
                        subject: { personId: eva },
                        relationKey: relation,
                        object: { personId: object },
                        expectedCurrentFactId: previous,
                    });
                }
                expect(await issues([erase(c)])).toBeUndefined();
                await db()
                    .update(knowledgeFacts)
                    .set({ replacedByFactId: null })
                    .where(eq(knowledgeFacts.objectPersonId, a));
                expect(await issues([erase(c)])).toMatchObject([
                    { reason: "refused" },
                ]);
            });

            it("erases the reason for replacing a fact about them, and hides a name only a member had", async () => {
                const [eva, b, c] = [
                    await person(ORG, "Eva Malá"),
                    await person(ORG, "Pavel Dvořák"),
                    await person(ORG, "Ota Zelinka"),
                ];
                const old = await confirmManualFact(CURATOR, {
                    subject: { personId: eva },
                    relationKey: "reports_to",
                    object: { personId: b },
                });
                const { id } = await proposeAlmanacChanges({
                    authorUserId: CURATOR,
                    clientId: "claude",
                    title: "Falcon",
                    changes: [
                        {
                            op: "replace_fact",
                            fact: old,
                            object: { kind: "person", id: c },
                            reason: "Pavel left",
                        },
                    ],
                });
                expect(await first(id)).toMatchObject({ state: "applied" });
                const twin = await person(MEMBER, "Falcon");
                await db()
                    .update(people)
                    .set({ mergedIntoId: b })
                    .where(eq(people.id, twin));
                await deletePerson(CURATOR, b);
                const [row] = await db().select().from(almanacChangeProposals);
                expect(
                    JSON.stringify(decryptJsonField(row?.changes)),
                ).not.toContain("Pavel");
                expect(decryptText(row?.title ?? "")).toBe("Falcon");
            });

            it("erases in a proposal that rejects a thing as well, in either order", async () => {
                const jitka = await person(ORG, "Jitka Dvořáková");
                const { id: noise } = await createEntity(ORG, {
                    typeKey: "project",
                    name: "Noise",
                });
                const { id } = await propose([
                    erase(jitka),
                    {
                        op: "reject_record",
                        kind: "entity",
                        record: noise,
                        reason: "Misheard",
                    },
                    name("add_name", await person(ORG, "Ota Zelinka"), "Otík"),
                ]);
                await decideProposalChanges(CURATOR, id, "apply", [0, 1]);
                const [row] = await db().select().from(almanacChangeProposals);
                const stored = JSON.stringify(decryptJsonField(row?.changes));
                expect(stored).not.toContain("Not someone");
                expect(stored).toContain("Noise");
            });

            it("takes all six over MCP and says what does not fit", async () => {
                const curator = {
                    ...userCaller(
                        CURATOR,
                        "curator@example.test",
                        ["knowledge:curate"],
                        ORG,
                    ),
                    isCurator: true,
                };
                const [a, b, c] = [
                    await person(ORG, "Acme"),
                    await person(ORG, "Ota Zelinka"),
                    await person(ORG, "Jitka Dvořáková"),
                ];
                await addAlias(CURATOR, { personId: c }, "Jituš");
                await transcript("rec-org", true);
                const corrected = await correction(ORG, "rec-org", c);
                const reason = "Tidy";
                const target = { kind: "person", id: c };
                const receipt = await callTool(
                    curator,
                    "propose_almanac_changes",
                    {
                        title: "People",
                        changes: [
                            {
                                op: "person_to_thing",
                                record: a,
                                type: "organization",
                                reason,
                            },
                            { op: "delete_person", record: b, reason },
                            {
                                op: "set_email",
                                record: c,
                                email: "jitka@example.test",
                                reason,
                            },
                            { op: "add_name", target, name: "Jitunka", reason },
                            {
                                op: "remove_name",
                                target,
                                name: "Jituš",
                                reason,
                            },
                            {
                                op: "revert_correction",
                                correction: corrected,
                                reason,
                            },
                        ],
                    },
                );
                const decided = await decideProposalChanges(
                    CURATOR,
                    String(receipt.id),
                    "apply",
                    [0, 1, 2, 3, 4, 5],
                );
                expect(decided.map(({ outcome }) => outcome.state)).toEqual(
                    Array(6).fill("applied"),
                );
                const listed = await callTool(
                    curator,
                    "list_almanac_proposals",
                    { state: "all" },
                );
                expect(JSON.stringify(listed)).toContain("Jitunka");
            });

            it("comes back from a backup out of date, pointing at the restored records", async () => {
                const [a, b, c] = [
                    await person(ORG, "Acme"),
                    await person(ORG, "Ota Zelinka"),
                    await person(ORG, "Jitka Dvořáková"),
                ];
                await addAlias(CURATOR, { personId: c }, "Jituš");
                await transcript("rec-org", true);
                const corrected = await correction(ORG, "rec-org", c);
                await propose([
                    convert(a),
                    erase(b),
                    email(c, "jitka@example.test"),
                    name("add_name", c, "Jitunka"),
                    name("remove_name", c, "Jituš"),
                    {
                        op: "revert_correction",
                        correction: corrected,
                        reason: "Wrong",
                    },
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
                await restoreCareArchive(CURATOR, archive, {
                    [a]: "new-a",
                    [b]: "new-b",
                    [c]: "new-c",
                    [corrected]: "new-correction",
                });
                const [row] = await db().select().from(almanacChangeProposals);
                const { changes } = decryptJsonField(row?.changes) as {
                    changes: { change: Record<string, unknown> }[];
                };
                expect(changes.map(({ change }) => change)).toMatchObject([
                    { record: "new-a", dropFacts: [] },
                    { record: "new-b" },
                    { record: "new-c", email: "jitka@example.test" },
                    { target: { id: "new-c" } },
                    { target: { id: "new-c" } },
                    { correction: "new-correction", target: { id: "new-c" } },
                ]);
                const [view] = await listChangeProposals(CURATOR);
                expect(view?.changes.map(({ state }) => state)).toEqual(
                    Array(6).fill("stale"),
                );
            });
        });

        describe("a member's own Almanac", () => {
            const relatesPeople = {
                kind: "relation" as const,
                label: "mentors",
                subjectTypes: ["person"],
                objectTypes: ["person"],
                objectKind: "entity" as const,
                cardinality: "many" as const,
            };

            function propose(
                author: string,
                changes: ProposedChange[],
                title = "Tidy up",
            ) {
                return proposeAlmanacChanges({
                    authorUserId: author,
                    scope: "personal",
                    clientId: "claude",
                    title,
                    changes,
                });
            }

            async function own(author: string, id?: string) {
                const views = await listChangeProposals(author, "personal");
                return id ? views.find((view) => view.id === id) : views[0];
            }

            const thing = async (owner: string, name: string) =>
                (await createEntity(owner, { typeKey: "project", name })).id;

            const nameOf = async (id: string) => {
                const [row] = await db()
                    .select({
                        name: knowledgeEntities.name,
                        mergedIntoId: knowledgeEntities.mergedIntoId,
                    })
                    .from(knowledgeEntities)
                    .where(eq(knowledgeEntities.id, id));
                return row
                    ? { name: decryptText(row.name), into: row.mergedIntoId }
                    : null;
            };

            it("shows a proposal to its author only, not to a curator, and decides it over HTTP", async () => {
                const mine = await thing(MEMBER, "Apolo");
                const receipt = await propose(MEMBER, [
                    {
                        op: "update_record",
                        kind: "entity",
                        record: mine,
                        name: "Apollo",
                        reason: "Tidy",
                    },
                ]);
                expect(await own(MEMBER)).toMatchObject({
                    id: receipt.id,
                    openChanges: 1,
                });
                expect(await openChangeCount(MEMBER, MEMBER)).toBe(1);
                expect(await openChangeCount(CURATOR, ORG)).toBe(0);
                expect(await listChangeProposals(CURATOR)).toEqual([]);
                expect(await listChangeProposals(CURATOR, "personal")).toEqual(
                    [],
                );

                const params = { id: receipt.id };
                const body = { decision: "apply", changes: [0] };
                for (const other of [CURATOR, SECOND]) {
                    expect(
                        (
                            await call(decideRoute, other, "POST", params, {
                                body,
                            })
                        ).status,
                    ).toBe(404);
                    expect(
                        (
                            await call(
                                proposalFactsRoute,
                                other,
                                "GET",
                                params,
                                { query: `?record=${mine}` },
                            )
                        ).status,
                    ).toBe(404);
                }
                expect(
                    await call(proposalFactsRoute, MEMBER, "GET", params, {
                        query: `?record=${mine}`,
                    }),
                ).toEqual({ status: 200, body: { facts: [], total: 0 } });
                expect(
                    await call(decideRoute, MEMBER, "POST", params, { body }),
                ).toMatchObject({
                    status: 200,
                    body: { decided: [{ outcome: { state: "applied" } }] },
                });
                expect((await nameOf(mine))?.name).toBe("Apollo");
                expect(await openChangeCount(MEMBER, MEMBER)).toBe(0);
            });

            it("changes only the member's relations and types, whoever has ones of the same name", async () => {
                const mine = await createPrivateType(MEMBER, relatesPeople);
                const theirs = await createPrivateType(SECOND, relatesPeople);
                const gone = await createPrivateType(MEMBER, {
                    ...relatesPeople,
                    label: "shadows",
                });
                const myType = await createPrivateType(MEMBER, {
                    kind: "entity",
                    label: "gadget",
                });
                const theirType = await createPrivateType(SECOND, {
                    kind: "entity",
                    label: "gadget",
                });
                const [a, b, c, d] = [
                    await person(MEMBER, "Jitka Dvořáková"),
                    await person(MEMBER, "Petr Malý"),
                    await person(SECOND, "Jitka Dvořáková"),
                    await person(SECOND, "Petr Malý"),
                ];
                await fact(MEMBER, gone, a, b);
                await fact(MEMBER, mine, a, b);
                await fact(SECOND, theirs, c, d);

                const receipt = await propose(MEMBER, [
                    { op: "reject_relation", relation: gone, reason: "Tidy" },
                    {
                        op: "rename_relation",
                        relation: mine,
                        label: "guides",
                        reason: "Tidy",
                    },
                    {
                        op: "rename_type",
                        type: myType,
                        label: "device",
                        reason: "Tidy",
                    },
                ]);
                expect(receipt.changes[0]?.orgFacts).toBe(1);
                const decided = await decideProposalChanges(
                    MEMBER,
                    receipt.id,
                    "apply",
                    [0, 1, 2],
                );
                expect(decided.map(({ outcome }) => outcome.state)).toEqual([
                    "applied",
                    "applied",
                    "applied",
                ]);
                expect(
                    (await factsOf(MEMBER)).map((row) => row.relationKey),
                ).toEqual([mine]);
                expect(
                    (await factsOf(SECOND)).map((row) => row.relationKey),
                ).toEqual([theirs]);
                const labels = await db()
                    .select({
                        key: knowledgeRelationTypes.key,
                        label: knowledgeRelationTypes.label,
                    })
                    .from(knowledgeRelationTypes)
                    .where(eq(knowledgeRelationTypes.userId, SECOND));
                expect(labels.map((row) => decryptText(row.label))).toEqual([
                    "mentors",
                ]);
                const [type] = await db()
                    .select({ label: knowledgeEntityTypes.label })
                    .from(knowledgeEntityTypes)
                    .where(eq(knowledgeEntityTypes.key, theirType));
                expect(decryptText(type?.label ?? "")).toBe("gadget");
            });

            it("merges and deletes the member's records, remembering no name, and leaves namesakes alone", async () => {
                const shared = await createOrgType(CURATOR, relatesPeople);
                const [keep, twin, other] = [
                    await person(MEMBER, "Jitka Dvořáková"),
                    await person(MEMBER, "Jitka D."),
                    await person(MEMBER, "Petr Malý"),
                ];
                const namesake = await person(SECOND, "Jitka D.");
                await fact(MEMBER, shared, twin, other);
                const mine = await thing(MEMBER, "Noise");
                const orgThing = await thing(CURATOR, "Private of curator");
                const receipt = await propose(MEMBER, [
                    {
                        op: "merge_records",
                        kind: "person",
                        from: [twin],
                        into: keep,
                        nameFrom: null,
                        keepFacts: [],
                        reason: "Tidy",
                    },
                    {
                        op: "reject_record",
                        kind: "entity",
                        record: mine,
                        reason: "Tidy",
                    },
                ]);
                const decided = await decideProposalChanges(
                    MEMBER,
                    receipt.id,
                    "apply",
                    [0, 1],
                );
                expect(decided.map(({ outcome }) => outcome.state)).toEqual([
                    "applied",
                    "applied",
                ]);
                expect(await nameOf(mine)).toBeNull();
                expect(await nameOf(orgThing)).toMatchObject({ into: null });
                expect(
                    await db().select().from(almanacDuplicateDismissals),
                ).toEqual([]);
                const merged = await db()
                    .select({ id: people.id, into: people.mergedIntoId })
                    .from(people);
                expect(merged.find(({ id }) => id === twin)?.into).toBe(keep);
                expect(
                    merged.find(({ id }) => id === namesake)?.into,
                ).toBeNull();
                const [moved] = await db()
                    .select({ subject: knowledgeFacts.subjectPersonId })
                    .from(knowledgeFacts)
                    .where(eq(knowledgeFacts.userId, MEMBER));
                expect(moved?.subject).toBe(keep);
            });

            it("has the member say which fact stays where an Organization relation keeps one value", async () => {
                const reportsTo = await createOrgType(CURATOR, {
                    ...relatesPeople,
                    label: "answers to",
                    cardinality: "one",
                });
                const [keep, twin, eva, olga] = [
                    await person(MEMBER, "Jan Novák"),
                    await person(MEMBER, "Honza Novák"),
                    await person(MEMBER, "Eva Malá"),
                    await person(MEMBER, "Olga Velká"),
                ];
                await fact(MEMBER, reportsTo, keep, eva);
                const toOlga = await fact(MEMBER, reportsTo, twin, olga);
                const merge = (keepFacts: string[]): ProposedChange => ({
                    op: "merge_records",
                    kind: "person",
                    from: [twin],
                    into: keep,
                    nameFrom: null,
                    keepFacts,
                    reason: "The same person",
                });
                await expect(
                    propose(MEMBER, [merge([])]),
                ).rejects.toMatchObject({
                    details: {
                        issues: [{ reason: "clash", relation: reportsTo }],
                    },
                });
                const receipt = await propose(MEMBER, [merge([toOlga])]);
                expect((await own(MEMBER))?.changes[0]?.kept).toMatchObject([
                    {
                        factId: toOlga,
                        relation: { key: reportsTo, label: "answers to" },
                    },
                ]);
                const [decided] = await decideProposalChanges(
                    MEMBER,
                    receipt.id,
                    "apply",
                    [0],
                );
                expect(decided?.outcome.state).toBe("applied");
                expect((await factsOf(MEMBER)).map(({ id }) => id)).toEqual([
                    toOlga,
                ]);
            });

            it("refuses Organization-only operations, others' records, and names the Organization uses", async () => {
                const shared = await createOrgType(CURATOR, relatesPeople);
                const mine = await createPrivateType(MEMBER, {
                    ...relatesPeople,
                    label: "guides",
                });
                const theirs = await thing(SECOND, "Theirs");
                const reasons = async (change: ProposedChange) =>
                    propose(MEMBER, [change]).then(
                        () => [],
                        (error: { details?: { issues?: unknown[] } }) =>
                            (
                                (error.details?.issues ?? []) as {
                                    reason: string;
                                }[]
                            ).map(({ reason }) => reason),
                    );
                expect(
                    await reasons({
                        op: "keep_relation",
                        relation: mine,
                        reason: "Tidy",
                    }),
                ).toEqual(["not_offered"]);
                expect(
                    await reasons({
                        op: "reject_relation",
                        relation: shared,
                        reason: "Tidy",
                    }),
                ).toEqual(["unknown_relation"]);
                expect(
                    await reasons({
                        op: "rename_relation",
                        relation: mine,
                        label: "mentors",
                        reason: "Tidy",
                    }),
                ).toEqual(["label_taken"]);
                expect(
                    await reasons({
                        op: "reject_record",
                        kind: "entity",
                        record: theirs,
                        reason: "Tidy",
                    }),
                ).toEqual(["unknown_record"]);
                await createOrgType(CURATOR, {
                    kind: "entity",
                    label: "gadget",
                });
                const myType = await createPrivateType(MEMBER, {
                    kind: "entity",
                    label: "device",
                });
                expect(
                    await reasons({
                        op: "rename_type",
                        type: myType,
                        label: "gadget",
                        reason: "Tidy",
                    }),
                ).toEqual(["refused"]);
                await expect(
                    propose(ORG, [
                        {
                            op: "reject_relation",
                            relation: shared,
                            reason: "Tidy",
                        },
                    ]),
                ).rejects.toMatchObject({ statusCode: 403 });
            });

            it("applies no Organization-only operation stored in a member's proposal", async () => {
                const mine = await createPrivateType(MEMBER, relatesPeople);
                const receipt = await propose(MEMBER, [
                    { op: "reject_relation", relation: mine, reason: "Tidy" },
                ]);
                const [row] = await db()
                    .select()
                    .from(almanacChangeProposals)
                    .where(eq(almanacChangeProposals.id, receipt.id));
                const stored = decryptJsonField(row?.changes) as {
                    changes: { change: { op: string } }[];
                };
                for (const { change } of stored.changes) {
                    change.op = "keep_relation";
                }
                await db()
                    .update(almanacChangeProposals)
                    .set({ changes: encryptJsonField(stored) })
                    .where(eq(almanacChangeProposals.id, receipt.id));
                await expect(
                    decideProposalChanges(MEMBER, receipt.id, "apply", [0]),
                ).rejects.toMatchObject({ statusCode: 400 });
                expect(
                    (
                        await decideProposalChanges(
                            MEMBER,
                            receipt.id,
                            "decline",
                            [0],
                        )
                    )[0]?.outcome.state,
                ).toBe("declined");
            });

            it("refuses conflicts and suggestions, and lists a stored one without reading them", async () => {
                const caught = await refusal(
                    propose(MEMBER, [
                        {
                            op: "settle_conflict",
                            problem: "problem",
                            keep: "fact",
                            reason: "Still so",
                        },
                        {
                            op: "decide_suggestion",
                            suggestion: "suggestion",
                            decision: { action: "decline" },
                            reason: "Not useful",
                        },
                    ]),
                );
                expect(caught?.details?.issues).toMatchObject([
                    { change: 0, reason: "not_offered" },
                    { change: 1, reason: "not_offered" },
                ]);

                await proposePhrase(CURATOR, "coaches");
                const [phrase] = await listVocabularyProposals(CURATOR);
                const mine = await thing(MEMBER, "Apolo");
                const receipt = await propose(MEMBER, [
                    {
                        op: "reject_record",
                        kind: "entity",
                        record: mine,
                        reason: "Tidy",
                    },
                ]);
                const [row] = await db()
                    .select()
                    .from(almanacChangeProposals)
                    .where(eq(almanacChangeProposals.id, receipt.id));
                const stored = decryptJsonField(row?.changes) as {
                    changes: { change: unknown }[];
                };
                const [first] = stored.changes;
                stored.changes = [
                    {
                        ...first,
                        change: {
                            op: "settle_conflict",
                            problem: "problem",
                            keep: "fact",
                            reason: "Still so",
                        },
                    },
                    {
                        ...first,
                        change: {
                            op: "decide_suggestion",
                            suggestion: phrase?.id,
                            decision: { action: "decline" },
                            reason: "Not useful",
                        },
                    },
                ];
                await db()
                    .update(almanacChangeProposals)
                    .set({ changes: encryptJsonField(stored), openChanges: 2 })
                    .where(eq(almanacChangeProposals.id, receipt.id));
                const view = await own(MEMBER, receipt.id);
                expect(view?.changes).toHaveLength(2);
                expect(JSON.stringify(view)).not.toContain("coaches");
                await expect(
                    decideProposalChanges(MEMBER, receipt.id, "apply", [1]),
                ).rejects.toMatchObject({ statusCode: 400 });
                expect(
                    (await listVocabularyProposals(CURATOR))[0]?.status,
                ).toBe("open");
            });

            it("goes stale when a share made the record the Organization's meanwhile", async () => {
                const mine = await thing(MEMBER, "Apolo");
                const receipt = await propose(MEMBER, [
                    {
                        op: "update_record",
                        kind: "entity",
                        record: mine,
                        name: "Apollo",
                        reason: "Tidy",
                    },
                ]);
                await db().transaction((tx) =>
                    promoteEntityInTx(tx, mine, ORG),
                );
                const [decided] = await decideProposalChanges(
                    MEMBER,
                    receipt.id,
                    "apply",
                    [0],
                );
                expect(decided?.outcome).toMatchObject({
                    state: "stale",
                    reason: "changed",
                });
                const names = await db()
                    .select({ name: knowledgeEntities.name })
                    .from(knowledgeEntities);
                expect(names.map((row) => decryptText(row.name))).not.toContain(
                    "Apollo",
                );
            });

            it("comes back from the member's own backup as their history, never as the Organization's", async () => {
                const mine = await thing(CURATOR, "Apolo");
                await propose(CURATOR, [
                    {
                        op: "update_record",
                        kind: "entity",
                        record: mine,
                        name: "Apollo",
                        reason: "Tidy",
                    },
                ]);
                expect(
                    await collectCareArchive({
                        kind: "personal",
                        userId: MEMBER,
                    }),
                ).toBeNull();
                const archive = careArchiveSchema.parse(
                    JSON.parse(
                        JSON.stringify(
                            await collectCareArchive({
                                kind: "personal",
                                userId: CURATOR,
                            }),
                        ),
                    ),
                );
                expect(archive.scope).toBe("personal");
                await db().delete(almanacChangeProposals);

                await expect(
                    restoreCareArchive(CURATOR, archive),
                ).rejects.toMatchObject({ statusCode: 400 });
                expect(
                    await call(
                        restoreRoute,
                        CURATOR,
                        "POST",
                        {},
                        {
                            body: { archive },
                        },
                    ),
                ).toEqual({
                    status: 200,
                    body: { proposals: 1, recordingProposals: 0 },
                });
                expect(await listChangeProposals(CURATOR)).toEqual([]);
                expect(await own(CURATOR)).toMatchObject({
                    openChanges: 0,
                    authorUserId: CURATOR,
                });
                const { scope: _scope, ...organization } = archive;
                expect(
                    (
                        await call(
                            restoreRoute,
                            MEMBER,
                            "POST",
                            {},
                            {
                                body: { archive: organization },
                            },
                        )
                    ).status,
                ).toBe(403);
            });

            it("forgets the name proposed for a person once they are erased", async () => {
                const mine = await person(MEMBER, "Jitka D.");
                await propose(MEMBER, [
                    {
                        op: "update_record",
                        kind: "person",
                        record: mine,
                        name: "Jitka Dvořáková",
                        reason: "Tidy",
                    },
                ]);
                await deletePerson(MEMBER, mine);
                const [row] = await db().select().from(almanacChangeProposals);
                expect(
                    JSON.stringify(decryptJsonField(row?.changes)),
                ).not.toContain("Dvořáková");
            });

            it("lets a member's agent apply a change to their own Almanac, and a backup keeps through which client", async () => {
                const mine = await thing(MEMBER, "Apolo");
                const receipt = await propose(MEMBER, [
                    {
                        op: "update_record",
                        kind: "entity",
                        record: mine,
                        name: "Apollo",
                        reason: "Typo",
                    },
                ]);
                expect(
                    await callTool(
                        {
                            ...userCaller(
                                MEMBER,
                                "member@example.test",
                                ["knowledge:curate"],
                                ORG,
                            ),
                            isCurator: false,
                        } as McpCaller,
                        "decide_almanac_changes",
                        {
                            proposal_id: receipt.id,
                            decision: "apply",
                            changes: [0],
                            explicit_user_consent: true,
                        },
                    ),
                ).toEqual({
                    decided: [
                        { index: 0, state: "applied", stale_reason: null },
                    ],
                    not_decided: [],
                });
                const archive = await collectCareArchive({
                    kind: "personal",
                    userId: MEMBER,
                } as never);
                expect(JSON.stringify(archive)).toContain(
                    '"via":"test-client"',
                );
            });

            it("defaults to the caller's Almanac over MCP: a member's own, a curator's Organization", async () => {
                const caller = (id: string, isCurator: boolean) => ({
                    ...userCaller(
                        id,
                        `${id}@example.test`,
                        ["knowledge:curate"],
                        ORG,
                    ),
                    isCurator,
                });
                const mine = await thing(MEMBER, "Apolo");
                const args = {
                    title: "Name",
                    changes: [
                        {
                            op: "update_record",
                            kind: "entity",
                            record: mine,
                            name: "Apollo",
                            reason: "Typo",
                        },
                    ],
                };
                const answer = await callTool(
                    caller(MEMBER, false),
                    "propose_almanac_changes",
                    args,
                );
                expect(answer).toMatchObject({
                    scope: "personal",
                    members: null,
                    url: `https://chatterbox.example.test/almanac/review?proposal=${answer.id}`,
                });
                expect(
                    await callTool(
                        caller(MEMBER, false),
                        "list_almanac_proposals",
                        {},
                    ),
                ).toMatchObject({ proposals: [{ id: answer.id, mine: true }] });
                expect(
                    await callTool(
                        caller(CURATOR, true),
                        "list_almanac_proposals",
                        {},
                    ),
                ).toMatchObject({ proposals: [] });
                await expect(
                    callTool(caller(MEMBER, false), "propose_almanac_changes", {
                        ...args,
                        scope: "org",
                    }),
                ).rejects.toMatchObject({ outcome: "denied" });
            });
        });

        describe("over MCP", () => {
            const curator = {
                ...userCaller(
                    CURATOR,
                    "curator@example.test",
                    ["knowledge:curate"],
                    ORG,
                ),
                isCurator: true,
            };

            it("offers the tools to a person only", () => {
                expect(
                    allowedTools(CURATION_TOOLS, curator).map(
                        (tool) => tool.name,
                    ),
                ).toEqual([
                    "list_almanac_care",
                    "propose_almanac_changes",
                    "list_almanac_proposals",
                    "decide_almanac_changes",
                ]);
                expect(
                    allowedTools(CURATION_TOOLS, {
                        ...curator,
                        isCurator: false,
                    }),
                ).toHaveLength(4);
                expect(
                    allowedTools(CURATION_TOOLS, {
                        kind: "service",
                        subject: "service",
                        clientId: "bot",
                        roles: curator.roles,
                        orgUserId: ORG,
                    }),
                ).toEqual([]);
            });

            it("proposes a merge into a new relation and lists it, linking Care", async () => {
                const mentors = await createOrgType(CURATOR, mentorsSpec);
                const coaches = await createOrgType(CURATOR, {
                    ...mentorsSpec,
                    label: "coaches",
                });
                const answer = await callTool(
                    curator,
                    "propose_almanac_changes",
                    {
                        title: "  One relation for guidance ",
                        changes: [
                            {
                                op: "merge_relations",
                                from: [mentors, coaches],
                                into: {
                                    label: "guides",
                                    subject_types: ["person"],
                                },
                                reason: "Same meaning",
                            },
                        ],
                    },
                );
                expect(answer).toMatchObject({
                    url: `https://chatterbox.example.test/almanac/care?proposal=${answer.id}`,
                    changes: [
                        { index: 0, op: "merge_relations", org_facts: 0 },
                    ],
                    members: expect.stringContaining("never counted"),
                });
                const listed = await callTool(
                    curator,
                    "list_almanac_proposals",
                    {},
                );
                expect(listed).toMatchObject({
                    next_cursor: null,
                    proposals: [
                        {
                            id: answer.id,
                            title: "One relation for guidance",
                            mine: true,
                            open_changes: 1,
                            changes: [
                                {
                                    op: "merge_relations",
                                    into: {
                                        key: null,
                                        label: "guides",
                                        new: true,
                                    },
                                    state: "open",
                                },
                            ],
                        },
                    ],
                });
                expect(
                    await callTool(curator, "list_almanac_proposals", {
                        state: "decided",
                    }),
                ).toEqual({ proposals: [], next_cursor: null });
            });

            it("answers every problem at once, by change, and refuses a caller who no longer curates", async () => {
                const mentors = await createOrgType(CURATOR, mentorsSpec);
                const caught = await callTool(
                    curator,
                    "propose_almanac_changes",
                    {
                        title: "Broken",
                        changes: [
                            {
                                op: "rename_relation",
                                relation: "is_a",
                                label: "kind of",
                                reason: "Core",
                            },
                            {
                                op: "merge_relations",
                                from: [mentors],
                                into: { label: "mentors" },
                                reason: "Same",
                            },
                        ],
                    },
                ).then(
                    () => null,
                    (error: unknown) => error,
                );
                expect(caught).toBeInstanceOf(McpToolError);
                const error = caught as McpToolError;
                expect(error.outcome).toBe("invalid");
                expect(
                    (
                        error.details as {
                            issues: { change: number; reason: string }[];
                        }
                    ).issues.map((issue) => `${issue.change}:${issue.reason}`),
                ).toEqual(["0:unknown_relation", "1:label_taken"]);

                await db()
                    .update(userAccessStates)
                    .set({ capabilities: ["use"] })
                    .where(eq(userAccessStates.userId, CURATOR));
                const denied = await callTool(
                    curator,
                    "propose_almanac_changes",
                    {
                        title: "Late",
                        changes: [
                            {
                                op: "keep_relation",
                                relation: mentors,
                            },
                        ],
                    },
                ).then(
                    () => null,
                    (error: unknown) => error,
                );
                expect((denied as McpToolError).outcome).toBe("denied");
            });
        });
    },
);
