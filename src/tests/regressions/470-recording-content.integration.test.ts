import { eq } from "drizzle-orm";
import { type ComponentProps, isValidElement } from "react";
import {
    afterAll,
    afterEach,
    beforeAll,
    beforeEach,
    describe,
    expect,
    it,
    vi,
} from "vitest";
import DashboardPage from "@/app/(app)/dashboard/page";
import DemoDashboardPage from "@/app/(app)/dev/demo-dashboard/page";
import { GET as getCorrections } from "@/app/api/recordings/[id]/corrections/route";
import {
    PUT as generatePeaks,
    GET as getPeaks,
    POST as savePeaks,
} from "@/app/api/recordings/[id]/peaks/route";
import { GET as getRecording } from "@/app/api/recordings/[id]/route";
import {
    GET as getSpeakers,
    PUT as putSpeakers,
} from "@/app/api/recordings/[id]/speakers/route";
import type { Workstation } from "@/components/dashboard/workstation";
import { claimDueJobs } from "@/db/queries/async-jobs";
import { transcriptPartVersion } from "@/db/queries/item-content-versions";
import {
    aiEnhancements,
    chatterItems,
    folderShares,
    itemProcessing,
    itemShares,
    mailMessages,
    people,
    recordingFolderAssignments,
    recordingFolders,
    recordings,
    restrictedFolderMembers,
    transcriptCorrections,
    transcriptions,
    transcriptSpeakers,
    userSettings,
    users,
} from "@/db/schema";
import {
    buildDemoRecordings,
    demoRecordingTranscript,
} from "@/lib/demo/fixtures";
import { encryptJsonField, encryptText } from "@/lib/encryption/fields";
import { AppError, ErrorCode } from "@/lib/errors";
import * as overlays from "@/lib/learn/llm-input";
import { deriveWorkflowStatus } from "@/lib/pipeline/workflow-status";
import { requestRecordingCut } from "@/lib/recordings/cut";
import {
    commitRecordingCut,
    recordingCutJobHandler,
} from "@/lib/recordings/cut-job-handler";
import * as access from "@/lib/sharing/access";
import { changeFolderShare } from "@/lib/sharing/folder-shares";
import type { RecordingView } from "@/lib/sharing/view";
import {
    renderTurnsAsText,
    type TranscriptTurn,
} from "@/lib/transcription/turns";
import { insertRecordings } from "@/tests/integration/items";
import {
    createMigratedTestDatabase,
    getTestDatabaseUrl,
    type TestPostgresDatabase,
} from "@/tests/integration/postgres";

const mocks = vi.hoisted(() => {
    const database: { current?: TestPostgresDatabase } = {};
    const caller = { id: "owner" };
    return {
        database,
        caller,
        db: new Proxy(
            {},
            {
                get(_target, key) {
                    const db = database.current?.db;
                    if (!db) throw new Error("Test database is unavailable");
                    const value = Reflect.get(db, key);
                    return typeof value === "function" ? value.bind(db) : value;
                },
            },
        ),
        session: vi.fn(async () => ({ user: caller })),
        storage: vi.fn(),
        waveform: vi.fn(),
    };
});

vi.mock("next-intl/server", async (importOriginal) => ({
    ...(await importOriginal<Record<string, unknown>>()),
    getNow: async () => new Date(0),
}));

vi.mock("@/db", () => ({ db: mocks.db, sqlClient: null }));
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
vi.mock("@/lib/auth-server", () => ({
    requireApiSession: mocks.session,
    requireApiSessionActor: async () => ({
        session: await mocks.session(),
        actor: { kind: "user", actorId: mocks.caller.id },
    }),
    requireAuth: mocks.session,
    getSessionActor: async () => null,
}));
vi.mock("@/lib/posthog-server", () => ({
    captureServerEvent: vi.fn(),
    captureServerException: vi.fn(),
}));
vi.mock("@/lib/jobs/nudge", () => ({ nudge: vi.fn() }));
vi.mock("@/lib/audio/server-waveform", () => ({
    generateServerWaveform: mocks.waveform,
}));
vi.mock("@/lib/storage/factory", () => ({
    createMediaStorage: mocks.storage,
    createPlainStorage: mocks.storage,
}));
vi.mock("@/components/dashboard/workstation", () => ({
    Workstation: () => null,
}));

const id = "recording";
const timestamp = new Date("2026-10-01T10:00:00Z");
const turns: TranscriptTurn[] = [
    { speaker: "S1", startMs: 0, endMs: 3000, text: "Opening words." },
    { speaker: "S1", startMs: 3000, endMs: 6000, text: "Kept words." },
    { speaker: "S2", startMs: 6000, endMs: 9000, text: "Closing words." },
];
const text = renderTurnsAsText(turns);
const topics = [{ title: "Opening", fromMs: 0, toMs: 3000 }];
const peaks = [0.2, 0.7, 0.4];

function readContent(view: RecordingView, recordingId = id) {
    return getRecording(
        new Request(
            `http://localhost/api/recordings/${recordingId}?content=1&view=${view}`,
        ),
        {
            params: Promise.resolve({ id: recordingId }),
        },
    );
}

