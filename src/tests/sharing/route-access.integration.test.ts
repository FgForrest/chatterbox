/**
 * Who may call which recording route, in which view, against a real database.
 *
 * The access rules live in one gate (`src/lib/sharing/access.ts`), but a route
 * that forgets to call it -- or calls it with the wrong view -- is exactly
 * the failure a unit test of the gate cannot see. So this drives the routes
 * themselves as the owner, another member, the organization account, and an
 * outsider, before and after the recording is shared.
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
    asyncJobs,
    itemProcessing,
    people,
    recordingFolders,
    recordings,
    transcriptions,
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
            IS_HOSTED: false,
            SELF_HOST_MODE: "shared",
            ORG_ACCOUNT_EMAIL: "org@example.test",
            ORG_ACCOUNT_PASSWORD: "organization-password",
            ENCRYPTION_KEY:
                "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
            BETTER_AUTH_SECRET: "test-secret-test-secret-test-secret-00",
            DATABASE_URL: "postgres://unused",
            WHISPER_REQUEST_TIMEOUT_MS: 60_000,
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
vi.mock("@/lib/storage/factory", () => {
    const createStorage = vi.fn().mockReturnValue({
        downloadFile: vi.fn().mockResolvedValue(Buffer.from("audio-bytes")),
        openRead: vi.fn(() => ({
            body: new Response("audio-bytes").body,
            totalSize: 11,
            range: null,
        })),
        deleteFile: vi.fn().mockResolvedValue(undefined),
    });
    return {
        createMediaStorage: createStorage,
        createPlainStorage: createStorage,
    };
});
// Sessions come from a test header; the gate being tested sits behind it.
vi.mock("@/lib/auth-server", async () => {
    const { AppError, ErrorCode } =
        await vi.importActual<typeof import("@/lib/errors")>("@/lib/errors");
    const { withSessionActor } = await vi.importActual<
        typeof import("@/tests/helpers/session-actor")
    >("@/tests/helpers/session-actor");
    return withSessionActor({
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
    });
});

import { GET as getJob } from "@/app/api/jobs/[id]/route";
import { GET as getAudio } from "@/app/api/recordings/[id]/audio/route";
import { POST as erase } from "@/app/api/recordings/[id]/erase/route";
import {
    DELETE as leaveFolder,
    PATCH as moveBetweenFolders,
} from "@/app/api/recordings/[id]/folders/route";
import { GET as getMarkdown } from "@/app/api/recordings/[id]/markdown/[kind]/route";
import { POST as postPeaks } from "@/app/api/recordings/[id]/peaks/route";
import {
    DELETE as deleteRecording,
    GET as getRecording,
    PATCH as renameRecording,
} from "@/app/api/recordings/[id]/route";
import {
    GET as getSpeakers,
    PUT as putSpeaker,
} from "@/app/api/recordings/[id]/speakers/route";
import {
    DELETE as deleteSummary,
    GET as getSummary,
} from "@/app/api/recordings/[id]/summary/route";
import {
    GET as getTopics,
    POST as postTopics,
} from "@/app/api/recordings/[id]/topics/route";
import {
    GET as getTranscribe,
    POST as postTranscribe,
} from "@/app/api/recordings/[id]/transcribe/route";
import { encryptJsonField, encryptText } from "@/lib/encryption/fields";
import { addRecordingToFolder, createFolder } from "@/lib/folders/folders";
import * as jobWatch from "@/lib/jobs/watch";
import { ensureOrgAccount } from "@/lib/org/account";
import * as access from "@/lib/sharing/access";
import { insertRecordings } from "@/tests/integration/items";

const testDatabaseUrl = getTestDatabaseUrl();
const describeWithDatabase = testDatabaseUrl ? describe : describe.skip;

const OWNER = "user-owner";
const MEMBER = "user-member";
const REC = "rec-shared";

type Handler = (
    request: Request,
    context: { params: Promise<Record<string, string>> },
) => Promise<Response>;

function call(
    handler: unknown,
    user: string,
    path: string,
    init: RequestInit & { params?: Record<string, string> } = {},
) {
    const { params = { id: REC }, ...rest } = init;
    const headers = new Headers(rest.headers);
    headers.set("x-test-user", user);
    return (handler as Handler)(
        new Request(`http://localhost${path}`, { ...rest, headers }),
        { params: Promise.resolve(params) },
    );
}

/** The transcript version a speakers view shows, as the panel reads it. */
async function seenVersion(user: string, path: string) {
    const response = await call(getSpeakers, user, path);
    const body = (await response.json()) as {
        transcriptionId?: string;
        revision?: number;
    };
    return { transcriptionId: body.transcriptionId, revision: body.revision };
}

