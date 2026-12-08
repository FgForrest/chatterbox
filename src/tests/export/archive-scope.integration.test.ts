/**
 * Backup and export scope against a real PostgreSQL: a person's archive
 * carries their own content and nothing a colleague or the Organization
 * wrote, the organization account's carries the Organization's (shared)
 * content and nobody's private one, and neither can fetch the other's.
 *
 * Every string only another account holds is a `BRAVO` sentinel, so a leak
 * shows up as a plain substring of the archive.
 *
 * Skipped unless `TEST_DATABASE_URL` points at a PostgreSQL the harness may
 * create scratch databases on.
 */

import { readFileSync } from "node:fs";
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
import { upsertLearnSeenNamesInTx } from "@/db/queries/learn-seen-names";
import {
    exportJobs,
    folderDefaultProfiles,
    itemProcessing,
    learnRuns,
    learnSeenNames,
    mailPendingShares,
    people,
    personNotes,
    processingProfileRevisions,
    processingProfiles,
    recordingFolderAssignments,
    recordingFolders,
    recordings,
    recordingTasks,
    taskHomeMoves,
    taskMentions,
    taskUpdateProposals,
    transcriptions,
    transcriptSpeakerRejections,
    transcriptSpeakers,
    users,
} from "@/db/schema";
import {
    createMigratedTestDatabase,
    getTestDatabaseUrl,
    type TestPostgresDatabase,
} from "@/tests/integration/postgres";

