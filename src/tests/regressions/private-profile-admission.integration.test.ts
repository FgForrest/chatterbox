import { and, eq, sql } from "drizzle-orm";
import { NextRequest } from "next/server";
import {
    afterAll,
    beforeAll,
    beforeEach,
    describe,
    expect,
    it,
    vi,
} from "vitest";
import { POST as summarize } from "@/app/api/recordings/[id]/summary/route";
import {
    asyncJobs,
    chatterItems,
    folderDefaultProfiles,
    itemProcessing,
    learnRuns,
    processingProfileRevisions,
    processingProfiles,
    recordingFolderAssignments,
    recordingFolders,
    restrictedFolderMembers,
    transcriptions,
    users,
} from "@/db/schema";
import { encryptJsonField, encryptText } from "@/lib/encryption/fields";
import {
    moveRecordingBetweenFolders,
    withdrawRecordingInTx,
} from "@/lib/folders/folders";
import { startAutomaticLearn } from "@/lib/learn/auto-learn";
import {
    failLearnRunAfterTerminalJob,
    startLearnRun,
} from "@/lib/learn/learn-job";
import { ensureOrgAccount } from "@/lib/org/account";
import type { PhaseRecord } from "@/lib/pipeline/types";
import { resolveStepProvider } from "@/lib/profiles/providers";
import * as itemProfile from "@/lib/profiles/resolve";
import { defaultProfileSettings } from "@/lib/profiles/settings";
import { updateTitleAfterSummary } from "@/lib/recordings/title-after-summary";
import { queueTrim } from "@/lib/recordings/trim-job";
import { resolveRecordingAccess } from "@/lib/sharing/access";
import { enqueueSummaryJob } from "@/lib/summary/summary-job";
import { queueAutoTopics } from "@/lib/topics/topics-job";
import { enqueueTranscriptionJob } from "@/lib/transcription/transcription-job";
import { insertRecordings } from "@/tests/integration/items";
import {
    createMigratedTestDatabase,
    getTestDatabaseUrl,
    type TestPostgresDatabase,
} from "@/tests/integration/postgres";

const OWNER = "profile-owner";
const ITEM = "profile-recording";
const SOURCE = "source-folder";
const DESTINATION = "destination-folder";
const ORIGINAL = "original-profile";
const TARGET = "destination-profile";
const CONTENT = {
    contentId: "transcript",
    contentSourceId: "riffado",
    contentRevision: 0,
};
const AT = new Date("2026-10-15T10:00:00Z");
const dbRef = vi.hoisted(() => ({
    current: null as Record<PropertyKey, unknown> | null,
}));
vi.mock("@/db", () => ({
    db: new Proxy(
        {},
        {
            get: (_target, key) => {
                const value = dbRef.current?.[key];
                return typeof value === "function"
                    ? value.bind(dbRef.current)
                    : value;
            },
        },
    ),
    sqlClient: null,
}));
vi.mock("@/lib/env", () => ({
    env: {
        SELF_HOST_MODE: "shared",
        AUTHZ_MODE: "local",
        ORG_ACCOUNT_EMAIL: "org@example.com",
        ORG_ACCOUNT_PASSWORD: "test-password",
        ENCRYPTION_KEY:
            "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
        BETTER_AUTH_SECRET: "test-secret-test-secret-test-secret-00",
        DATABASE_URL: "postgres://unused",
        AUTO_SUMMARY_RATE_LIMIT_PER_HOUR: 100,
    },
}));
vi.mock("@/lib/jobs/nudge", () => ({ nudge: vi.fn() }));
vi.mock("@/lib/folder-exports/jobs", () => ({
    enqueueExportPlansForUser: vi.fn().mockResolvedValue(undefined),
}));
vi.mock("@/lib/auth-server", () => ({
    requireApiSession: vi.fn(async () => ({ user: { id: OWNER } })),
    requireApiSessionActor: vi.fn(async () => ({
        session: { user: { id: OWNER } },
        actor: { userId: OWNER },
    })),
}));
vi.mock("@/lib/profiles/providers", () => ({
    validateProfileProviderPins: vi.fn(),
    resolveStepProvider: vi.fn(),
    resolveStepProviderSelection: vi.fn(),
}));

