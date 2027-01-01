import { rmSync } from "node:fs";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { warnPendingHostedModeDrop } from "@/db/queries/migration-warnings";
import {
    accounts,
    adminActionLog,
    recordings,
    sessions,
    users,
} from "@/db/schema";
import { migrationsThrough } from "@/tests/integration/migrations";
import {
    createMigratedTestDatabase,
    getTestDatabaseUrl,
    migrateTestDatabase,
    type TestPostgresDatabase,
} from "@/tests/integration/postgres";

const testDatabaseUrl = getTestDatabaseUrl();
const describeWithDatabase = testDatabaseUrl ? describe : describe.skip;
const USER_ID = "former-subscriber";
const AT = new Date("2026-10-02T12:34:56.789Z");
const DROPPED_TABLES = [
    "admin_audit_log",
    "billing_customers",
    "email_campaigns",
    "email_deliveries",
    "email_suppressions",
    "email_validations",
    "founding_member_reservations",
    "install_script_hits",
    "newsletter_subscriptions",
    "stripe_webhook_events",
    "subscriptions",
];
const DROPPED_COLUMNS = [
    "account_deletion_scheduled_at",
    "ever_paid_at",
    "founding_member",
    "founding_member_claimed_at",
    "marketing_email_consent",
    "monthly_mynah_grant_reset_at",
    "monthly_mynah_seconds_remaining",
    "plan",
    "plan_transition_until",
];
const DROPPED_TYPES = [
    "founding_member_reservation_status",
    "stripe_webhook_event_status",
    "user_plan",
];

