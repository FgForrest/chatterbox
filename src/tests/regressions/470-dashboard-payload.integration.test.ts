import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/postgres-js";
import { type ComponentProps, isValidElement } from "react";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import DashboardPage from "@/app/(app)/dashboard/page";
import { Workstation } from "@/components/dashboard/workstation";
import * as schema from "@/db/schema";
import {
    agendaPoints,
    aiEnhancements,
    chatterItems,
    itemShares,
    learnRuns,
    mailContents,
    mailMessages,
    mailParticipants,
    meetingAgendas,
    recordingFolderAssignments,
    recordingFolders,
    transcriptCorrections,
    transcriptions,
    users,
} from "@/db/schema";
import { encryptJsonField, encryptText } from "@/lib/encryption/fields";
import { searchItems } from "@/lib/search/item-search";
import { insertRecordings } from "@/tests/integration/items";
import {
    createMigratedTestDatabase,
    getTestDatabaseUrl,
    type TestDatabase,
    type TestPostgresDatabase,
} from "@/tests/integration/postgres";

const mock = vi.hoisted(() => {
    const db: { current?: TestDatabase } = {};
    return {
        db,
        proxy: new Proxy(
            {},
            {
                get(_target, key) {
                    if (!db.current)
                        throw new Error("Test database is unavailable");
                    const value = Reflect.get(db.current, key);
                    return typeof value === "function"
                        ? value.bind(db.current)
                        : value;
                },
            },
        ),
    };
});

vi.mock("@/db", () => ({ db: mock.proxy, sqlClient: null }));
vi.mock("@/lib/auth-server", () => ({
    requireAuth: async () => ({ user: { id: "viewer" } }),
    getSessionActor: async () => null,
}));
vi.mock("@/lib/env", () => ({
    env: {
        IS_HOSTED: false,
        SELF_HOST_MODE: "shared",
        ORG_ACCOUNT_EMAIL: "org@example.test",
        ORG_ACCOUNT_PASSWORD: "test-password",
        BETTER_AUTH_SECRET: "test-secret-test-secret-test-secret-00",
        ENCRYPTION_KEY:
            "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
    },
}));
vi.mock("@/components/dashboard/workstation", () => ({
    Workstation: () => null,
}));

const at = new Date("2026-10-01T10:00:00Z");
const bodyMarker = "Důvěrný obsah pracovního záznamu.";
const longBody = bodyMarker.repeat(10_000);
const transcriptCount = 160;
const recordingId = (index: number) =>
    `recording-${String(index).padStart(12, "0")}`;
const ownFolder = "personal-project-folder";
const orgFolder = "organization-project-folder";
const pendingItemIds = [147, 148, 149].map(recordingId);

