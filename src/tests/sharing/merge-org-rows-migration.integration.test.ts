/**
 * Migration 0066: the rows the organization account held of a shared
 * recording, before a shared recording was one recording, become the
 * recording's own. Runs the file against rows as that release left them.
 *
 * Skipped unless `TEST_DATABASE_URL` points at a PostgreSQL the harness may
 * create scratch databases on.
 */

import { readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { eq, sql } from "drizzle-orm";
import { integer, pgTable, text, timestamp } from "drizzle-orm/pg-core";
import { nanoid } from "nanoid";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
    aiEnhancements,
    chatterItems,
    people,
    transcriptions,
    transcriptSpeakerRejections,
} from "@/db/schema";
import { migrationsThrough } from "@/tests/integration/migrations";
import {
    createMigratedTestDatabase,
    getTestDatabaseUrl,
    type TestPostgresDatabase,
} from "@/tests/integration/postgres";

const testDatabaseUrl = getTestDatabaseUrl();
const describeWithDatabase = testDatabaseUrl ? describe : describe.skip;

const MIGRATION = join(
    process.cwd(),
    "src/db/migrations/0066_merge_org_rows.sql",
);

const historicalUsers = pgTable("users", {
    id: text("id"),
    email: text("email"),
    role: text("role"),
});

const historicalFolders = pgTable("recording_folders", {
    id: text("id")
        .primaryKey()
        .$defaultFn(() => nanoid()),
    userId: text("user_id"),
    name: text("name"),
    nameHash: text("name_hash"),
});
const historicalAssignments = pgTable("recording_folder_assignments", {
    userId: text("user_id"),
    itemId: text("recording_id"),
    folderId: text("folder_id"),
});

const historicalRecordings = pgTable("recordings", {
    id: text("id"),
    userId: text("user_id"),
    deviceSn: text("device_sn"),
    plaudFileId: text("plaud_file_id"),
    duration: integer("duration"),
    endTime: timestamp("end_time"),
    filesize: integer("filesize"),
    fileMd5: text("file_md5"),
    storageType: text("storage_type"),
    storagePath: text("storage_path"),
    plaudVersion: text("plaud_version"),
});

const historicalSpeakers = pgTable("transcript_speakers", {
    id: text("id")
        .primaryKey()
        .$defaultFn(() => nanoid()),
    userId: text("user_id"),
    transcriptionId: text("transcription_id"),
    label: text("label"),
    personId: text("person_id"),
    source: text("source"),
    status: text("status"),
    confirmedByUserId: text("confirmed_by_user_id"),
});

const historicalEnhancements = pgTable("ai_enhancements", {
    id: text("id")
        .primaryKey()
        .$defaultFn(() => nanoid()),
    itemId: text("recording_id"),
    userId: text("user_id"),
    transcriptionId: text("transcription_id"),
    summary: text("summary"),
    provider: text("provider"),
    model: text("model"),
    source: text("source"),
});

const OWNER = "user-owner";
const ORG = "user-org";

