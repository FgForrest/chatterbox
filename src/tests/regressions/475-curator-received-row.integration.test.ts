import { and, eq } from "drizzle-orm";
import { type ComponentProps, isValidElement } from "react";
import {
    afterAll,
    afterEach,
    beforeAll,
    describe,
    expect,
    it,
    vi,
} from "vitest";
import DashboardPage from "@/app/(app)/dashboard/page";
import { GET as readMarkdown } from "@/app/api/recordings/[id]/markdown/[kind]/route";
import { GET as readPeaks } from "@/app/api/recordings/[id]/peaks/route";
import { GET as readRecording } from "@/app/api/recordings/[id]/route";
import { GET as readSpeakers } from "@/app/api/recordings/[id]/speakers/route";
import { GET as readSummary } from "@/app/api/recordings/[id]/summary/route";
import type { Workstation } from "@/components/dashboard/workstation";
import {
    aiEnhancements,
    people,
    recordingFolderAssignments,
    recordingFolders,
    recordings,
    restrictedFolderMembers,
    transcriptions,
    transcriptSpeakers,
    userAccessStates,
    users,
} from "@/db/schema";
import * as curator from "@/lib/authz/curator";
import { encryptJsonField, encryptText } from "@/lib/encryption/fields";
import { listFolderOrganization } from "@/lib/folders/folders";
import { requireRecordingView } from "@/lib/sharing/access";
import { localActor } from "@/tests/helpers/session-actor";
import {
    createMigratedTestDatabase,
    getTestDatabaseUrl,
    type TestPostgresDatabase,
} from "@/tests/integration/postgres";
import { insertRecording } from "@/tests/mcp/fixtures";

const { dbRef, dashboardUser, mockEnv } = vi.hoisted(() => ({
    dbRef: { current: null as Record<PropertyKey, unknown> | null },
    dashboardUser: { id: "curator-outside" },
    mockEnv: {
        IS_HOSTED: false,
        SELF_HOST_MODE: "shared",
        AUTHZ_MODE: "idp" as "idp" | "local",
        AUTHZ_VERIFICATION_MAX_AGE: 1800,
        OIDC_ISSUER_URL: "https://identity.example.com/realms/test",
        OIDC_CLIENT_ID: "chatterbox",
        ORG_ACCOUNT_EMAIL: "org@example.com",
        ORG_ACCOUNT_PASSWORD: "test-password",
        BETTER_AUTH_SECRET: "test-secret-test-secret-test-secret-00",
        ENCRYPTION_KEY:
            "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
        APP_URL: "http://localhost:3000",
    },
}));
vi.mock("@/db", () => ({
    db: new Proxy(
        {},
        {
            get: (_, key) => {
                const value = dbRef.current?.[key];
                return typeof value === "function"
                    ? value.bind(dbRef.current)
                    : value;
            },
        },
    ),
    sqlClient: null,
}));
vi.mock("@/lib/env", () => ({ env: mockEnv }));
vi.mock("@/lib/auth-server", () => {
    const session = (request: Request) => ({
        user: { id: request.headers.get("x-test-user") },
    });
    return {
        requireApiSession: async (request: Request) => session(request),
        requireApiSessionActor: async (request: Request) => ({
            session: session(request),
            actor: sessionActor(request.headers.get("x-test-user") ?? ""),
        }),
        requireAuth: async () => ({ user: dashboardUser }),
        getSessionActor: async () => sessionActor(dashboardUser.id),
    };
});
vi.mock("@/components/dashboard/workstation", () => ({
    Workstation: () => null,
}));

function sessionActor(userId: string) {
    const actor = localActor(userId);
    return userId.startsWith("curator")
        ? { ...actor, capabilities: new Set(["use", "org.curate"] as const) }
        : actor;
}

const databaseUrl = getTestDatabaseUrl();
const suite = databaseUrl ? describe : describe.skip;
const itemId = "shared-and-withheld";
const title = "Project discussion";
const transcript =
    "speaker_0: The project is on schedule.\nspeaker_1: I'll share the timeline.";
const summary = "Reviewed the project timeline.";
const privateSpeakerName = "Mira Vale";
const orgSpeaker = {
    label: "speaker_1",
    personName: "Elliot Marsh",
    status: "confirmed",
};
const peaks = [0.2, 0.5, 0.1];
const context = { params: Promise.resolve({ id: itemId }) };