async function seedLibrary(db: TestDatabase) {
    await db.insert(users).values([
        { id: "viewer", email: "viewer@example.test", name: "Jitka Dvořáková" },
        {
            id: "colleague",
            email: "colleague@example.test",
            name: "Eliška Veselá",
        },
        { id: "org", role: "org", email: "org@example.test" },
    ]);
    await db.insert(recordingFolders).values([
        {
            id: ownFolder,
            userId: "viewer",
            name: encryptText("Zápisy"),
            nameHash: "own",
        },
        {
            id: orgFolder,
            userId: "org",
            name: encryptText("Porady"),
            nameHash: "org",
        },
    ]);

    const audio = Array.from({ length: transcriptCount }, (_, index) => ({
        id: recordingId(index),
        userId: index < 90 ? "viewer" : "colleague",
        filename: encryptText(`Projektová porada číslo ${index}`),
        duration: 600_000,
        startTime: new Date(at.getTime() - index * 60_000),
        endTime: new Date(at.getTime() + 600_000 - index * 60_000),
        filesize: 1_234_567,
        deviceSn: "fixture-serial",
        plaudFileId: `fixture-${index}`,
        fileMd5: "a".repeat(32),
        plaudVersion: "1",
        downloadedAt: at,
        storageType: "local",
        storagePath: `fixture/${index}.ogg`,
        waveformPeaks: Array.from({ length: 500 }, (_, bin) => (bin % 10) / 10),
        cutAt: index === 0 ? at : null,
    }));
    await insertRecordings(db, audio);
    await db
        .insert(recordingFolderAssignments)
        .values(
            audio.flatMap(({ id, userId }, index) => [
                ...(index < 90
                    ? [{ itemId: id, userId, folderId: ownFolder }]
                    : []),
                ...(index < 20 || (index >= 90 && index < 150)
                    ? [{ itemId: id, userId, folderId: orgFolder }]
                    : []),
            ]),
        );
    await db.insert(itemShares).values(
        audio.slice(150).map(({ id, userId }, index) => ({
            id: `share-${index}`,
            itemId: id,
            userId,
            receiverUserId: "viewer",
            filingFolderId: ownFolder,
            state: "accepted" as const,
            version: 2,
        })),
    );
    await db.insert(itemShares).values(
        pendingItemIds.map((itemId) => ({
            itemId,
            userId: "colleague",
            receiverUserId: "viewer",
            state: "pending" as const,
        })),
    );

    for (let from = 0; from < audio.length; from += 10) {
        await db.insert(transcriptions).values(
            audio.slice(from, from + 10).map(({ id, userId }, offset) => {
                const text = offset === 0 ? longBody : bodyMarker.repeat(30);
                return {
                    id: `transcript-${id}`,
                    recordingId: id,
                    userId,
                    source: "riffado",
                    revision: 3,
                    provider: "fixture-provider",
                    model: "fixture-model",
                    text: encryptText(text),
                    turns: encryptJsonField([
                        { speaker: "S1", text, startMs: 0, endMs: 600_000 },
                    ]),
                    topics: encryptJsonField({
                        topics: [
                            { title: bodyMarker, fromMs: 0, toMs: 600_000 },
                        ],
                    }),
                };
            }),
        );
    }
    await db.insert(transcriptCorrections).values(
        audio.map(({ id, userId }, index) => ({
            userId: index < 20 || (index >= 90 && index < 150) ? "org" : userId,
            transcriptionId: `transcript-${id}`,
            transcriptRevision: 3,
            turnIndex: 0,
            charStart: 0,
            charEnd: 7,
            heard: encryptText("Důvěrný"),
            heardHmac: "fixture-correction",
            replacement: encryptText("Přepsaný"),
            kind: "fix" as const,
        })),
    );
    await db.insert(aiEnhancements).values(
        audio.slice(0, 10).map(({ id, userId }) => ({
            itemId: id,
            userId,
            provider: "fixture-provider",
            model: "fixture-model",
            summary: encryptText(bodyMarker),
        })),
    );
    await db.insert(learnRuns).values(
        [audio[0], audio[90]].map(
            ({ id, userId }): typeof learnRuns.$inferInsert => ({
                itemId: id,
                userId,
                scopeUserId: "org",
                transcriptionId: `transcript-${id}`,
                transcriptRevision: 3,
                vocabularyVersion: 0,
                view: "org",
                trigger: "auto",
                status: "ready",
            }),
        ),
    );

    const mail = ["viewer", "colleague", "colleague"].map((userId, index) => ({
        id: `mail-${index}`,
        userId,
        title: encryptText(`Pozvánka číslo ${index}`),
        occurredAt: at,
        kind: "mail" as const,
    }));
    await db.insert(chatterItems).values(mail);
    await db.insert(mailMessages).values(
        mail.map(({ id, userId }) => ({
            id,
            userId,
            rawHash: id,
            receivedAt: at,
            sizeBytes: 3210,
            auth: encryptJsonField({}),
            senderVerified: true,
            attachments: encryptJsonField([{ name: bodyMarker }]),
        })),
    );
    await db.insert(mailContents).values(
        mail.map(({ id, userId }) => ({
            itemId: id,
            userId,
            parserVersion: 1,
            segments: encryptJsonField([{ role: "body", text: longBody }]),
        })),
    );
    await db.insert(mailParticipants).values(
        mail.map(({ id, userId }) => ({
            itemId: id,
            userId,
            ref: "p1",
            roles: ["from"],
            name: encryptText("Eliška Veselá"),
            address: encryptText("eliska@example.test"),
        })),
    );
    await db.insert(recordingFolderAssignments).values({
        userId: "colleague",
        itemId: "mail-1",
        folderId: orgFolder,
    });
    await db.insert(itemShares).values({
        itemId: "mail-2",
        userId: "colleague",
        receiverUserId: "viewer",
        state: "accepted",
    });

    const meetings = Array.from({ length: 4 }, (_, index) => ({
        id: `meeting-${index}`,
        userId: "viewer",
        kind: "meeting" as const,
        occurredAt: at,
        title: encryptText(`Plán porady číslo ${index}`),
    }));
    await db.insert(chatterItems).values(meetings);
    await db.insert(meetingAgendas).values(
        meetings.map(({ id, userId }) => ({
            id: `agenda-${id}`,
            meetingItemId: id,
            userId,
            createdAt: at,
            plannedStart: at,
            timeSet: true,
            calendarEventId: `event-${id}`,
            calendarSeriesId: "fixture-series",
            calendarSnapshot: encryptJsonField({ summary: longBody }),
            outcomeUnplanned: encryptJsonField([bodyMarker]),
        })),
    );
    await db.insert(agendaPoints).values(
        meetings.map(({ id, userId }) => ({
            agendaId: `agenda-${id}`,
            userId,
            authorUserId: userId,
            text: encryptText(bodyMarker),
        })),
    );
    await db.insert(recordingFolderAssignments).values(
        meetings.map(({ id, userId }) => ({
            itemId: id,
            userId,
            folderId: ownFolder,
        })),
    );
}