function readPeaks(recordingId = id) {
    return getPeaks(
        new Request(`http://localhost/api/recordings/${recordingId}/peaks`),
        {
            params: Promise.resolve({ id: recordingId }),
        },
    );
}

async function readProjection(view: RecordingView) {
    const response = await getRecording(
        new Request(
            `http://localhost/api/recordings/${id}?processing=1&view=${view}`,
        ),
        { params: Promise.resolve({ id }) },
    );
    expect(response.status).toBe(200);
    return (await response.json()).processing;
}

async function ok(response: Response) {
    expect(response.status).toBe(200);
    expect(response.headers.get("Cache-Control")).toBe("private, no-store");
    return response.json();
}

const url = getTestDatabaseUrl();
describe.skipIf(!url)("per-recording transcript and waveform reads", () => {
    let database: TestPostgresDatabase;

    beforeAll(async () => {
        database = await createMigratedTestDatabase(
            url ?? "",
            "recording_content",
        );
        mocks.database.current = database;
    }, 120000);

    afterAll(async () => {
        mocks.database.current = undefined;
        await database?.dispose();
    }, 30000);

    beforeEach(async () => {
        mocks.caller.id = "owner";
        mocks.session.mockClear();
        mocks.storage.mockClear();
        mocks.waveform.mockClear();
        const db = database.db;
        await db.delete(users);
        await db.insert(users).values([
            { id: "owner", email: "owner@example.test" },
            { id: "member", email: "member@example.test" },
            { id: "outsider", email: "outsider@example.test" },
            { id: "org", role: "org", email: "org@example.test" },
        ]);
        await insertRecordings(db, {
            id,
            userId: "owner",
            filename: encryptText("Example recording"),
            duration: 9000,
            startTime: timestamp,
            endTime: new Date(timestamp.getTime() + 9000),
            filesize: 10,
            deviceSn: "test",
            plaudFileId: "test-file",
            fileMd5: "a".repeat(32),
            storageType: "local",
            storagePath: "owner/audio.ogg",
            plaudVersion: "1",
            waveformPeaks: peaks,
        });
        await db.insert(transcriptions).values(
            ["alternate", "riffado", "plaud"].map((source) => ({
                id: source,
                recordingId: id,
                userId: "owner",
                revision: 3,
                source,
                text: encryptText(text),
                turns: encryptJsonField(turns),
                topics: encryptJsonField({ topics }),
                detectedLanguage: "en",
                provider: "test-provider",
                model: "test-model",
            })),
        );
        await db.insert(transcriptCorrections).values(
            [
                { userId: "owner", replacement: encryptText("Private") },
                { userId: "org", replacement: encryptText("Shared") },
            ].map((row) => ({
                ...row,
                transcriptionId: "riffado",
                transcriptRevision: 3,
                turnIndex: 1,
                charStart: 0,
                charEnd: 4,
                heard: encryptText("Kept"),
                heardHmac: "test-hash",
                kind: "fix" as const,
            })),
        );
        await db
            .insert(userSettings)
            .values({ userId: "owner", preferredTranscriptSource: "riffado" });
    });

    afterEach(() => {
        vi.restoreAllMocks();
        vi.unstubAllEnvs();
    });

    async function fileInOrganization(restricted = false) {
        const db = database.db;
        await db.insert(recordingFolders).values({
            id: "folder",
            userId: "org",
            name: encryptText("Team"),
            nameHash: "team",
            restrictedAt: restricted ? timestamp : null,
        });
        await db.insert(recordingFolderAssignments).values({
            itemId: id,
            userId: "owner",
            folderId: "folder",
            withheld: restricted,
        });
    }

    async function withdrawFromOrganization() {
        await database.db
            .delete(recordingFolderAssignments)
            .where(eq(recordingFolderAssignments.itemId, id));
    }

    async function shareWithMember() {
        await database.db.insert(itemShares).values({
            itemId: id,
            userId: "owner",
            receiverUserId: "member",
            state: "accepted",
        });
    }

    async function revokeDirectShare() {
        await database.db
            .update(itemShares)
            .set({ state: "removed" })
            .where(eq(itemShares.itemId, id));
    }

    async function pageProps() {
        const page = await DashboardPage();
        const workstation: unknown = page.props.children;
        if (!isValidElement<ComponentProps<typeof Workstation>>(workstation)) {
            throw new Error("Dashboard did not render the workstation");
        }
        return workstation.props;
    }

    async function pageRow(view: RecordingView) {
        const props = await pageProps();
        const library = view === "org" ? props.organizationLibrary : props;
        return library?.recordings.find(
            (row) => row.id === id && (row.view ?? "private") === view,
        );
    }

    it("returns all sources in viewer preference order with decrypted data and item versions", async () => {
        const response = await ok(await readContent("private"));
        expect(response).toMatchObject({
            cutAt: null,
            transcriptReapedAt: null,
        });
        expect(
            response.variants.map(({ source }: { source: string }) => source),
        ).toEqual(["riffado", "alternate", "plaud"]);
        expect(response.variants[0]).toMatchObject({
            source: "riffado",
            text,
            turns,
            topics,
            version: { transcriptionId: "riffado", revision: 3 },
            language: "en",
            provider: "test-provider",
            model: "test-model",
            readText: expect.stringContaining("Private words."),
        });
        expect(response.variants[1]).not.toHaveProperty("readText");
        expect(await pageRow("private")).toMatchObject({ hasTranscript: true });
    });

    it("uses Organization corrections for the Organization and its shared owner row, and raw text for a recipient", async () => {
        await fileInOrganization();
        await shareWithMember();
        const owner = await ok(await readContent("private"));
        expect(owner.variants[0].readText).toContain("Shared words.");
        expect(await pageRow("private")).toMatchObject({ hasTranscript: true });
        mocks.caller.id = "member";
        const org = await ok(await readContent("org"));
        expect(org.variants[0].source).toBe("plaud");
        expect(org.variants[2].readText).toContain("Shared words.");
        expect(await pageRow("org")).toMatchObject({ hasTranscript: true });
        const received = await ok(await readContent("received"));
        expect(await pageRow("received")).toMatchObject({
            hasTranscript: true,
        });
        expect(received.variants[2].text).toBe(text);
        expect(received.variants[2]).not.toHaveProperty("readText");
        expect((await readContent("private")).status).toBe(404);
    });

    it("versions search from visible corrections, transcripts and summaries", async () => {
        const db = database.db;
        const privateVersion = (await pageRow("private"))?.searchContentVersion;
        expect(privateVersion).toEqual(expect.any(String));
        await fileInOrganization();
        await shareWithMember();
        const sharedVersion = (await pageRow("private"))?.searchContentVersion;
        expect(sharedVersion).not.toBe(privateVersion);
        expect((await pageRow("org"))?.searchContentVersion).toBe(
            sharedVersion,
        );

        await db
            .update(transcriptCorrections)
            .set({ replacement: encryptText("Ignored"), updatedAt: timestamp })
            .where(eq(transcriptCorrections.userId, "owner"));
        expect((await pageRow("private"))?.searchContentVersion).toBe(
            sharedVersion,
        );

        mocks.caller.id = "member";
        const receivedVersion = (await pageRow("received"))
            ?.searchContentVersion;
        expect(receivedVersion).toEqual(expect.any(String));
        await db
            .update(transcriptCorrections)
            .set({ replacement: encryptText("Revised"), updatedAt: timestamp })
            .where(eq(transcriptCorrections.userId, "org"));
        const correctedVersion = (await pageRow("org"))?.searchContentVersion;
        expect(correctedVersion).not.toBe(sharedVersion);
        expect((await pageRow("received"))?.searchContentVersion).toBe(
            receivedVersion,
        );

        await db
            .delete(transcriptCorrections)
            .where(eq(transcriptCorrections.userId, "org"));
        expect((await pageRow("org"))?.searchContentVersion).not.toBe(
            correctedVersion,
        );
        expect((await pageRow("received"))?.searchContentVersion).toBe(
            receivedVersion,
        );

        await db
            .update(transcriptions)
            .set({ revision: 4 })
            .where(eq(transcriptions.id, "riffado"));
        const transcriptVersion = (await pageRow("received"))
            ?.searchContentVersion;
        expect(transcriptVersion).not.toBe(receivedVersion);

        await db.insert(aiEnhancements).values({
            id: "summary",
            itemId: id,
            userId: "owner",
            summary: encryptText("Example summary"),
            provider: "test",
            model: "test",
        });
        const summarized = await pageRow("received");
        expect(summarized?.hasSummary).toBe(true);
        expect(summarized?.searchContentVersion).not.toBe(transcriptVersion);
        await db
            .update(aiEnhancements)
            .set({ revision: 1 })
            .where(eq(aiEnhancements.id, "summary"));
        expect((await pageRow("received"))?.searchContentVersion).not.toBe(
            summarized?.searchContentVersion,
        );
    });

    it("reports the scope applied to the same transcript revision before sharing, while shared, and after withdrawal", async () => {
        const read = async (
            part: "corrections" | "speakers",
            view: RecordingView,
        ) => {
            const handler =
                part === "corrections" ? getCorrections : getSpeakers;
            const response = await handler(
                new Request(
                    `http://localhost/api/recordings/${id}/${part}?source=riffado&view=${view}`,
                ),
                { params: Promise.resolve({ id }) },
            );
            expect(response.status).toBe(200);
            return response.json();
        };
        async function expectScope(
            view: RecordingView,
            correctionScope: "private" | "org",
        ) {
            expect(await read("corrections", view)).toMatchObject({
                correctionScope,
                transcriptionId: "riffado",
                revision: 3,
                corrections: [
                    {
                        replacement:
                            correctionScope === "org" ? "Shared" : "Private",
                    },
                ],
            });
            expect(await read("speakers", view)).toMatchObject({
                speakerScope:
                    view === "received" ? "received" : correctionScope,
                transcriptionId: "riffado",
                revision: 3,
            });
        }
        await expectScope("private", "private");
        await fileInOrganization();
        await shareWithMember();
        await expectScope("private", "org");
        mocks.caller.id = "member";
        await expectScope("received", "org");
        expect(await ok(await readContent("received"))).toMatchObject({
            receivedCorrectionScope: "org",
        });
        await withdrawFromOrganization();
        await expectScope("received", "private");
        expect(await ok(await readContent("received"))).toMatchObject({
            receivedCorrectionScope: "private",
        });
        mocks.caller.id = "owner";
        await expectScope("private", "private");
    });

    it.each([
        "private",
        "org",
    ] as const)("reports the %s speaker scope on a successful PUT", async (view) => {
        if (view === "org") await fileInOrganization();
        const response = await putSpeakers(
            new Request(
                `http://localhost/api/recordings/${id}/speakers?source=riffado&view=${view}`,
                {
                    method: "PUT",
                    headers: { "Content-Type": "application/json" },
                    body: JSON.stringify({
                        label: "S1",
                        displayName: "Example Speaker",
                        transcriptionId: "riffado",
                        revision: 3,
                    }),
                },
            ),
            { params: Promise.resolve({ id }) },
        );
        expect(response.status).toBe(200);
        expect(await response.json()).toMatchObject({
            speakerScope: view,
            transcriptionId: "riffado",
            revision: 3,
            speakers: [{ personName: "Example Speaker", status: "confirmed" }],
        });
    });

    it("resolves the target of a link correction and preserves the spoken text on the route and page", async () => {
        await fileInOrganization();
        const db = database.db;
        const name = "Jitka Dvořáková";
        await db.insert(people).values({
            id: "link-target",
            userId: "org",
            displayName: encryptText(name),
        });
        await db.insert(transcriptCorrections).values({
            userId: "org",
            transcriptionId: "alternate",
            transcriptRevision: 3,
            turnIndex: 0,
            charStart: 0,
            charEnd: 7,
            heard: encryptText("Opening"),
            heardHmac: "opening-hash",
            kind: "link",
            targetPersonId: "link-target",
        });

        const decode = vi.spyOn(overlays, "decodeSearchOverlays");
        mocks.caller.id = "member";
        const response = await ok(await readContent("org"));
        expect(decode).toHaveReturnedWith(
            new Map([
                [
                    "alternate",
                    [expect.objectContaining({ kind: "link", meaning: name })],
                ],
                ["riffado", [expect.objectContaining({ kind: "fix" })]],
            ]),
        );
        expect(response.variants[1]).toMatchObject({
            source: "alternate",
            text,
            turns,
        });
        expect(response.variants[1]).not.toHaveProperty("readText");
        expect(await pageRow("org")).toMatchObject({ hasTranscript: true });
    });

    it("denies unavailable views and revoked direct shares", async () => {
        expect((await readContent("org")).status).toBe(404);
        mocks.caller.id = "outsider";
        for (const view of ["private", "org", "received"] as const) {
            expect((await readContent(view)).status).toBe(404);
        }
        await shareWithMember();
        mocks.caller.id = "member";
        expect((await readContent("received")).status).toBe(200);
        expect((await readPeaks()).status).toBe(200);
        await revokeDirectShare();
        expect((await readContent("received")).status).toBe(404);
        expect((await readPeaks()).status).toBe(404);
    });

    it("serves received transcripts and peaks through an accepted folder share until it is revoked", async () => {
        const db = database.db;
        await db.insert(recordingFolders).values({
            id: "private-folder",
            userId: "owner",
            name: encryptText("Shared notes"),
            nameHash: "shared-notes",
        });
        await db.insert(recordingFolderAssignments).values({
            itemId: id,
            userId: "owner",
            folderId: "private-folder",
        });
        await db.insert(folderShares).values({
            id: "folder-share",
            userId: "owner",
            receiverUserId: "member",
            folderId: "private-folder",
        });
        await changeFolderShare("member", "folder-share", {
            action: "accept",
            version: 0,
        });
        mocks.caller.id = "member";
        const response = await ok(await readContent("received"));
        expect(response.variants[2]).toMatchObject({ text, turns });
        expect(await pageRow("received")).toMatchObject({
            hasTranscript: true,
        });
        expect((await ok(await readPeaks())).peaks).toEqual(peaks);

        await changeFolderShare("owner", "folder-share", {
            action: "remove",
            version: 1,
        });
        expect((await readContent("received")).status).toBe(404);
        expect((await readPeaks()).status).toBe(404);
    });

    it("keeps the default and processing response shapes for existing callers", async () => {
        const context = { params: Promise.resolve({ id }) };
        const base = `http://localhost/api/recordings/${id}`;
        const owner = await getRecording(new Request(base), context);
        expect(owner.status).toBe(200);
        expect(await owner.json()).toMatchObject({
            recording: { id },
            transcription: { text },
        });

        await shareWithMember();
        mocks.caller.id = "member";
        const received = await getRecording(
            new Request(`${base}?view=received`),
            context,
        );
        expect(received.status).toBe(200);
        expect(await received.json()).toMatchObject({
            recording: { id, view: "received" },
        });
        const processing = await getRecording(
            new Request(`${base}?view=received&processing=1&content=1`),
            context,
        );
        expect(processing.status).toBe(200);
        expect(await processing.json()).toEqual({ processing: null });
    });

    it("applies a withdrawal committed after the view gate and before selecting content", async () => {
        await fileInOrganization();
        const requireView = access.requireRecordingView;
        vi.spyOn(access, "requireRecordingView").mockImplementationOnce(
            async (...args) => {
                const context = await requireView(...args);
                await withdrawFromOrganization();
                return context;
            },
        );
        mocks.caller.id = "member";
        expect((await readContent("org")).status).toBe(404);
    });

    it("applies a direct-share revocation after the received view gate and before selecting content", async () => {
        await shareWithMember();
        mocks.caller.id = "member";
        expect((await readContent("received")).status).toBe(200);
        const requireView = access.requireRecordingView;
        vi.spyOn(access, "requireRecordingView").mockImplementationOnce(
            async (...args) => {
                const context = await requireView(...args);
                await revokeDirectShare();
                return context;
            },
        );
        expect((await readContent("received")).status).toBe(404);
    });

    it("applies a direct-share revocation after the access gate and before selecting peaks", async () => {
        await shareWithMember();
        mocks.caller.id = "member";
        expect((await readPeaks()).status).toBe(200);
        const requireAccess = access.requireRecordingAccess;
        vi.spyOn(access, "requireRecordingAccess").mockImplementationOnce(
            async (...args) => {
                const context = await requireAccess(...args);
                await revokeDirectShare();
                return context;
            },
        );
        expect((await readPeaks()).status).toBe(404);
    });

    it("keeps transcript rows and corrections in the same view when a withdrawal commits between reads", async () => {
        await fileInOrganization();
        const loadOverlays = overlays.loadSearchOverlayRows;
        vi.spyOn(overlays, "loadSearchOverlayRows").mockImplementationOnce(
            async (input) => {
                await withdrawFromOrganization();
                return loadOverlays(input);
            },
        );
        mocks.caller.id = "member";
        const shared = await ok(await readContent("org"));
        expect(shared.variants[2].readText).toContain("Shared words.");
        expect((await readContent("org")).status).toBe(404);
        mocks.caller.id = "owner";
        expect(
            (await ok(await readContent("private"))).variants[0].readText,
        ).toContain("Private words.");
    });

    it("allows a restricted audience member or curator to read only the received view", async () => {
        await fileInOrganization(true);
        await database.db
            .insert(restrictedFolderMembers)
            .values({ folderId: "folder", userId: "member" });
        for (const viewer of ["member", "org"]) {
            mocks.caller.id = viewer;
            expect((await readContent("org")).status).toBe(404);
            const response = await ok(await readContent("received"));
            expect(response.variants[2]).not.toHaveProperty("readText");
            expect(await pageRow("received")).toMatchObject({
                hasTranscript: true,
            });
            expect((await ok(await readPeaks())).peaks).toEqual(peaks);
        }
        mocks.caller.id = "outsider";
        expect((await readContent("received")).status).toBe(404);
        expect((await readPeaks()).status).toBe(404);
    });

    it("returns the retained revision and waveform after a committed cut", async () => {
        const before = await ok(await readContent("private"));
        await fileInOrganization();
        const range = { startMs: 3000, endMs: 6000 };
        await requestRecordingCut("owner", id, {
            ...range,
            cutAt: null,
            audioMd5: "a".repeat(32),
        });
        const [job] = await claimDueJobs("recording.cut", 1);
        const retainedPeaks = [0.4, 0.6];
        await database.db.transaction((tx) =>
            commitRecordingCut(
                tx,
                "owner",
                job.id,
                recordingCutJobHandler.parsePayload(job.payload),
                {
                    storagePath: "owner/cut/audio.ogg",
                    storageFilename: "audio.ogg",
                    filesize: 5,
                    md5: "b".repeat(32),
                    duration: 3000,
                    peaks: retainedPeaks,
                },
                "org",
                job.claimToken,
            ),
        );
        mocks.caller.id = "member";
        const retained = await ok(await readContent("org"));
        expect(retained.cutAt).toEqual(expect.any(String));
        expect(retained.variants).toHaveLength(3);
        expect(retained.variants[2]).toMatchObject({
            text: "S1: Kept words.",
            turns: [
                { speaker: "S1", startMs: 0, endMs: 3000, text: "Kept words." },
            ],
            topics: null,
            version: { transcriptionId: "riffado", revision: 4 },
            contentVersion: transcriptPartVersion("riffado", 4, null),
        });
        expect(retained.variants[2].contentVersion).not.toBe(
            before.variants[0].contentVersion,
        );
        expect(await pageRow("org")).toMatchObject({
            hasTranscript: true,
            cutAt: retained.cutAt,
        });
        expect(await ok(await readPeaks())).toEqual({
            peaks: retainedPeaks,
            audioMd5: "b".repeat(32),
            cutAt: retained.cutAt,
            audioReapedAt: null,
        });
    });

    it("honors the transcript reap marker even if a stale row is present", async () => {
        await database.db
            .update(chatterItems)
            .set({ contentReapedAt: timestamp })
            .where(eq(chatterItems.id, id));
        const loadOverlays = vi.spyOn(overlays, "loadSearchOverlayRows");
        expect(await ok(await readContent("private"))).toEqual({
            variants: [],
            correctionScope: "private",
            preferredSource: "riffado",
            cutAt: null,
            transcriptReapedAt: timestamp.toISOString(),
            screenshots: [],
            screenshotsVersion: expect.any(String),
            canDeleteScreenshots: true,
        });
        expect(loadOverlays).not.toHaveBeenCalled();
    });

    it("returns an empty list for an unreaped recording without transcripts", async () => {
        await database.db
            .delete(transcriptions)
            .where(eq(transcriptions.recordingId, id));
        expect(await ok(await readContent("private"))).toEqual({
            variants: [],
            correctionScope: "private",
            preferredSource: "riffado",
            cutAt: null,
            transcriptReapedAt: null,
            screenshots: [],
            screenshotsVersion: expect.any(String),
            canDeleteScreenshots: true,
        });
    });

    it("returns 404 for a mail item in the recording content route", async () => {
        const db = database.db;
        const mailId = "mail";
        await db.insert(chatterItems).values({
            id: mailId,
            userId: "owner",
            kind: "mail",
            title: encryptText("Example mail"),
            occurredAt: timestamp,
        });
        await db.insert(mailMessages).values({
            id: mailId,
            userId: "owner",
            receivedAt: timestamp,
            rawHash: "mail-hash",
            sizeBytes: 10,
            auth: encryptJsonField({}),
            senderVerified: false,
        });
        expect((await readContent("private", mailId)).status).toBe(404);
    });

    it("excludes a transcript with a mismatched recording owner from every view", async () => {
        await fileInOrganization();
        await shareWithMember();
        await database.db.insert(transcriptions).values({
            id: "wrong-owner",
            userId: "outsider",
            recordingId: id,
            source: "wrong-owner",
            provider: "test",
            model: "test",
            text: encryptText("Other account's words"),
        });
        expect((await ok(await readContent("private"))).variants).toHaveLength(
            3,
        );
        mocks.caller.id = "member";
        expect((await ok(await readContent("org"))).variants).toHaveLength(3);
        expect((await ok(await readContent("received"))).variants).toHaveLength(
            3,
        );
    });

    it("reads cached peaks and returns null on a cache miss or an audio reap without generating", async () => {
        expect(await ok(await readPeaks())).toEqual({
            peaks,
            audioMd5: "a".repeat(32),
            cutAt: null,
            audioReapedAt: null,
        });
        await database.db
            .update(recordings)
            .set({ waveformPeaks: null })
            .where(eq(recordings.id, id));
        expect(await ok(await readPeaks())).toEqual({
            peaks: null,
            audioMd5: "a".repeat(32),
            cutAt: null,
            audioReapedAt: null,
        });
        await database.db
            .update(recordings)
            .set({ waveformPeaks: peaks, audioReapedAt: timestamp })
            .where(eq(recordings.id, id));
        expect(await ok(await readPeaks())).toEqual({
            peaks: null,
            audioMd5: "a".repeat(32),
            cutAt: null,
            audioReapedAt: timestamp.toISOString(),
        });
        mocks.caller.id = "outsider";
        expect((await readPeaks()).status).toBe(404);
        expect(mocks.storage).not.toHaveBeenCalled();
        expect(mocks.waveform).not.toHaveBeenCalled();
    });

    it("serializes the same audio checksum on each list row and peaks read after audio replacement", async () => {
        await fileInOrganization();
        await shareWithMember();
        for (const checksum of ["a".repeat(32), "b".repeat(32)]) {
            const samples = checksum.startsWith("a") ? peaks : [0.9, 0.1];
            const downloadedAt = new Date(
                timestamp.getTime() + (checksum.startsWith("a") ? 0 : 10_000),
            );
            await database.db
                .update(recordings)
                .set({
                    fileMd5: checksum,
                    waveformPeaks: samples,
                    downloadedAt,
                })
                .where(eq(recordings.id, id));
            for (const viewer of ["owner", "member"]) {
                mocks.caller.id = viewer;
                const props = await pageProps();
                const row = props.recordings.find((row) => row.id === id);
                const audio = {
                    audioMd5: checksum,
                    cutAt: null,
                    audioDownloadedAt: downloadedAt.toISOString(),
                };
                expect(row).toMatchObject(audio);
                expect(
                    props.organizationLibrary?.recordings.find(
                        (row) => row.id === id,
                    ),
                ).toMatchObject(audio);
                expect(await ok(await readPeaks())).toMatchObject({
                    audioMd5: checksum,
                    cutAt: null,
                    peaks: samples,
                });
            }
        }
    });

    it("versions link visibility in both responses while Almanac renames leave readText unchanged", async () => {
        await fileInOrganization();
        const db = database.db;
        await db.insert(people).values([
            {
                id: "link-target",
                userId: "org",
                displayName: encryptText("Example person"),
            },
            {
                id: "merged-target",
                userId: "org",
                displayName: encryptText("Another person"),
            },
        ]);
        await db.insert(transcriptCorrections).values([
            {
                userId: "org",
                transcriptionId: "alternate",
                transcriptRevision: 3,
                turnIndex: 0,
                charStart: 0,
                charEnd: 7,
                heard: encryptText("Opening"),
                heardHmac: "opening-hash",
                kind: "link",
                targetPersonId: "link-target",
            },
            {
                userId: "org",
                transcriptionId: "alternate",
                transcriptRevision: 3,
                turnIndex: 0,
                charStart: 1,
                charEnd: 7,
                heard: encryptText("pening"),
                heardHmac: "overlap-hash",
                kind: "fix",
                replacement: encryptText("verlap"),
            },
        ]);
        const read = async (view: RecordingView) => {
            const content = await ok(await readContent(view));
            const response = await getRecording(
                new Request(
                    `http://localhost/api/recordings/${id}?processing=1&view=${view}`,
                ),
                { params: Promise.resolve({ id }) },
            );
            expect(response.status).toBe(200);
            expect(
                (await response.json()).processing.versions.corrections,
            ).toEqual(content.correctionVersions);
            return content;
        };
        const before = await read("private");
        await db
            .update(people)
            .set({ displayName: encryptText("Renamed person") })
            .where(eq(people.id, "link-target"));
        expect((await read("org")).correctionVersions).toEqual(
            before.correctionVersions,
        );
        expect(await read("private")).toEqual(before);
        expect(
            before.variants.find(
                ({ source }: { source: string }) => source === "alternate",
            ),
        ).not.toHaveProperty("readText");
        await db
            .update(people)
            .set({ mergedIntoId: "merged-target" })
            .where(eq(people.id, "link-target"));
        for (const view of ["private", "org"] as const) {
            const changed = await read(view);
            expect(changed.correctionVersions.alternate).not.toBe(
                before.correctionVersions.alternate,
            );
            expect(
                changed.variants.find(
                    ({ source }: { source: string }) => source === "alternate",
                ),
            ).toHaveProperty(
                "readText",
                expect.stringContaining("Overlap words."),
            );
        }
    });

    it("projects transcript and correction versions for every returned source", async () => {
        for (const view of ["private", "org"] as const) {
            if (view === "org") await fileInOrganization();
            const content = await ok(await readContent(view));
            const { versions: projection } = await readProjection(view);
            expect(projection.transcripts).toEqual(
                Object.fromEntries(
                    content.variants.map(
                        (variant: {
                            source: string;
                            contentVersion: string;
                        }) => [variant.source, variant.contentVersion],
                    ),
                ),
            );
            expect(projection.corrections).toEqual(content.correctionVersions);
            expect(projection.transcriptPreference).toBe(
                content.preferredSource,
            );
        }
    });

    it.each([
        "private",
        "org",
    ] as const)("moves the %s speaker version when one of the speakers is renamed", async (view) => {
        if (view === "org") await fileInOrganization();
        const db = database.db;
        const userId = view === "org" ? "org" : "owner";
        await db.insert(people).values(
            ["speaker", "somebody-else"].map((personId) => ({
                id: personId,
                userId,
                displayName: encryptText(personId),
                updatedAt: timestamp,
            })),
        );
        await db.insert(transcriptSpeakers).values({
            userId: "owner",
            transcriptionId: "riffado",
            label: "S1",
            personId: "speaker",
            source: "user",
            status: "confirmed",
            updatedAt: timestamp,
        });
        const version = async () =>
            (await readProjection(view)).versions.speakers.riffado;
        const rename = (personId: string) =>
            db
                .update(people)
                .set({
                    displayName: encryptText("New name"),
                    updatedAt: new Date(timestamp.getTime() + 60_000),
                })
                .where(eq(people.id, personId));
        const before = await version();
        await rename("somebody-else");
        expect(await version()).toBe(before);
        await rename("speaker");
        expect(await version()).not.toBe(before);
    });

    it("agrees with each dashboard row when alternate is the only stored transcript", async () => {
        await database.db
            .delete(transcriptions)
            .where(eq(transcriptions.id, "riffado"));
        await database.db
            .delete(transcriptions)
            .where(eq(transcriptions.id, "plaud"));
        await fileInOrganization();
        await shareWithMember();
        const props = await pageProps();
        for (const view of ["private", "org"] as const) {
            const library = view === "org" ? props.organizationLibrary : props;
            const row = library?.recordings.find((entry) => entry.id === id);
            const projection = await readProjection(view);
            expect(row?.hasTranscript).toBe(false);
            expect(projection.outputs.transcript).toBe(row?.hasTranscript);
            expect(Object.keys(projection.versions.transcripts)).toEqual([
                "alternate",
            ]);
        }
        mocks.caller.id = "member";
        expect(
            (await pageProps()).recordings.find((entry) => entry.id === id)
                ?.hasTranscript,
        ).toBe(false);
    });

    it("projects a manual Transcribe action when only an alternate transcript is stored", async () => {
        const db = database.db;
        await db.delete(transcriptions).where(eq(transcriptions.id, "riffado"));
        await db.delete(transcriptions).where(eq(transcriptions.id, "plaud"));
        await db.insert(itemProcessing).values({
            itemId: id,
            userId: "owner",
            view: "private",
            manualOnly: true,
            phases: {
                categorize: {
                    state: "done",
                    generation: 1,
                    at: timestamp.toISOString(),
                },
                transcribe: {
                    state: "waiting",
                    reason: "needs_transcript",
                    generation: 1,
                    at: timestamp.toISOString(),
                },
            },
        });
        const projection = await readProjection("private");
        expect(projection.steps.transcribe).toMatchObject({
            state: "manual",
            actions: ["transcribe"],
        });
        expect(deriveWorkflowStatus(projection, "audio").status?.action).toBe(
            "transcribe",
        );
    });

    it.each([
        "cut",
        "cut marker only",
        "reap",
    ] as const)("rejects waveform writes that finish after %s", async (change) => {
        const db = database.db;
        await db
            .update(recordings)
            .set({ waveformPeaks: null })
            .where(eq(recordings.id, id));
        const buckets = Array.from({ length: 32 }, () => 0.5);
        const params = { params: Promise.resolve({ id }) };
        const clientWrite = (audioCutAt: string | null, audioMd5: string) =>
            savePeaks(
                new Request(`http://localhost/api/recordings/${id}/peaks`, {
                    method: "POST",
                    body: JSON.stringify({
                        peaks: buckets,
                        audioCutAt,
                        audioMd5,
                    }),
                }),
                params,
            );
        const started = Promise.withResolvers<void>();
        const generated = Promise.withResolvers<number[]>();
        mocks.storage.mockReturnValue({
            downloadFile: async () => Buffer.from("audio"),
        });
        mocks.waveform.mockImplementation(() => {
            started.resolve();
            return generated.promise;
        });
        const write = generatePeaks(
            new Request(`http://localhost/api/recordings/${id}/peaks`, {
                method: "PUT",
            }),
            params,
        );
        await started.promise;
        await db
            .update(recordings)
            .set(
                change === "cut"
                    ? { cutAt: timestamp, fileMd5: "b".repeat(32) }
                    : change === "cut marker only"
                      ? { cutAt: timestamp }
                      : { audioReapedAt: timestamp },
            )
            .where(eq(recordings.id, id));
        generated.resolve(buckets);
        expect((await write).status).toBe(409);
        expect((await clientWrite(null, "a".repeat(32))).status).toBe(409);
        const [row] = await db
            .select({ peaks: recordings.waveformPeaks })
            .from(recordings)
            .where(eq(recordings.id, id));
        expect(row.peaks).toBeNull();
        if (change !== "reap") {
            const current = await clientWrite(
                timestamp.toISOString(),
                (change === "cut" ? "b" : "a").repeat(32),
            );
            expect(await current.json()).toEqual({ stored: true });
        }
    });

    it("serves demo fixtures only to authenticated callers outside production", async () => {
        const withTranscript = "demo-q4-board-meeting";
        const fixture = demoRecordingTranscript(withTranscript);
        const row = buildDemoRecordings(timestamp).find(
            (item) => item.id === withTranscript,
        );
        expect(
            (await ok(await readContent("private", withTranscript)))
                .variants[0],
        ).toMatchObject(fixture ?? {});
        expect(
            (await ok(await readContent("private", "demo-sequoia-call")))
                .variants,
        ).toEqual([]);
        expect(row?.hasTranscript).toBe(true);
        expect(row).not.toHaveProperty("waveformPeaks");
        expect(
            (await ok(await readPeaks(withTranscript))).peaks.length,
        ).toBeGreaterThan(0);
        const page = await DemoDashboardPage();
        const demoProps: ComponentProps<typeof Workstation> = page.props;
        expect(demoProps.recordings[0]).not.toHaveProperty("waveformPeaks");
        expect(page.props).not.toHaveProperty("transcriptions");
        expect(page.props).not.toHaveProperty("transcriptVariants");
        mocks.session.mockRejectedValueOnce(
            new AppError(ErrorCode.UNAUTHORIZED, "Unauthorized", 401),
        );
        expect((await readContent("private", withTranscript)).status).toBe(401);
        mocks.session.mockRejectedValueOnce(
            new AppError(ErrorCode.UNAUTHORIZED, "Unauthorized", 401),
        );
        expect((await readPeaks(withTranscript)).status).toBe(401);
        vi.stubEnv("NODE_ENV", "production");
        expect((await readContent("private", withTranscript)).status).toBe(404);
        expect((await readPeaks(withTranscript)).status).toBe(404);
    });
});
