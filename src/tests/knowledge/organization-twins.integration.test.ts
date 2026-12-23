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
import { GET as pending } from "@/app/api/learn/pending/route";
import { POST as mergePerson } from "@/app/api/people/[id]/route";
import {
    almanacDuplicateDismissals,
    knowledgeAliases,
    knowledgeEntities,
    people,
    users,
} from "@/db/schema";
import { encryptText } from "@/lib/encryption/fields";
import { buildAndUploadExportArchive } from "@/lib/export/build-archive";
import { createEntity, getEntity } from "@/lib/knowledge/entities";
import { domainLookupHash } from "@/lib/knowledge/lookup-hash";
import {
    organizationTwinCount,
    organizationTwins,
} from "@/lib/knowledge/organization-twins";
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

withDatabase("own records the Organization has too (PostgreSQL)", () => {
    let database: TestPostgresDatabase;
    const db = () => database.db;

    beforeAll(async () => {
        database = await createMigratedTestDatabase(testUrl ?? "", "org_twins");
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
                { id: "org", email: "org@example.test", role: "org" },
                { id: "member", email: "member@example.test" },
                { id: "other", email: "other@example.test" },
            ]);
        await seedCoreVocabulary();
    });

    const thing = async (userId: string, name: string, typeKey = "product") =>
        (await createEntity(userId, { typeKey, name })).id;
    const person = async (userId: string, displayName: string, email: string) =>
        (await createPerson({ userId, displayName, primaryEmail: email })).id;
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
    const badge = async (user = "member") =>
        (
            (await (await pending(request(undefined, user))).json()) as {
                count: number;
            }
        ).count;

    it("offers what sharing would merge: one type and name, or one e-mail", async () => {
        const own = await thing("member", "Kestrel  DB");
        const shared = await thing("org", "kestrel db");
        const ownPerson = await person("member", "Jitka", EMAIL);
        const orgPerson = await person("org", "Jitka Dvořáková", EMAIL);
        // Another type, a name alone, and someone else's record are not.
        await thing("member", "Orion", "project");
        await thing("org", "Orion", "product");
        await person("member", "Petr Malý", "petr@one.example");
        await person("org", "Petr Malý", "petr@two.example");
        await thing("other", "Heron");
        await thing("org", "Heron");

        const { twins, more } = await organizationTwins("member");
        expect(more).toBe(0);
        expect(twins).toEqual([
            {
                kind: "person",
                own: { id: ownPerson, name: "Jitka" },
                organization: { id: orgPerson, name: "Jitka Dvořáková" },
                email: EMAIL,
                type: null,
            },
            {
                kind: "entity",
                own: { id: own, name: "Kestrel DB" },
                organization: { id: shared, name: "kestrel db" },
                email: null,
                type: { key: "product", label: expect.any(String) },
            },
        ]);
        expect(await badge()).toBe(2);
        // The Organization is never told of a member's record.
        expect(await organizationTwins("org")).toEqual({ twins: [], more: 0 });
        expect(await badge("org")).toBe(0);
    });

    it("merges every kind of pair it offers, once", async () => {
        const own = await thing("member", "Kestrel");
        const shared = await thing("org", "Kestrel");
        const ownPerson = await person("member", "Jitka", EMAIL);
        const orgPerson = await person("org", "Jitka Dvořáková", EMAIL);
        await db()
            .insert(knowledgeAliases)
            .values({
                userId: "member",
                entityId: own,
                kind: "alias",
                text: encryptText("Kes"),
                textHmac: domainLookupHash("alias", "Kes"),
            });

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
        expect((await getEntity("member", own))?.mergedIntoId).toBe(shared);
        expect((await getPerson("member", ownPerson))?.mergedIntoId).toBe(
            orgPerson,
        );
        // What was private stays the member's.
        const [alias] = await db().select().from(knowledgeAliases);
        expect(alias).toMatchObject({ userId: "member", entityId: shared });
        expect(await organizationTwinCount("member")).toBe(0);
    });

    it("keeps a pair apart for its owner only, and backs that up", async () => {
        const own = await thing("member", "Kestrel");
        const shared = await thing("org", "Kestrel");
        await thing("other", "Kestrel");
        const ownPerson = await person("member", "Info", EMAIL);
        const orgPerson = await person("org", "Jitka Dvořáková", EMAIL);
        for (const body of [
            { kind: "entity", ownId: own, organizationId: shared },
            { kind: "person", ownId: ownPerson, organizationId: orgPerson },
            // Said twice, it is kept once.
            { kind: "entity", ownId: own, organizationId: shared },
        ]) {
            expect((await keepApart(request(body))).status).toBe(200);
        }
        expect(await organizationTwinCount("member")).toBe(0);
        expect((await organizationTwins("member")).twins).toEqual([]);
        expect(await organizationTwinCount("other")).toBe(1);
        expect(
            (await db().select().from(almanacDuplicateDismissals)).map(
                (row) => row.userId,
            ),
        ).toEqual(["member", "member"]);

        const storage = new ArchiveStorage();
        await buildAndUploadExportArchive({
            scope: { kind: "personal", userId: "member" },
            sourceStorage: storage,
            mailStorage: storage,
            destinationStorage: storage,
            storageKey: "personal.zip",
        });
        const entry = (await unzipper.Open.buffer(storage.uploaded)).files.find(
            (file) => file.path === "knowledge/duplicate-dismissals.json",
        );
        expect(
            JSON.parse((await entry?.buffer())?.toString() ?? "[]"),
        ).toHaveLength(2);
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
            await refused({ kind, ownId: own, organizationId: shared }, "org"),
        ).toBe(404);
        expect(await refused({ kind, ownId: own })).toBe(400);
        await db()
            .update(knowledgeEntities)
            .set({ mergedIntoId: shared })
            .where(eq(knowledgeEntities.id, own));
        expect(
            await refused({ kind, ownId: own, organizationId: shared }),
        ).toBe(404);
        expect(await db().select().from(almanacDuplicateDismissals)).toEqual(
            [],
        );
    });

    it("lists fifty of a kind and says how many follow", async () => {
        await db()
            .insert(people)
            .values(
                ["member", "org"].flatMap((userId) =>
                    Array.from({ length: 52 }, (_, index) => ({
                        userId,
                        displayName: encryptText(`Person ${index}`),
                        primaryEmailHash: `hash-${index}`,
                    })),
                ),
            );
        const { twins, more } = await organizationTwins("member");
        expect(twins).toHaveLength(50);
        expect(more).toBe(2);
    });
});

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