const blockedKeys = new Set([
    "text",
    "turns",
    "topics",
    "readText",
    "transcriptions",
    "transcriptVariants",
    "peaks",
    "waveformPeaks",
    "corrections",
    "calendarSnapshot",
    "calendarEventId",
    "calendarSeriesId",
    "outcomeUnplanned",
    "points",
    "segments",
    "body",
]);

function serializedBytes(value: unknown) {
    const json = JSON.stringify(value, (key, entry) => {
        // Meetings carry a numeric points count.
        if (
            blockedKeys.has(key) &&
            !(key === "points" && typeof entry === "number")
        )
            throw new Error(`Unexpected payload field: ${key}`);
        return entry instanceof Map ? [...entry.entries()] : entry;
    });
    expect(json.includes(bodyMarker)).toBe(false);
    return Buffer.byteLength(json, "utf8");
}

async function renderPage() {
    const page = await DashboardPage();
    const boundary: unknown = page.props.children;
    if (
        !isValidElement<ComponentProps<typeof Workstation>>(boundary) ||
        boundary.type !== Workstation
    )
        throw new Error("Dashboard did not render the Workstation boundary");
    return boundary.props;
}

const url = getTestDatabaseUrl();
describe.skipIf(!url)("dashboard metadata payload", () => {
    let database: TestPostgresDatabase;
    const queries: string[] = [];

    beforeAll(async () => {
        database = await createMigratedTestDatabase(
            url ?? "",
            "dashboard_payload",
        );
        await seedLibrary(database.db);
        mock.db.current = drizzle(database.sql, {
            schema,
            logger: { logQuery: (query) => queries.push(query) },
        });
    }, 120_000);

    afterAll(async () => {
        mock.db.current = undefined;
        await database?.dispose();
    }, 30_000);

    it("keeps Workstation props within budget on render and metadata refresh", async () => {
        const props = await renderPage();
        const own = props.recordings.filter((row) => row.view !== "received");
        const received = props.recordings.filter(
            (row) => row.view === "received",
        );
        const org = props.organizationLibrary?.recordings ?? [];
        expect([own.length, org.length, received.length]).toEqual([91, 81, 11]);
        expect(
            new Set(
                [...own, ...org, ...received]
                    .filter((row) => row.kind !== "mail")
                    .map((row) => row.id),
            ).size,
        ).toBe(transcriptCount);
        const overlap = recordingId(0);
        for (const rows of [own, org]) {
            expect(rows.find((row) => row.id === overlap)).toMatchObject({
                hasTranscript: true,
                hasSummary: true,
                cutAt: at.toISOString(),
                audioMd5: "a".repeat(32),
                audioDownloadedAt: at.toISOString(),
            });
        }
        expect(
            received.find((row) => row.id === recordingId(150)),
        ).toMatchObject({
            receivedShare: {
                id: "share-0",
                version: 2,
                filingFolderId: ownFolder,
            },
            hasTranscript: true,
        });
        for (const rows of [own, org, received]) {
            expect(rows.find((row) => row.kind === "mail")?.mail).toMatchObject(
                {
                    from: "Eliška Veselá",
                    senderVerified: true,
                    hasAttachments: true,
                },
            );
        }
        expect(props.initialMeetings).toHaveLength(4);
        expect(props.initialMeetings?.[0].counts).toEqual({
            points: 1,
            tasks: 0,
        });
        expect(
            props.initialFolderOrganization.assignments.length,
        ).toBeGreaterThan(170);
        expect(
            props.initialInvitations?.map(({ itemId }) => itemId).sort(),
        ).toEqual(pendingItemIds);

        const rowSizes = [...own, ...org, ...received].map(serializedBytes);
        const largestRow = Math.max(...rowSizes);
        const total = serializedBytes(props);
        const {
            recordings: _recordings,
            organizationLibrary,
            initialMeetings,
            initialFolderOrganization: { folders, assignments },
            initialInvitations,
            initialSettings,
            ...other
        } = props;
        const sizes = {
            total,
            largestRow,
            own: serializedBytes(own),
            organization: serializedBytes(organizationLibrary),
            received: serializedBytes(received),
            meetings: serializedBytes(initialMeetings),
            folders: serializedBytes(folders),
            assignments: serializedBytes(assignments),
            invitations: serializedBytes(initialInvitations),
            settings: serializedBytes(initialSettings),
            other: serializedBytes(other),
        };
        console.info("[dashboard] payload budget bytes", sizes);
        expect(largestRow).toBeLessThanOrEqual(1024);
        expect(total).toBeLessThanOrEqual(150 * 1024);

        const initialQueries = queries.splice(0).sort();
        expect(initialQueries.join("\n")).not.toMatch(
            /"(?:waveform_peaks|text|turns|topics|segments|calendar_snapshot|calendar_event_id|calendar_series_id|outcome_unplanned|outcome_summary_id|task_group_order|heard)"/,
        );
        await database.db
            .update(chatterItems)
            .set({ title: encryptText("Přejmenovaná porada") })
            .where(eq(chatterItems.id, overlap));
        const refreshed = await renderPage();
        expect(queries.splice(0).sort()).toEqual(initialQueries);
        expect(
            refreshed.recordings.find((row) => row.id === overlap),
        ).toMatchObject({
            filename: "Přejmenovaná porada",
            searchContentVersion: own.find((row) => row.id === overlap)
                ?.searchContentVersion,
        });
        expect(serializedBytes(refreshed)).toBeLessThanOrEqual(150 * 1024);
    }, 30_000);

    it("keeps the owner's pending Learn review on both copies of a shared recording", async () => {
        const { recordings, organizationLibrary } = await renderPage();
        const ownId = recordingId(0);
        expect(recordings.find(({ id }) => id === ownId)).toMatchObject({
            needsReview: true,
        });
        expect(
            organizationLibrary?.recordings.find(({ id }) => id === ownId),
        ).toMatchObject({ needsReview: true, isOwn: true });
        const colleagueRow = organizationLibrary?.recordings.find(
            ({ id }) => id === recordingId(90),
        );
        expect(colleagueRow).toMatchObject({ isOwn: false });
        expect(colleagueRow).not.toHaveProperty("needsReview");
    });

    it("changes the search fingerprint when only the transcript reap marker changes", async () => {
        const itemId = recordingId(1);
        const row = async () =>
            (await renderPage()).recordings.find(({ id }) => id === itemId);
        const search = () =>
            searchItems({
                viewerUserId: "viewer",
                view: ["private"],
                query: "obsah pracovního",
                scopes: ["content"],
                itemIds: [itemId],
            });
        const before = await row();
        expect(before).toMatchObject({
            hasTranscript: true,
            searchContentVersion: expect.any(String),
        });
        expect((await search()).hits).toMatchObject([{ id: itemId }]);
        await database.db
            .update(chatterItems)
            .set({ contentReapedAt: at })
            .where(eq(chatterItems.id, itemId));
        expect((await search()).hits).toEqual([]);
        const after = await row();
        expect(after).toMatchObject({
            filename: before?.filename,
            hasTranscript: false,
            transcriptReapedAt: at.toISOString(),
            searchContentVersion: expect.any(String),
        });
        expect(after?.searchContentVersion).not.toBe(
            before?.searchContentVersion,
        );
    });
});