describeWithDatabase("#576 removal of the hosted mode's tables", () => {
    let database: TestPostgresDatabase;
    let previousMigrations = "";
    let before: Awaited<ReturnType<typeof keptRows>>;
    const warnings: unknown[][] = [];

    async function leftovers() {
        const { sql } = database;
        const tables = await sql<{ name: string }[]>`
            SELECT table_name AS name FROM information_schema.tables
            WHERE table_schema = 'public' AND table_name = ANY(${DROPPED_TABLES})
            ORDER BY table_name
        `;
        const columns = await sql<{ name: string }[]>`
            SELECT column_name AS name FROM information_schema.columns
            WHERE table_schema = 'public' AND table_name = 'users'
              AND column_name = ANY(${DROPPED_COLUMNS})
            ORDER BY column_name
        `;
        const types = await sql<{ name: string }[]>`
            SELECT typname AS name FROM pg_type
            WHERE typname = ANY(${DROPPED_TYPES}) ORDER BY typname
        `;
        return {
            tables: tables.map((row) => row.name),
            columns: columns.map((row) => row.name),
            types: types.map((row) => row.name),
        };
    }

    async function keptRows() {
        const { db } = database;
        return {
            users: await db.select().from(users).where(eq(users.id, USER_ID)),
            accounts: await db
                .select()
                .from(accounts)
                .where(eq(accounts.userId, USER_ID)),
            sessions: await db
                .select()
                .from(sessions)
                .where(eq(sessions.userId, USER_ID)),
            recordings: await db
                .select()
                .from(recordings)
                .where(eq(recordings.userId, USER_ID)),
            actions: await db.select().from(adminActionLog),
        };
    }

    async function warned() {
        const warning = vi.spyOn(console, "warn").mockImplementation(() => {});
        try {
            await warnPendingHostedModeDrop(database.sql);
            return [...warning.mock.calls];
        } finally {
            warning.mockRestore();
        }
    }

    beforeAll(async () => {
        previousMigrations = migrationsThrough(180);
        database = await createMigratedTestDatabase(
            testDatabaseUrl ?? "",
            "drop_hosted_mode",
            previousMigrations,
        );
        const { db, sql } = database;
        await db.insert(users).values({
            id: USER_ID,
            email: "jitka@example.com",
            name: "Jitka Dvořáková",
            emailVerified: true,
        });
        await db.insert(accounts).values({
            id: "account",
            accountId: USER_ID,
            providerId: "credential",
            userId: USER_ID,
            password: "hash",
        });
        await db.insert(sessions).values({
            id: "session",
            token: "session-token",
            userId: USER_ID,
            expiresAt: new Date("2099-01-01T00:00:00Z"),
        });
        await sql`
            INSERT INTO chatter_items (id, user_id, kind, title, occurred_at)
            VALUES ('recording', ${USER_ID}, 'audio', 'title', ${AT.toISOString()}::timestamp)
        `;
        await db.insert(recordings).values({
            id: "recording",
            userId: USER_ID,
            deviceSn: "local",
            plaudFileId: "source",
            duration: 1000,
            endTime: AT,
            filesize: 1,
            fileMd5: "0".repeat(32),
            storageType: "local",
            storagePath: `${USER_ID}/recording.mp3`,
            plaudVersion: "1",
        });
        await db.insert(adminActionLog).values({
            adminUserId: USER_ID,
            adminUserEmail: "jitka@example.com",
            action: "provider.update",
            reason: "test",
        });
        await sql`
            UPDATE users SET
                marketing_email_consent = true, plan = 'hosted_pro',
                plan_transition_until = now(),
                monthly_mynah_seconds_remaining = 60,
                monthly_mynah_grant_reset_at = now(), founding_member = true,
                founding_member_claimed_at = now(), ever_paid_at = now(),
                account_deletion_scheduled_at = now()
            WHERE id = ${USER_ID}
        `;
        await sql`INSERT INTO admin_audit_log (id, admin_user_id, admin_user_email, route, method)
            VALUES ('audit', ${USER_ID}, 'jitka@example.com', '/admin', 'GET')`;
        await sql`INSERT INTO billing_customers (user_id, stripe_customer_id)
            VALUES (${USER_ID}, 'customer')`;
        await sql`INSERT INTO email_campaigns (id, slug, subject, kind)
            VALUES ('campaign', 'news', 'News', 'marketing')`;
        await sql`INSERT INTO newsletter_subscriptions (id, email, source)
            VALUES ('subscriber', 'jitka@example.com', 'landing')`;
        await sql`INSERT INTO email_deliveries (id, campaign_id, user_id, subscriber_id, email, status)
            VALUES ('delivery', 'campaign', ${USER_ID}, 'subscriber', 'jitka@example.com', 'sent')`;
        await sql`INSERT INTO email_suppressions (email, reason)
            VALUES ('jitka@example.com', 'bounce')`;
        await sql`INSERT INTO email_validations (email, reachable)
            VALUES ('jitka@example.com', 'safe')`;
        await sql`INSERT INTO founding_member_reservations (id, user_id, stripe_price_id, expires_at)
            VALUES ('reservation', ${USER_ID}, 'price', now())`;
        await sql`INSERT INTO install_script_hits (day, version, count)
            VALUES ('2026-10-02', 'latest', 3)`;
        await sql`INSERT INTO stripe_webhook_events (event_id, type, event_created_at)
            VALUES ('event', 'invoice.paid', now())`;
        await sql`INSERT INTO subscriptions (id, user_id, stripe_customer_id, status, amount_value, amount_currency, interval)
            VALUES ('subscription', ${USER_ID}, 'customer', 'active', '5', 'EUR', 'month')`;

        expect(await leftovers()).toEqual({
            tables: DROPPED_TABLES,
            columns: DROPPED_COLUMNS,
            types: DROPPED_TYPES,
        });
        before = await keptRows();
        warnings.push(...(await warned()));
        await migrateTestDatabase(testDatabaseUrl ?? "", db);
    }, 120_000);

    afterAll(async () => {
        await database?.dispose();
        if (previousMigrations)
            rmSync(previousMigrations, { recursive: true, force: true });
    }, 30_000);

    it("drops the tables, columns and enums although they hold data", async () => {
        expect(await leftovers()).toEqual({
            tables: [],
            columns: [],
            types: [],
        });
    });

    it("keeps people, their sign-in, recordings and the log of provider changes", async () => {
        const after = await keptRows();
        expect(after).toEqual(before);
        for (const rows of Object.values(after)) expect(rows).toHaveLength(1);
    });

    it("warns before the drop, and not after it", async () => {
        expect(warnings).toEqual([
            [
                expect.stringContaining(
                    "rolling back needs the database dump taken before this upgrade",
                ),
            ],
        ]);
        expect(await warned()).toEqual([]);
    });
});