const url = getTestDatabaseUrl();
(url ? describe : describe.skip)(
    "private profile admission (PostgreSQL)",
    () => {
        let database: TestPostgresDatabase;
        let orgUserId: string;
        const db = () => database.db;
        const processingWhere = and(
            eq(itemProcessing.itemId, ITEM),
            eq(itemProcessing.userId, OWNER),
            eq(itemProcessing.view, "private"),
        );
        const categorize: PhaseRecord = {
            state: "done",
            profileChoice: "placement",
            profileSource: "folder",
            generation: 1,
            at: AT.toISOString(),
        };

        beforeAll(async () => {
            database = await createMigratedTestDatabase(
                url ?? "",
                "private_profile_admission",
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
            vi.clearAllMocks();
            await db().delete(users);
            await db()
                .insert(users)
                .values({ id: OWNER, email: "owner@example.com" });
            orgUserId = (await ensureOrgAccount()) ?? "";
            for (const id of [ORIGINAL, TARGET]) {
                const settings = defaultProfileSettings("audio");
                for (const step of [
                    "learn",
                    "summary",
                    "title",
                    "topics",
                    "trim",
                    "transcribe",
                ] as const)
                    settings.steps[step].automatic = id === ORIGINAL;
                settings.steps.learn.provider = {
                    credentialId: id,
                    scope: "organization",
                };
                await db()
                    .insert(processingProfiles)
                    .values({
                        id,
                        ownerUserId: orgUserId,
                        scope: "organization",
                        channel: "audio",
                        name: encryptText(id),
                        currentRevisionId: `${id}-rev`,
                        isDefault: id === ORIGINAL,
                    });
                await db()
                    .insert(processingProfileRevisions)
                    .values({
                        id: `${id}-rev`,
                        profileId: id,
                        settings: encryptText(JSON.stringify(settings)),
                    });
            }
            const [root] = await db()
                .select({ id: recordingFolders.id })
                .from(recordingFolders)
                .where(eq(recordingFolders.userId, orgUserId));
            await db()
                .insert(recordingFolders)
                .values(
                    [SOURCE, DESTINATION].map((id) => ({
                        id,
                        userId: orgUserId,
                        parentId: root?.id,
                        kind: "custom" as const,
                        name: encryptText(id),
                        nameHash: id,
                    })),
                );
            await db()
                .insert(folderDefaultProfiles)
                .values([
                    { folderId: SOURCE, channel: "audio", profileId: ORIGINAL },
                    {
                        folderId: DESTINATION,
                        channel: "audio",
                        profileId: TARGET,
                    },
                ]);
            await insertRecordings(db(), {
                id: ITEM,
                userId: OWNER,
                deviceSn: "test-device",
                plaudFileId: "test-file",
                filename: encryptText("Planning"),
                duration: 1000,
                startTime: AT,
                endTime: AT,
                filesize: 1,
                fileMd5: "0".repeat(32),
                storageType: "local",
                storagePath: "test/audio.mp3",
                plaudVersion: "1",
            });
            await db()
                .insert(transcriptions)
                .values({
                    id: CONTENT.contentId,
                    recordingId: ITEM,
                    userId: OWNER,
                    source: "riffado",
                    provider: "test",
                    model: "test",
                    text: encryptText("We will send the notes."),
                    turns: encryptJsonField([
                        {
                            speaker: "speaker_0",
                            startMs: 0,
                            endMs: 1000,
                            text: "We will send the notes.",
                        },
                    ]),
                });
            await db()
                .insert(itemProcessing)
                .values({
                    itemId: ITEM,
                    userId: OWNER,
                    view: "private",
                    profileId: ORIGINAL,
                    profileRevisionId: `${ORIGINAL}-rev`,
                    requestedGeneration: 1,
                    phases: { categorize },
                });
            vi.mocked(resolveStepProvider).mockResolvedValue({
                payerUserId: orgUserId,
            } as Awaited<ReturnType<typeof resolveStepProvider>>);
        });

        async function placeInSource() {
            await db()
                .insert(recordingFolderAssignments)
                .values({ itemId: ITEM, userId: OWNER, folderId: SOURCE });
        }

        async function restrictDestination() {
            await db()
                .update(recordingFolders)
                .set({ restrictedAt: AT })
                .where(eq(recordingFolders.id, DESTINATION));
            await db().insert(restrictedFolderMembers).values({
                folderId: DESTINATION,
                userId: OWNER,
                role: "member",
            });
        }

        function move() {
            return moveRecordingBetweenFolders({
                userId: OWNER,
                recordingId: ITEM,
                fromFolderId: SOURCE,
                toFolderId: DESTINATION,
            });
        }

        async function startLearn() {
            const access = await resolveRecordingAccess(OWNER, ITEM);
            if (!access) throw new Error("Missing recording");
            return startLearnRun({
                access: {
                    ...access,
                    view: access.shared ? "org" : "private",
                    contentUserId: OWNER,
                },
                actorUserId: OWNER,
                source: "riffado",
                trigger: "auto",
            });
        }

        async function selectProfile(choice: "folder" | "manual") {
            await db()
                .update(itemProcessing)
                .set({
                    profileId: TARGET,
                    profileRevisionId: `${TARGET}-rev`,
                    phases: {
                        categorize: {
                            ...categorize,
                            profileChoice:
                                choice === "manual" ? "manual" : "placement",
                            profileSource:
                                choice === "folder" ? "folder" : undefined,
                        },
                    },
                })
                .where(processingWhere);
        }

        async function waitForBlockedTransaction(
            tx: Parameters<Parameters<typeof database.db.transaction>[0]>[0],
        ) {
            await expect
                .poll(async () => {
                    const [row] = await tx.execute<{ waiting: boolean }>(sql`
                select exists (
                    select 1 from pg_locks where not granted and pg_backend_pid() = any(pg_blocking_pids(pid))
                ) as waiting
            `);
                    return row?.waiting;
                })
                .toBe(true);
        }

        it.each([
            false,
            true,
        ])("rechecks Learn after an assignment takes effect during provider resolution (automatic: %s)", async (automatic) => {
            await db()
                .update(itemProcessing)
                .set({ profileId: null, profileRevisionId: null, phases: {} })
                .where(processingWhere);
            if (automatic) {
                const settings = defaultProfileSettings("audio");
                settings.steps.learn.automatic = true;
                settings.steps.learn.provider = {
                    credentialId: TARGET,
                    scope: "organization",
                };
                await db()
                    .update(processingProfileRevisions)
                    .set({ settings: encryptText(JSON.stringify(settings)) })
                    .where(eq(processingProfileRevisions.id, `${TARGET}-rev`));
            }
            const entered = Promise.withResolvers<void>();
            const resume = Promise.withResolvers<void>();
            const originalLookup = vi
                .mocked(resolveStepProvider)
                .getMockImplementation();
            vi.mocked(resolveStepProvider).mockImplementationOnce(
                async (input) => {
                    expect(input.pin?.credentialId).toBe(ORIGINAL);
                    entered.resolve();
                    await resume.promise;
                    if (!originalLookup)
                        throw new Error("Missing provider fixture");
                    return originalLookup(input);
                },
            );
            const learning = startLearn();
            void learning.catch(() => {});
            try {
                await entered.promise;
                await selectProfile("manual");
            } finally {
                resume.resolve();
            }
            if (automatic) {
                const { runId } = await learning;
                const [run] = await db()
                    .select()
                    .from(learnRuns)
                    .where(eq(learnRuns.id, runId));
                expect(run?.profileRevisionId).toBe(`${TARGET}-rev`);
                expect(resolveStepProvider).toHaveBeenLastCalledWith(
                    expect.objectContaining({
                        pin: { credentialId: TARGET, scope: "organization" },
                    }),
                );
            } else {
                await expect(learning).rejects.toThrow(
                    "Automatic Learn is off",
                );
                expect(await db().select().from(learnRuns)).toEqual([]);
            }
        });

        it.each([
            "summary",
            "topics",
            "transcription",
        ] as const)("rechecks automatic %s when enqueue waits behind a profile change", async (step) => {
            const queued = Promise.withResolvers<unknown>();
            try {
                await db().transaction(async (tx) => {
                    await tx
                        .select({ itemId: itemProcessing.itemId })
                        .from(itemProcessing)
                        .where(processingWhere)
                        .for("update");
                    const request = { userId: OWNER, recordingId: ITEM };
                    const enqueue =
                        step === "summary"
                            ? enqueueSummaryJob({ ...request, trigger: "auto" })
                            : step === "topics"
                              ? queueAutoTopics(OWNER, ITEM, "riffado", {
                                    strict: true,
                                })
                              : enqueueTranscriptionJob({
                                    ...request,
                                    trigger: "pipeline",
                                });
                    queued.resolve(enqueue);
                    await waitForBlockedTransaction(tx);
                    await tx
                        .update(itemProcessing)
                        .set({ manualOnly: true })
                        .where(processingWhere);
                });
            } finally {
                await queued.promise;
            }
            expect(
                await db()
                    .select()
                    .from(asyncJobs)
                    .where(eq(asyncJobs.kind, step)),
            ).toEqual([]);
        });

        it("does not call a title provider if the profile changes after the first summary's title check", async () => {
            const resolve = itemProfile.resolveItemProfile;
            const checked = Promise.withResolvers<void>();
            const resume = Promise.withResolvers<void>();
            const profile = vi
                .spyOn(itemProfile, "resolveItemProfile")
                .mockImplementationOnce(async (...args) => {
                    const resolved = await resolve(...args);
                    checked.resolve();
                    await resume.promise;
                    return resolved;
                });
            vi.mocked(resolveStepProvider).mockRejectedValue(
                new Error("Title provider lookup after disabling titles"),
            );
            const title = updateTitleAfterSummary({
                userId: OWNER,
                recordingId: ITEM,
                summary: "Planning",
                keyPoints: [],
            });
            void title.catch(() => {});
            try {
                await checked.promise;
                await selectProfile("folder");
            } finally {
                resume.resolve();
                profile.mockRestore();
            }
            await expect(title).resolves.toMatchObject({ kind: "skipped" });
            expect(resolveStepProvider).not.toHaveBeenCalled();
        });

        it.each([
            "folder",
            "manual",
        ] as const)("ignores a curator's remembered profile on a shared item after a %s assignment", async (choice) => {
            await selectProfile(choice);
            await enqueueSummaryJob({
                userId: orgUserId,
                ownerUserId: OWNER,
                recordingId: ITEM,
                profileRevisionId: `${ORIGINAL}-rev`,
                rememberedProfile: true,
                trigger: "manual",
                view: "org",
            });
            const [job] = await db()
                .select()
                .from(asyncJobs)
                .where(eq(asyncJobs.kind, "summary"));
            expect(job?.payload.profileRevisionId).toBeUndefined();
        });

        it.each([
            ["folder", true, undefined],
            ["manual", true, undefined],
            ["manual", false, `${ORIGINAL}-rev`],
        ] as const)("handles a summary POST after a %s assignment (remembered: %s)", async (choice, rememberedProfile, revisionId) => {
            await selectProfile(choice);
            const response = await summarize(
                new NextRequest(
                    `https://example.com/api/recordings/${ITEM}/summary`,
                    {
                        method: "POST",
                        headers: { accept: "text/event-stream" },
                        body: JSON.stringify({
                            profileId: ORIGINAL,
                            rememberedProfile,
                        }),
                    },
                ),
                { params: Promise.resolve({ id: ITEM }) },
            );
            expect(response.status).toBe(200);
            await response.body?.cancel();
            const [job] = await db()
                .select()
                .from(asyncJobs)
                .where(eq(asyncJobs.kind, "summary"));
            expect(job?.payload.profileRevisionId).toBe(revisionId);
        });

        it("releases the hold when withdrawal deletes Organization Learn before a Nothing automatic binding", async () => {
            await placeInSource();
            await restrictDestination();
            await db()
                .update(folderDefaultProfiles)
                .set({ manualOnly: true, profileId: null })
                .where(eq(folderDefaultProfiles.folderId, DESTINATION));
            expect(
                await startAutomaticLearn({
                    userId: OWNER,
                    itemId: ITEM,
                    source: "riffado",
                    timed: true,
                }),
            ).toEqual({ status: "started" });
            const [held] = await db()
                .select({ due: chatterItems.summaryDueAt })
                .from(chatterItems)
                .where(eq(chatterItems.id, ITEM));
            expect(held?.due).toBeInstanceOf(Date);
            expect(await move()).toMatchObject({
                placement: "withheld",
                removal: "unshared",
            });
            expect(await db().select().from(learnRuns)).toEqual([]);
            const [item] = await db()
                .select({ due: chatterItems.summaryDueAt })
                .from(chatterItems)
                .where(eq(chatterItems.id, ITEM));
            expect(item?.due).toBeNull();
        });

        it("settles automatic work the new profile turns off and releases Learn's hold", async () => {
            await placeInSource();
            expect(
                await startAutomaticLearn({
                    userId: OWNER,
                    itemId: ITEM,
                    source: "riffado",
                    timed: true,
                }),
            ).toEqual({ status: "started" });
            await queueTrim(OWNER, ITEM, CONTENT);
            await db()
                .insert(asyncJobs)
                .values(
                    [
                        "summary",
                        "topics",
                        "title.generate",
                        "transcription",
                    ].map((kind) => ({
                        kind,
                        userId: OWNER,
                        subjectId: ITEM,
                        payload: { recordingId: ITEM, trigger: "auto" },
                    })),
                );
            await move();
            const [run] = await db()
                .select()
                .from(learnRuns)
                .where(eq(learnRuns.itemId, ITEM));
            expect.soft(run?.status).toBe("failed");
            const [item] = await db()
                .select({ due: chatterItems.summaryDueAt })
                .from(chatterItems)
                .where(eq(chatterItems.id, ITEM));
            expect.soft(item?.due).toBeNull();
            const jobs = await db().select().from(asyncJobs);
            for (const kind of [
                "learn.run",
                "summary",
                "topics",
                "title.generate",
                "trim.propose",
                "transcription",
            ]) {
                expect
                    .soft(
                        jobs.find((job) => job.kind === kind)?.result?.outcome,
                        kind,
                    )
                    .toEqual({ kind: "skipped", reason: "profile_off" });
            }
        });

        it("leaves the Learn row available to withdrawal while terminal cleanup waits on processing", async () => {
            await placeInSource();
            const { runId } = await startLearn();
            const cleaning = Promise.withResolvers<string | null>();
            void cleaning.promise.catch(() => {});
            try {
                await db().transaction(async (tx) => {
                    await tx
                        .select({ itemId: itemProcessing.itemId })
                        .from(itemProcessing)
                        .where(processingWhere)
                        .for("update");
                    cleaning.resolve(
                        failLearnRunAfterTerminalJob(
                            runId,
                            OWNER,
                            "PROVIDER_FAILED",
                        ),
                    );
                    await waitForBlockedTransaction(tx);
                    await tx
                        .select({ id: learnRuns.id })
                        .from(learnRuns)
                        .where(eq(learnRuns.id, runId))
                        .for("update", { noWait: true });
                    await withdrawRecordingInTx(tx, orgUserId, ITEM, OWNER);
                });
            } finally {
                await cleaning.promise;
            }
            await expect(cleaning.promise).resolves.toBeNull();
        });

        it("retries terminal Learn cleanup after PostgreSQL aborts a deadlock", async () => {
            const { runId } = await startLearn();
            const cleaning = Promise.withResolvers<string | null>();
            void cleaning.promise.catch(() => {});
            try {
                await db().transaction(async (tx) => {
                    await tx.execute(sql`set local deadlock_timeout = '10s'`);
                    await tx
                        .select({ id: learnRuns.id })
                        .from(learnRuns)
                        .where(eq(learnRuns.id, runId))
                        .for("update");
                    cleaning.resolve(
                        failLearnRunAfterTerminalJob(
                            runId,
                            OWNER,
                            "PROVIDER_FAILED",
                        ),
                    );
                    await waitForBlockedTransaction(tx);
                    await tx
                        .select({ itemId: itemProcessing.itemId })
                        .from(itemProcessing)
                        .where(processingWhere)
                        .for("update");
                });
            } finally {
                await expect(cleaning.promise).resolves.toBe(ITEM);
            }
            const [run] = await db()
                .select({ status: learnRuns.status })
                .from(learnRuns)
                .where(eq(learnRuns.id, runId));
            expect(run?.status).toBe("failed");
        });
    },
);
