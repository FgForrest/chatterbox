/**
 * The vocabulary routes an account creates and tends its own types with,
 * against a real PostgreSQL: rename, keep, delete and merge, each only on
 * the caller's own types.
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
    knowledgeEntities,
    knowledgeEntityTypes,
    knowledgeRelationTypes,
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

import { POST as decideProposalRoute } from "@/app/api/knowledge/proposals/[id]/route";
import {
    DELETE as deleteTypeRoute,
    GET as mergeCountRoute,
    POST as mergeTypeRoute,
    PATCH as patchTypeRoute,
} from "@/app/api/knowledge/types/[kind]/[key]/route";
import { POST as createTypeRoute } from "@/app/api/knowledge/types/route";
import { createEntity } from "@/lib/knowledge/entities";
import {
    createPrivateType,
    listOwnTypes,
    listVocabularyProposals,
    proposePhrase,
    seedCoreVocabulary,
    vocabularyVisibleTo,
} from "@/lib/knowledge/vocabulary";
import { ensureOrgAccount } from "@/lib/org/account";

const testDatabaseUrl = getTestDatabaseUrl();
const describeWithDatabase = testDatabaseUrl ? describe : describe.skip;

const ALICE = "user-alice";
const BOB = "user-bob";

type Handler = (
    request: Request,
    context: { params: Promise<Record<string, string>> },
) => Promise<Response>;

function call(
    handler: unknown,
    user: string | null,
    { kind, key }: { kind: string; key: string },
    init: RequestInit & { query?: string } = {},
) {
    const { query = "", ...rest } = init;
    const headers = new Headers(rest.headers);
    if (user) headers.set("x-test-user", user);
    return (handler as Handler)(
        new Request(
            `http://localhost/api/knowledge/types/${kind}/${key}${query}`,
            { ...rest, headers },
        ),
        { params: Promise.resolve({ kind, key }) },
    );
}

function json(method: string, body: unknown): RequestInit {
    return {
        method,
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
    };
}

describeWithDatabase("the vocabulary routes (PostgreSQL)", () => {
    let database: TestPostgresDatabase | null = null;

    function db() {
        if (!database) throw new Error("test database was not initialized");
        return database.db;
    }

    beforeAll(async () => {
        database = await createMigratedTestDatabase(
            testDatabaseUrl ?? "",
            "vocabulary_routes",
        );
        dbRef.current = database.db as unknown as Record<PropertyKey, unknown>;
    }, 120_000);

    afterAll(async () => {
        dbRef.current = null;
        await database?.dispose();
    }, 30_000);

    beforeEach(async () => {
        await db().delete(knowledgeRelationTypes);
        await db().delete(knowledgeEntityTypes);
        await db().delete(users);
        await db()
            .insert(users)
            .values([
                { id: ALICE, email: "alice@example.test" },
                { id: BOB, email: "bob@example.test" },
            ]);
        await ensureOrgAccount();
        await seedCoreVocabulary();
    });

    it("lets the organization account create, map or reject what members suggested, and nobody else", async () => {
        const orgUserId = (await ensureOrgAccount()) ?? "";
        for (const phrase of ["mentors", "coaches", "blames"]) {
            await proposePhrase(ALICE, phrase);
        }
        const byPhrase = new Map(
            (await listVocabularyProposals(orgUserId)).map((row) => [
                row.phrase,
                row.id,
            ]),
        );
        const decide = (user: string, phrase: string, body: unknown) => {
            const id = byPhrase.get(phrase) ?? "";
            const headers = new Headers({ "content-type": "application/json" });
            headers.set("x-test-user", user);
            return (decideProposalRoute as Handler)(
                new Request(`http://localhost/api/knowledge/proposals/${id}`, {
                    method: "POST",
                    headers,
                    body: JSON.stringify(body),
                }),
                { params: Promise.resolve({ id }) },
            );
        };

        expect(
            (await decide(ALICE, "blames", { action: "reject" })).status,
        ).toBe(403);
        expect(
            (await decide(orgUserId, "blames", { action: "promote" })).status,
        ).toBe(400);

        const created = await decide(orgUserId, "mentors", {
            action: "create",
            spec: {
                subjectTypes: ["person"],
                objectTypes: ["person"],
                objectKind: "entity",
                cardinality: "many",
            },
        });
        expect(created.status).toBe(200);
        expect(
            (
                await decide(orgUserId, "coaches", {
                    action: "map",
                    key: "leads",
                })
            ).status,
        ).toBe(200);
        expect(
            (await decide(orgUserId, "blames", { action: "reject" })).status,
        ).toBe(200);
        expect(
            (await listVocabularyProposals(orgUserId))
                .map((row) => `${row.phrase}:${row.status}`)
                .sort(),
        ).toEqual(["blames:rejected", "coaches:adopted", "mentors:adopted"]);
    });

    const create = (user: string | null, body: unknown) => {
        const headers = new Headers({ "content-type": "application/json" });
        if (user) headers.set("x-test-user", user);
        return createTypeRoute(
            new Request("http://localhost/api/knowledge/types", {
                method: "POST",
                headers,
                body: JSON.stringify(body),
            }),
        );
    };

    it("creates a member's own kind and a relation with it, which nobody else sees", async () => {
        const kind = await create(ALICE, {
            type: { kind: "entity", label: " Supplier " },
        });
        expect(kind.status).toBe(201);
        const { key } = await kind.json();
        const relation = await create(ALICE, {
            type: {
                kind: "relation",
                label: "buys from",
                subjectTypes: ["person"],
                objectTypes: [key],
                objectKind: "entity",
                cardinality: "many",
            },
        });
        expect(relation.status).toBe(201);

        const mine = await vocabularyVisibleTo(ALICE);
        expect(mine.entityTypes.find((type) => type.key === key)).toMatchObject(
            { label: "Supplier", layer: "private" },
        );
        expect(
            mine.relationTypes.filter((type) => type.layer === "private"),
        ).toMatchObject([
            {
                label: "buys from",
                subjectTypes: ["person"],
                objectTypes: [key],
                cardinality: "many",
            },
        ]);
        const theirs = await vocabularyVisibleTo(BOB);
        expect(
            [...theirs.entityTypes, ...theirs.relationTypes].filter(
                (type) => type.layer !== "core",
            ),
        ).toEqual([]);
        // A name taken by someone's private type tells nobody else.
        const same = { type: { kind: "entity", label: "supplier" } };
        expect((await create(BOB, same)).status).toBe(201);
        expect((await create(ALICE, same)).status).toBe(409);
        // Nor does its key work in anyone else's relation.
        expect(
            (
                await create(BOB, {
                    type: {
                        kind: "relation",
                        label: "buys from",
                        subjectTypes: ["person"],
                        objectTypes: [key],
                        objectKind: "entity",
                        cardinality: "many",
                    },
                })
            ).status,
        ).toBe(400);
    });

    it("creates the Organization's types for the organization account only", async () => {
        const orgUserId = (await ensureOrgAccount()) ?? "";
        const supplier = {
            organization: true,
            type: { kind: "entity", label: "Supplier" },
        };
        expect((await create(ALICE, supplier)).status).toBe(403);
        expect(
            (await create(orgUserId, { ...supplier, organization: false }))
                .status,
        ).toBe(403);
        expect(await listOwnTypes(ALICE)).toEqual([]);
        expect(await listOwnTypes(orgUserId)).toEqual([]);

        expect((await create(orgUserId, supplier)).status).toBe(201);
        expect(
            (await vocabularyVisibleTo(BOB)).entityTypes.filter(
                (type) => type.layer === "org",
            ),
        ).toMatchObject([{ label: "Supplier" }]);
    });

    it("refuses a type it cannot read, one that relates nothing, and anyone signed out", async () => {
        const relation = {
            kind: "relation",
            label: "buys from",
            subjectTypes: ["person"],
            objectTypes: ["organization"],
            objectKind: "entity",
            cardinality: "many",
        };
        const refused = await Promise.all([
            create(ALICE, {}),
            create(ALICE, { type: { kind: "entity", label: "  " } }),
            create(ALICE, {
                type: { kind: "entity", label: "x".repeat(81) },
            }),
            create(ALICE, { type: { ...relation, subjectTypes: [] } }),
            create(ALICE, { type: { ...relation, objectTypes: [] } }),
            create(ALICE, { type: { ...relation, objectKind: "literal" } }),
            create(null, { type: relation }),
        ]);
        expect(refused.map((response) => response.status)).toEqual([
            400, 400, 400, 400, 400, 400, 401,
        ]);
        expect(await listOwnTypes(ALICE)).toEqual([]);
    });

    it("renames, keeps, merges and deletes the caller's own types", async () => {
        const gadget = {
            kind: "entity",
            key: await createPrivateType(ALICE, {
                kind: "entity",
                label: "gadget",
            }),
        };
        const gizmo = {
            kind: "entity",
            key: await createPrivateType(ALICE, {
                kind: "entity",
                label: "gizmo",
            }),
        };
        await db()
            .update(knowledgeEntityTypes)
            .set({ adoptedFromShare: true })
            .where(eq(knowledgeEntityTypes.key, gizmo.key));
        await createEntity(ALICE, { typeKey: gadget.key, name: "Toaster" });
        await createEntity(ALICE, { typeKey: gizmo.key, name: "Toaster" });

        const renamed = await call(
            patchTypeRoute,
            ALICE,
            gadget,
            json("PATCH", { label: "appliance" }),
        );
        expect(renamed.status).toBe(200);
        const kept = await call(
            patchTypeRoute,
            ALICE,
            gizmo,
            json("PATCH", { keep: true }),
        );
        expect(kept.status).toBe(200);
        expect(
            (await listOwnTypes(ALICE)).map((type) => [
                type.label,
                type.adoptedFromShare,
            ]),
        ).toEqual([
            ["appliance", false],
            ["gizmo", false],
        ]);

        // The count first, then the merge that confirms it.
        const counted = await call(mergeCountRoute, ALICE, gizmo, {
            query: `?mergeInto=${gadget.key}`,
        });
        expect(await counted.json()).toEqual({ count: 1 });
        const stale = await call(
            mergeTypeRoute,
            ALICE,
            gizmo,
            json("POST", { mergeInto: gadget.key, confirmCount: 0 }),
        );
        expect(stale.status).toBe(409);
        expect(await stale.json()).toMatchObject({ details: { count: 1 } });
        const merged = await call(
            mergeTypeRoute,
            ALICE,
            gizmo,
            json("POST", { mergeInto: gadget.key, confirmCount: 1 }),
        );
        expect(merged.status).toBe(200);

        const deleted = await call(
            deleteTypeRoute,
            ALICE,
            gadget,
            json("DELETE", { confirmCount: 1 }),
        );
        expect(deleted.status).toBe(200);
        expect(await listOwnTypes(ALICE)).toEqual([]);
        // The Toaster the merge joined went with its tombstone.
        expect(
            await db()
                .select({ id: knowledgeEntities.id })
                .from(knowledgeEntities),
        ).toEqual([]);
    });

    it("answers another account's type, a core type and an unknown kind as not found", async () => {
        const gadget = {
            kind: "entity",
            key: await createPrivateType(ALICE, {
                kind: "entity",
                label: "gadget",
            }),
        };
        const attempts = [
            call(patchTypeRoute, BOB, gadget, json("PATCH", { label: "x" })),
            call(patchTypeRoute, BOB, gadget, json("PATCH", { keep: true })),
            call(
                deleteTypeRoute,
                BOB,
                gadget,
                json("DELETE", { confirmCount: 0 }),
            ),
            call(
                mergeTypeRoute,
                BOB,
                gadget,
                json("POST", { mergeInto: "project", confirmCount: 0 }),
            ),
            call(mergeCountRoute, BOB, gadget, { query: "?mergeInto=project" }),
            call(
                patchTypeRoute,
                ALICE,
                { kind: "entity", key: "project" },
                json("PATCH", { label: "venture" }),
            ),
            call(
                patchTypeRoute,
                ALICE,
                { kind: "gadget", key: gadget.key },
                json("PATCH", { label: "x" }),
            ),
        ];
        expect(
            (await Promise.all(attempts)).map((response) => response.status),
        ).toEqual([404, 404, 404, 404, 404, 404, 404]);
        expect((await listOwnTypes(ALICE))[0]?.label).toBe("gadget");
    });

    it("refuses what it cannot read, and anyone signed out", async () => {
        const gadget = {
            kind: "entity",
            key: await createPrivateType(ALICE, {
                kind: "entity",
                label: "gadget",
            }),
        };
        const statuses = await Promise.all([
            call(deleteTypeRoute, ALICE, gadget, json("DELETE", {})),
            call(
                mergeTypeRoute,
                ALICE,
                gadget,
                json("POST", { confirmCount: 0 }),
            ),
            call(patchTypeRoute, ALICE, gadget, json("PATCH", { label: " " })),
            call(mergeCountRoute, ALICE, gadget),
            call(patchTypeRoute, null, gadget, json("PATCH", { keep: true })),
        ]);
        expect(statuses.map((response) => response.status)).toEqual([
            400, 400, 400, 400, 401,
        ]);
    });
});