describeWithDatabase("merging the Organization's rows (PostgreSQL)", () => {
    let database: TestPostgresDatabase | null = null;
    let historicalMigrations = "";

    function db() {
        if (!database) throw new Error("test database was not initialized");
        return database.db;
    }

    beforeAll(async () => {
        // Migration 0066 needs the legacy columns removed after 0140.
        historicalMigrations = migrationsThrough(140);
        database = await createMigratedTestDatabase(
            testDatabaseUrl ?? "",
            "merge_org_rows",
            historicalMigrations,
        );
    }, 120_000);

    afterAll(async () => {
        await database?.dispose();
        if (historicalMigrations)
            rmSync(historicalMigrations, { recursive: true, force: true });
    }, 30_000);

    async function recording(id: string) {
        await db()
            .insert(chatterItems)
            .values({
                id,
                userId: OWNER,
                kind: "audio",
                title: "Weekly",
                occurredAt: new Date("2026-09-01T10:00:00Z"),
            });
        await db()
            .insert(historicalRecordings)
            .values({
                id,
                userId: OWNER,
                deviceSn: "SN-1",
                plaudFileId: id,
                duration: 60000,
                endTime: new Date("2026-09-01T10:01:00Z"),
                filesize: 11,
                fileMd5: "0".repeat(32),
                storageType: "local",
                storagePath: `${OWNER}/${id}.mp3`,
                plaudVersion: "1",
            });
    }

    async function transcript(
        recordingId: string,
        userId: string,
        source: string,
        text: string,
    ) {
        const [row] = await db()
            .insert(transcriptions)
            .values({
                recordingId,
                userId,
                text,
                provider: "openai",
                model: "whisper-1",
                source,
            })
            .returning({ id: transcriptions.id });
        return row?.id ?? "";
    }

    async function summary(
        recordingId: string,
        userId: string,
        transcriptionId: string,
        text: string,
    ) {
        const [row] = await db()
            .insert(historicalEnhancements)
            .values({
                itemId: recordingId,
                userId,
                transcriptionId,
                summary: text,
                provider: "openai",
                model: "gpt",
                source: "riffado",
            })
            .returning({ id: historicalEnhancements.id });
        return row?.id ?? "";
    }

    it("makes the Organization's rows of a shared recording its own, and drops the rest", async () => {
        await db()
            .insert(historicalUsers)
            .values([
                { id: OWNER, email: "owner@example.test" },
                { id: ORG, email: "org@example.test", role: "org" },
            ]);
        const [folder] = await db()
            .insert(historicalFolders)
            .values({ userId: ORG, name: "Organization", nameHash: "root" })
            .returning({ id: historicalFolders.id });
        await recording("rec-shared");
        await recording("rec-withdrawn");
        // The owner's retention had reaped their rows; the Organization's
        // stayed, and become the recording's here. The markers were on
        // `recordings` when this migration ran.
        await db().execute(sql`
            UPDATE recordings
            SET transcript_reaped_at = '2026-09-10T00:00:00Z',
                summary_reaped_at = '2026-09-10T00:00:00Z'
            WHERE id = 'rec-shared'
        `);
        await db()
            .insert(historicalAssignments)
            .values({
                userId: OWNER,
                itemId: "rec-shared",
                folderId: folder?.id ?? "",
            });
        const [jana] = await db()
            .insert(people)
            .values({ userId: ORG, displayName: "Jana" })
            .returning({ id: people.id });

        // Shared: the owner's two transcripts and summary, and the
        // Organization's re-run of the Riffado one, named, with a summary
        // made from the owner's transcript before it had its own.
        const ownRiffado = await transcript(
            "rec-shared",
            OWNER,
            "riffado",
            "owner's",
        );
        const ownPlaud = await transcript(
            "rec-shared",
            OWNER,
            "plaud",
            "Plaud's",
        );
        await summary("rec-shared", OWNER, ownRiffado, "owner's summary");
        const orgRiffado = await transcript(
            "rec-shared",
            ORG,
            "riffado",
            "Organization's",
        );
        await db().insert(historicalSpeakers).values({
            userId: ORG,
            transcriptionId: orgRiffado,
            label: "speaker_0",
            personId: jana?.id,
            source: "user",
            status: "confirmed",
            confirmedByUserId: ORG,
        });
        await db()
            .insert(transcriptSpeakerRejections)
            .values({
                userId: ORG,
                transcriptionId: orgRiffado,
                label: "speaker_1",
                personId: jana?.id ?? "",
            });
        const orgSummary = await summary(
            "rec-shared",
            ORG,
            ownRiffado,
            "Organization's summary",
        );
        // Withdrawn by a path around the unshare: the Organization's rows
        // were left behind.
        await transcript("rec-withdrawn", OWNER, "riffado", "kept");
        const leftover = await transcript(
            "rec-withdrawn",
            ORG,
            "riffado",
            "left behind",
        );
        await summary("rec-withdrawn", ORG, leftover, "left behind");

        for (const statement of readFileSync(MIGRATION, "utf-8")
            .split("--> statement-breakpoint")
            .map((part) => part.trim())
            .filter(Boolean)) {
            await db().execute(sql.raw(statement));
        }

        const rows = await db()
            .select({
                id: transcriptions.id,
                recordingId: transcriptions.recordingId,
                userId: transcriptions.userId,
                source: transcriptions.source,
                text: transcriptions.text,
            })
            .from(transcriptions)
            .orderBy(transcriptions.recordingId, transcriptions.source);
        expect(rows).toEqual([
            {
                id: ownPlaud,
                recordingId: "rec-shared",
                userId: OWNER,
                source: "plaud",
                text: "Plaud's",
            },
            {
                id: orgRiffado,
                recordingId: "rec-shared",
                userId: OWNER,
                source: "riffado",
                text: "Organization's",
            },
            {
                id: expect.any(String),
                recordingId: "rec-withdrawn",
                userId: OWNER,
                source: "riffado",
                text: "kept",
            },
        ]);
        expect(
            await db()
                .select({
                    userId: historicalSpeakers.userId,
                    personId: historicalSpeakers.personId,
                })
                .from(historicalSpeakers),
        ).toEqual([{ userId: OWNER, personId: jana?.id }]);
        expect(
            await db()
                .select({ userId: transcriptSpeakerRejections.userId })
                .from(transcriptSpeakerRejections),
        ).toEqual([{ userId: OWNER }]);
        expect(
            await db()
                .select({
                    id: aiEnhancements.id,
                    userId: aiEnhancements.userId,
                    transcriptionId: aiEnhancements.transcriptionId,
                })
                .from(aiEnhancements),
        ).toEqual([
            { id: orgSummary, userId: OWNER, transcriptionId: orgRiffado },
        ]);
        expect(
            await db()
                .select()
                .from(transcriptions)
                .where(eq(transcriptions.userId, ORG)),
        ).toEqual([]);
        // Present again, so no longer marked reaped: retention sees them.
        const [shared] = await db().execute<{
            transcript: string | null;
            summary: string | null;
        }>(sql`
            SELECT transcript_reaped_at AS transcript,
                summary_reaped_at AS summary
            FROM recordings
            WHERE id = 'rec-shared'
        `);
        expect(shared).toEqual({ transcript: null, summary: null });
    });
});
