/**
 * The `knowledge:read` tools of the external MCP server, against a real
 * PostgreSQL: a user reads their own and the Organization's knowledge, a
 * service caller the Organization's alone; fact quotes only with
 * `transcripts:read` and only from readable recordings; mishearings from
 * taught heard-as forms and `correct` corrections, never another user's or
 * a deleted recording's.
 *
 * Skipped unless `TEST_DATABASE_URL` points at a PostgreSQL the harness may
 * create scratch databases on.
 */

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
    chatterItems,
    itemShares,
    knowledgeAliases,
    knowledgeEntityTypes,
    knowledgeFactEvidence,
    knowledgeFacts,
    knowledgeRelationTypes,
    recordingFolderAssignments,
    recordingFolders,
    recordings,
    restrictedFolderMembers,
    transcriptCorrections,
    transcriptions,
    transcriptSpeakers,
    users,
} from "@/db/schema";
import {
    createMigratedTestDatabase,
    getTestDatabaseUrl,
    type TestPostgresDatabase,
} from "@/tests/integration/postgres";

const { dbProxy, dbRef, mockEnv, allowScan } = vi.hoisted(() => {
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
        allowScan: vi.fn(async () => true),
        mockEnv: {
            SELF_HOST_MODE: "shared",
            ORG_ACCOUNT_EMAIL: "org@example.test",
            ORG_ACCOUNT_PASSWORD: "organization-password",
            ENCRYPTION_KEY:
                "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
            BETTER_AUTH_SECRET: "test-secret-test-secret-test-secret-00",
            DATABASE_URL: "postgres://unused",
            APP_URL: "https://riffado.example.com",
            KNOWLEDGE_MEMORY_MB: 64,
        },
    };
});

vi.mock("@/db", () => ({ db: dbProxy, sqlClient: null }));
vi.mock("@/lib/env", () => ({ env: mockEnv }));
vi.mock("@/lib/folder-exports/jobs", () => ({
    enqueueExportPlansForUser: vi.fn().mockResolvedValue(undefined),
}));
vi.mock("@/lib/jobs/nudge", () => ({ nudge: vi.fn() }));
vi.mock("@/lib/export/document-sidecars", () => ({
    exportRecordingSidecarsIfEnabled: vi.fn().mockResolvedValue(undefined),
    refreshExistingRecordingSidecars: vi.fn().mockResolvedValue(undefined),
    removeRecordingSidecar: vi.fn().mockResolvedValue(undefined),
}));
vi.mock("@/lib/mcp/rate-limit", () => ({ allowMcpScan: allowScan }));
vi.mock("@/lib/webhooks/emit", () => ({
    emitEvent: vi.fn().mockResolvedValue(undefined),
}));

import { encryptText } from "@/lib/encryption/fields";
import { addAlias } from "@/lib/knowledge/aliases";
import { createEntity } from "@/lib/knowledge/entities";
import { storedWordings } from "@/lib/knowledge/fact-wordings";
import { confirmManualFact } from "@/lib/knowledge/facts";
import { knowledgeStore } from "@/lib/knowledge/knowledge-loader";
import { domainLookupHash } from "@/lib/knowledge/lookup-hash";
import { addPersonNotes, createPerson } from "@/lib/knowledge/people";
import {
    createOrgType,
    createPrivateType,
    seedCoreVocabulary,
} from "@/lib/knowledge/vocabulary";
import type { McpCaller } from "@/lib/mcp/caller";
import { McpToolError } from "@/lib/mcp/errors";
import { buildMcpServer, type McpToolDef } from "@/lib/mcp/registry";
import type { McpRole } from "@/lib/mcp/roles";
import { KNOWLEDGE_TOOLS } from "@/lib/mcp/tools/knowledge";
import { RECORDING_TOOLS } from "@/lib/mcp/tools/recordings";
import { ensureOrgAccount } from "@/lib/org/account";
import { upsertTranscription } from "@/lib/transcription/persist";
import type { TranscriptTurn } from "@/lib/transcription/turns";
import { acceptCorrection } from "@/tests/helpers/knowledge";
import {
    attributeSpeaker,
    insertRecording,
    insertTranscript,
    serviceCaller,
    shareRecording,
    userCaller,
} from "@/tests/mcp/fixtures";

const testDatabaseUrl = getTestDatabaseUrl();
const describeWithDatabase = testDatabaseUrl ? describe : describe.skip;

const ALICE = "user-alice";
const BOB = "user-bob";
const PRIVATE_NOTE = "Alice's private remark about Jan";

function tool(name: string): McpToolDef {
    const found = KNOWLEDGE_TOOLS.find((candidate) => candidate.name === name);
    if (!found) throw new Error(`no tool ${name}`);
    return found;
}

async function call(
    caller: McpCaller,
    name: string,
    args: Record<string, unknown> = {},
): Promise<Record<string, unknown>> {
    return tool(name).run({ caller, touched: [] }, args);
}

async function failure(
    caller: McpCaller,
    name: string,
    args: Record<string, unknown>,
): Promise<McpToolError> {
    const caught = await call(caller, name, args).then(
        () => null,
        (error: unknown) => error,
    );
    expect(caught).toBeInstanceOf(McpToolError);
    return caught as McpToolError;
}

interface Item {
    id: string;
    kind: string;
    type: string;
    name: string;
    scope: string;
}

interface FactOut {
    id: string;
    relation: string;
    object: { id?: string; name?: string; literal?: string };
    scope: string;
    earlier_wordings?: string[];
    evidence?: {
        recording_id: string;
        url: string;
        start_ms: number;
        quote: string;
    }[];
}

interface MishearingOut {
    heard: string;
    replacement: string | null;
    target: { id: string; kind: string; type: string; name: string };
    language: string | null;
    provider: string | null;
    sources: string[];
}