const { dbProxy, dbRef, mockEnv, sessionUser } = vi.hoisted(() => {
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
        sessionUser: { id: "" },
        mockEnv: {
            IS_HOSTED: false,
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
vi.mock("@/lib/posthog-server", () => ({
    captureServerEvent: vi.fn().mockResolvedValue(undefined),
    captureServerException: vi.fn(),
}));
vi.mock("@/lib/folder-exports/jobs", () => ({
    enqueueExportPlansForUser: vi.fn().mockResolvedValue(undefined),
}));
vi.mock("@/lib/jobs/nudge", () => ({ nudge: vi.fn() }));
vi.mock("@/lib/auth-server", () => ({
    requireApiSession: vi.fn(async () => ({ user: { id: sessionUser.id } })),
}));

import { GET as downloadBackup } from "@/app/api/backup/[jobId]/download/route";
import { GET as exportFile } from "@/app/api/export/route";
import { POST as restoreCare } from "@/app/api/knowledge/care/restore/route";
import { POST as restoreSeenNames } from "@/app/api/knowledge/learn-seen-names/restore/route";
import { encryptJsonField, encryptText } from "@/lib/encryption/fields";
import type { ArchiveScope } from "@/lib/export/archive-scope";
import { buildAndUploadExportArchive } from "@/lib/export/build-archive";
import {
    folderExportDocumentOptions,
    getRecordingMarkdownDocument,
} from "@/lib/export/document-sidecars";
import { resolveArchiveScope } from "@/lib/export/resolve-archive-scope";
import { addRecordingToFolder } from "@/lib/folders/folders";
import { acceptCorrection } from "@/lib/knowledge/corrections";
import { confirmedOverlays } from "@/lib/learn/llm-input";
import { participantProposals } from "@/lib/learn/mail-candidates";
import { ensureOrgAccount } from "@/lib/org/account";
import { defaultProfileSettings } from "@/lib/profiles/settings";
import type { StoredTrimProposal } from "@/lib/recordings/trim-proposal";
import type { StorageProvider } from "@/lib/storage/types";
import type { TranscriptTurn } from "@/lib/transcription/turns";
import { insertRecordings } from "@/tests/integration/items";

const testDatabaseUrl = getTestDatabaseUrl();
const describeWithDatabase = testDatabaseUrl ? describe : describe.skip;

const ALICE = "user-alice";
const BRAVO = "user-bravo";
const SHARED = "rec-alice-shared";
const PRIVATE_ALICE = "rec-alice-private";
const PRIVATE_BRAVO = "rec-bravo-private";

const TURNS: TranscriptTurn[] = [
    {
        speaker: "speaker_0",
        startMs: 0,
        endMs: 12_000,
        text: "Tady Novák, vedu Orion a zítra volám Honzovi.",
    },
];
const at = (heard: string) => {
    const charStart = TURNS[0]?.text.indexOf(heard) ?? -1;
    return {
        turnIndex: 0,
        charStart,
        charEnd: charStart + heard.length,
        heard,
    };
};

it.each([
    "",
    ".cs-CZ",
])("documents splitting one name's sources in the backup guide (%s)", (locale) => {
    const guide = readFileSync(
        new URL(
            `../../../content/docs/guides/backup-and-restore${locale}.mdx`,
            import.meta.url,
        ),
        "utf8",
    );
    expect(guide.split(/\n\s*\n/u)).toContainEqual(
        expect.stringMatching(/`sources`[\s\S]*`idMap`/u),
    );
});

describeWithDatabase("backup and export scope (PostgreSQL)", () => {
    let database: TestPostgresDatabase | null = null;
    let orgUserId = "";
    let sharedTranscript = "";
    let jan = "";
    let colleague = "";

    function db() {
        if (!database) throw new Error("test database was not initialized");
        return database.db;
    }

    beforeAll(async () => {
        database = await createMigratedTestDatabase(
            testDatabaseUrl ?? "",
            "archive_scope",
        );
        dbRef.current = database.db as unknown as Record<PropertyKey, unknown>;
    }, 120_000);

    afterAll(async () => {
        dbRef.current = null;
        await database?.dispose();
    }, 30_000);

    async function recording(id: string, userId: string, title: string) {
        await insertRecordings(db(), {
            id,
            userId,
            deviceSn: "SN-1",
            plaudFileId: `plaud-${id}`,
            filename: encryptText(title),
            duration: 12_000,
            startTime: new Date("2026-09-01T10:00:00Z"),
            endTime: new Date("2026-09-01T10:00:12Z"),
            filesize: 11,
            fileMd5: "0".repeat(32),
            storageType: "local",
            storagePath: `${userId}/${id}.mp3`,
            plaudVersion: "1",
        });
    }

    async function transcript(
        recordingId: string,
        userId: string,
        text: string,
    ) {
        const [row] = await db()
            .insert(transcriptions)
            .values({
                recordingId,
                userId,
                text: encryptText(text),
                turns: encryptJsonField([{ ...TURNS[0], text }]),
                detectedLanguage: "cs",
                provider: "openai",
                model: "gpt-4o-transcribe-diarize",
                source: "riffado",
            })
            .returning({ id: transcriptions.id });
        return row?.id ?? "";
    }

    beforeEach(async () => {
        await db().delete(users);
        await db()
            .insert(users)
            .values([
                { id: ALICE, email: "alice@example.test", name: "Alice" },
                {
                    id: BRAVO,
                    email: "bravo-account@example.test",
                    name: "BRAVO-ACCOUNT-NAME",
                },
            ]);
        orgUserId = (await ensureOrgAccount()) ?? "";

        await recording(SHARED, ALICE, "Weekly");
        sharedTranscript = await transcript(
            SHARED,
            ALICE,
            TURNS[0]?.text ?? "",
        );
        await recording(PRIVATE_ALICE, ALICE, "Alice diary");
        await transcript(PRIVATE_ALICE, ALICE, "Alice private words.");
        await recording(PRIVATE_BRAVO, BRAVO, "BRAVO-PRIVATE-TITLE");
        await transcript(PRIVATE_BRAVO, BRAVO, "BRAVO-PRIVATE-TEXT");

        // Alice names her speaker; sharing promotes Jan to the Organization.
        const [person] = await db()
            .insert(people)
            .values({
                userId: ALICE,
                displayName: encryptText("Jan Novotný"),
                primaryEmail: encryptText("jan@example.test"),
            })
            .returning({ id: people.id });
        jan = person?.id ?? "";
        await db().insert(transcriptSpeakers).values({
            userId: ALICE,
            transcriptionId: sharedTranscript,
            label: "speaker_0",
            personId: jan,
            source: "user",
            status: "confirmed",
            confirmedByUserId: ALICE,
        });
        await acceptCorrection({
            userId: ALICE,
            transcriptionId: sharedTranscript,
            revision: 0,
            anchor: at("Novák"),
            kind: "correct",
            target: { personId: jan },
            replacement: "Novotný",
            actorUserId: ALICE,
            orgUserId,
        });
        const [root] = await db()
            .select({ id: recordingFolders.id })
            .from(recordingFolders)
            .where(eq(recordingFolders.userId, orgUserId));
        await addRecordingToFolder({
            userId: ALICE,
            recordingId: SHARED,
            folderId: root?.id ?? "",
        });

        // A colleague's Organization person, and the Organization's own
        // correction naming them on Alice's shared transcript.
        const [other] = await db()
            .insert(people)
            .values({
                userId: orgUserId,
                displayName: encryptText("Honza Dvořák"),
                primaryEmail: encryptText("bravo-person@example.test"),
                notes: encryptText("BRAVO-ORG-NOTES"),
                createdByUserId: BRAVO,
            })
            .returning({ id: people.id });
        colleague = other?.id ?? "";
        await acceptCorrection({
            userId: ALICE,
            transcriptionId: sharedTranscript,
            revision: 0,
            anchor: at("Honzovi"),
            kind: "correct",
            target: { personId: colleague },
            replacement: "BRAVO-CORRECTION",
            actorUserId: orgUserId,
            orgUserId,
        });
        // Alice once said her speaker is not the colleague's person, and
        // a colleague re-confirmed her speaker and wrote notes on Jan.
        await db().insert(transcriptSpeakerRejections).values({
            userId: ALICE,
            transcriptionId: sharedTranscript,
            label: "speaker_0",
            personId: colleague,
        });
        await db()
            .update(transcriptSpeakers)
            .set({ confirmedByUserId: BRAVO })
            .where(eq(transcriptSpeakers.transcriptionId, sharedTranscript));
        await db()
            .insert(personNotes)
            .values({
                personId: jan,
                userId: BRAVO,
                notes: encryptText("BRAVO-OVERLAY-NOTES"),
            });
    });

    async function archive(scope: ArchiveScope) {
        const storage = new ArchiveStorage();
        await buildAndUploadExportArchive({
            scope,
            sourceStorage: storage,
            destinationStorage: storage,
            storageKey: "exports/archive.zip",
        });
        const directory = await unzipper.Open.buffer(storage.uploaded);
        const files = new Map<string, string>();
        for (const entry of directory.files) {
            files.set(entry.path, (await entry.buffer()).toString("utf-8"));
        }
        const json = (path: string) => JSON.parse(files.get(path) ?? "{}");
        return { text: [...files.values()].join("\n"), json, files };
    }

    function profileRevisionReferences(archive: {
        files: Map<string, string>;
        json: (path: string) => unknown;
    }) {
        const profileData = archive.json("profiles/profiles.json") as {
            profiles?: { id: string }[];
            revisions?: { id: string }[];
            externalProfileIds?: string[];
            externalRevisionIds?: string[];
        };
        const resolvedProfiles = new Set([
            ...(profileData.profiles ?? []).map((profile) => profile.id),
            ...(profileData.externalProfileIds ?? []),
        ]);
        const resolved = new Set([
            ...(profileData.revisions ?? []).map((revision) => revision.id),
            ...(profileData.externalRevisionIds ?? []),
        ]);
        const profileReferences = new Set<string>();
        const references = new Set<string>();
        const visit = (value: unknown): void => {
            if (Array.isArray(value)) {
                for (const child of value) visit(child);
                return;
            }
            if (!value || typeof value !== "object") return;
            for (const [key, child] of Object.entries(value)) {
                if (key === "profileId" && typeof child === "string") {
                    profileReferences.add(child);
                }
                if (key === "profileRevisionId" && typeof child === "string") {
                    references.add(child);
                }
                visit(child);
            }
        };
        for (const [path, contents] of archive.files) {
            if (path.endsWith(".json")) visit(JSON.parse(contents));
        }
        return { profileReferences, resolvedProfiles, references, resolved };
    }

    it("resolves the scope from the account", async () => {
        expect(await resolveArchiveScope(ALICE)).toEqual({
            kind: "personal",
            userId: ALICE,
        });
        expect(await resolveArchiveScope(orgUserId)).toEqual({
            kind: "organization",
            orgUserId,
        });
        mockEnv.SELF_HOST_MODE = "local";
        try {
            await expect(resolveArchiveScope(orgUserId)).rejects.toMatchObject({
                statusCode: 409,
            });
        } finally {
            mockEnv.SELF_HOST_MODE = "shared";
        }
    });

    it("gives a person their own recordings and nothing a colleague or the Organization wrote", async () => {
        const { text, json } = await archive({
            kind: "personal",
            userId: ALICE,
        });
        expect(json("manifest.json").scope).toBe("personal");
        expect(
            json("manifest.json").recordings.map(
                (row: { id: string }) => row.id,
            ),
        ).toEqual(expect.arrayContaining([SHARED, PRIVATE_ALICE]));
        expect(json("manifest.json").recordings).toHaveLength(2);
        expect(text).not.toContain("BRAVO");
        expect(text).not.toContain(BRAVO);
        expect(text).not.toContain(PRIVATE_BRAVO);

        const knowledge = json("knowledge/people.json");
        // Her own correction, published by the share, is still hers.
        expect(
            knowledge.corrections.map((row: { heard: string }) => row.heard),
        ).toEqual(["Novák"]);
        // Jan she created: in full. The colleague's person: a name.
        expect(knowledge.people).toContainEqual(
            expect.objectContaining({
                id: jan,
                organization: true,
                primaryEmail: "jan@example.test",
                notes: null,
            }),
        );
        expect(knowledge.people).toContainEqual(
            expect.objectContaining({
                id: colleague,
                displayName: "Honza Dvořák",
                organization: true,
                primaryEmail: null,
                notes: null,
            }),
        );
        expect(knowledge.attributions).toEqual([
            expect.objectContaining({ personId: jan, confirmedByUserId: null }),
        ]);
    });

    it("gives the colleague none of Alice's recordings", async () => {
        const { text, json } = await archive({
            kind: "personal",
            userId: BRAVO,
        });
        expect(
            json("manifest.json").recordings.map(
                (row: { id: string }) => row.id,
            ),
        ).toEqual([PRIVATE_BRAVO]);
        expect(text).not.toContain(SHARED);
        expect(text).not.toContain("Novák");
        expect(text).not.toContain("Alice");
    });

    it("round-trips scoped Learn name memory with remapped items and no instance hashes", async () => {
        const time = "2026-09-01T10:00:00.000Z";
        const seen = { firstSeenAt: time, lastSeenAt: time };
        const personal = {
            kind: "entity",
            typeKey: "product",
            name: "Velnatrix",
        } as const;
        const organization = { ...personal, name: "Serivon" };
        await db().transaction(async (tx) => {
            await upsertLearnSeenNamesInTx(tx, ALICE, [
                {
                    ...personal,
                    itemSources: {
                        [PRIVATE_ALICE]: { private: seen },
                        [SHARED]: { private: seen },
                    },
                },
            ]);
            await upsertLearnSeenNamesInTx(tx, orgUserId, [
                {
                    ...organization,
                    itemSources: {
                        [SHARED]: { org: seen },
                        [PRIVATE_ALICE]: { org: seen },
                    },
                },
            ]);
        });
        const path = "knowledge/learn-seen-names.json";
        const aliceArchive = await archive({ kind: "personal", userId: ALICE });
        const orgArchive = await archive({ kind: "organization", orgUserId });
        const personalSidecar = aliceArchive.json(path);
        const orgSidecar = orgArchive.json(path);
        expect(personalSidecar).toEqual({
            version: 1,
            scope: "personal",
            names: [
                {
                    ...personal,
                    sources: [
                        { itemId: SHARED, view: "private", ...seen },
                        { itemId: PRIVATE_ALICE, view: "private", ...seen },
                    ],
                },
            ],
        });
        expect(orgSidecar).toEqual({
            version: 1,
            scope: "organization",
            names: [
                {
                    ...organization,
                    sources: [{ itemId: SHARED, view: "org", ...seen }],
                },
            ],
        });
        expect(aliceArchive.json("manifest.json")).toMatchObject({
            learnSeenNames: { count: 1, path },
        });
        const [original] = await db()
            .select()
            .from(learnSeenNames)
            .where(eq(learnSeenNames.userId, ALICE));
        expect(aliceArchive.files.get(path)).not.toContain(original?.nameHash);

        async function restore(
            userId: string,
            sidecar: unknown,
            idMap: Record<string, string>,
        ) {
            sessionUser.id = userId;
            return restoreSeenNames(
                new Request(
                    "http://localhost/api/knowledge/learn-seen-names/restore",
                    {
                        method: "POST",
                        headers: { "content-type": "application/json" },
                        body: JSON.stringify({ archive: sidecar, idMap }),
                    },
                ),
            );
        }
        expect(
            (await restore(BRAVO, orgSidecar, { [SHARED]: PRIVATE_BRAVO }))
                .status,
        ).toBe(400);
        for (let attempt = 0; attempt < 2; attempt++) {
            const result = await restore(BRAVO, personalSidecar, {
                [PRIVATE_ALICE]: PRIVATE_BRAVO,
                [SHARED]: SHARED,
            });
            expect(result.status).toBe(200);
            expect(await result.json()).toEqual({
                restored: 1,
                skippedSources: 1,
                skippedNames: 0,
            });
        }
        const [restored] = await db()
            .select()
            .from(learnSeenNames)
            .where(eq(learnSeenNames.userId, BRAVO));
        expect(restored).toMatchObject({
            seenCount: 1,
            firstItemId: PRIVATE_BRAVO,
            itemSources: { [PRIVATE_BRAVO]: { private: seen } },
        });
        expect(restored?.nameHash).not.toBe(original?.nameHash);
        expect(restored?.name).not.toBe(original?.name);

        const restoredOrg = await restore(orgUserId, orgSidecar, {
            [SHARED]: SHARED,
        });
        expect(restoredOrg.status).toBe(200);
        expect(await restoredOrg.json()).toEqual({
            restored: 1,
            skippedSources: 0,
            skippedNames: 0,
        });
    });

    it("restores a mail-header name at the limit from a real archive alongside an overlong legacy name", async () => {
        const time = "2026-09-01T10:00:00.000Z";
        const valid = `Mira ${"V".repeat(195)}`;
        const long = Array<string>(175).fill("Velran").join(" ");
        const headers = participantProposals(
            [valid, `${valid}a`, long].map((displayName, index) => ({
                ref: `p${index}`,
                address: `mail${index}@example.test`,
                displayName,
                roles: ["from"],
            })),
            new Map(),
            (address) => address,
            { knownPerson: "Known person", newPerson: "Mail participant" },
        );
        const names = headers.map(({ payload }) => payload.name);
        expect(names).toEqual([valid]);
        await db().transaction((tx) =>
            upsertLearnSeenNamesInTx(
                tx,
                ALICE,
                [...names, long].map((name) => ({
                    name,
                    kind: "person",
                    typeKey: null,
                    itemSources: {
                        [PRIVATE_ALICE]: {
                            private: { firstSeenAt: time, lastSeenAt: time },
                        },
                    },
                })),
            ),
        );
        const backup = await archive({ kind: "personal", userId: ALICE });
        const sidecar = backup.json("knowledge/learn-seen-names.json");
        expect(sidecar.names).toHaveLength(2);
        sessionUser.id = BRAVO;
        const result = await restoreSeenNames(
            new Request(
                "http://localhost/api/knowledge/learn-seen-names/restore",
                {
                    method: "POST",
                    body: JSON.stringify({
                        archive: sidecar,
                        idMap: { [PRIVATE_ALICE]: PRIVATE_BRAVO },
                    }),
                },
            ),
        );
        expect(result.status).toBe(200);
        expect(await result.json()).toMatchObject({
            restored: 1,
            skippedNames: 1,
        });
    });

    it("makes both knowledge restore endpoints unavailable on hosted deployments", async () => {
        sessionUser.id = ALICE;
        mockEnv.IS_HOSTED = true;
        try {
            const input = {
                archive: { version: 1, scope: "personal", names: [] },
                idMap: {},
            };
            const request = (path: string) =>
                new Request(`http://localhost/api/knowledge/${path}/restore`, {
                    method: "POST",
                    body: JSON.stringify(input),
                });
            expect((await restoreCare(request("care"))).status).toBe(404);
            expect(
                (await restoreSeenNames(request("learn-seen-names"))).status,
            ).toBe(404);
        } finally {
            mockEnv.IS_HOSTED = false;
        }
    });

    it("gives the Organization every shared recording with its owner, and nobody's private content", async () => {
        const { text, json } = await archive({
            kind: "organization",
            orgUserId,
        });
        const manifest = json("manifest.json");
        expect(manifest.scope).toBe("organization");
        expect(manifest.recordings).toEqual([
            expect.objectContaining({
                id: SHARED,
                owner: {
                    id: ALICE,
                    name: "Alice",
                    email: "alice@example.test",
                },
            }),
        ]);
        expect(text).not.toContain(PRIVATE_ALICE);
        expect(text).not.toContain("Alice private words.");
        expect(text).not.toContain("BRAVO-PRIVATE");
        expect(text).not.toContain("BRAVO-OVERLAY-NOTES");

        const knowledge = json("knowledge/people.json");
        expect(
            knowledge.corrections.map((row: { heard: string }) => row.heard),
        ).toEqual(expect.arrayContaining(["Novák", "Honzovi"]));
        expect(knowledge.people).toContainEqual(
            expect.objectContaining({
                id: colleague,
                createdByUserId: BRAVO,
                notes: "BRAVO-ORG-NOTES",
            }),
        );
        // The owners' speaker rows on the shared transcript come along.
        expect(knowledge.attributions).toContainEqual(
            expect.objectContaining({
                transcriptionId: sharedTranscript,
                personId: jan,
            }),
        );
        const folders = json("organization/folders.json");
        expect(folders.assignments).toContainEqual(
            expect.objectContaining({ recordingId: SHARED }),
        );
    });

    it("carries tasks, proposals and follow-ups by the same rules, and none to an assignee", async () => {
        // A colleague's Organization person, named only by a task.
        const [petra] = await db()
            .insert(people)
            .values({
                userId: orgUserId,
                displayName: encryptText("Petra Malá"),
                primaryEmail: encryptText("BRAVO-PETRA@example.test"),
                createdByUserId: BRAVO,
            })
            .returning({ id: people.id });
        const [call] = await db()
            .insert(recordingTasks)
            .values({
                itemId: SHARED,
                userId: ALICE,
                status: "open",
                text: encryptText("Call Petra"),
                assigneePersonId: petra?.id,
                source: "riffado",
                createdByUserId: ALICE,
            })
            .returning({ id: recordingTasks.id });
        await db()
            .insert(recordingTasks)
            .values([
                {
                    itemId: SHARED,
                    userId: ALICE,
                    status: "proposed",
                    text: encryptText("Book the venue"),
                    source: "riffado",
                    ticked: true,
                },
                {
                    itemId: SHARED,
                    userId: ALICE,
                    status: "open",
                    text: encryptText("BRAVO-ORG-TASK"),
                    source: "manual",
                    createdByUserId: orgUserId,
                },
                {
                    itemId: PRIVATE_BRAVO,
                    userId: BRAVO,
                    status: "open",
                    text: encryptText("BRAVO-PRIVATE-TASK"),
                    source: "manual",
                    createdByUserId: BRAVO,
                },
            ]);
        await db()
            .insert(taskUpdateProposals)
            .values({
                taskId: call?.id ?? "",
                itemId: PRIVATE_ALICE,
                userId: ALICE,
                kind: "done",
                quote: encryptText("I called Petra"),
            });
        type Archive = Awaited<ReturnType<typeof archive>>;
        const listed = (from: Archive, recordingId: string, file: string) => {
            const entry = from
                .json("manifest.json")
                .recordings.find(
                    (row: { id: string }) => row.id === recordingId,
                );
            const path = entry?.[file]?.path;
            return path ? from.json(path) : [];
        };
        const texts = (from: Archive, recordingId: string) =>
            listed(from, recordingId, "tasks")
                .map((task: { text: string }) => task.text)
                .sort();

        const alice = await archive({ kind: "personal", userId: ALICE });
        expect(texts(alice, SHARED)).toEqual(["Book the venue", "Call Petra"]);
        expect(listed(alice, SHARED, "tasks")).toContainEqual(
            expect.objectContaining({
                status: "proposed",
                review: { ticked: true, assigneeCheck: false },
            }),
        );
        expect(listed(alice, PRIVATE_ALICE, "taskUpdates")).toEqual([
            expect.objectContaining({
                taskId: call?.id,
                kind: "done",
                quote: "I called Petra",
            }),
        ]);
        // The assignee goes by name, as a colleague's person does.
        expect(alice.json("knowledge/people.json").people).toContainEqual(
            expect.objectContaining({
                id: petra?.id,
                displayName: "Petra Malá",
                organization: true,
                primaryEmail: null,
            }),
        );
        expect(alice.text).not.toContain("BRAVO");

        // The colleague: their own task, none of Alice's, whoever they name.
        const bravo = await archive({ kind: "personal", userId: BRAVO });
        expect(texts(bravo, PRIVATE_BRAVO)).toEqual(["BRAVO-PRIVATE-TASK"]);
        for (const words of ["Call Petra", "Book the venue", "I called"]) {
            expect(bravo.text).not.toContain(words);
        }

        // The Organization: every task of the shared recording, nothing private.
        const organization = await archive({ kind: "organization", orgUserId });
        expect(texts(organization, SHARED)).toEqual([
            "BRAVO-ORG-TASK",
            "Book the venue",
            "Call Petra",
        ]);
        expect(organization.text).not.toContain("BRAVO-PRIVATE-TASK");
        expect(organization.text).not.toContain("I called Petra");
    });

    it("archives scoped task evidence, home moves, profiles, and referenced revisions", async () => {
        const [task] = await db()
            .insert(recordingTasks)
            .values({
                itemId: SHARED,
                userId: ALICE,
                status: "open",
                text: encryptText("Prepare the launch"),
                source: "riffado",
                createdByUserId: ALICE,
                originItemId: PRIVATE_ALICE,
            })
            .returning({ id: recordingTasks.id });
        const taskId = task?.id ?? "";
        const [organizationTask] = await db()
            .insert(recordingTasks)
            .values({
                itemId: PRIVATE_ALICE,
                userId: ALICE,
                status: "open",
                text: encryptText("Organization-only private match task"),
                source: "manual",
                createdByUserId: orgUserId,
            })
            .returning({ id: recordingTasks.id });
        const organizationTaskId = organizationTask?.id ?? "";
        const orgRoot = await db()
            .select({ id: recordingFolders.id })
            .from(recordingFolders)
            .where(eq(recordingFolders.userId, orgUserId))
            .then((rows) => rows[0]?.id ?? "");
        await db().insert(recordingFolderAssignments).values({
            itemId: PRIVATE_BRAVO,
            userId: BRAVO,
            folderId: orgRoot,
        });

        const statementAt = new Date("2026-09-02T10:00:00Z");
        await db()
            .insert(taskMentions)
            .values([
                {
                    taskId,
                    itemId: SHARED,
                    userId: ALICE,
                    view: "org",
                    quote: encryptText("We should prepare the launch"),
                    evidenceStartMs: 1_000,
                    contentSourceId: "source-shared",
                    contentRevision: 0,
                    statementAt,
                    matchDecision: "accepted",
                    decidedByUserId: ALICE,
                    decidedAt: new Date("2026-09-02T10:05:00Z"),
                },
                {
                    taskId,
                    itemId: SHARED,
                    userId: ALICE,
                    view: "private",
                    quote: encryptText("ALICE-PRIVATE-MENTION"),
                    evidenceStartMs: 2_000,
                    statementAt,
                    matchDecision: "rejected",
                    decidedByUserId: ALICE,
                    decidedAt: new Date("2026-09-02T10:06:00Z"),
                },
                {
                    taskId,
                    itemId: PRIVATE_ALICE,
                    userId: ALICE,
                    view: "org",
                    quote: encryptText("ALICE-WITHDRAWN-MENTION"),
                    evidenceStartMs: 3_000,
                    statementAt,
                    matchDecision: "rejected",
                    decidedByUserId: ALICE,
                    decidedAt: new Date("2026-09-02T10:07:00Z"),
                },
                {
                    taskId,
                    itemId: PRIVATE_BRAVO,
                    userId: BRAVO,
                    view: "org",
                    quote: encryptText("BRAVO-OTHER-OWNER-QUOTE"),
                    evidenceStartMs: 4_000,
                    statementAt,
                    matchDecision: "accepted",
                    decidedByUserId: BRAVO,
                    decidedAt: new Date("2026-09-02T10:08:00Z"),
                },
                {
                    taskId: organizationTaskId,
                    itemId: PRIVATE_ALICE,
                    userId: ALICE,
                    view: "private",
                    quote: encryptText("ALICE-ORGANIZATION-TASK-QUOTE"),
                    evidenceStartMs: 3_500,
                    statementAt,
                    matchDecision: "accepted",
                    decidedByUserId: ALICE,
                    decidedAt: new Date("2026-09-02T10:08:30Z"),
                },
            ]);
        await db()
            .insert(taskHomeMoves)
            .values({
                taskId,
                fromItemId: PRIVATE_ALICE,
                toItemId: SHARED,
                fromUserId: ALICE,
                toUserId: ALICE,
                reason: "withdrawn",
                actorUserId: ALICE,
                createdAt: new Date("2026-09-02T10:09:00Z"),
            });
        await db()
            .insert(taskUpdateProposals)
            .values([
                {
                    taskId,
                    itemId: SHARED,
                    userId: ALICE,
                    kind: "done",
                    quote: encryptText("This was already completed"),
                    evidenceStartMs: 5_000,
                    state: "obsolete",
                    obsoleteReason: "earlier_statement",
                    ticked: false,
                },
                {
                    taskId,
                    itemId: PRIVATE_ALICE,
                    userId: ALICE,
                    kind: "due_phrase",
                    duePhrase: encryptText("after the launch"),
                    quote: encryptText("Move it until after the launch"),
                    evidenceStartMs: 6_000,
                    state: "awaiting_share",
                    ticked: false,
                },
            ]);

        await db()
            .insert(processingProfiles)
            .values({
                id: "profile-alice",
                ownerUserId: ALICE,
                scope: "personal",
                channel: "audio",
                name: encryptText("Alice audio"),
                description: encryptText("Alice profile description"),
                currentRevisionId: "revision-alice-current",
                createdBy: ALICE,
                updatedBy: ALICE,
            });
        await db()
            .insert(processingProfileRevisions)
            .values([
                {
                    id: "revision-alice-old",
                    profileId: "profile-alice",
                    settings: encryptText(JSON.stringify({ version: "old" })),
                    createdBy: ALICE,
                },
                {
                    id: "revision-alice-current",
                    profileId: "profile-alice",
                    settings: encryptText(
                        JSON.stringify({ version: "current" }),
                    ),
                    createdBy: ALICE,
                },
            ]);
        await db()
            .update(transcriptions)
            .set({
                profileRevisionId: "revision-alice-old",
                builtinPromptsVersion: "2026-10",
                inputs: { contentRevision: 0 },
                payerUserId: ALICE,
            })
            .where(eq(transcriptions.id, sharedTranscript));

        await db()
            .insert(processingProfiles)
            .values({
                id: "profile-org",
                ownerUserId: orgUserId,
                scope: "organization",
                channel: "audio",
                name: encryptText("Organization audio"),
                currentRevisionId: "revision-org-current",
                createdBy: orgUserId,
                updatedBy: orgUserId,
            });
        await db()
            .insert(processingProfileRevisions)
            .values({
                id: "revision-org-current",
                profileId: "profile-org",
                settings: encryptText(JSON.stringify({ version: "org" })),
                createdBy: orgUserId,
            });
        await db()
            .insert(learnRuns)
            .values({
                id: "learn-org",
                userId: ALICE,
                scopeUserId: orgUserId,
                itemId: SHARED,
                transcriptionId: sharedTranscript,
                view: "org",
                actorUserId: orgUserId,
                payerUserId: orgUserId,
                trigger: "auto",
                transcriptRevision: 0,
                vocabularyVersion: 1,
                profileRevisionId: "revision-org-current",
                builtinPromptsVersion: "2026-10",
                inputs: { contentRevision: 0 },
                status: "finished",
            });
        await db()
            .insert(learnRuns)
            .values({
                id: "learn-personal-org-profile",
                userId: ALICE,
                scopeUserId: ALICE,
                itemId: PRIVATE_ALICE,
                transcriptionId: sharedTranscript,
                view: "private",
                actorUserId: ALICE,
                payerUserId: ALICE,
                trigger: "manual",
                transcriptRevision: 0,
                vocabularyVersion: 1,
                profileRevisionId: "revision-org-current",
                builtinPromptsVersion: "2026-10",
                inputs: { contentRevision: 0 },
                status: "finished",
            });

        const personal = await archive({ kind: "personal", userId: ALICE });
        const personalMentions = personal.json("tasks/mentions.json");
        expect(personalMentions).toContainEqual(
            expect.objectContaining({
                taskId,
                itemId: SHARED,
                external: false,
                taskExternal: false,
                quote: "We should prepare the launch",
                matchDecision: "accepted",
            }),
        );
        expect(personalMentions).toContainEqual(
            expect.objectContaining({
                taskId: organizationTaskId,
                itemId: PRIVATE_ALICE,
                external: false,
                taskExternal: true,
                evidenceStartMs: 3_500,
                quote: "ALICE-ORGANIZATION-TASK-QUOTE",
                matchDecision: "accepted",
            }),
        );
        expect(personal.text).not.toContain(
            "Organization-only private match task",
        );
        expect(personalMentions).toContainEqual({
            taskId,
            itemId: PRIVATE_BRAVO,
            external: true,
            taskExternal: false,
            statementAt: statementAt.toISOString(),
            matchDecision: "accepted",
            decidedAt: "2026-09-02T10:08:00.000Z",
            createdAt: expect.any(String),
            updatedAt: expect.any(String),
        });
        expect(personal.text).not.toContain("BRAVO-OTHER-OWNER-QUOTE");
        expect(personal.json("tasks/home-moves.json")).toContainEqual(
            expect.objectContaining({
                taskId,
                fromItemId: PRIVATE_ALICE,
                fromItemExternal: false,
                toItemId: SHARED,
                toItemExternal: false,
                reason: "withdrawn",
            }),
        );
        const personalProfiles = personal.json("profiles/profiles.json");
        expect(personalProfiles.profiles).toContainEqual(
            expect.objectContaining({
                id: "profile-alice",
                name: "Alice audio",
                description: "Alice profile description",
            }),
        );
        expect(personalProfiles.revisions).toEqual(
            expect.arrayContaining([
                expect.objectContaining({
                    id: "revision-alice-old",
                    settings: { version: "old" },
                }),
                expect.objectContaining({
                    id: "revision-alice-current",
                    settings: { version: "current" },
                }),
            ]),
        );
        expect(personalProfiles.profiles).not.toContainEqual(
            expect.objectContaining({ id: "profile-org" }),
        );
        expect(personalProfiles.externalRevisionIds).toContain(
            "revision-org-current",
        );
        expect(personalProfiles.revisions).not.toContainEqual(
            expect.objectContaining({ id: "revision-org-current" }),
        );
        const personalManifest = personal.json("manifest.json");
        const sharedEntry = personalManifest.recordings.find(
            (row: { id: string }) => row.id === SHARED,
        );
        expect(personal.json(sharedEntry.transcripts.path)).toContainEqual(
            expect.objectContaining({
                id: sharedTranscript,
                profileRevisionId: "revision-alice-old",
                builtinPromptsVersion: "2026-10",
                inputs: { contentRevision: 0 },
                payerUserId: ALICE,
            }),
        );
        expect(personal.json(sharedEntry.taskUpdates.path)).toContainEqual(
            expect.objectContaining({
                taskId,
                state: "obsolete",
                obsoleteReason: "earlier_statement",
                decidedByUserId: null,
                quote: "This was already completed",
            }),
        );
        const privateEntry = personalManifest.recordings.find(
            (row: { id: string }) => row.id === PRIVATE_ALICE,
        );
        expect(personal.json(privateEntry.taskUpdates.path)).toContainEqual(
            expect.objectContaining({
                taskId,
                state: "awaiting_share",
                quote: "Move it until after the launch",
            }),
        );

        const organization = await archive({
            kind: "organization",
            orgUserId,
        });
        const organizationMentions = organization.json("tasks/mentions.json");
        expect(organizationMentions).toContainEqual(
            expect.objectContaining({
                taskId,
                itemId: PRIVATE_BRAVO,
                external: false,
                quote: "BRAVO-OTHER-OWNER-QUOTE",
            }),
        );
        expect(organization.text).not.toContain("ALICE-PRIVATE-MENTION");
        expect(organization.text).not.toContain("ALICE-WITHDRAWN-MENTION");
        expect(organizationMentions).not.toContainEqual(
            expect.objectContaining({ itemId: PRIVATE_ALICE }),
        );
        const organizationProfiles = organization.json(
            "profiles/profiles.json",
        );
        expect(organizationProfiles.profiles).toContainEqual(
            expect.objectContaining({ id: "profile-org" }),
        );
        expect(organizationProfiles.revisions).toContainEqual(
            expect.objectContaining({
                id: "revision-org-current",
                settings: { version: "org" },
            }),
        );
        expect(organizationProfiles.profiles).not.toContainEqual(
            expect.objectContaining({ id: "profile-alice" }),
        );
        expect(organization.json("knowledge/learn.json").runs).toContainEqual(
            expect.objectContaining({
                id: "learn-org",
                profileRevisionId: "revision-org-current",
                builtinPromptsVersion: "2026-10",
                inputs: { contentRevision: 0 },
                payerUserId: orgUserId,
            }),
        );
        const personalProfileReferences = profileRevisionReferences(personal);
        expect(
            [...personalProfileReferences.references].every((id) =>
                personalProfileReferences.resolved.has(id),
            ),
        ).toBe(true);
        const organizationProfileReferences =
            profileRevisionReferences(organization);
        expect(
            [...organizationProfileReferences.references].every((id) =>
                organizationProfileReferences.resolved.has(id),
            ),
        ).toBe(true);
        expect(organizationProfiles.externalRevisionIds).toContain(
            "revision-alice-old",
        );
        expect(organizationProfiles.revisions).not.toContainEqual(
            expect.objectContaining({ id: "revision-alice-old" }),
        );
        expect(organizationMentions).not.toContainEqual(
            expect.objectContaining({ taskId: organizationTaskId }),
        );
    });

    it("archives processing choices in the scope that owns each folder, item view, or pending placement", async () => {
        await db()
            .insert(processingProfiles)
            .values([
                {
                    id: "profile-alice-choice",
                    ownerUserId: ALICE,
                    scope: "personal",
                    channel: "audio",
                    name: encryptText("Alice choice"),
                    currentRevisionId: "revision-alice-choice",
                    createdBy: ALICE,
                    updatedBy: ALICE,
                },
                {
                    id: "profile-org-choice",
                    ownerUserId: orgUserId,
                    scope: "organization",
                    channel: "audio",
                    name: encryptText("Organization choice"),
                    currentRevisionId: "revision-org-choice",
                    createdBy: orgUserId,
                    updatedBy: orgUserId,
                },
            ]);
        await db()
            .insert(processingProfileRevisions)
            .values([
                {
                    id: "revision-alice-choice",
                    profileId: "profile-alice-choice",
                    settings: encryptText(JSON.stringify({ choice: "alice" })),
                    createdBy: ALICE,
                },
                {
                    id: "revision-org-choice",
                    profileId: "profile-org-choice",
                    settings: encryptText(JSON.stringify({ choice: "org" })),
                    createdBy: orgUserId,
                },
            ]);
        await db()
            .insert(recordingFolders)
            .values([
                {
                    id: "folder-alice-choice",
                    userId: ALICE,
                    name: encryptText("Alice processing"),
                    nameHash: "alice-processing",
                    kind: "custom",
                },
                {
                    id: "folder-org-choice",
                    userId: orgUserId,
                    name: encryptText("Organization processing"),
                    nameHash: "organization-processing",
                    kind: "custom",
                },
                {
                    id: "folder-bravo-choice",
                    userId: BRAVO,
                    name: encryptText("BRAVO-PROCESSING-FOLDER"),
                    nameHash: "bravo-processing",
                    kind: "custom",
                },
            ]);
        await db()
            .insert(folderDefaultProfiles)
            .values([
                {
                    folderId: "folder-alice-choice",
                    channel: "audio",
                    profileId: "profile-alice-choice",
                },
                {
                    folderId: "folder-alice-choice",
                    channel: "mail",
                    profileId: null,
                    manualOnly: true,
                },
                {
                    folderId: "folder-org-choice",
                    channel: "audio",
                    profileId: "profile-org-choice",
                },
                {
                    folderId: "folder-bravo-choice",
                    channel: "audio",
                    profileId: null,
                    manualOnly: true,
                },
            ]);
        const itemChoices = [
            {
                itemId: PRIVATE_ALICE,
                userId: ALICE,
                view: "private" as const,
                profileId: "profile-alice-choice",
                profileRevisionId: "revision-alice-choice",
                manualOnly: false,
            },
            {
                itemId: SHARED,
                userId: ALICE,
                view: "private" as const,
                profileId: null,
                profileRevisionId: null,
                manualOnly: true,
            },
            {
                itemId: SHARED,
                userId: ALICE,
                view: "org" as const,
                profileId: "profile-org-choice",
                profileRevisionId: "revision-org-choice",
                manualOnly: false,
            },
            {
                itemId: PRIVATE_BRAVO,
                userId: BRAVO,
                view: "private" as const,
                profileId: null,
                profileRevisionId: null,
                manualOnly: true,
            },
        ];
        for (const choice of itemChoices) {
            await db()
                .insert(itemProcessing)
                .values(choice)
                .onConflictDoUpdate({
                    target: [itemProcessing.itemId, itemProcessing.view],
                    set: {
                        profileId: choice.profileId,
                        profileRevisionId: choice.profileRevisionId,
                        manualOnly: choice.manualOnly,
                    },
                });
        }
        const requestedAt = new Date("2026-09-03T10:00:00Z");
        const confirmedAt = new Date("2026-09-03T10:05:00Z");
        await db().insert(mailPendingShares).values({
            itemId: PRIVATE_ALICE,
            userId: ALICE,
            folderId: "folder-org-choice",
            createdAt: requestedAt,
            confirmedAt,
        });

        const personal = await archive({ kind: "personal", userId: ALICE });
        expect(personal.json("processing/choices.json")).toEqual({
            folderDefaults: [
                {
                    folderId: "folder-alice-choice",
                    channel: "audio",
                    profileId: "profile-alice-choice",
                    manualOnly: false,
                },
                {
                    folderId: "folder-alice-choice",
                    channel: "mail",
                    profileId: null,
                    manualOnly: true,
                },
            ],
            itemChoices: expect.arrayContaining([
                {
                    itemId: PRIVATE_ALICE,
                    view: "private",
                    profileId: "profile-alice-choice",
                    profileRevisionId: "revision-alice-choice",
                    manualOnly: false,
                },
                {
                    itemId: SHARED,
                    view: "private",
                    profileId: null,
                    profileRevisionId: null,
                    manualOnly: true,
                },
            ]),
            pendingOrganizationPlacements: [
                {
                    itemId: PRIVATE_ALICE,
                    folderId: "folder-org-choice",
                    requestedAt: requestedAt.toISOString(),
                    confirmedAt: confirmedAt.toISOString(),
                },
            ],
        });
        expect(
            personal.json("processing/choices.json").itemChoices,
        ).toHaveLength(2);
        expect(personal.json("manifest.json").processing).toEqual({
            folderDefaults: 2,
            itemChoices: 2,
            pendingOrganizationPlacements: 1,
            path: "processing/choices.json",
        });
        const personalProfileReferences = profileRevisionReferences(personal);
        expect(
            [...personalProfileReferences.profileReferences].every((id) =>
                personalProfileReferences.resolvedProfiles.has(id),
            ),
        ).toBe(true);
        expect(
            [...personalProfileReferences.references].every((id) =>
                personalProfileReferences.resolved.has(id),
            ),
        ).toBe(true);
        expect(personal.text).not.toContain("BRAVO-PROCESSING-FOLDER");
        expect(personal.json("profiles/profiles.json").profiles).toContainEqual(
            expect.objectContaining({ id: "profile-alice-choice" }),
        );
        expect(
            personal.json("profiles/profiles.json").revisions,
        ).toContainEqual(
            expect.objectContaining({ id: "revision-alice-choice" }),
        );

        const organization = await archive({
            kind: "organization",
            orgUserId,
        });
        expect(organization.json("processing/choices.json")).toEqual({
            folderDefaults: [
                {
                    folderId: "folder-org-choice",
                    channel: "audio",
                    profileId: "profile-org-choice",
                    manualOnly: false,
                },
            ],
            itemChoices: [
                {
                    itemId: SHARED,
                    view: "org",
                    profileId: "profile-org-choice",
                    profileRevisionId: "revision-org-choice",
                    manualOnly: false,
                },
            ],
            pendingOrganizationPlacements: [],
        });
        expect(organization.json("manifest.json").processing).toEqual({
            folderDefaults: 1,
            itemChoices: 1,
            pendingOrganizationPlacements: 0,
            path: "processing/choices.json",
        });
        const organizationProfileReferences =
            profileRevisionReferences(organization);
        expect(
            [...organizationProfileReferences.profileReferences].every((id) =>
                organizationProfileReferences.resolvedProfiles.has(id),
            ),
        ).toBe(true);
        expect(
            [...organizationProfileReferences.references].every((id) =>
                organizationProfileReferences.resolved.has(id),
            ),
        ).toBe(true);
        expect(organization.text).not.toContain("folder-alice-choice");
        expect(organization.text).not.toContain(PRIVATE_ALICE);
        expect(
            organization.json("profiles/profiles.json").profiles,
        ).toContainEqual(expect.objectContaining({ id: "profile-org-choice" }));
        expect(
            organization.json("profiles/profiles.json").revisions,
        ).toContainEqual(
            expect.objectContaining({ id: "revision-org-choice" }),
        );

        const bravo = await archive({ kind: "personal", userId: BRAVO });
        expect(bravo.json("processing/choices.json")).toEqual({
            folderDefaults: [
                {
                    folderId: "folder-bravo-choice",
                    channel: "audio",
                    profileId: null,
                    manualOnly: true,
                },
            ],
            itemChoices: [
                {
                    itemId: PRIVATE_BRAVO,
                    view: "private",
                    profileId: null,
                    profileRevisionId: null,
                    manualOnly: true,
                },
            ],
            pendingOrganizationPlacements: [],
        });
        expect(bravo.text).not.toContain("folder-alice-choice");
        expect(bravo.text).not.toContain("profile-alice-choice");
    });

    it("exports tombstoned profile metadata and all immutable revisions while preserving scope", async () => {
        const deletedAt = new Date("2026-10-20T12:00:00Z");
        await db()
            .insert(processingProfiles)
            .values({
                id: "deleted-profile",
                ownerUserId: ALICE,
                scope: "personal",
                channel: "audio",
                name: encryptText("Historical profile"),
                currentRevisionId: "deleted-current",
                deletedAt,
            });
        await db()
            .insert(processingProfileRevisions)
            .values(
                ["deleted-first", "deleted-middle", "deleted-current"].map(
                    (id) => ({
                        id,
                        profileId: "deleted-profile",
                        settings: encryptText(JSON.stringify({ version: id })),
                        createdBy: ALICE,
                    }),
                ),
            );
        const personal = await archive({ kind: "personal", userId: ALICE });
        const profiles = personal.json("profiles/profiles.json");
        expect(profiles.profiles).toContainEqual(
            expect.objectContaining({
                id: "deleted-profile",
                name: "Historical profile",
                deletedAt: deletedAt.toISOString(),
            }),
        );
        expect(
            profiles.revisions.filter(
                (r: { profileId: string }) => r.profileId === "deleted-profile",
            ),
        ).toHaveLength(3);
        const other = await archive({ kind: "personal", userId: BRAVO });
        expect(other.text).not.toContain("Historical profile");
    });

    it("backs up the owner trim decision and its old profile revision without publishing it in the Organization archive", async () => {
        await db()
            .insert(processingProfiles)
            .values({
                id: "trim-profile",
                ownerUserId: ALICE,
                scope: "personal",
                channel: "audio",
                name: encryptText("Trim recipe"),
                currentRevisionId: "trim-new",
            });
        await db()
            .insert(processingProfileRevisions)
            .values(
                ["trim-old", "trim-new"].map((id) => ({
                    id,
                    profileId: "trim-profile",
                    settings: encryptText(
                        JSON.stringify(defaultProfileSettings("audio")),
                    ),
                })),
            );
        const proposal: StoredTrimProposal = {
            schemaVersion: 1,
            id: "trim-private",
            promptVersion: 1,
            createdAt: new Date().toISOString(),
            deadline: new Date(Date.now() + 14_400_000).toISOString(),
            transcript: {
                id: sharedTranscript,
                source: "riffado",
                revision: 0,
            },
            revisions: [{ id: sharedTranscript, revision: 0 }],
            inputFingerprint: "source-private-hmac",
            audio: { duration: 12000, fileMd5: "snapshot", cutAt: null },
            profileRevisionId: "trim-old",
            provider: {
                credentialId: "trim-card",
                provider: "Custom",
                model: "local",
                payerUserId: ALICE,
            },
            start: null,
            end: {
                firstRemovedSentenceId: "t0s0",
                startMs: 10000,
                reason: "PRIVATE-TRIM-REASON",
            },
        };
        await db()
            .update(recordings)
            .set({ trimProposal: encryptJsonField(proposal) })
            .where(eq(recordings.id, SHARED));
        const owner = await archive({ kind: "personal", userId: ALICE });
        const row = owner
            .json("manifest.json")
            .recordings.find((r: { id: string }) => r.id === SHARED);
        expect(row.trim.proposal).toMatchObject({
            id: proposal.id,
            deadline: proposal.deadline,
            end: { reason: "PRIVATE-TRIM-REASON" },
        });
        expect(row.trim.proposal).not.toHaveProperty("inputFingerprint");
        expect(row.trim.inputDigest).toMatch(/^[a-f0-9]{64}$/);
        expect(owner.json("profiles/profiles.json").revisions).toContainEqual(
            expect.objectContaining({ id: "trim-old" }),
        );
        const organization = await archive({ kind: "organization", orgUserId });
        expect(organization.text).not.toContain("PRIVATE-TRIM-REASON");
        expect(
            organization
                .json("manifest.json")
                .recordings.find((r: { id: string }) => r.id === SHARED),
        ).not.toHaveProperty("trim");
    });

    it("renders a person's exports without the Organization's corrections", async () => {
        const overlays = await confirmedOverlays({
            ownerUserId: ALICE,
            ownerAuthoredOnly: true,
        });
        expect(overlays.get(sharedTranscript)?.map((row) => row.heard)).toEqual(
            ["Novák"],
        );

        const personal = await getRecordingMarkdownDocument(
            ALICE,
            SHARED,
            "transcript",
            folderExportDocumentOptions("riffado", false),
        );
        expect(personal?.content).toContain("Novotný");
        expect(personal?.content).not.toContain("BRAVO-CORRECTION");
        const organization = await getRecordingMarkdownDocument(
            ALICE,
            SHARED,
            "transcript",
            folderExportDocumentOptions("riffado", true),
        );
        expect(organization?.content).toContain("BRAVO-CORRECTION");

        sessionUser.id = ALICE;
        const own = await (
            await exportFile(
                new Request("https://app.example.test/api/export?format=json"),
            )
        ).text();
        expect(own).toContain(PRIVATE_ALICE);
        expect(own).not.toContain("BRAVO");

        sessionUser.id = orgUserId;
        const shared = await (
            await exportFile(
                new Request("https://app.example.test/api/export?format=json"),
            )
        ).text();
        expect(shared).toContain(SHARED);
        expect(shared).toContain("BRAVO-CORRECTION");
        expect(shared).not.toContain(PRIVATE_ALICE);
        expect(shared).not.toContain(PRIVATE_BRAVO);
    });

    it("lets only the account that made an archive download it", async () => {
        const completed = (userId: string) =>
            db()
                .insert(exportJobs)
                .values({
                    userId,
                    status: "completed",
                    storageKey: `exports/${userId}/job.zip`,
                    completedAt: new Date(),
                })
                .returning({ id: exportJobs.id })
                .then((rows) => rows[0]?.id ?? "");
        const orgJob = await completed(orgUserId);
        const aliceJob = await completed(ALICE);
        const download = (jobId: string) =>
            downloadBackup(
                new Request(
                    `https://app.example.test/api/backup/${jobId}/download`,
                ),
                { params: Promise.resolve({ jobId }) },
            );

        sessionUser.id = ALICE;
        expect((await download(orgJob)).status).toBe(404);
        sessionUser.id = BRAVO;
        expect((await download(aliceJob)).status).toBe(404);
        expect((await download(orgJob)).status).toBe(404);
        sessionUser.id = orgUserId;
        expect((await download(aliceJob)).status).toBe(404);
    });
});

/** Captures the archive; no recording's audio is there. */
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
        for await (const chunk of stream) {
            chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
        }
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