function json(body: unknown): RequestInit {
    return {
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
    };
}

describeWithDatabase("recording routes by role (PostgreSQL)", () => {
    let database: TestPostgresDatabase | null = null;
    let orgUserId = "";
    let orgRootId = "";

    function db() {
        if (!database) throw new Error("test database was not initialized");
        return database.db;
    }

    beforeAll(async () => {
        database = await createMigratedTestDatabase(
            testDatabaseUrl ?? "",
            "route_access",
        );
        dbRef.current = database.db as unknown as Record<PropertyKey, unknown>;
    }, 120_000);

    afterAll(async () => {
        dbRef.current = null;
        await database?.dispose();
    }, 30_000);

    beforeEach(async () => {
        await db().delete(asyncJobs);
        await db().delete(users);
        await db()
            .insert(users)
            .values([
                { id: OWNER, email: "owner@example.test" },
                { id: MEMBER, email: "member@example.test" },
            ]);
        orgUserId = (await ensureOrgAccount()) ?? "";
        const [root] = await db()
            .select({ id: recordingFolders.id })
            .from(recordingFolders)
            .where(eq(recordingFolders.userId, orgUserId));
        orgRootId = root?.id ?? "";
        await insertRecordings(db(), {
            id: REC,
            userId: OWNER,
            deviceSn: "SN-1",
            plaudFileId: "plaud-1",
            filename: encryptText("Weekly"),
            duration: 60_000,
            startTime: new Date("2026-09-01T10:00:00Z"),
            endTime: new Date("2026-09-01T10:01:00Z"),
            filesize: 11,
            fileMd5: "0".repeat(32),
            storageType: "local",
            storagePath: `${OWNER}/rec.mp3`,
            plaudVersion: "1",
        });
        await db()
            .insert(transcriptions)
            .values({
                recordingId: REC,
                userId: OWNER,
                text: encryptText("speaker_0: Hello.\nspeaker_1: Hi."),
                provider: "openai",
                model: "whisper-1",
                source: "riffado",
            });
        await db()
            .insert(itemProcessing)
            .values({
                itemId: REC,
                userId: OWNER,
                view: "private",
                phases: {
                    categorize: {
                        state: "done",
                        reason: "legacy",
                        generation: 0,
                        at: "2026-09-01T10:01:00.000Z",
                    },
                },
            });
    });

    async function share() {
        await addRecordingToFolder({
            userId: OWNER,
            recordingId: REC,
            folderId: orgRootId,
        });
    }

    describe("before sharing", () => {
        it("is invisible to everyone but the owner, in every view", async () => {
            for (const user of [MEMBER, orgUserId]) {
                expect(
                    (await call(getAudio, user, `/api/recordings/${REC}/audio`))
                        .status,
                ).toBe(404);
                for (const view of ["", "?view=org"]) {
                    expect(
                        (
                            await call(
                                getSummary,
                                user,
                                `/api/recordings/${REC}/summary${view}`,
                            )
                        ).status,
                    ).toBe(404);
                    expect(
                        (
                            await call(
                                postTranscribe,
                                user,
                                `/api/recordings/${REC}/transcribe${view}`,
                                { method: "POST" },
                            )
                        ).status,
                    ).toBe(404);
                }
            }
            const jobs = await db().select().from(asyncJobs);
            expect(jobs).toHaveLength(0);
        });

        it("re-runs an own transcript only on request, and transcribes beside a Plaud one", async () => {
            const plain = await call(
                postTranscribe,
                OWNER,
                `/api/recordings/${REC}/transcribe`,
                { method: "POST" },
            );
            expect(plain.status).toBe(409);
            await expect(plain.json()).resolves.toMatchObject({
                code: "TRANSCRIPT_ALREADY_EXISTS",
            });
            expect(await db().select().from(asyncJobs)).toHaveLength(0);

            await db()
                .update(transcriptions)
                .set({ source: "plaud" })
                .where(eq(transcriptions.recordingId, REC));
            const beside = await call(
                postTranscribe,
                OWNER,
                `/api/recordings/${REC}/transcribe`,
                { method: "POST" },
            );
            expect(beside.status).toBe(202);
            const [job] = await db().select().from(asyncJobs);
            expect(job?.payload).toMatchObject({ force: false });
        });

        it("has no Organization view even for its owner", async () => {
            expect(
                (
                    await call(
                        getSummary,
                        OWNER,
                        `/api/recordings/${REC}/summary?view=org`,
                    )
                ).status,
            ).toBe(404);
            expect(
                (
                    await call(
                        getSummary,
                        OWNER,
                        `/api/recordings/${REC}/summary`,
                    )
                ).status,
            ).toBe(200);
        });

        it("keeps the private processing projection owner-only", async () => {
            const owner = await call(
                getRecording,
                OWNER,
                `/api/recordings/${REC}?processing=1`,
            );
            expect(owner.status).toBe(200);
            await expect(owner.json()).resolves.toMatchObject({
                processing: { itemId: REC, kind: "audio" },
            });
            expect(
                (
                    await call(
                        getRecording,
                        MEMBER,
                        `/api/recordings/${REC}?processing=1&view=org`,
                    )
                ).status,
            ).toBe(404);
        });
    });

    describe("after sharing", () => {
        beforeEach(share);

        describe("topics", () => {
            const path = `/api/recordings/${REC}/topics?view=org`;
            const topics = [{ title: "Opening", fromMs: 0, toMs: 3000 }];
            let version: { transcriptionId: string; revision: number };

            beforeEach(async () => {
                [version] = await db()
                    .update(transcriptions)
                    .set({ topics: encryptJsonField({ topics }), revision: 2 })
                    .where(eq(transcriptions.recordingId, REC))
                    .returning({
                        transcriptionId: transcriptions.id,
                        revision: transcriptions.revision,
                    });
            });

            async function withdraw() {
                const response = await call(
                    leaveFolder,
                    OWNER,
                    `/api/recordings/${REC}/folders`,
                    {
                        method: "DELETE",
                        ...json({ organization: true, withdraw: true }),
                    },
                );
                expect(response.status).toBe(200);
            }

            function settleTopicsJob(afterSettles?: () => Promise<void>) {
                const watchJob = jobWatch.watchJob;
                return vi
                    .spyOn(jobWatch, "watchJob")
                    .mockImplementationOnce(async (jobId, userId, options) => {
                        await db()
                            .update(asyncJobs)
                            .set({ status: "completed" })
                            .where(eq(asyncJobs.id, jobId));
                        const result = await watchJob(jobId, userId, options);
                        expect(result.row?.status).toBe("completed");
                        await afterSettles?.();
                        return result;
                    });
            }

            it("returns stored topics on POST and GET while the Organization view is available", async () => {
                const watch = settleTopicsJob();
                try {
                    const post = await call(postTopics, orgUserId, path, {
                        method: "POST",
                    });
                    expect(post.status).toBe(200);
                    await expect(post.json()).resolves.toEqual({
                        topics,
                        ...version,
                    });
                    expect(watch).toHaveBeenCalledOnce();
                    const get = await call(getTopics, MEMBER, path);
                    expect(get.status).toBe(200);
                    await expect(get.json()).resolves.toEqual({
                        topics,
                        ...version,
                        jobId: null,
                    });
                    const withoutTranscript = await call(
                        getTopics,
                        MEMBER,
                        `${path}&source=plaud`,
                    );
                    expect(withoutTranscript.status).toBe(200);
                    await expect(withoutTranscript.json()).resolves.toEqual({
                        topics: null,
                        jobId: null,
                    });
                } finally {
                    watch.mockRestore();
                }
            });

            it("refuses to return topics after withdrawal at the end of the POST job wait", async () => {
                const watch = settleTopicsJob(withdraw);
                try {
                    const response = await call(postTopics, orgUserId, path, {
                        method: "POST",
                    });
                    expect(watch).toHaveBeenCalledOnce();
                    expect(response.status).toBe(404);
                    expect(await response.json()).not.toHaveProperty("topics");
                } finally {
                    watch.mockRestore();
                }
            });

            it("refuses to return topics after withdrawal between the GET gate and the read", async () => {
                const requireView = access.requireRecordingView;
                const gate = vi
                    .spyOn(access, "requireRecordingView")
                    .mockImplementationOnce(async (...args) => {
                        const authorized = await requireView(...args);
                        await withdraw();
                        return authorized;
                    });
                try {
                    const response = await call(getTopics, MEMBER, path);
                    expect(gate).toHaveBeenCalled();
                    expect(response.status).toBe(404);
                    expect(await response.json()).not.toHaveProperty("topics");
                } finally {
                    gate.mockRestore();
                }
            });

            it("returns the job without topics when the POST wait times out", async () => {
                const watch = vi
                    .spyOn(jobWatch, "watchJob")
                    .mockResolvedValueOnce({
                        row: null,
                        reason: "timeout",
                    });
                try {
                    const response = await call(postTopics, orgUserId, path, {
                        method: "POST",
                    });
                    expect(watch).toHaveBeenCalledOnce();
                    expect(response.status).toBe(202);
                    await expect(response.json()).resolves.toEqual({
                        jobId: expect.any(String),
                        status: "pending",
                    });
                } finally {
                    watch.mockRestore();
                }
            });
        });

        it("opens the audio and the Organization view to every account", async () => {
            for (const user of [OWNER, MEMBER, orgUserId]) {
                const audio = await call(
                    getAudio,
                    user,
                    `/api/recordings/${REC}/audio`,
                );
                expect(audio.status).toBe(200);
                const summary = await call(
                    getSummary,
                    user,
                    `/api/recordings/${REC}/summary?view=org`,
                );
                expect(summary.status).toBe(200);
                const markdown = await call(
                    getMarkdown,
                    user,
                    `/api/recordings/${REC}/markdown/transcript?view=org`,
                    { params: { id: REC, kind: "transcript" } },
                );
                expect(markdown.status).toBe(200);
                expect(await markdown.text()).toContain("Hello.");
            }
        });

        it("shows the owner's private processing projection read-only in the Organization view", async () => {
            for (const user of [OWNER, MEMBER, orgUserId]) {
                const response = await call(
                    getRecording,
                    user,
                    `/api/recordings/${REC}?processing=1&view=org`,
                );
                expect(response.status).toBe(200);
                await expect(response.json()).resolves.toMatchObject({
                    processing: { itemId: REC, kind: "audio" },
                });
            }
            expect(
                (
                    await call(
                        getRecording,
                        MEMBER,
                        `/api/recordings/${REC}?processing=1`,
                    )
                ).status,
            ).toBe(404);
        });

        it("keeps the private view the owner's alone", async () => {
            for (const user of [MEMBER, orgUserId]) {
                expect(
                    (
                        await call(
                            getSummary,
                            user,
                            `/api/recordings/${REC}/summary`,
                        )
                    ).status,
                ).toBe(404);
                expect(
                    (
                        await call(
                            postTranscribe,
                            user,
                            `/api/recordings/${REC}/transcribe`,
                            { method: "POST" },
                        )
                    ).status,
                ).toBe(404);
                expect(
                    (
                        await call(
                            getSpeakers,
                            user,
                            `/api/recordings/${REC}/speakers`,
                        )
                    ).status,
                ).toBe(404);
            }
        });

        it("keeps owner-only actions away from members", async () => {
            expect(
                (
                    await call(
                        renameRecording,
                        MEMBER,
                        `/api/recordings/${REC}`,
                        { method: "PATCH", ...json({ filename: "Mine now" }) },
                    )
                ).status,
            ).toBe(404);
            expect(
                (
                    await call(erase, MEMBER, `/api/recordings/${REC}/erase`, {
                        method: "POST",
                        ...json({ scope: "transcript" }),
                    })
                ).status,
            ).toBe(404);
            expect(
                (
                    await call(
                        leaveFolder,
                        MEMBER,
                        `/api/recordings/${REC}/folders`,
                        {
                            method: "DELETE",
                            ...json({ organization: true, withdraw: true }),
                        },
                    )
                ).status,
            ).toBe(403);
            expect(
                (
                    await call(
                        deleteRecording,
                        MEMBER,
                        `/api/recordings/${REC}`,
                        { method: "DELETE" },
                    )
                ).status,
            ).toBe(404);
            const [still] = await db()
                .select()
                .from(recordings)
                .where(eq(recordings.id, REC));
            expect(still?.deletedAt).toBeNull();
        });

        it("lets the owner and Organization account name only Organization speakers", async () => {
            const speakers = await call(
                getSpeakers,
                MEMBER,
                `/api/recordings/${REC}/speakers?view=org`,
            );
            expect(speakers.status).toBe(200);
            // One recording: the Organization view shows the owner's.
            const [ownerTranscript] = await db()
                .select({ id: transcriptions.id })
                .from(transcriptions)
                .where(eq(transcriptions.recordingId, REC));
            await expect(speakers.json()).resolves.toMatchObject({
                transcriptionId: ownerTranscript?.id,
            });
            const orgPath = `/api/recordings/${REC}/speakers?view=org`;
            const change = async (user: string, body: object) =>
                (
                    await call(putSpeaker, user, orgPath, {
                        method: "PUT",
                        ...json({
                            ...(await seenVersion(user, orgPath)),
                            ...body,
                        }),
                    })
                ).status;

            // Members read the speakers; the organization account names them.
            expect(
                await change(MEMBER, {
                    label: "speaker_0",
                    displayName: "Eva",
                }),
            ).toBe(403);
            const [privatePerson] = await db()
                .insert(people)
                .values({ userId: OWNER, displayName: encryptText("Mine") })
                .returning({ id: people.id });
            expect(
                await change(orgUserId, {
                    label: "speaker_0",
                    personId: privatePerson?.id,
                }),
            ).toBe(404);
            expect(
                await change(orgUserId, {
                    label: "speaker_0",
                    displayName: "Eva",
                    confirmedPerson: true,
                }),
            ).toBe(200);

            // The owner writes into the Organization from the private view.
            const privatePath = `/api/recordings/${REC}/speakers`;
            const changed = await call(putSpeaker, OWNER, privatePath, {
                method: "PUT",
                ...json({
                    ...(await seenVersion(OWNER, privatePath)),
                    label: "speaker_0",
                    displayName: "Owner named",
                }),
            });
            expect(changed.status).toBe(200);
            const [created] = await db()
                .select()
                .from(people)
                .where(eq(people.createdByUserId, OWNER));
            expect(created?.userId).toBe(orgUserId);
            expect(
                await change(OWNER, {
                    label: "speaker_0",
                    personId: privatePerson?.id,
                }),
            ).toBe(404);
            // Refused before anyone was created.
            expect(
                await db()
                    .select()
                    .from(people)
                    .where(eq(people.userId, OWNER)),
            ).toHaveLength(1);
        });

        it("shows nothing once Organization retention removed the transcript", async () => {
            const orgPath = `/api/recordings/${REC}/speakers?view=org`;
            const seen = await seenVersion(orgUserId, orgPath);
            // Organization retention removes the recording's transcript.
            await db()
                .delete(transcriptions)
                .where(eq(transcriptions.recordingId, REC));

            expect((await call(getSpeakers, MEMBER, orgPath)).status).toBe(404);
            const change = await call(putSpeaker, orgUserId, orgPath, {
                method: "PUT",
                ...json({ ...seen, label: "speaker_0", displayName: "Eva" }),
            });
            expect(change.status).toBe(404);
        });

        it("queues shared work for owners and curators and lets every viewer follow it", async () => {
            // Members read a shared recording; its account re-transcribes it.
            expect(
                (
                    await call(
                        postTranscribe,
                        MEMBER,
                        `/api/recordings/${REC}/transcribe?view=org`,
                        { method: "POST" },
                    )
                ).status,
            ).toBe(403);
            const queued = await call(
                postTranscribe,
                orgUserId,
                `/api/recordings/${REC}/transcribe?view=org`,
                { method: "POST", ...json({ retranscribe: true }) },
            );
            expect(queued.status).toBe(202);
            const { jobId } = (await queued.json()) as { jobId: string };
            const [job] = await db()
                .select()
                .from(asyncJobs)
                .where(eq(asyncJobs.id, jobId));
            expect(job?.userId).toBe(orgUserId);
            expect(job?.subjectId).toBe(`org:${REC}`);
            expect(job?.payload).toMatchObject({ force: true, view: "org" });

            const owner = await call(
                getTranscribe,
                OWNER,
                `/api/recordings/${REC}/transcribe?view=org`,
            );
            await expect(owner.json()).resolves.toEqual({
                activeJob: { jobId, status: "pending" },
            });
            const followed = await call(getJob, MEMBER, `/api/jobs/${jobId}`, {
                params: { id: jobId },
            });
            expect(followed.status).toBe(200);
            // The owner's private view has its own job slot while shared.
            const privateView = await call(
                getTranscribe,
                OWNER,
                `/api/recordings/${REC}/transcribe`,
            );
            await expect(privateView.json()).resolves.toEqual({});
            const ownerQueued = await call(
                postTranscribe,
                OWNER,
                `/api/recordings/${REC}/transcribe`,
                { method: "POST", ...json({ retranscribe: true }) },
            );
            expect(ownerQueued.status).toBe(202);
        });

        it("lets members move but not withdraw, and lets the owner withdraw", async () => {
            const sales = await createFolder({
                userId: MEMBER,
                parentId: orgRootId,
                name: "Sales",
                canCurate: true,
            });
            expect(
                (
                    await call(
                        moveBetweenFolders,
                        MEMBER,
                        `/api/recordings/${REC}/folders`,
                        {
                            method: "PATCH",
                            ...json({
                                fromFolderId: orgRootId,
                                toFolderId: sales.id,
                            }),
                        },
                    )
                ).status,
            ).toBe(200);
            expect(
                (
                    await call(
                        leaveFolder,
                        OWNER,
                        `/api/recordings/${REC}/folders`,
                        {
                            method: "DELETE",
                            ...json({ organization: true, withdraw: true }),
                        },
                    )
                ).status,
            ).toBe(200);
            expect(
                (
                    await call(
                        getSummary,
                        MEMBER,
                        `/api/recordings/${REC}/summary?view=org`,
                    )
                ).status,
            ).toBe(404);
        });

        it("takes client waveforms only from the owner and keeps the org account out of private speakers", async () => {
            const peaks = Array.from({ length: 64 }, () => 0.5);
            expect(
                (
                    await call(
                        postPeaks,
                        MEMBER,
                        `/api/recordings/${REC}/peaks`,
                        { method: "POST", ...json({ peaks }) },
                    )
                ).status,
            ).toBe(404);
            expect(
                (
                    await call(
                        getSpeakers,
                        orgUserId,
                        `/api/recordings/${REC}/speakers`,
                    )
                ).status,
            ).toBe(404);
        });

        it("cancels queued work for both views when the recording is deleted", async () => {
            await db()
                .insert(asyncJobs)
                .values([
                    {
                        userId: MEMBER,
                        kind: "summary",
                        subjectId: `org:${REC}`,
                        payload: { recordingId: REC, view: "org" },
                    },
                    {
                        userId: OWNER,
                        kind: "transcription",
                        subjectId: REC,
                        payload: { recordingId: REC, trigger: "manual" },
                    },
                ]);
            await call(deleteRecording, OWNER, `/api/recordings/${REC}`, {
                method: "DELETE",
            });
            const jobs = await db().select().from(asyncJobs);
            expect(jobs).toHaveLength(3);
            expect(jobs.map((job) => job.kind).sort()).toEqual([
                "pipeline.advance",
                "summary",
                "transcription",
            ]);
            expect(jobs.every((job) => job.status === "failed")).toBe(true);
        });

        it("removes the Organization view with the recording", async () => {
            expect(
                (
                    await call(
                        deleteRecording,
                        OWNER,
                        `/api/recordings/${REC}`,
                        { method: "DELETE" },
                    )
                ).status,
            ).toBe(200);
            const rows = await db()
                .select()
                .from(transcriptions)
                .where(eq(transcriptions.recordingId, REC));
            expect(rows).toHaveLength(0);
            expect(
                (await call(getAudio, MEMBER, `/api/recordings/${REC}/audio`))
                    .status,
            ).toBe(404);
        });

        it("lets only the organization account clear the summary", async () => {
            expect(
                (
                    await call(
                        deleteSummary,
                        MEMBER,
                        `/api/recordings/${REC}/summary?view=org`,
                        { method: "DELETE" },
                    )
                ).status,
            ).toBe(403);
            expect(
                (
                    await call(
                        deleteSummary,
                        MEMBER,
                        `/api/recordings/${REC}/summary`,
                        { method: "DELETE" },
                    )
                ).status,
            ).toBe(404);
            expect(
                (
                    await call(
                        deleteSummary,
                        orgUserId,
                        `/api/recordings/${REC}/summary?view=org`,
                        { method: "DELETE" },
                    )
                ).status,
            ).toBe(200);
        });
    });
});
