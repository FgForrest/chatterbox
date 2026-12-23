import type { Readable } from "node:stream";
import { eq } from "drizzle-orm";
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
import { POST as mergeEntity } from "@/app/api/knowledge/entities/[id]/route";
import { POST as keepApart } from "@/app/api/knowledge/organization-twins/route";
import { POST as mergePerson } from "@/app/api/people/[id]/route";
import {
    almanacDuplicateDismissals,
    knowledgeAliases,
    knowledgeEntities,
    knowledgeEntityTypes,
    people,
    users,
} from "@/db/schema";
import { decryptText, encryptText } from "@/lib/encryption/fields";
import { buildAndUploadExportArchive } from "@/lib/export/build-archive";
import { createEntity, getEntity } from "@/lib/knowledge/entities";
import { knowledgeStore } from "@/lib/knowledge/knowledge-loader";
import { domainLookupHash } from "@/lib/knowledge/lookup-hash";
import { foldOrganizationTwins } from "@/lib/knowledge/organization-twin-sweep";
import { organizationTwins } from "@/lib/knowledge/organization-twins";
import { createPerson, getPerson } from "@/lib/knowledge/people";
import { seedCoreVocabulary } from "@/lib/knowledge/vocabulary";
import type { StorageProvider } from "@/lib/storage/types";
import {
    createMigratedTestDatabase,
    getTestDatabaseUrl,
    type TestPostgresDatabase,
} from "@/tests/integration/postgres";

const { dbRef, dbProxy, mockEnv } = vi.hoisted(() => {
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
            ORG_ACCOUNT_PASSWORD: undefined as string | undefined,
            AUTHZ_MODE: "local",
            ENCRYPTION_KEY:
                "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
            BETTER_AUTH_SECRET: "test-secret-test-secret-test-secret-00",
            DATABASE_URL: "postgres://unused",
            KNOWLEDGE_MEMORY_MB: 64,
        },
    };
});
vi.mock("@/db", () => ({ db: dbProxy, sqlClient: null }));
vi.mock("@/lib/env", () => ({ env: mockEnv }));
vi.mock("@/lib/auth-server", () => ({
    requireApiSession: async (request: Request) => {
        const id = request.headers.get("x-test-user") ?? "member";
        return { user: { id, email: `${id}@example.test` } };
    },
}));
vi.mock("@/lib/folder-exports/jobs", () => ({
    enqueueExportPlansForUser: vi.fn().mockResolvedValue(undefined),
}));

const EMAIL = "jitka@kestrel.example";
const testUrl = getTestDatabaseUrl();
const withDatabase = testUrl ? describe : describe.skip;