describeWithDatabase("MCP knowledge tools (PostgreSQL)", () => {
    let database: TestPostgresDatabase | null = null;
    let orgUserId = "";
    let privateTypeKey = "";
    let orgTypeKey = "";
    const ids: Record<string, string> = {};

    function db() {
        if (!database) throw new Error("test database was not initialized");
        return database.db;
    }

    const alice = (roles: McpRole[] = ["knowledge:read"]) =>
        userCaller(ALICE, "alice@example.test", roles, orgUserId);
    const service = (roles: McpRole[] = ["knowledge:read"]) =>
        serviceCaller(orgUserId, roles);

    async function writeTranscript(
        userId: string,
        recordingId: string,
        turns: TranscriptTurn[],
        language: string,
    ): Promise<{ id: string; revision: number }> {
        await upsertTranscription({
            userId,
            recordingId,
            text: turns.map((turn) => turn.text).join("\n"),
            detectedLanguage: language,
            source: "riffado",
            provider: "openai",
            model: "gpt-4o-transcribe-diarize",
            turns,
        });
        const [row] = await db()
            .select({
                id: transcriptions.id,
                revision: transcriptions.revision,
            })
            .from(transcriptions)
            .where(eq(transcriptions.recordingId, recordingId));
        if (!row) throw new Error("transcript not written");
        return row;
    }

    function anchor(turns: TranscriptTurn[], turnIndex: number, heard: string) {
        const charStart = turns[turnIndex]?.text.indexOf(heard) ?? -1;
        if (charStart < 0) throw new Error(`"${heard}" not in turn`);
        return {
            turnIndex,
            charStart,
            charEnd: charStart + heard.length,
            heard,
        };
    }

    async function addEvidence(
        factId: string,
        scope: string,
        recordingId: string,
        transcriptionId: string,
        startMs: number,
        quote: string,
        status: "supported" | "wording_changed" = "supported",
    ): Promise<void> {
        await db()
            .insert(knowledgeFactEvidence)
            .values({
                userId: scope,
                factId,
                transcriptionId,
                itemId: recordingId,
                transcriptRevision: 1,
                startMs,
                endMs: startMs + 1_000,
                quote: encryptText(quote),
                status,
            });
    }

    beforeAll(async () => {
        database = await createMigratedTestDatabase(
            testDatabaseUrl ?? "",
            "mcp_knowledge",
        );
        dbRef.current = database.db as unknown as Record<PropertyKey, unknown>;

        await db()
            .insert(users)
            .values([
                { id: ALICE, email: "alice@example.test" },
                { id: BOB, email: "bob@example.test" },
            ]);
        orgUserId = (await ensureOrgAccount()) ?? "";
        if (!orgUserId) throw new Error("organization account missing");
        await seedCoreVocabulary();

        privateTypeKey = await createPrivateType(ALICE, {
            kind: "entity",
            label: "Hobby",
        });
        orgTypeKey = await createOrgType(orgUserId, {
            kind: "entity",
            label: "Venue",
        });

        const person = async (userId: string, name: string, notes?: string) =>
            (await createPerson({ userId, displayName: name, notes })).id;
        ids.orgJan = await person(orgUserId, "Jan Novotný", "Head of sales");
        ids.alicePetra = await person(ALICE, "Petra Malá");
        ids.bobKarel = await person(BOB, "Karel Bobek");
        ids.bobMartin = await person(BOB, "Martin Král");
        for (const letter of ["A", "B", "C", "D", "E", "F"]) {
            ids[`martin${letter}`] = await person(
                orgUserId,
                `Martin ${letter}${letter}${letter}`,
            );
        }
        await addPersonNotes(ids.orgJan, ALICE, PRIVATE_NOTE);
        await addAlias(ALICE, { personId: ids.orgJan }, "Honza");

        const entity = async (userId: string, typeKey: string, name: string) =>
            (await createEntity(userId, { typeKey, name })).id;
        ids.orion = await entity(ALICE, "project", "Orion");
        ids.bobsOrion = await entity(BOB, "project", "Orion");
        ids.atlas = await entity(orgUserId, "project", "Atlas");
        ids.lumen = await entity(orgUserId, "organization", "Lumen Works");
        ids.kestrel = await entity(ALICE, "organization", "Kestrel Labs");
        ids.hobby = await entity(ALICE, privateTypeKey, "Sailing");
        ids.venue = await entity(orgUserId, orgTypeKey, "Main Hall");
        for (let index = 0; index < 55; index++) {
            await entity(
                orgUserId,
                "term",
                `Term ${String(index).padStart(2, "0")}`,
            );
        }

        ids.factLeads = await confirmManualFact(ALICE, {
            subject: { personId: ids.orgJan },
            relationKey: "leads",
            object: { entityId: ids.orion },
        });
        ids.factWorksFor = await confirmManualFact(orgUserId, {
            subject: { personId: ids.orgJan },
            relationKey: "works_for",
            object: { entityId: ids.lumen },
        });
        ids.factRole = await confirmManualFact(orgUserId, {
            subject: { personId: ids.orgJan },
            relationKey: "has_role",
            object: { literal: "Sales lead" },
        });
        ids.factBob = await confirmManualFact(BOB, {
            subject: { personId: ids.bobKarel },
            relationKey: "leads",
            object: { entityId: ids.bobsOrion },
        });

        await insertRecording(db(), {
            id: "r1",
            userId: ALICE,
            startTime: new Date("2026-09-05T10:00:00Z"),
        });
        await insertRecording(db(), {
            id: "r2",
            userId: BOB,
            startTime: new Date("2026-09-04T10:00:00Z"),
        });
        await insertRecording(db(), {
            id: "r3",
            userId: BOB,
            startTime: new Date("2026-09-03T10:00:00Z"),
        });
        await insertRecording(db(), {
            id: "r4",
            userId: BOB,
            startTime: new Date("2026-09-06T10:00:00Z"),
        });
        await shareRecording(db(), "r3", orgUserId);
        await shareRecording(db(), "r4", orgUserId);
        const t1 = await insertTranscript(db(), "r1", ALICE);
        const t2 = await insertTranscript(db(), "r2", BOB);
        const t3 = await insertTranscript(db(), "r3", BOB);
        const t4 = await insertTranscript(db(), "r4", BOB);
        const worksFor = ids.factWorksFor;
        await addEvidence(worksFor, orgUserId, "r4", t4, 500, "Q-r4");
        await addEvidence(worksFor, orgUserId, "r1", t1, 100, "Q-r1");
        await addEvidence(worksFor, orgUserId, "r2", t2, 100, "Q-r2-bob");
        await addEvidence(worksFor, orgUserId, "r3", t3, 100, "Q-r3-a");
        await addEvidence(worksFor, orgUserId, "r3", t3, 200, "Q-r3-b");
        await addEvidence(
            worksFor,
            orgUserId,
            "r3",
            t3,
            300,
            "Q-r3-stale",
            "wording_changed",
        );
        await addEvidence(ids.factLeads, ALICE, "r1", t1, 900, "Q-leads");

        const aliceTurns: TranscriptTurn[] = [
            {
                speaker: "speaker_0",
                startMs: 0,
                endMs: 4_000,
                text: "Dobrý den, tady Novák.",
            },
            {
                speaker: "speaker_1",
                startMs: 4_000,
                endMs: 9_000,
                text: "Ahoj Honzo, jak to jde s projektem Orijon?",
            },
        ];
        await insertRecording(db(), { id: "rc1", userId: ALICE });
        const rc1 = await writeTranscript(ALICE, "rc1", aliceTurns, "cs");
        const onRc1 = {
            userId: ALICE,
            transcriptionId: rc1.id,
            revision: rc1.revision,
            actorUserId: ALICE,
            orgUserId,
        };
        await acceptCorrection({
            ...onRc1,
            anchor: anchor(aliceTurns, 0, "Novák"),
            kind: "correct",
            target: { personId: ids.orgJan },
            replacement: "Novotný",
        });
        await acceptCorrection({
            ...onRc1,
            anchor: anchor(aliceTurns, 1, "Orijon"),
            kind: "correct",
            target: { entityId: ids.orion },
            replacement: "Orion",
            preTicked: true,
        });
        await acceptCorrection({
            ...onRc1,
            anchor: anchor(aliceTurns, 1, "Honzo"),
            kind: "link",
            target: { personId: ids.orgJan },
        });

        const sharedTurns: TranscriptTurn[] = [
            {
                speaker: "speaker_0",
                startMs: 0,
                endMs: 3_000,
                text: "Project Atlant ships soon.",
            },
        ];
        await insertRecording(db(), { id: "rc2", userId: BOB });
        const rc2 = await writeTranscript(BOB, "rc2", sharedTurns, "en");
        await shareRecording(db(), "rc2", orgUserId);
        await acceptCorrection({
            userId: BOB,
            transcriptionId: rc2.id,
            revision: rc2.revision,
            actorUserId: orgUserId,
            orgUserId,
            anchor: anchor(sharedTurns, 0, "Atlant"),
            kind: "correct",
            target: { entityId: ids.atlas },
            replacement: "Atlas",
        });

        const deletedTurns: TranscriptTurn[] = [
            {
                speaker: "speaker_0",
                startMs: 0,
                endMs: 3_000,
                text: "Zavolej Petr zítra.",
            },
        ];
        await insertRecording(db(), { id: "rc3", userId: ALICE });
        const rc3 = await writeTranscript(ALICE, "rc3", deletedTurns, "cs");
        await acceptCorrection({
            userId: ALICE,
            transcriptionId: rc3.id,
            revision: rc3.revision,
            actorUserId: ALICE,
            orgUserId,
            anchor: anchor(deletedTurns, 0, "Petr"),
            kind: "correct",
            target: { personId: ids.alicePetra },
            replacement: "Petra",
            preTicked: true,
        });
        await db()
            .update(recordings)
            .set({ deletedAt: new Date() })
            .where(eq(recordings.id, "rc3"));

        const bobTurns: TranscriptTurn[] = [
            {
                speaker: "speaker_0",
                startMs: 0,
                endMs: 3_000,
                text: "Karl will call.",
            },
        ];
        await insertRecording(db(), { id: "rc4", userId: BOB });
        const rc4 = await writeTranscript(BOB, "rc4", bobTurns, "en");
        await acceptCorrection({
            userId: BOB,
            transcriptionId: rc4.id,
            revision: rc4.revision,
            actorUserId: BOB,
            orgUserId,
            anchor: anchor(bobTurns, 0, "Karl"),
            kind: "correct",
            target: { personId: ids.bobKarel },
            replacement: "Karel",
            preTicked: true,
        });

        knowledgeStore().invalidateAll();
    }, 180_000);

    afterAll(async () => {
        dbRef.current = null;
        await database?.dispose();
    }, 30_000);

    describe("list_types", () => {
        type Types = {
            entity_types: { key: string; label: string; layer: string }[];
            relation_types: {
                key: string;
                subject_types: string[];
                object_types: string[];
                object_kind: string;
            }[];
        };

        it("lists the core, Organization and the user's own types", async () => {
            const types = (await call(alice(), "list_types")) as Types;
            const layers = new Map(
                types.entity_types.map((type) => [type.key, type.layer]),
            );
            expect(layers.get("person")).toBe("core");
            expect(layers.get("organization")).toBe("core");
            expect(layers.get(orgTypeKey)).toBe("org");
            expect(layers.get(privateTypeKey)).toBe("private");
            expect(
                types.relation_types.find(
                    (relation) => relation.key === "works_for",
                ),
            ).toMatchObject({
                subject_types: ["person"],
                object_types: ["organization"],
                object_kind: "entity",
            });
        });

        it("gives a service caller the shared vocabulary alone", async () => {
            const types = (await call(service(), "list_types")) as Types;
            const keys = types.entity_types.map((type) => type.key);
            expect(keys).toContain("person");
            expect(keys).toContain(orgTypeKey);
            expect(keys).not.toContain(privateTypeKey);
            expect(
                types.entity_types.every((type) => type.layer !== "private"),
            ).toBe(true);
        });
    });

    describe("list_knowledge", () => {
        const list = async (caller: McpCaller, args: Record<string, unknown>) =>
            (await call(caller, "list_knowledge", args)) as {
                items: Item[];
                next_cursor: string | null;
            };

        it("lists exactly one type, sorted by name", async () => {
            const orgs = await list(alice(), { type: "organization" });
            expect(orgs.items).toEqual([
                {
                    id: ids.kestrel,
                    kind: "entity",
                    type: "organization",
                    name: "Kestrel Labs",
                    scope: "personal",
                    facts: 0,
                    other_names: 0,
                    recordings: null,
                    mails: null,
                    last_used: null,
                },
                {
                    id: ids.lumen,
                    kind: "entity",
                    type: "organization",
                    name: "Lumen Works",
                    scope: "org",
                    facts: 1,
                    other_names: 0,
                    recordings: null,
                    mails: null,
                    last_used: null,
                },
            ]);
            expect(orgs.next_cursor).toBeNull();

            const own = await list(alice(), { type: privateTypeKey });
            expect(own.items.map((item) => item.id)).toEqual([ids.hobby]);
        });

        it("lists the user's and the Organization's people, nobody else's", async () => {
            const people = await list(alice(), { type: "person" });
            const found = people.items.map((item) => item.id);
            expect(found).toContain(ids.orgJan);
            expect(found).toContain(ids.alicePetra);
            expect(found).not.toContain(ids.bobKarel);
            expect(found).not.toContain(ids.bobMartin);
            expect(people.items.every((item) => item.kind === "person")).toBe(
                true,
            );

            const personal = await list(alice(), { scope: "personal" });
            expect(
                personal.items.every((item) => item.scope === "personal"),
            ).toBe(true);
            expect(personal.items.map((item) => item.id)).toContain(ids.orion);
        });

        it("gives a service caller the Organization's alone", async () => {
            const orgs = await list(service(), { type: "organization" });
            expect(orgs.items.map((item) => item.id)).toEqual([ids.lumen]);
            const people = await list(service(), { type: "person" });
            const found = people.items.map((item) => item.id);
            expect(found).toContain(ids.orgJan);
            expect(found).not.toContain(ids.alicePetra);
            expect(found).not.toContain(ids.bobKarel);
            expect(await list(service(), { type: privateTypeKey })).toEqual({
                items: [],
                next_cursor: null,
            });
            expect(
                (await list(service(), { scope: "personal" })).items,
            ).toEqual([]);
        });

        it("pages by cursor", async () => {
            const first = await list(service(), { type: "term" });
            expect(first.items).toHaveLength(50);
            expect(first.items[0]?.name).toBe("Term 00");
            expect(first.next_cursor).toEqual(expect.any(String));
            const second = await list(service(), {
                type: "term",
                cursor: first.next_cursor,
            });
            expect(second.items.map((item) => item.name)).toEqual([
                "Term 50",
                "Term 51",
                "Term 52",
                "Term 53",
                "Term 54",
            ]);
            expect(second.next_cursor).toBeNull();
            expect(
                (
                    await failure(service(), "list_knowledge", {
                        cursor: "garbage!",
                    })
                ).message,
            ).toBe("Invalid cursor");
        });
    });

    describe("find_knowledge", () => {
        const find = async (caller: McpCaller, args: Record<string, unknown>) =>
            (await call(caller, "find_knowledge", args)) as {
                by_meaning: boolean;
                items: (Item & { reasons: string[]; score: number })[];
            };

        it("finds by names, aliases and heard-as forms the caller reads", async () => {
            const byAlias = await find(alice(), { text: "Honza" });
            expect(byAlias.by_meaning).toBe(false);
            expect(byAlias.items[0]).toMatchObject({
                id: ids.orgJan,
                kind: "person",
                type: "person",
                name: "Jan Novotný",
                scope: "org",
                reasons: [expect.any(String)],
            });
            expect(
                (await find(alice(), { text: "Novák" })).items.map(
                    (item) => item.id,
                ),
            ).toContain(ids.orgJan);
            const orion = await find(alice(), { text: "Orion" });
            expect(orion.items.map((item) => item.id)).toEqual([ids.orion]);
            expect(
                (await find(alice(), { text: "Orion", type: "person" })).items,
            ).toEqual([]);
        });

        it("gives a service caller the Organization's alone", async () => {
            expect((await find(service(), { text: "Orion" })).items).toEqual(
                [],
            );
            expect((await find(service(), { text: "Honza" })).items).toEqual(
                [],
            );
            expect(
                (await find(service(), { text: "Atlas" })).items.map(
                    (item) => item.id,
                ),
            ).toEqual([ids.atlas]);
        });
    });

    describe("get_entity", () => {
        type EntityOut = {
            id: string;
            description: string | null;
            other_names: {
                text: string;
                kind: string;
                language: string | null;
            }[];
            resolved?: unknown;
        };

        it("reads a person with aliases and heard-as forms, never private notes", async () => {
            const jan = (await call(alice(), "get_entity", {
                entity: "Jan Novotný",
            })) as EntityOut;
            expect(jan).toMatchObject({
                id: ids.orgJan,
                kind: "person",
                type: "person",
                name: "Jan Novotný",
                description: "Head of sales",
                scope: "org",
                resolved: {
                    input: "Jan Novotný",
                    id: ids.orgJan,
                    name: "Jan Novotný",
                    matched_by: "exact",
                },
            });
            expect(jan.other_names).toEqual(
                expect.arrayContaining([
                    { text: "Honza", kind: "alias", language: null },
                    { text: "Novák", kind: "heard_as", language: "cs" },
                ]),
            );
            expect(JSON.stringify(jan)).not.toContain(PRIVATE_NOTE);
            const byId = (await call(alice(), "get_entity", {
                entity: ids.orgJan,
            })) as EntityOut;
            expect(byId.resolved).toBeUndefined();
        });

        it("answers another user's private id as not found", async () => {
            for (const entity of [ids.bobKarel, ids.bobsOrion]) {
                expect(
                    (await failure(alice(), "get_entity", { entity })).outcome,
                ).toBe("not_found");
            }
        });

        it("gives a service caller the Organization's names alone", async () => {
            const jan = (await call(service(), "get_entity", {
                entity: ids.orgJan,
            })) as EntityOut;
            expect(jan.other_names).toEqual([]);
            for (const entity of [ids.alicePetra, ids.orion, "Kestrel Labs"]) {
                expect(
                    (await failure(service(), "get_entity", { entity }))
                        .outcome,
                ).toBe("not_found");
            }
            expect(
                (await call(service(), "get_entity", { entity: "Atlant" })).id,
            ).toBe(ids.atlas);
        });

        it("lists at most five visible candidates for an ambiguous name", async () => {
            const error = await failure(alice(), "get_entity", {
                entity: "Martin",
            });
            expect(error.message).toBe("Ambiguous name");
            const { candidates } = error.details as {
                candidates: { id: string; type: string }[];
            };
            expect(candidates.length).toBeGreaterThan(1);
            expect(candidates.length).toBeLessThanOrEqual(5);
            expect(candidates.map((c) => c.id)).not.toContain(ids.bobMartin);
        });
    });

    describe("get_facts", () => {
        const facts = async (
            caller: McpCaller,
            args: Record<string, unknown>,
        ) =>
            ((await call(caller, "get_facts", args)) as { facts: FactOut[] })
                .facts;

        it("names both sides, without quotes for a knowledge-only caller", async () => {
            const about = await facts(alice(), { entity: "Jan Novotný" });
            expect(about.map((fact) => fact.id).sort()).toEqual(
                [ids.factLeads, ids.factWorksFor, ids.factRole].sort(),
            );
            const leads = about.find((fact) => fact.id === ids.factLeads);
            expect(leads).toEqual({
                id: ids.factLeads,
                subject: {
                    id: ids.orgJan,
                    kind: "person",
                    name: "Jan Novotný",
                },
                relation: "leads",
                object: { id: ids.orion, kind: "entity", name: "Orion" },
                scope: "personal",
                origin: "manual",
            });
            expect(
                about.find((fact) => fact.id === ids.factRole)?.object,
            ).toEqual({ literal: "Sales lead" });
            for (const fact of about)
                expect(fact).not.toHaveProperty("evidence");
            expect(
                (
                    await facts(alice(), {
                        entity: ids.orgJan,
                        relation: "works_for",
                    })
                ).map((fact) => fact.id),
            ).toEqual([ids.factWorksFor]);
            expect(
                (await failure(alice(), "get_facts", { entity: ids.bobKarel }))
                    .outcome,
            ).toBe("not_found");
        });

        it("quotes readable recordings with transcripts:read, three at most", async () => {
            const about = await facts(
                alice(["knowledge:read", "transcripts:read"]),
                { entity: ids.orgJan },
            );
            const worksFor = about.find((fact) => fact.id === ids.factWorksFor);
            expect(worksFor?.evidence).toEqual([
                {
                    recording_id: "r4",
                    kind: "audio",
                    url: "https://riffado.example.com/dashboard?recording=r4&view=org",
                    start_ms: 500,
                    quote: "Q-r4",
                    quoted: false,
                },
                {
                    recording_id: "r1",
                    kind: "audio",
                    url: "https://riffado.example.com/dashboard?recording=r1",
                    start_ms: 100,
                    quote: "Q-r1",
                    quoted: false,
                },
                {
                    recording_id: "r3",
                    kind: "audio",
                    url: "https://riffado.example.com/dashboard?recording=r3&view=org",
                    start_ms: 100,
                    quote: "Q-r3-a",
                    quoted: false,
                },
            ]);
            expect(
                about.find((fact) => fact.id === ids.factLeads)?.evidence,
            ).toMatchObject([{ recording_id: "r1", quote: "Q-leads" }]);
            expect(
                about.find((fact) => fact.id === ids.factRole)?.evidence,
            ).toEqual([]);
            expect(JSON.stringify(about)).not.toContain("Q-r2-bob");
        });

        it("gives a service caller the Organization's facts and shared quotes", async () => {
            const plain = await facts(service(), { entity: "Jan Novotný" });
            expect(plain.map((fact) => fact.id).sort()).toEqual(
                [ids.factWorksFor, ids.factRole].sort(),
            );
            for (const fact of plain)
                expect(fact).not.toHaveProperty("evidence");

            const quoted = await facts(
                service(["knowledge:read", "transcripts:read"]),
                { entity: ids.orgJan, relation: "works_for" },
            );
            expect(quoted[0]?.evidence?.map((piece) => piece.quote)).toEqual([
                "Q-r4",
                "Q-r3-a",
                "Q-r3-b",
            ]);
        });
    });

    describe("list_mishearings", () => {
        const list = async (caller: McpCaller, args: Record<string, unknown>) =>
            (await call(caller, "list_mishearings", args)) as {
                items: MishearingOut[];
                next_cursor: string | null;
            };

        it("lists taught heard-as forms and correct corrections, without positions", async () => {
            const { items, next_cursor } = await list(alice(), {});
            expect(next_cursor).toBeNull();
            expect(items).toEqual([
                {
                    heard: "Atlant",
                    replacement: "Atlas",
                    target: {
                        id: ids.atlas,
                        kind: "entity",
                        type: "project",
                        name: "Atlas",
                    },
                    language: "en",
                    provider: "openai",
                    sources: ["heard_as", "correction"],
                    corrections: [{ id: expect.any(String), scope: "org" }],
                },
                {
                    heard: "Novák",
                    replacement: "Novotný",
                    target: {
                        id: ids.orgJan,
                        kind: "person",
                        type: "person",
                        name: "Jan Novotný",
                    },
                    language: "cs",
                    provider: "openai",
                    sources: ["heard_as", "correction"],
                    corrections: [
                        { id: expect.any(String), scope: "personal" },
                    ],
                },
                {
                    heard: "Orijon",
                    replacement: "Orion",
                    target: {
                        id: ids.orion,
                        kind: "entity",
                        type: "project",
                        name: "Orion",
                    },
                    language: "cs",
                    provider: "openai",
                    sources: ["correction"],
                    corrections: [
                        { id: expect.any(String), scope: "personal" },
                    ],
                },
            ]);
        });

        it("filters by entity, words and language", async () => {
            const heard = async (args: Record<string, unknown>) =>
                (await list(alice(), args)).items.map((item) => item.heard);
            expect(await heard({ entity: "Atlas" })).toEqual(["Atlant"]);
            expect(await heard({ text: "novak" })).toEqual(["Novák"]);
            expect(await heard({ language: "cs" })).toEqual([
                "Novák",
                "Orijon",
            ]);
            expect(await heard({ language: "en-US" })).toEqual(["Atlant"]);
            const filtered = await list(alice(), { entity: "Jan Novotný" });
            expect(filtered).toMatchObject({
                resolved: { id: ids.orgJan, matched_by: "exact" },
            });
        });

        it("counts reading the correction libraries as a search", async () => {
            allowScan.mockClear();
            await list(alice(), {});
            expect(allowScan).toHaveBeenCalledTimes(1);
            allowScan.mockResolvedValueOnce(false);
            expect(
                await failure(alice(), "list_mishearings", {}),
            ).toMatchObject({
                message: "Too many searches; retry in a minute",
                outcome: "denied",
            });
        });

        it("pages a vocabulary 200 at a time", async () => {
            const bob = userCaller(
                BOB,
                "bob@example.test",
                ["knowledge:read"],
                orgUserId,
            );
            await insertRecording(db(), { id: "rc-vocabulary", userId: BOB });
            const transcriptionId = await insertTranscript(
                db(),
                "rc-vocabulary",
                BOB,
            );
            await db()
                .insert(transcriptCorrections)
                .values(
                    Array.from({ length: 120 }, (_, index) => {
                        const heard = `Orijon ${String(index).padStart(3, "0")}`;
                        return {
                            userId: BOB,
                            transcriptionId,
                            transcriptRevision: 0,
                            turnIndex: 0,
                            charStart: index * 10,
                            charEnd: index * 10 + 5,
                            heard: encryptText(heard),
                            heardHmac: domainLookupHash(
                                "correction-heard",
                                heard,
                            ),
                            kind: "correct" as const,
                            targetEntityId: ids.bobsOrion,
                            replacement: encryptText("Orion"),
                        };
                    }),
                );
            knowledgeStore().invalidateAll();
            const { items, next_cursor } = await list(bob, {
                text: "orijon",
            });
            expect(items).toHaveLength(120);
            expect(next_cursor).toBeNull();
        });

        it("gives a service caller the Organization's library alone", async () => {
            const { items } = await list(service(), {});
            expect(items.map((item) => item.heard)).toEqual(["Atlant"]);
            expect(
                (
                    await failure(service(), "list_mishearings", {
                        entity: "Orion",
                    })
                ).outcome,
            ).toBe("not_found");
        });
    });

    describe("over MCP", () => {
        async function connect(caller: McpCaller) {
            const server = buildMcpServer(KNOWLEDGE_TOOLS, caller, null);
            const [clientSide, serverSide] =
                InMemoryTransport.createLinkedPair();
            await server.connect(serverSide);
            const client = new Client({ name: "test", version: "1" });
            await client.connect(clientSide);
            return {
                client,
                close: async () => {
                    await client.close();
                    await server.close();
                },
            };
        }

        it("lists the knowledge tools and answers within their schemas", async () => {
            const session = await connect(
                service(["knowledge:read", "transcripts:read"]),
            );
            try {
                const { tools } = await session.client.listTools();
                expect(tools.map((listed) => listed.name)).toEqual([
                    "list_types",
                    "list_knowledge",
                    "find_knowledge",
                    "get_entity",
                    "get_facts",
                    "get_relation_facts",
                    "list_mishearings",
                ]);
                for (const [name, args] of [
                    ["list_types", {}],
                    ["list_knowledge", { type: "organization" }],
                    ["find_knowledge", { text: "Atlas" }],
                    ["get_entity", { entity: "Jan Novotný" }],
                    ["get_facts", { entity: ids.orgJan }],
                    [
                        "get_relation_facts",
                        { relation: "works_for", target: "leads" },
                    ],
                    ["list_mishearings", {}],
                ] as const) {
                    const result = (await session.client.callTool({
                        name,
                        arguments: args,
                    })) as CallToolResult;
                    expect(result.isError, name).toBeFalsy();
                    expect(result.structuredContent, name).toBeDefined();
                }
                const facts = (await session.client.callTool({
                    name: "get_facts",
                    arguments: { entity: ids.orgJan, relation: "works_for" },
                })) as CallToolResult;
                expect(
                    (facts.structuredContent as { facts: FactOut[] }).facts[0]
                        ?.evidence,
                ).toHaveLength(3);

                const ambiguous = (await session.client.callTool({
                    name: "get_entity",
                    arguments: { entity: "Martin" },
                })) as CallToolResult;
                expect(ambiguous.isError).toBe(true);
                const [first] = ambiguous.content;
                expect(first?.type === "text" ? first.text : "").toContain(
                    "Ambiguous name",
                );
            } finally {
                await session.close();
            }
        });

        it("hides the tools from a caller without knowledge:read", async () => {
            const session = await connect(alice(["transcripts:read"]));
            try {
                expect((await session.client.listTools()).tools).toEqual([]);
            } finally {
                await session.close();
            }
        });
    });

    describe("reading for a curator", () => {
        const READ_RECORDINGS: McpRole[] = [
            "knowledge:read",
            "transcripts:read",
        ];
        let engages = "";
        let collects = "";
        let hobbyCopy = "";

        interface Counts {
            personal: number;
            org: number;
        }
        interface TypesOut {
            entity_types: {
                key: string;
                origin: string;
                adopted_as: string | null;
                items: Counts;
            }[];
            relation_types: {
                key: string;
                layer: string;
                origin: string;
                cardinality: string;
                facts: Counts;
                learn_proposes: boolean;
            }[];
        }
        interface RelationFacts {
            relation: { key: string; label: string };
            target?: {
                key: string;
                label: string;
                cardinality: string;
                takes_relation: boolean;
                misfits: number;
                crowded_subjects: number;
            };
            total: number;
            facts: (FactOut & { misfit?: string | null })[];
            next_cursor: string | null;
        }
        interface UsedItem extends Item {
            facts: number;
            other_names: number;
            recordings: number | null;
            mails: number | null;
            last_used: string | null;
        }

        const readTypes = async (caller: McpCaller) => {
            const types = (await call(
                caller,
                "list_types",
            )) as unknown as TypesOut;
            return {
                entity: new Map(
                    types.entity_types.map((type) => [type.key, type]),
                ),
                relation: new Map(
                    types.relation_types.map((type) => [type.key, type]),
                ),
            };
        };
        const relationFacts = async (
            caller: McpCaller,
            args: Record<string, unknown>,
        ) =>
            (await call(
                caller,
                "get_relation_facts",
                args,
            )) as unknown as RelationFacts;
        const used = async (caller: McpCaller, args: Record<string, unknown>) =>
            (
                (await call(caller, "list_knowledge", args)) as unknown as {
                    items: UsedItem[];
                }
            ).items;
        const usedOne = async (
            caller: McpCaller,
            type: string,
            id: string | undefined,
        ) => (await used(caller, { type })).find((item) => item.id === id);

        beforeAll(async () => {
            engages = await createOrgType(orgUserId, {
                kind: "relation",
                label: "engages with",
                subjectTypes: ["person", "organization"],
                objectTypes: ["organization", "project"],
                objectKind: "entity",
                cardinality: "many",
            });
            collects = await createPrivateType(BOB, {
                kind: "relation",
                label: "collects",
                subjectTypes: ["person"],
                objectTypes: ["project"],
                objectKind: "entity",
                cardinality: "many",
            });
            hobbyCopy = await createOrgType(orgUserId, {
                kind: "entity",
                label: "Pastime",
            });
            await db()
                .update(knowledgeEntityTypes)
                .set({ adoptedFromShare: true })
                .where(eq(knowledgeEntityTypes.key, hobbyCopy));
            await db()
                .update(knowledgeEntityTypes)
                .set({ adoptedAsKey: hobbyCopy })
                .where(eq(knowledgeEntityTypes.key, privateTypeKey));

            const engaged = async (
                userId: string,
                subject: { personId: string } | { entityId: string },
                entityId: string | undefined,
            ) =>
                confirmManualFact(userId, {
                    subject,
                    relationKey: engages,
                    object: { entityId: entityId ?? "" },
                });
            const jan = { personId: ids.orgJan ?? "" };
            ids.engagedLumen = await engaged(orgUserId, jan, ids.lumen);
            ids.engagedAtlas = await engaged(orgUserId, jan, ids.atlas);
            ids.engagedByLumen = await engaged(
                orgUserId,
                { entityId: ids.lumen ?? "" },
                ids.atlas,
            );
            ids.engagedOrion = await engaged(ALICE, jan, ids.orion);
            // What only Bob knows, said in a recording everybody reads.
            ids.engagedByBob = await engaged(BOB, jan, ids.bobsOrion);
            const said = async (
                factId: string,
                scope: string,
                recordingId: string,
                quote: string,
                status?: "wording_changed",
            ) => {
                const [transcript] = await db()
                    .select({ id: transcriptions.id })
                    .from(transcriptions)
                    .where(eq(transcriptions.recordingId, recordingId));
                await addEvidence(
                    factId,
                    scope,
                    recordingId,
                    transcript?.id ?? "",
                    200,
                    quote,
                    status,
                );
            };
            await said(ids.engagedByBob, BOB, "rc2", "Q-bob-private");
            await db()
                .update(knowledgeFacts)
                .set({ earlierWordings: storedWordings(["consults for"]) })
                .where(eq(knowledgeFacts.id, ids.engagedLumen));
            await said(ids.engagedLumen, orgUserId, "rc2", "Q-engaged");
            await said(
                ids.engagedAtlas,
                orgUserId,
                "r4",
                "Q-reworded",
                "wording_changed",
            );
            await confirmManualFact(BOB, {
                subject: { personId: ids.bobKarel ?? "" },
                relationKey: collects,
                object: { entityId: ids.bobsOrion ?? "" },
            });

            // Martin A speaks in what Alice reads, in what she does not,
            // in a deleted recording, and in one where he is only guessed.
            const speaks = async (
                recordingId: string,
                userId: string,
                {
                    shared = false,
                    deleted = false,
                    status = "confirmed" as "confirmed" | "suggested",
                    day = 1,
                },
            ) => {
                await insertRecording(db(), {
                    id: recordingId,
                    userId,
                    startTime: new Date(Date.UTC(2026, 9, day, 10)),
                });
                if (shared) await shareRecording(db(), recordingId, orgUserId);
                const transcriptionId = await insertTranscript(
                    db(),
                    recordingId,
                    userId,
                );
                for (const label of ["speaker_0", "speaker_1"])
                    await attributeSpeaker(db(), {
                        userId,
                        transcriptionId,
                        label,
                        personId: ids.martinA ?? "",
                        status,
                    });
                if (deleted)
                    await db()
                        .update(chatterItems)
                        .set({ deletedAt: new Date() })
                        .where(eq(chatterItems.id, recordingId));
            };
            await speaks("s-own", ALICE, { day: 1 });
            await speaks("s-shared", BOB, { shared: true, day: 2 });
            await speaks("s-bob", BOB, { day: 3 });
            await speaks("s-deleted", ALICE, { deleted: true, day: 4 });
            await speaks("s-guess", ALICE, { status: "suggested", day: 5 });

            knowledgeStore().invalidateAll();
        }, 60_000);

        it("says where a type comes from, how often it is used and what Learn proposes", async () => {
            const types = await readTypes(alice());
            expect(types.entity.get("project")).toMatchObject({
                origin: "built_in",
                adopted_as: null,
                items: { personal: 1, org: 1 },
            });
            expect(types.entity.get(orgTypeKey)).toMatchObject({
                origin: "curated",
                items: { personal: 0, org: 1 },
            });
            expect(types.entity.get(hobbyCopy)).toMatchObject({
                origin: "from_share",
                items: { personal: 0, org: 0 },
            });
            expect(types.entity.get(privateTypeKey)).toMatchObject({
                origin: "own",
                adopted_as: hobbyCopy,
                items: { personal: 1, org: 0 },
            });
            expect(types.relation.get("works_for")).toMatchObject({
                layer: "core",
                origin: "built_in",
                cardinality: "one",
                facts: { personal: 0, org: 1 },
                learn_proposes: true,
            });
            expect(types.relation.get("part_of")?.learn_proposes).toBe(false);
            expect(types.relation.get(engages)).toMatchObject({
                layer: "org",
                origin: "curated",
                cardinality: "many",
                facts: { personal: 1, org: 3 },
                learn_proposes: true,
            });
        });

        it("does not let Learn propose a relation a share brought", async () => {
            const marked = (adoptedFromShare: boolean) =>
                db()
                    .update(knowledgeRelationTypes)
                    .set({ adoptedFromShare })
                    .where(eq(knowledgeRelationTypes.key, engages));
            await marked(true);
            try {
                const types = await readTypes(service());
                expect(types.relation.get(engages)).toMatchObject({
                    origin: "from_share",
                    learn_proposes: false,
                });
            } finally {
                await marked(false);
            }
        });

        it("tells nobody about another user's private types and facts", async () => {
            for (const caller of [alice(), service()]) {
                const types = await readTypes(caller);
                expect(types.relation.has(collects)).toBe(false);
                expect(
                    (
                        await failure(caller, "get_relation_facts", {
                            relation: collects,
                        })
                    ).message,
                ).toBe(
                    (
                        await failure(caller, "get_relation_facts", {
                            relation: "no_such_relation",
                        })
                    ).message,
                );
                expect(
                    (
                        await failure(caller, "get_relation_facts", {
                            relation: "works_for",
                            target: collects,
                        })
                    ).outcome,
                ).toBe("not_found");
            }
            const shared = await readTypes(service());
            expect(shared.relation.get(engages)?.facts).toEqual({
                personal: 0,
                org: 3,
            });
            expect(shared.entity.get("project")?.items).toEqual({
                personal: 0,
                org: 1,
            });
        });

        it("reads a relation's facts, and none of another user's", async () => {
            const read = await relationFacts(alice(), { relation: engages });
            expect(read.relation).toEqual({
                key: engages,
                label: "engages with",
            });
            expect(read).not.toHaveProperty("target");
            expect(read.total).toBe(4);
            expect(read.next_cursor).toBeNull();
            expect(read.facts.map((fact) => fact.id).sort()).toEqual(
                [
                    ids.engagedLumen,
                    ids.engagedAtlas,
                    ids.engagedByLumen,
                    ids.engagedOrion,
                ].sort(),
            );
            for (const fact of read.facts) {
                expect(fact).not.toHaveProperty("evidence");
                expect(fact).not.toHaveProperty("misfit");
                expect(fact.earlier_wordings).toEqual(
                    fact.id === ids.engagedLumen ? ["consults for"] : undefined,
                );
            }
            const { facts: aboutJan } = (await call(alice(), "get_facts", {
                entity: ids.orgJan,
                relation: engages,
            })) as unknown as RelationFacts;
            expect(
                aboutJan.find((fact) => fact.id === ids.engagedLumen)
                    ?.earlier_wordings,
            ).toEqual(["consults for"]);
            const personal = await relationFacts(alice(), {
                relation: engages,
                scope: "personal",
            });
            expect(personal.facts.map((fact) => fact.id)).toEqual([
                ids.engagedOrion,
            ]);
            expect(personal.total).toBe(1);
            expect(
                (await relationFacts(service(), { relation: engages })).total,
            ).toBe(3);

            const quoted = await relationFacts(alice(READ_RECORDINGS), {
                relation: engages,
            });
            expect(
                quoted.facts.find((fact) => fact.id === ids.engagedLumen)
                    ?.evidence,
            ).toMatchObject([{ recording_id: "rc2", quote: "Q-engaged" }]);
            expect(JSON.stringify(quoted)).not.toContain("Q-bob-private");
        });

        it("compares a relation with the one that could replace it", async () => {
            const narrow = await relationFacts(alice(), {
                relation: engages,
                target: "works_for",
            });
            expect(narrow.target).toEqual({
                key: "works_for",
                label: "works for",
                cardinality: "one",
                takes_relation: false,
                misfits: 3,
                crowded_subjects: 0,
            });
            expect(
                narrow.facts.map((fact) => [fact.id, fact.misfit]).slice(0, 3),
            ).toEqual(
                expect.arrayContaining([
                    [ids.engagedAtlas, "object"],
                    [ids.engagedOrion, "object"],
                    [ids.engagedByLumen, "subject"],
                ]),
            );
            expect(narrow.facts[3]).toMatchObject({
                id: ids.engagedLumen,
                misfit: null,
            });

            const text = await relationFacts(alice(), {
                relation: "has_role",
                target: "works_for",
            });
            expect(text.target).toMatchObject({
                takes_relation: false,
                misfits: 1,
            });
            expect(text.facts[0]?.misfit).toBe("object_kind");

            const wide = await relationFacts(alice(), {
                relation: "works_for",
                target: engages,
            });
            expect(wide.target).toMatchObject({
                takes_relation: true,
                misfits: 0,
                cardinality: "many",
            });
            expect(wide.facts.map((fact) => fact.misfit)).toEqual([null]);
        });

        it("counts who would have several values where the target keeps one", async () => {
            const second = (
                await createEntity(orgUserId, {
                    typeKey: "organization",
                    name: "Second Employer",
                })
            ).id;
            const others = await Promise.all(
                [ids.lumen, second].map((entityId) =>
                    confirmManualFact(orgUserId, {
                        subject: { personId: ids.martinE ?? "" },
                        relationKey: engages,
                        object: { entityId: entityId ?? "" },
                    }),
                ),
            );
            const newEmployer = await confirmManualFact(orgUserId, {
                subject: { personId: ids.martinF ?? "" },
                relationKey: engages,
                object: { entityId: second },
            });
            await confirmManualFact(orgUserId, {
                subject: { personId: ids.martinF ?? "" },
                relationKey: "works_for",
                object: { entityId: ids.lumen ?? "" },
            });
            knowledgeStore().invalidateAll();
            const merged = await relationFacts(service(), {
                relation: engages,
                target: "works_for",
            });
            // Martin E by two facts of the relation, Martin F with the target's own.
            expect(merged.target?.crowded_subjects).toBe(2);
            expect(merged.facts.map((fact) => fact.id)).toEqual(
                expect.arrayContaining([...others, newEmployer]),
            );
            expect(
                (
                    await relationFacts(service(), {
                        relation: engages,
                        target: "contact_for",
                    })
                ).target?.crowded_subjects,
            ).toBe(0);
        });

        it("pages a relation's facts and counts them all", async () => {
            const terms = (
                (await call(service(), "list_knowledge", {
                    type: "term",
                })) as { items: Item[]; next_cursor: string }
            ).items;
            for (const term of terms)
                await confirmManualFact(orgUserId, {
                    subject: { entityId: term.id },
                    relationKey: "is_a",
                    object: {
                        entityId:
                            (term === terms[0] ? terms[1] : terms[0])?.id ?? "",
                    },
                });
            await confirmManualFact(orgUserId, {
                subject: { entityId: ids.lumen ?? "" },
                relationKey: "is_a",
                object: { entityId: terms[0]?.id ?? "" },
            });
            knowledgeStore().invalidateAll();
            const first = await relationFacts(service(), { relation: "is_a" });
            expect(first.facts).toHaveLength(50);
            expect(first.total).toBe(51);
            const second = await relationFacts(service(), {
                relation: "is_a",
                cursor: first.next_cursor,
            });
            expect(second.facts).toHaveLength(1);
            expect(second.total).toBe(51);
            expect(second.next_cursor).toBeNull();
            expect(
                new Set(
                    [...first.facts, ...second.facts].map((fact) => fact.id),
                ).size,
            ).toBe(51);
        });

        it("counts each readable recording that names a person or thing once", async () => {
            // Confirmed speaker in two readable recordings; two labels each.
            expect(
                await usedOne(alice(READ_RECORDINGS), "person", ids.martinA),
            ).toMatchObject({
                recordings: 2,
                mails: null,
                last_used: "2026-10-02T10:00:00.000Z",
            });
            expect(
                await usedOne(service(READ_RECORDINGS), "person", ids.martinA),
            ).toMatchObject({ recordings: 1 });

            // Facts and corrections: r1, r3, r4, rc1 and rc2, the last only
            // through the Organization's fact.
            expect(
                await usedOne(alice(READ_RECORDINGS), "person", ids.orgJan),
            ).toMatchObject({
                facts: 6,
                other_names: 2,
                recordings: 5,
                last_used: "2026-09-06T10:00:00.000Z",
            });
            expect(
                await usedOne(alice(READ_RECORDINGS), "person", ids.martinB),
            ).toMatchObject({ facts: 0, recordings: 0, last_used: null });
        });

        it("counts a thing's recordings as the entity filter lists them", async () => {
            const listRecordings = RECORDING_TOOLS.find(
                (candidate) => candidate.name === "list_recordings",
            );
            if (!listRecordings) throw new Error("no list_recordings");
            const total = async (caller: McpCaller) => {
                let sum = 0;
                for (const type of ["organization", "project", orgTypeKey])
                    for (const item of await used(caller, { type })) {
                        const listed = (await listRecordings.run(
                            { caller, touched: [] },
                            { entity: item.id },
                        )) as { recordings: { id: string }[] };
                        expect(item.recordings, item.name).toBe(
                            listed.recordings.length,
                        );
                        sum += listed.recordings.length;
                    }
                return sum;
            };
            const before = await total(service(READ_RECORDINGS));
            expect(before).toBeGreaterThan(0);

            // Bob put a word right for himself before he shared the recording.
            const turns: TranscriptTurn[] = [
                {
                    speaker: "speaker_0",
                    startMs: 0,
                    endMs: 3_000,
                    text: "Atlass is late.",
                },
            ];
            await insertRecording(db(), { id: "rc5", userId: BOB });
            const rc5 = await writeTranscript(BOB, "rc5", turns, "en");
            await acceptCorrection({
                userId: BOB,
                transcriptionId: rc5.id,
                revision: rc5.revision,
                actorUserId: BOB,
                orgUserId,
                anchor: anchor(turns, 0, "Atlass"),
                kind: "correct",
                target: { entityId: ids.atlas },
                replacement: "Atlas",
                preTicked: true,
            });
            await shareRecording(db(), "rc5", orgUserId);
            expect(await total(service(READ_RECORDINGS))).toBe(before);
            await total(alice(READ_RECORDINGS));
        });

        it.each([
            "a person",
            "a restricted folder",
        ])("does not tell what the owner's own correction points at in a recording got from %s", async (from) => {
            const id = from === "a person" ? "rc-person" : "rc-restricted";
            const turns: TranscriptTurn[] = [
                {
                    speaker: "speaker_0",
                    startMs: 0,
                    endMs: 3_000,
                    text: "The project is late.",
                },
            ];
            await insertRecording(db(), { id, userId: BOB });
            const transcript = await writeTranscript(BOB, id, turns, "en");
            await acceptCorrection({
                userId: BOB,
                transcriptionId: transcript.id,
                revision: transcript.revision,
                actorUserId: BOB,
                orgUserId,
                anchor: anchor(turns, 0, "The project"),
                kind: "link",
                target: { entityId: ids.atlas },
            });
            await attributeSpeaker(db(), {
                userId: BOB,
                transcriptionId: transcript.id,
                label: "speaker_0",
                personId: ids.martinC ?? "",
            });
            const counts = async (caller: McpCaller) => [
                (await usedOne(caller, "project", ids.atlas))?.recordings,
                (await usedOne(caller, "person", ids.martinC))?.recordings,
            ];
            const [atlas = 0, martin = 0] = await counts(
                alice(READ_RECORDINGS),
            );
            const shared = await counts(service(READ_RECORDINGS));
            if (from === "a person") {
                await db().insert(itemShares).values({
                    userId: BOB,
                    receiverUserId: ALICE,
                    itemId: id,
                    state: "accepted",
                    respondedAt: new Date(),
                });
            } else {
                const [folder] = await db()
                    .insert(recordingFolders)
                    .values({
                        userId: orgUserId,
                        name: "Restricted",
                        nameHash: "d".repeat(64),
                        kind: "custom",
                        restrictedAt: new Date(),
                    })
                    .returning({ id: recordingFolders.id });
                const folderId = folder?.id ?? "";
                await db()
                    .insert(restrictedFolderMembers)
                    .values({ folderId, userId: ALICE });
                await db().insert(recordingFolderAssignments).values({
                    userId: BOB,
                    itemId: id,
                    folderId,
                    withheld: true,
                });
            }
            // She reads it and who speaks in it, but not Bob's link.
            expect(await counts(alice(READ_RECORDINGS))).toEqual([
                atlas,
                (martin ?? 0) + 1,
            ]);
            const listRecordings = RECORDING_TOOLS.find(
                (candidate) => candidate.name === "list_recordings",
            );
            const named = (await listRecordings?.run(
                { caller: alice(READ_RECORDINGS), touched: [] },
                { entity: ids.atlas },
            )) as { recordings: { id: string }[] };
            expect(named.recordings.map((row) => row.id)).not.toContain(id);
            expect(await counts(service(READ_RECORDINGS))).toEqual(shared);
            const bob = userCaller(
                BOB,
                "bob@example.test",
                READ_RECORDINGS,
                orgUserId,
            );
            expect(
                (await usedOne(bob, "project", ids.atlas))?.recordings,
            ).toBeGreaterThan(atlas ?? 0);
        });

        it("counts a recording once for all its transcripts", async () => {
            const martin = () =>
                usedOne(alice(READ_RECORDINGS), "person", ids.martinD);
            await insertRecording(db(), { id: "two-a", userId: ALICE });
            const first = await insertTranscript(db(), "two-a", ALICE);
            await attributeSpeaker(db(), {
                userId: ALICE,
                transcriptionId: first,
                label: "speaker_0",
                personId: ids.martinD ?? "",
            });
            expect((await martin())?.recordings).toBe(1);
            const [second] = await db()
                .insert(transcriptions)
                .values({
                    recordingId: "two-a",
                    userId: ALICE,
                    text: encryptText("Hello."),
                    provider: "plaud",
                    model: "plaud",
                    source: "plaud",
                })
                .returning({ id: transcriptions.id });
            await attributeSpeaker(db(), {
                userId: ALICE,
                transcriptionId: second?.id ?? "",
                label: "speaker_0",
                personId: ids.martinD ?? "",
            });
        });

        it.each([
            ["a speaker", "transcript"],
            ["a speaker", "row"],
            ["a correction", "transcript"],
            ["evidence", "row"],
        ])("does not count %s whose %s is stored under the wrong owner", async (what, wrong) => {
            const uses = async () =>
                (await usedOne(alice(READ_RECORDINGS), "person", ids.martinE))
                    ?.recordings;
            const before = await uses();
            const id = `stray-${what}-${wrong}`.replaceAll(" ", "-");
            await insertRecording(db(), { id, userId: ALICE });
            const transcriptionId = await insertTranscript(
                db(),
                id,
                wrong === "transcript" ? BOB : ALICE,
            );
            const userId = wrong === "row" ? BOB : ALICE;
            const personId = ids.martinE ?? "";
            if (what === "a speaker") {
                await db().insert(transcriptSpeakers).values({
                    userId,
                    transcriptionId,
                    label: "speaker_0",
                    personId,
                    source: "user",
                    status: "confirmed",
                });
            } else if (what === "a correction") {
                await db()
                    .insert(transcriptCorrections)
                    .values({
                        userId,
                        transcriptionId,
                        transcriptRevision: 0,
                        turnIndex: 0,
                        charStart: 0,
                        charEnd: 5,
                        heard: encryptText("Hello"),
                        heardHmac: domainLookupHash(
                            "correction-heard",
                            "Hello",
                        ),
                        kind: "link",
                        targetPersonId: personId,
                    });
            } else {
                const [fact] = await db()
                    .select({ id: knowledgeFacts.id })
                    .from(knowledgeFacts)
                    .where(
                        and(
                            eq(knowledgeFacts.subjectPersonId, personId),
                            eq(knowledgeFacts.userId, orgUserId),
                        ),
                    )
                    .limit(1);
                await addEvidence(
                    fact?.id ?? "",
                    userId,
                    id,
                    transcriptionId,
                    0,
                    "Hello.",
                );
            }
            expect(await uses()).toBe(before);
        });

        it("counts a spelling once, however many corrections taught it", async () => {
            const names = async () => [
                (await usedOne(alice(), "project", ids.atlas))?.other_names,
                (
                    (await call(alice(), "get_entity", {
                        entity: ids.atlas,
                    })) as { other_names: unknown[] }
                ).other_names.length,
            ];
            const [before = 0] = await names();
            const corrections = await db()
                .select({ id: transcriptCorrections.id })
                .from(transcriptCorrections)
                .where(eq(transcriptCorrections.targetEntityId, ids.atlas))
                .limit(2);
            expect(corrections).toHaveLength(2);
            for (const correction of corrections)
                await db()
                    .insert(knowledgeAliases)
                    .values({
                        userId: orgUserId,
                        entityId: ids.atlas,
                        text: encryptText("Attlas"),
                        textHmac: domainLookupHash("alias", "Attlas"),
                        kind: "heard_as",
                        language: "en",
                        correctionId: correction.id,
                    });
            knowledgeStore().invalidateAll();
            expect(await names()).toEqual([before + 1, before + 1]);
        });

        it("pages a list sorted by use without losing what is used alike", async () => {
            for (const sort of ["most_used", "least_used"]) {
                const seen: string[] = [];
                let cursor: string | undefined;
                do {
                    const page = (await call(
                        service(READ_RECORDINGS),
                        "list_knowledge",
                        { type: "term", sort, cursor },
                    )) as { items: Item[]; next_cursor: string | null };
                    seen.push(...page.items.map((item) => item.id));
                    cursor = page.next_cursor ?? undefined;
                } while (cursor);
                expect(seen).toHaveLength(55);
                expect(new Set(seen).size).toBe(55);
            }
        });

        it("never counts what only another user's private fact says", async () => {
            const jan = () =>
                usedOne(service(READ_RECORDINGS), "person", ids.orgJan);
            expect((await jan())?.recordings).toBe(3);
            await db()
                .delete(knowledgeFactEvidence)
                .where(
                    eq(
                        knowledgeFactEvidence.factId,
                        ids.engagedLumen ?? "missing",
                    ),
                );
            expect((await jan())?.recordings).toBe(2);
        });

        it("counts recordings for a client that may list them, whatever opens the list", async () => {
            for (const role of [
                "transcripts:read",
                "summaries:read",
                "tasks:read",
            ] as const)
                expect(
                    (
                        await usedOne(
                            alice(["knowledge:read", role]),
                            "person",
                            ids.martinA,
                        )
                    )?.recordings,
                ).toBe(2);
            expect(
                await usedOne(
                    alice(["knowledge:read", "mail:read"]),
                    "person",
                    ids.martinA,
                ),
            ).toMatchObject({ recordings: null, mails: 0, last_used: null });
        });

        it("sorts by use, by facts where nothing is said more often", async () => {
            const most = await used(alice(READ_RECORDINGS), {
                type: "person",
                sort: "most_used",
            });
            expect(most[0]?.id).toBe(ids.orgJan);
            const least = await used(alice(READ_RECORDINGS), {
                type: "person",
                sort: "least_used",
            });
            expect(least.at(-1)?.id).toBe(ids.orgJan);
            expect(least[0]).toMatchObject({ recordings: 0, facts: 0 });
            const uses = least.map((item) => item.recordings ?? 0);
            expect(uses).toEqual([...uses].sort((a, b) => a - b));
            expect(new Set(uses).size).toBeGreaterThan(2);

            const byFacts = await used(alice(), {
                type: "organization",
                sort: "most_used",
            });
            expect(byFacts[0]?.id).toBe(ids.lumen);
            expect(byFacts.at(-1)?.id).toBe(ids.kestrel);
            const facts = byFacts.map((item) => item.facts);
            expect(facts).toEqual([...facts].sort((a, b) => b - a));
        });
    });
});