suite(
    "received recording with open and restricted Organization placements",
    () => {
        let database: TestPostgresDatabase;

        beforeAll(async () => {
            database = await createMigratedTestDatabase(
                databaseUrl ?? "",
                "curator_received_row",
            );
            dbRef.current = database.db as unknown as Record<
                PropertyKey,
                unknown
            >;
            const { db } = database;
            const humans = [
                "owner",
                "curator-outside",
                "curator-inside",
                "member",
                "outsider",
            ];
            await db.insert(users).values(
                ["org", ...humans].map<typeof users.$inferInsert>((id) => ({
                    id,
                    name: id,
                    email: `${id}@example.com`,
                    role: id === "org" ? "org" : "user",
                })),
            );
            await db.insert(userAccessStates).values(
                humans.map<typeof userAccessStates.$inferInsert>((userId) => ({
                    userId,
                    issuer: mockEnv.OIDC_ISSUER_URL,
                    subject: `${userId}-sub`,
                    capabilities: userId.startsWith("curator")
                        ? ["use", "org.curate"]
                        : ["use"],
                    verifiedAt: new Date(),
                    source: "login",
                })),
            );
            await db.insert(recordingFolders).values({
                id: "open",
                userId: "org",
                name: encryptText("Organization"),
                nameHash: "open",
                kind: "public",
            });
            await db.insert(recordingFolders).values({
                id: "restricted",
                userId: "org",
                parentId: "open",
                name: encryptText("Restricted"),
                nameHash: "restricted",
                restrictedAt: new Date(),
            });
            await db.insert(restrictedFolderMembers).values([
                { folderId: "restricted", userId: "owner", role: "manager" },
                { folderId: "restricted", userId: "curator-inside" },
                { folderId: "restricted", userId: "member" },
            ]);
            await insertRecording(db, { id: itemId, userId: "owner", title });
            await db.insert(transcriptions).values({
                id: "transcript",
                recordingId: itemId,
                userId: "owner",
                text: encryptText(transcript),
                turns: encryptJsonField([
                    {
                        speaker: "speaker_0",
                        startMs: 0,
                        endMs: 2000,
                        text: "The project is on schedule.",
                    },
                    {
                        speaker: orgSpeaker.label,
                        startMs: 2000,
                        endMs: 4000,
                        text: "I'll share the timeline.",
                    },
                ]),
                provider: "test",
                model: "test",
            });
            await db.insert(people).values([
                {
                    id: "private-speaker",
                    userId: "owner",
                    displayName: encryptText(privateSpeakerName),
                },
                {
                    id: "org-speaker",
                    userId: "org",
                    displayName: encryptText(orgSpeaker.personName),
                },
            ]);
            await db.insert(transcriptSpeakers).values([
                {
                    userId: "owner",
                    transcriptionId: "transcript",
                    label: "speaker_0",
                    personId: "private-speaker",
                    status: "confirmed",
                    source: "user",
                },
                {
                    userId: "owner",
                    transcriptionId: "transcript",
                    label: orgSpeaker.label,
                    personId: "org-speaker",
                    status: "confirmed",
                    source: "user",
                },
            ]);
            await db.insert(recordingFolderAssignments).values([
                { folderId: "open", itemId, userId: "owner" },
                {
                    folderId: "restricted",
                    itemId,
                    userId: "owner",
                    withheld: true,
                },
            ]);
            await db.insert(aiEnhancements).values({
                itemId,
                userId: "owner",
                summary: encryptText(summary),
                provider: "test",
                model: "test",
            });
            await db
                .update(recordings)
                .set({ waveformPeaks: peaks })
                .where(
                    and(
                        eq(recordings.id, itemId),
                        eq(recordings.userId, "owner"),
                    ),
                );
        });

        afterAll(async () => {
            dbRef.current = null;
            await database?.dispose();
        }, 30_000);

        afterEach(() => {
            vi.restoreAllMocks();
        });

        it("checks curators only for the received view of a shared recording", async () => {
            mockEnv.AUTHZ_MODE = "idp";
            const verifyCurator = vi.spyOn(
                curator,
                "userCuratesOrganizationNow",
            );
            const headers = { "x-test-user": "curator-outside" };
            const url = `http://localhost:3000/api/recordings/${itemId}`;
            const [org, peaks, privateView] = await Promise.all([
                readRecording(
                    new Request(`${url}?view=org&content=1`, { headers }),
                    context,
                ),
                readPeaks(new Request(`${url}/peaks`, { headers }), context),
                readRecording(
                    new Request(`${url}?view=private&content=1`, { headers }),
                    context,
                ),
            ]);
            expect(org.status).toBe(200);
            expect(peaks.status).toBe(200);
            expect(privateView.status).toBe(404);
            expect(verifyCurator).not.toHaveBeenCalled();

            const received = await readRecording(
                new Request(`${url}?view=received&content=1`, { headers }),
                context,
            );
            expect(received.status).toBe(200);
            expect(verifyCurator).toHaveBeenCalledExactlyOnceWith(
                "curator-outside",
            );
        });

        it.each([
            { userId: "curator-outside", mode: "idp", received: true },
            { userId: "curator-inside", mode: "idp", received: true },
            { userId: "member", mode: "idp", received: true },
            { userId: "outsider", mode: "idp", received: false },
            { userId: "org", mode: "idp", received: false },
            { userId: "org", mode: "local", received: true },
        ] as const)("agrees on received access for $userId ($mode)", async ({
            userId,
            mode,
            received,
        }) => {
            mockEnv.AUTHZ_MODE = mode;
            dashboardUser.id = userId;
            const page = await DashboardPage();
            const workstation: unknown = page.props.children;
            if (
                !isValidElement<ComponentProps<typeof Workstation>>(workstation)
            ) {
                throw new Error("Dashboard did not render the workstation");
            }
            expect(
                workstation.props.recordings.filter((row) => row.id === itemId),
            ).toMatchObject(received ? [{ id: itemId, view: "received" }] : []);
            expect(
                workstation.props.organizationLibrary?.recordings.filter(
                    (row) => row.id === itemId,
                ),
            ).toMatchObject([{ id: itemId, view: "org" }]);

            const folders = await listFolderOrganization(userId);
            expect(
                folders.assignments.some(
                    (row) =>
                        row.folderId === "restricted" &&
                        row.recordingId === itemId,
                ),
            ).toBe(received);
            await expect(
                requireRecordingView(userId, itemId, "org"),
            ).resolves.toMatchObject({ contentUserId: "owner" });
            const receivedAccess = requireRecordingView(
                userId,
                itemId,
                "received",
            );
            if (received) {
                await expect(receivedAccess).resolves.toMatchObject({
                    contentUserId: "owner",
                });
            } else {
                await expect(receivedAccess).rejects.toMatchObject({
                    statusCode: 404,
                });
            }

            const url = `http://localhost:3000/api/recordings/${itemId}`;
            const headers = { "x-test-user": userId };
            const [contentResponse, summaryResponse, peaksResponse] =
                await Promise.all([
                    readRecording(
                        new Request(`${url}?view=received&content=1`, {
                            headers,
                        }),
                        context,
                    ),
                    readSummary(
                        new Request(`${url}/summary?view=received`, {
                            headers,
                        }),
                        context,
                    ),
                    readPeaks(
                        new Request(`${url}/peaks`, { headers }),
                        context,
                    ),
                ]);
            expect(contentResponse.status).toBe(received ? 200 : 404);
            expect(summaryResponse.status).toBe(received ? 200 : 404);
            if (received) {
                await expect(contentResponse.json()).resolves.toMatchObject({
                    variants: [{ source: "riffado", text: transcript }],
                });
                await expect(summaryResponse.json()).resolves.toMatchObject({
                    summary,
                    canEditSummary: false,
                });
            }
            expect(peaksResponse.status).toBe(200);
            await expect(peaksResponse.json()).resolves.toMatchObject({
                peaks,
            });
        });

        it.each([
            { userId: "curator-outside", seesPrivateName: false },
            { userId: "curator-inside", seesPrivateName: true },
            { userId: "member", seesPrivateName: true },
        ])("preserves speaker name scope for $userId", async ({
            userId,
            seesPrivateName,
        }) => {
            mockEnv.AUTHZ_MODE = "idp";
            const url = `http://localhost:3000/api/recordings/${itemId}`;
            const headers = { "x-test-user": userId };
            const [speakers, orgSpeakers, markdown] = await Promise.all([
                readSpeakers(
                    new Request(`${url}/speakers?view=received`, { headers }),
                    context,
                ),
                readSpeakers(
                    new Request(`${url}/speakers?view=org`, { headers }),
                    context,
                ),
                readMarkdown(
                    new Request(`${url}/markdown/transcript?view=received`, {
                        headers,
                    }),
                    {
                        params: Promise.resolve({
                            id: itemId,
                            kind: "transcript",
                        }),
                    },
                ),
            ]);
            expect(speakers.status).toBe(200);
            expect(orgSpeakers.status).toBe(200);
            expect(markdown.status).toBe(200);
            const received = await speakers.json();
            expect(received).toMatchObject({
                speakers: expect.arrayContaining([
                    expect.objectContaining({ ...orgSpeaker, personId: null }),
                ]),
            });
            expect(JSON.stringify(received).includes(privateSpeakerName)).toBe(
                seesPrivateName,
            );
            await expect(orgSpeakers.json()).resolves.toMatchObject({
                speakers: [{ ...orgSpeaker, personId: "org-speaker" }],
            });
            const text = await markdown.text();
            expect(text).toContain("The project is on schedule.");
            expect(text).toContain(orgSpeaker.personName);
            expect(text.includes(privateSpeakerName)).toBe(seesPrivateName);
        });
    },
);