withDatabase(
    "a member's own record of what the Organization has (PostgreSQL)",
    () => {
        let database: TestPostgresDatabase;
        const db = () => database.db;

        beforeAll(async () => {
            database = await createMigratedTestDatabase(
                testUrl ?? "",
                "org_twins",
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
            await db().delete(users);
            // Deleted accounts count their generations from the start again.
            knowledgeStore().invalidateAll();
            await db()
                .insert(users)
                .values([
                    { id: "org", email: "org@example.test", role: "org" },
                    { id: "member", email: "member@example.test" },
                    { id: "other", email: "other@example.test" },
                ]);
            await seedCoreVocabulary();
        });

        const thing = async (
            userId: string,
            name: string,
            typeKey = "product",
        ) => (await createEntity(userId, { typeKey, name })).id;
        const person = async (
            userId: string,
            displayName: string,
            primaryEmail?: string,
        ) => (await createPerson({ userId, displayName, primaryEmail })).id;
        const request = (body?: unknown, user = "member") =>
            new Request("http://localhost/api", {
                method: body === undefined ? "GET" : "POST",
                headers: {
                    "x-test-user": user,
                    "content-type": "application/json",
                },
                body: body === undefined ? undefined : JSON.stringify(body),
            });
        const params = (id: string) => ({ params: Promise.resolve({ id }) });
        const alias = (userId: string, entityId: string, text: string) =>
            db()
                .insert(knowledgeAliases)
                .values({
                    userId,
                    entityId,
                    kind: "alias",
                    text: encryptText(text),
                    textHmac: domainLookupHash("alias", text),
                });
        const offered = async (userId = "member") =>
            (await organizationTwins(userId)).twins.map((twin) => [
                twin.own.id,
                twin.organization.id,
            ]);
        const liveNames = async (userId: string) =>
            [
                ...(await db()
                    .select({
                        name: knowledgeEntities.name,
                        into: knowledgeEntities.mergedIntoId,
                    })
                    .from(knowledgeEntities)
                    .where(eq(knowledgeEntities.userId, userId))),
                ...(await db()
                    .select({
                        name: people.displayName,
                        into: people.mergedIntoId,
                    })
                    .from(people)
                    .where(eq(people.userId, userId))),
            ]
                .flatMap((row) => (row.into ? [] : [decryptText(row.name)]))
                .sort();

        describe("the same one", () => {
            it("is merged for every member, and only the same one", async () => {
                const own = await thing("member", "Kestrel  DB");
                const others = await thing("other", "KESTREL DB");
                const shared = await thing("org", "kestrel db");
                const ownPerson = await person("member", "Jitka", EMAIL);
                const orgPerson = await person("org", "Jitka Dvořáková", EMAIL);
                // Another type, a name alone, another form of the name.
                await thing("member", "Orion", "project");
                await thing("org", "Orion", "product");
                await person("member", "Petr Malý", "petr@one.example");
                await person("org", "Petr Malý", "petr@two.example");
                await thing("member", "Nobody else's");
                await thing("member", "Evitu");
                await thing("org", "Evita");

                expect(await foldOrganizationTwins()).toBe(3);

                for (const [userId, id] of [
                    ["member", own],
                    ["other", others],
                ] as const) {
                    expect((await getEntity(userId, id))?.mergedIntoId).toBe(
                        shared,
                    );
                }
                expect(
                    (await getPerson("member", ownPerson))?.mergedIntoId,
                ).toBe(orgPerson);
                // Nothing else was merged, and nothing private was given away.
                expect(await liveNames("member")).toEqual([
                    "Evitu",
                    "Nobody else's",
                    "Orion",
                    "Petr Malý",
                ]);
                expect(await liveNames("org")).toEqual([
                    "Evita",
                    "Jitka Dvořáková",
                    "Orion",
                    "Petr Malý",
                    "kestrel db",
                ]);
                expect(await foldOrganizationTwins()).toBe(0);
            });

            it("leaves what was private the member's own", async () => {
                const own = (
                    await createEntity("member", {
                        typeKey: "product",
                        name: "Kestrel",
                        description: "Between us",
                    })
                ).id;
                const shared = await thing("org", "Kestrel");
                await alias("member", own, "Kes");
                await person("member", "Jitka", EMAIL);
                const orgPerson = await person("org", "Jitka Dvořáková", EMAIL);

                await foldOrganizationTwins();

                const names = await db().select().from(knowledgeAliases);
                expect(
                    names
                        .map((row) => [
                            row.userId,
                            row.entityId ?? row.personId,
                            decryptText(row.text),
                        ])
                        .sort((a, b) =>
                            String(a[2]).localeCompare(String(b[2])),
                        ),
                ).toEqual([
                    ["member", orgPerson, "Jitka"],
                    ["member", shared, "Kes"],
                ]);
                expect(await getEntity("member", shared)).toMatchObject({
                    description: null,
                    notes: "Between us",
                });
                expect((await getEntity("other", shared))?.notes).toBeNull();
            });

            it("follows a type of the member's own to the Organization's", async () => {
                const type = async (userId: string, key: string) =>
                    db()
                        .insert(knowledgeEntityTypes)
                        .values({
                            userId,
                            key,
                            label: encryptText("Vessel"),
                            labelHmac: domainLookupHash(
                                "entity-type-label",
                                "Vessel",
                            ),
                            adoptedAsKey: userId === "org" ? null : "o_vessel",
                        });
                await type("org", "o_vessel");
                await type("member", "u_vessel");
                const own = await thing("member", "Heron", "u_vessel");
                const shared = await thing("org", "Heron", "o_vessel");
                expect(await foldOrganizationTwins()).toBe(1);
                expect((await getEntity("member", own))?.mergedIntoId).toBe(
                    shared,
                );
            });

            it("stays apart once its owner said it is not", async () => {
                const own = await thing("member", "Kestrel");
                const shared = await thing("org", "Kestrel");
                const ownPerson = await person("member", "Info", EMAIL);
                const orgPerson = await person("org", "Jitka Dvořáková", EMAIL);
                await keepApart(
                    request({
                        kind: "entity",
                        ownId: own,
                        organizationId: shared,
                    }),
                );
                await keepApart(
                    request({
                        kind: "person",
                        ownId: ownPerson,
                        organizationId: orgPerson,
                    }),
                );
                expect(await foldOrganizationTwins()).toBe(0);
            });

            it("is merged once by two processes at a time", async () => {
                await thing("member", "Kestrel");
                await thing("org", "Kestrel");
                const folded = await Promise.all([
                    foldOrganizationTwins(),
                    foldOrganizationTwins(),
                ]);
                expect(folded.reduce((sum, count) => sum + count)).toBe(1);
            });
        });

        describe("another form of the name", () => {
            it.each([
                ["product", "Evitu", "Evita"],
                ["product", "Evitě", "Evita"],
                ["product", "Evitka", "Evita"],
                ["project", "Modrého portálu", "Modrý portál"],
                ["organization", "Kestrel s.r.o.", "Kestrel"],
                ["product", "Kestrle", "Kestrel"],
                ["product", "Kés trel", "Kes trel"],
            ])("offers a %s %s beside %s", async (typeKey, ownName, orgName) => {
                const own = await thing("member", ownName, typeKey);
                const shared = await thing("org", orgName, typeKey);
                expect(await offered()).toEqual([[own, shared]]);
                // Only the owner is asked.
                expect(await offered("org")).toEqual([]);
                expect(await offered("other")).toEqual([]);
            });

            it.each([
                ["Jitka Dvořáková", "Jitka Dvořáková"],
                ["Ondra Kalous", "Ondřej Kalous"],
                ["Ondřejem Kalousem", "Ondřej Kalous"],
            ])("offers a person %s beside %s", async (ownName, orgName) => {
                const own = await person("member", ownName);
                const shared = await person("org", orgName, EMAIL);
                expect(await offered()).toEqual([[own, shared]]);
            });

            it("offers a thing known in the Organization by that nickname", async () => {
                const own = await thing("member", "Raptor");
                const shared = await thing("org", "Kestrel");
                await alias("org", shared, "Raptor");
                expect(await offered()).toEqual([[own, shared]]);
            });

            it("does not offer what is merged by itself, refused, or only alike", async () => {
                await thing("member", "Kestrel");
                await thing("org", "Kestrel");
                await thing("member", "Orion", "project");
                await thing("org", "Orion", "product");
                await thing("member", "Release 2026.44");
                await thing("org", "Release 2026.45");
                await person("member", "Jan");
                await person("org", "Jan Dvořák");
                // The Organization's record would not keep the address.
                await person("member", "Petr Malý", "petr@one.example");
                await person("org", "Petr Malý", "petr@two.example");
                expect(await offered()).toEqual([]);
            });

            it("merges what it offers and still knows the name", async () => {
                const own = await thing("member", "Evitu");
                const shared = await thing("org", "Evita");
                const ownPerson = await person("member", "Ondra Kalous");
                const orgPerson = await person("org", "Ondřej Kalous", EMAIL);
                const things = await mergeEntity(
                    request({ mergeIntoId: shared }),
                    params(own),
                );
                expect(things.status).toBe(200);
                const persons = await mergePerson(
                    request({ mergeIntoId: orgPerson }),
                    params(ownPerson),
                );
                expect(persons.status).toBe(200);
                expect(await offered()).toEqual([]);
                const names = await db().select().from(knowledgeAliases);
                expect(names.every((row) => row.userId === "member")).toBe(
                    true,
                );
                expect(
                    new Map(
                        names.map((row) => [
                            decryptText(row.text),
                            row.entityId ?? row.personId,
                        ]),
                    ),
                ).toEqual(
                    new Map([
                        ["Evitu", shared],
                        ["Ondra Kalous", orgPerson],
                    ]),
                );
            });

            it("keeps a pair apart for its owner only, and backs that up", async () => {
                const own = await thing("member", "Evitu");
                const shared = await thing("org", "Evita");
                const others = await thing("other", "Evitu");
                const body = {
                    kind: "entity",
                    ownId: own,
                    organizationId: shared,
                };
                // Said twice, it is kept once.
                for (const _ of [1, 2]) {
                    expect((await keepApart(request(body))).status).toBe(200);
                }
                expect(await offered()).toEqual([]);
                expect(await offered("other")).toEqual([[others, shared]]);
                const kept = await db()
                    .select()
                    .from(almanacDuplicateDismissals);
                expect(kept.map((row) => row.userId)).toEqual(["member"]);

                const storage = new ArchiveStorage();
                await buildAndUploadExportArchive({
                    scope: { kind: "personal", userId: "member" },
                    sourceStorage: storage,
                    mailStorage: storage,
                    destinationStorage: storage,
                    storageKey: "personal.zip",
                });
                const entry = (
                    await unzipper.Open.buffer(storage.uploaded)
                ).files.find(
                    (file) =>
                        file.path === "knowledge/duplicate-dismissals.json",
                );
                expect(
                    JSON.parse((await entry?.buffer())?.toString() ?? "[]"),
                ).toHaveLength(1);
            });

            it("lists fifty and says how many follow", async () => {
                const names = Array.from(
                    { length: 2000 },
                    (_, index) => `Projekt ${syllables(index)}`,
                );
                await db()
                    .insert(knowledgeEntities)
                    .values([
                        ...names.map((name) => row("org", name)),
                        ...names
                            .slice(0, 52)
                            .map((name) => row("member", `${name}k`)),
                        ...names
                            .slice(0, 300)
                            .map((_, index) =>
                                row(
                                    "member",
                                    `Nothing ${syllables(index + 3000)}`,
                                ),
                            ),
                    ]);
                await organizationTwins("member");
                const started = performance.now();
                const { twins, more } = await organizationTwins("member");
                console.log(
                    `Organization twins: ${Math.round(performance.now() - started)} ms`,
                );
                expect(twins).toHaveLength(50);
                expect(more).toBe(2);
            });
        });

        it("refuses to keep apart anything but the caller's record and the Organization's", async () => {
            const own = await thing("member", "Kestrel");
            const shared = await thing("org", "Kestrel");
            const foreign = await thing("other", "Kestrel");
            const refused = async (body: unknown, user?: string) =>
                (await keepApart(request(body, user))).status;
            const kind = "entity";
            expect(
                await refused({ kind, ownId: foreign, organizationId: shared }),
            ).toBe(404);
            expect(
                await refused({ kind, ownId: own, organizationId: foreign }),
            ).toBe(404);
            expect(
                await refused({ kind, ownId: shared, organizationId: shared }),
            ).toBe(404);
            expect(
                await refused(
                    { kind, ownId: own, organizationId: shared },
                    "org",
                ),
            ).toBe(404);
            expect(await refused({ kind, ownId: own })).toBe(400);
            await db()
                .update(knowledgeEntities)
                .set({ mergedIntoId: shared })
                .where(eq(knowledgeEntities.id, own));
            expect(
                await refused({ kind, ownId: own, organizationId: shared }),
            ).toBe(404);
            expect(
                await db().select().from(almanacDuplicateDismissals),
            ).toEqual([]);
        });
    },
);

function row(userId: string, name: string) {
    return {
        userId,
        typeKey: "product",
        name: encryptText(name),
        nameHmac: domainLookupHash("entity-name", name),
    };
}

/** A pronounceable word of its own for each number. */
function syllables(index: number): string {
    const consonants = "bdfgklmnprstvz";
    const vowels = "aeiou";
    let left = index;
    let word = "";
    for (let part = 0; part < 4; part++) {
        word += consonants[left % consonants.length];
        word += vowels[(left + part) % vowels.length];
        left = Math.floor(left / consonants.length);
    }
    return word;
}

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
        for await (const chunk of stream)
            chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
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
