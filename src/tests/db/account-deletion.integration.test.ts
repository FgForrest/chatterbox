/**
 * `deleteUser` against a real PostgreSQL: of two callers deleting the same
 * user exactly one reports the deletion.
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
import { users } from "@/db/schema";
import {
    createMigratedTestDatabase,
    getTestDatabaseUrl,
    type TestPostgresDatabase,
} from "@/tests/integration/postgres";

const { dbProxy, dbRef } = vi.hoisted(() => {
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
    return { dbProxy: proxy, dbRef: ref };
});

vi.mock("@/db", () => ({ db: dbProxy }));
vi.mock("@/lib/env", () => ({
    env: { IS_HOSTED: false, SELF_HOST_MODE: "local" },
}));

import { deleteUser } from "@/db/queries/account-deletion";

const testDatabaseUrl = getTestDatabaseUrl();
const describeWithDatabase = testDatabaseUrl ? describe : describe.skip;

describeWithDatabase("deleteUser (PostgreSQL)", () => {
    let database: TestPostgresDatabase | null = null;

    function db() {
        if (!database) throw new Error("test database was not initialized");
        return database.db;
    }

    beforeAll(async () => {
        database = await createMigratedTestDatabase(
            testDatabaseUrl ?? "",
            "account_deletion",
        );
        dbRef.current = database.db as unknown as Record<PropertyKey, unknown>;
    }, 120_000);

    afterAll(async () => {
        dbRef.current = null;
        await database?.dispose();
    }, 30_000);

    beforeEach(async () => {
        await db().delete(users);
    });

    async function user(id: string) {
        await db()
            .insert(users)
            .values({ id, email: `${id}@example.test` });
    }

    async function exists(id: string): Promise<boolean> {
        const rows = await db()
            .select({ id: users.id })
            .from(users)
            .where(eq(users.id, id));
        return rows.length > 0;
    }

    it("deletes the user and nobody else", async () => {
        await user("leaving");
        await user("staying");

        expect(await deleteUser("leaving")).toBe(true);
        expect(await exists("leaving")).toBe(false);
        expect(await exists("staying")).toBe(true);
    });

    it("reports no deletion for a user who does not exist", async () => {
        expect(await deleteUser("missing")).toBe(false);
    });

    it("reports one deletion when two callers delete the same user", async () => {
        await user("raced");

        const results = await Promise.all([
            deleteUser("raced"),
            deleteUser("raced"),
        ]);

        expect(results.filter(Boolean)).toHaveLength(1);
        expect(await exists("raced")).toBe(false);
    });
});
