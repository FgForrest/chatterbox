import { and, eq, type SQLWrapper, sql } from "drizzle-orm";
import {
    afterAll,
    beforeAll,
    beforeEach,
    describe,
    expect,
    it,
    vi,
} from "vitest";
import { PUT as attributeSpeaker } from "@/app/api/recordings/[id]/speakers/route";
import { purgeItemLearnSeenSourcesInTx } from "@/db/queries/learn-seen-sources";
import {
    googleMeetAccountHash,
    readMeetBindings,
} from "@/db/queries/meet-identities";
import { withdrawMeetSourcesInTx } from "@/db/queries/meet-roster-lifecycle";
import {
    learnReviewItems,
    learnRuns,
    meetPersonUnlinks,
    meetRosterMembers,
    meetRosterSnapshots,
    meetSpeakerEvidence,
    oauthConnections,
    people,
    recordingFolderAssignments,
    recordingFolders,
    recordings,
    transcriptions,
    transcriptSpeakers,
    users,
} from "@/db/schema";
import { encryptJsonField, encryptText } from "@/lib/encryption/fields";
import {
    collectMeetIdentityArchive,
    meetIdentityRestoreInput,
    restoreMeetIdentityArchive,
} from "@/lib/export/meet-identities";
import { resolveMeetingRoster } from "@/lib/integrations/google/meeting-roster";
import type * as KnowledgeLoader from "@/lib/knowledge/knowledge-loader";
import { lookupHash } from "@/lib/knowledge/lookup-hash";
import {
    captureMeetRoster,
    insertMeetSnapshot,
    lockMeetSource,
    publishMeetRosterInTx,
    selectMeetEventInTx,
} from "@/lib/knowledge/meet-identities";
import { lockOrgPeople } from "@/lib/knowledge/org-people";
import {
    changePersonMeetAccount,
    deletePerson,
    mergePeople,
    personMeetAccountStatus,
    promotePersonInTx,
    updatePerson,
} from "@/lib/knowledge/people";
import {
    changeTranscriptSpeaker,
    type SpeakerAnswer,
} from "@/lib/knowledge/speaker-changes";
import { finishReview } from "@/lib/learn/review";
import { validateLearnOutput } from "@/lib/learn/validate";
import { requireRecordingView } from "@/lib/sharing/access";
import { insertRecordings } from "@/tests/integration/items";
import {
    createMigratedTestDatabase,
    getTestDatabaseUrl,
    type TestPostgresDatabase,
} from "@/tests/integration/postgres";
import { readMeetBindingOracle } from "@/tests/regressions/meet-binding-oracle";

const mocks = vi.hoisted(() => {
    const ref: { current?: Record<PropertyKey, unknown> } = {};
    return {
        ref,
        almanacUnavailable: false,
        db: new Proxy(
            {},
            {
                get(_target, key) {
                    const value = ref.current?.[key];
                    return typeof value === "function"
                        ? value.bind(ref.current)
                        : value;
                },
            },
        ),
        env: {
            IS_HOSTED: false,
            SELF_HOST_MODE: "shared",
            ORG_ACCOUNT_EMAIL: "organization@example.test",
            ORG_ACCOUNT_PASSWORD: "test-password",
            ENCRYPTION_KEY: "0123456789abcdef".repeat(4),
            BETTER_AUTH_SECRET: "test-secret-test-secret-test-secret-00",
            API_TOKEN_HASH_SECRET: "test-source-hash",
        },
    };
});
vi.mock("@/db", () => ({ db: mocks.db, sqlClient: null }));
vi.mock("@/lib/knowledge/knowledge-loader", async (original) => {
    const actual = await original<typeof KnowledgeLoader>();
    return {
        ...actual,
        knowledgeView: (...args: Parameters<typeof actual.knowledgeView>) => {
            if (mocks.almanacUnavailable)
                return Promise.reject(new Error("Unavailable"));
            return actual.knowledgeView(...args);
        },
    };
});
vi.mock("@/lib/env", () => ({ env: mocks.env }));
vi.mock("@/lib/jobs/nudge", () => ({ nudge: vi.fn() }));
vi.mock("@/lib/posthog-server", () => ({
    captureServerEvent: vi.fn(),
    captureServerException: vi.fn(),
}));
vi.mock("@/lib/export/document-sidecars", () => ({
    refreshExistingRecordingSidecars: vi.fn(),
}));
vi.mock("@/lib/auth-server", () => ({
    requireApiSessionActor: async () => ({
        session: { user: { id: "owner", email: "owner@example.test" } },
        actor: {
            kind: "user",
            actorId: "owner",
            capabilities: new Set(["use"]),
        },
    }),
}));
vi.mock("@/lib/integrations/google/connection", () => ({
    getGoogleConnectionStatus: async () => ({
        status: "active",
        subject: "owner-account",
        scopes: [
            "https://www.googleapis.com/auth/calendar.events.readonly",
            "https://www.googleapis.com/auth/meetings.space.readonly",
        ],
    }),
    getGoogleAccessToken: async () => "fake-token",
    invalidateGoogleAccessToken: vi.fn(),
}));

const url = getTestDatabaseUrl();
const CEDAR = "users/Cedar";
const REED = "users/cedar";
const OWNER = "owner";
const ORG = "organization";
const LABEL = "speaker_0";
const ALMANAC_NAME = "Jitka Dvořáková";
const scope = { userId: OWNER, organization: false };
const orgScope = { userId: ORG, organization: true };
const weeksAgo = new Date(Date.now() - 7 * 86400_000);
const until = new Date(weeksAgo.getTime() + 60 * 60_000);
const md5 = "0".repeat(32);

describe.skipIf(!url)("Meet identities from live speaker answers", () => {
    let postgres: TestPostgresDatabase;
    let db: TestPostgresDatabase["db"];

    beforeAll(async () => {
        postgres = await createMigratedTestDatabase(
            url ?? "",
            "meet_identities",
        );
        db = postgres.db;
        mocks.ref.current = db as unknown as Record<PropertyKey, unknown>;
    }, 120_000);
    afterAll(async () => {
        await postgres?.dispose();
    }, 30_000);
    beforeEach(async () => {
        mocks.env.ENCRYPTION_KEY = "0123456789abcdef".repeat(4);
        mocks.env.API_TOKEN_HASH_SECRET = "test-source-hash";
        await db.delete(users);
        await db.insert(users).values([
            { id: OWNER, email: "owner@example.test" },
            { id: ORG, email: "organization@example.test", role: "org" },
            { id: "other", email: "other@example.test" },
        ]);
        await db.insert(people).values([
            {
                id: "jitka",
                displayName: encryptText(ALMANAC_NAME),
                userId: OWNER,
            },
            { id: "pat", displayName: encryptText("Pat Olše"), userId: OWNER },
            {
                id: "recorder",
                displayName: encryptText("Alex Cedr"),
                userId: OWNER,
                primaryEmail: encryptText("owner@example.test"),
                primaryEmailHash: lookupHash("owner@example.test"),
            },
            {
                id: "org-person",
                displayName: encryptText("Ren Bor"),
                userId: ORG,
            },
            {
                id: "other-person",
                displayName: encryptText("Jo Bříza"),
                userId: "other",
            },
        ]);
        await db.insert(oauthConnections).values({
            id: "google-grant",
            userId: OWNER,
            provider: "google",
            subject: "owner-account",
            email: "owner@example.test",
            status: "active",
            refreshToken: encryptText("fake-refresh"),
            scopes: "https://www.googleapis.com/auth/meetings.space.readonly",
        });
    });

    async function add(
        id: string,
        accounts: string[] | null = [CEDAR],
        options?: {
            conference?: string;
            age?: Date;
            userId?: string;
        },
    ) {
        const owner = options?.userId ?? OWNER;
        const conferenceName = `conferenceRecords/${options?.conference ?? id}`;
        await insertRecordings(db, {
            id,
            userId: owner,
            filename: encryptText("Invented meeting"),
            deviceSn: "test-device",
            plaudFileId: id,
            duration: 3600_000,
            startTime: weeksAgo,
            endTime: until,
            fileMd5: md5,
            filesize: 1,
            storageType: "local",
            storagePath: `${owner}/${id}.mp3`,
            plaudVersion: "1",
        });
        await db.insert(transcriptions).values({
            id: `transcript-${id}`,
            userId: owner,
            recordingId: id,
            provider: "test",
            model: "test",
            text: encryptText("The test is ready."),
            audioMd5: md5,
            turns: encryptJsonField([
                {
                    speaker: LABEL,
                    startMs: 0,
                    endMs: 1000,
                    text: "The test is ready.",
                },
                {
                    speaker: "speaker_1",
                    startMs: 2000,
                    endMs: 3000,
                    text: "So is the recording.",
                },
            ]),
        });
        if (accounts)
            await db.transaction(async (tx) => {
                const source = await lockMeetSource(tx, {
                    ownerId: owner,
                    recordingId: id,
                });
                if (!source) throw new Error("Missing test source");
                await insertMeetSnapshot(
                    tx,
                    { ownerId: owner, recordingId: id },
                    owner,
                    source,
                    {
                        conferenceName,
                        conferenceEnd: options?.age ?? until,
                        googleUserIds: accounts,
                    },
                );
            });
        return id;
    }

    async function answer(
        id: string,
        answer: SpeakerAnswer,
        label = LABEL,
        owner = OWNER,
        organization = false,
    ) {
        return changeTranscriptSpeaker({
            label,
            answer,
            transcriptionId: `transcript-${id}`,
            userId: owner,
            actorUserId: organization ? ORG : owner,
            revision: 0,
            orgUserId: ORG,
            actsForOrganization: organization,
        });
    }

    async function votes(
        count: number,
        personId = "jitka",
        accounts = [CEDAR],
        prefix = "meeting",
    ) {
        for (let index = 0; index < count; index++) {
            await answer(await add(`${prefix}-${index}`, accounts), {
                kind: "name",
                personId,
            });
        }
    }

    async function links(account = CEDAR, target = scope, now?: Date) {
        return (
            await readMeetBindings(target, {
                hashes: [googleMeetAccountHash(target.userId, account)],
                now,
            })
        ).map(({ personId }) => personId);
    }

    async function undoLatest(actorId: string, personId: string) {
        const status = await personMeetAccountStatus(actorId, personId);
        const first = status?.undos[0];
        if (!first) throw new Error("Missing test unlink");
        return changePersonMeetAccount(actorId, personId, {
            action: "undo",
            id: first.id,
        });
    }

    async function evidence(id: string) {
        return db
            .select()
            .from(meetSpeakerEvidence)
            .where(eq(meetSpeakerEvidence.transcriptionId, `transcript-${id}`));
    }

    async function publish(id: string, folderId = "open") {
        await db.transaction(async (tx) => {
            await lockOrgPeople(tx);
            await lockMeetSource(tx, { ownerId: OWNER, recordingId: id });
            await tx
                .insert(recordingFolders)
                .values({
                    userId: ORG,
                    id: folderId,
                    name: encryptText(folderId),
                    nameHash: folderId,
                    kind: "custom",
                })
                .onConflictDoNothing();
            await tx
                .insert(recordingFolderAssignments)
                .values({ userId: OWNER, itemId: id, folderId });
            await publishMeetRosterInTx(tx, {
                ownerId: OWNER,
                recordingId: id,
                orgId: ORG,
            });
        });
    }

    it("keeps ten correct confirmations over a wrong one and replaces or withdraws its vote on correction", async () => {
        await votes(10);
        const wrong = await add("wrong");
        await answer(wrong, { kind: "name", personId: "pat" });
        expect(await links()).toEqual(["jitka"]);
        expect(await evidence(wrong)).toMatchObject([{ personId: "pat" }]);

        await answer(wrong, { kind: "name", personId: "jitka" });
        expect(await evidence(wrong)).toMatchObject([{ personId: "jitka" }]);
        await answer(wrong, { kind: "reject", personId: "pat" });
        expect(await evidence(wrong)).toMatchObject([{ personId: "jitka" }]);
        await answer(wrong, { kind: "unknown" });
        expect(await evidence(wrong)).toEqual([]);
        await answer(wrong, { kind: "name", personId: "pat" });
        await answer(wrong, { kind: "clear" });
        expect(await evidence(wrong)).toEqual([]);

        const missing = await add("absent", [REED]);
        await answer(missing, { kind: "name", personId: "jitka" });
        expect(await links()).toEqual(["jitka"]);
        await answer(missing, { kind: "name", personId: "pat" });
        expect(await evidence(missing)).toMatchObject([{ personId: "pat" }]);
        expect(await links()).toEqual(["jitka"]);
    });

    it("refuses tied IDs, tied people and a room account spread across speakers", async () => {
        await votes(4, "jitka", [CEDAR, REED]);
        expect(await links()).toEqual([]);
        expect(await links(REED)).toEqual([]);
        for (let index = 0; index < 4; index++) {
            await answer(
                `meeting-${index}`,
                { kind: "name", personId: "pat" },
                "speaker_1",
            );
        }
        expect(await links()).toEqual([]);
        await votes(4, "jitka", ["users/room", "users/Jitka"], "jitka-room");
        await votes(4, "pat", ["users/room", "users/Pat"], "pat-room");
        expect(await links("users/room")).toEqual([]);
    });

    it("requires the exact support, coverage and lead in both directions", async () => {
        await votes(2);
        expect(await links()).toEqual([]);
        await answer(await add("third", [CEDAR, REED]), {
            kind: "name",
            personId: "jitka",
        });
        expect(await links()).toEqual(["jitka"]);
        await answer(await add("fourth", [REED]), {
            kind: "name",
            personId: "jitka",
        });
        expect(await links()).toEqual([]);
        await answer(await add("fifth"), { kind: "name", personId: "jitka" });
        await answer(
            "meeting-0",
            { kind: "name", personId: "pat" },
            "speaker_1",
        );
        await answer(await add("lab", [CEDAR]), {
            kind: "name",
            personId: "pat",
        });
        expect(await links()).toEqual(["jitka"]);
        await answer(
            "meeting-1",
            { kind: "name", personId: "pat" },
            "speaker_1",
        );
        expect(await links()).toEqual([]);
        await answer("meeting-1", { kind: "clear" }, "speaker_1");
        await answer(await add("forward-rival", [CEDAR, REED]), {
            kind: "name",
            personId: "jitka",
        });
        expect(await links()).toEqual(["jitka"]);
        await answer(await add("second-forward-rival", [CEDAR, REED]), {
            kind: "name",
            personId: "jitka",
        });
        await answer("meeting-0", { kind: "unknown" });
        await answer("meeting-1", { kind: "unknown" });
        expect(await links()).toEqual([]);
    });

    it("counts a conference once, abstains on differing copies and ages evidence by conference end", async () => {
        await votes(2);
        await answer(
            await add("duplicate", [CEDAR], { conference: "meeting-0" }),
            { kind: "name", personId: "jitka" },
        );
        await answer(
            "duplicate",
            { kind: "name", personId: "jitka" },
            "speaker_1",
        );
        expect(await links()).toEqual([]);
        await answer(await add("third"), { kind: "name", personId: "jitka" });
        expect(await links()).toEqual(["jitka"]);
        expect(
            await readMeetBindings(scope, {
                hashes: [googleMeetAccountHash(OWNER, CEDAR)],
                excludingConference: "conferenceRecords/meeting-0",
            }),
        ).toEqual([]);

        await add("conflict", [REED], { conference: "meeting-0" });
        expect(await links()).toEqual([]);
        await db
            .delete(recordings)
            .where(
                and(
                    eq(recordings.id, "conflict"),
                    eq(recordings.userId, OWNER),
                ),
            );
        expect(
            await links(
                CEDAR,
                scope,
                new Date(until.getTime() + 180 * 86400_000),
            ),
        ).toEqual(["jitka"]);
        expect(
            await links(
                CEDAR,
                scope,
                new Date(until.getTime() + 180 * 86400_000 + 1),
            ),
        ).toEqual([]);
    });

    it("retains a pair veto and recomputes when explicitly re-enabled", async () => {
        await votes(3);
        expect(
            await changePersonMeetAccount(OWNER, "jitka", { action: "unlink" }),
        ).toMatchObject({
            linked: false,
            undos: [{ id: expect.any(String), at: expect.any(String) }],
        });
        expect(await links()).toEqual([]);
        expect(await links(REED)).toEqual([]);
        expect(await undoLatest(OWNER, "jitka")).toEqual({
            linked: true,
            undos: [],
        });
        await expect(
            changePersonMeetAccount("other", "jitka", { action: "unlink" }),
        ).rejects.toThrow("Person not found");
    });

    it("reconciles regular Finish, quick Finish, its pre-ticked recorder and the speakers route", async () => {
        for (const [id, quick, recorder] of [
            ["regular", false, false],
            ["quick", true, false],
            ["recorder-default", true, true],
        ] as const) {
            await add(id, recorder ? [REED] : [CEDAR]);
            if (recorder)
                await answer(
                    id,
                    { kind: "name", personId: "pat" },
                    "speaker_1",
                );
            const [run] = await db
                .insert(learnRuns)
                .values({
                    userId: OWNER,
                    scopeUserId: OWNER,
                    itemId: id,
                    transcriptionId: `transcript-${id}`,
                    actorUserId: OWNER,
                    view: "private",
                    trigger: "manual",
                    transcriptRevision: 0,
                    vocabularyVersion: 0,
                    status: "ready",
                })
                .returning();
            const [item] = await db
                .insert(learnReviewItems)
                .values({
                    runId: run.id,
                    userId: OWNER,
                    kind: "speaker",
                    fingerprintHmac: id,
                    decision: recorder ? null : "accepted",
                    preTicked: recorder,
                    payload: encryptJsonField({
                        label: LABEL,
                        personId: recorder ? "recorder" : "jitka",
                        evidenceMs: [0],
                        reason: "test choice",
                        recorder,
                    }),
                })
                .returning();
            const view = await requireRecordingView(OWNER, id, "private");
            expect(
                await finishReview(view, OWNER, {
                    runId: run.id,
                    quick,
                    versions: { [item.id]: item.version },
                }),
            ).toMatchObject({ status: "finished" });
            expect(await evidence(id)).toContainEqual(
                expect.objectContaining({
                    label: LABEL,
                    personId: recorder ? "recorder" : "jitka",
                    recorder,
                }),
            );
        }
        await add("direct");
        const response = await attributeSpeaker(
            new Request("http://localhost/api/recordings/direct/speakers", {
                method: "PUT",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({
                    label: LABEL,
                    personId: "jitka",
                    revision: 0,
                    transcriptionId: "transcript-direct",
                }),
            }),
            { params: Promise.resolve({ id: "direct" }) },
        );
        expect(await response.json()).toMatchObject({ revision: 0 });
        expect(response.status).toBe(200);
        expect(await evidence("direct")).toMatchObject([{ personId: "jitka" }]);
        expect(await links()).toEqual(["jitka"]);
    });

    it("uses a bound account with a different Google name as a likely roster person and excludes the exact owner", async () => {
        await votes(3);
        await votes(3, "pat", [REED], "reed");
        const id = await add("next", null);
        const fetchImpl = vi.fn(async (request: RequestInfo | URL) => {
            const path = new URL(String(request)).pathname;
            if (path.endsWith("/events"))
                return Response.json({
                    items: [
                        {
                            id: "event-next",
                            summary: "Invented meeting",
                            start: { dateTime: weeksAgo.toISOString() },
                            end: { dateTime: until.toISOString() },
                            hangoutLink: "https://meet.google.com/abc-defg-hij",
                            attendees: [
                                {
                                    displayName: "Unrelated guest",
                                    responseStatus: "accepted",
                                },
                            ],
                        },
                    ],
                });
            if (path.endsWith("/conferenceRecords"))
                return Response.json({
                    conferenceRecords: [
                        {
                            name: "conferenceRecords/next",
                            startTime: weeksAgo.toISOString(),
                            endTime: until.toISOString(),
                            expireTime: new Date(
                                Date.now() + 86400_000,
                            ).toISOString(),
                        },
                    ],
                });
            return Response.json({
                participants: [
                    {
                        signedinUser: {
                            displayName: "Account nickname",
                            user: CEDAR,
                        },
                    },
                    {
                        signedinUser: {
                            displayName: "Account nickname",
                            user: REED,
                        },
                    },
                    {
                        signedinUser: {
                            displayName: "Recording owner",
                            user: "users/owner-account",
                        },
                    },
                    { anonymousUser: { displayName: "Guest" } },
                    { phoneUser: { displayName: "+1 ***" } },
                ],
            });
        });
        const roster = await resolveMeetingRoster({
            ownerUserId: OWNER,
            itemId: id,
            includeLikelyPeople: true,
            fetchImpl,
        });
        expect(roster).toMatchObject({
            likelyPersonIds: ["jitka", "pat"],
            attendees: expect.arrayContaining([
                { personId: "jitka", name: ALMANAC_NAME, source: "meet" },
                { personId: "pat", name: "Pat Olše", source: "meet" },
            ]),
        });
        expect(JSON.stringify(roster)).not.toContain("users/");
        expect(JSON.stringify(roster)).not.toContain("matchedByEmail");
        const review = validateLearnOutput(
            {
                speakers: [
                    {
                        label: LABEL,
                        personId: "jitka",
                        evidence: [],
                        reason: "In the roster",
                        guess: { confidence: 0.4, clues: ["meet"] },
                    },
                ],
                facts: [],
                corrections: [],
                newRecords: [],
            },
            {
                revision: 0,
                currentRevision: 0,
                language: "en",
                provider: null,
                turns: [
                    {
                        speaker: LABEL,
                        text: "The test is ready.",
                        startMs: 0,
                        endMs: 1000,
                    },
                ],
                people: new Map([["jitka", { name: ALMANAC_NAME }]]),
                entities: new Map(),
                relations: new Map(),
                answeredLabels: new Map(),
                confirmedHeardAs: new Set(),
                knownFacts: new Map(),
                dismissed: new Set(),
                speakerCandidates: roster?.attendees,
                likelyRosterIds: roster?.likelyPersonIds,
            },
            { rankSpeakers: true },
        );
        expect(review.items).toMatchObject([
            {
                kind: "speaker",
                preTicked: false,
                payload: {
                    personId: "jitka",
                    candidates: [{ personId: "jitka", reasons: ["calendar"] }],
                },
            },
        ]);

        const members = await db
            .select({ hash: meetRosterMembers.googleIdHash })
            .from(meetRosterMembers)
            .innerJoin(
                meetRosterSnapshots,
                eq(meetRosterSnapshots.id, meetRosterMembers.snapshotId),
            )
            .where(
                and(
                    eq(meetRosterSnapshots.recordingId, id),
                    eq(meetRosterMembers.userId, OWNER),
                ),
            );
        expect(members).toHaveLength(2);
        expect(members).toEqual(
            expect.arrayContaining([
                { hash: googleMeetAccountHash(OWNER, CEDAR) },
                { hash: googleMeetAccountHash(OWNER, REED) },
            ]),
        );
        expect(await evidence(id)).toEqual([]);
    });

    it("backfills only current human answers and fences stale capture after opt-out", async () => {
        await add("late", null);
        await answer("late", { kind: "name", personId: "jitka" });
        const key = { ownerId: OWNER, recordingId: "late" };
        const source = await db.transaction((tx) => lockMeetSource(tx, key));
        if (!source) throw new Error("Missing test source");
        const input = {
            ...key,
            source,
            orgId: ORG,
            eventId: "event",
            subject: "owner-account",
            connectionId: "google-grant",
            observedSnapshotId: undefined,
            capture: {
                conferenceName: "conferenceRecords/late",
                conferenceEnd: until,
                googleUserIds: [CEDAR],
            },
        };
        expect(await captureMeetRoster(input)).toBe(true);
        expect(await evidence("late")).toMatchObject([{ personId: "jitka" }]);
        expect(
            await captureMeetRoster({
                ...input,
                capture: { ...input.capture, googleUserIds: [REED] },
            }),
        ).toBe(false);
        expect(await evidence("late")).toEqual([]);
        expect(await captureMeetRoster(input)).toBe(false);
        const [conflicting] = await db
            .select()
            .from(meetRosterSnapshots)
            .where(eq(meetRosterSnapshots.recordingId, "late"));
        expect(
            await captureMeetRoster({
                ...input,
                observedSnapshotId: conflicting.id,
            }),
        ).toBe(true);
        await db.transaction((tx) => selectMeetEventInTx(tx, key, ""));
        expect(await captureMeetRoster(input)).toBe(false);
        expect(await evidence("late")).toEqual([]);
    });

    it("isolates Organization evidence, projects on promotion, and withholds it at the last open placement", async () => {
        await votes(3);
        await answer(await add("private-org"), {
            kind: "name",
            personId: "org-person",
        });
        expect(await evidence("private-org")).toEqual([]);
        expect(await links(CEDAR, orgScope)).toEqual([]);
        await db.transaction(async (tx) => {
            await lockOrgPeople(tx);
            await promotePersonInTx(tx, "jitka", ORG);
        });
        for (let index = 0; index < 3; index++)
            await publish(`meeting-${index}`);
        expect(await links()).toEqual([]);
        expect(await links(CEDAR, orgScope)).toEqual(["jitka"]);
        expect(
            await links(CEDAR, { userId: "other", organization: false }),
        ).toEqual([]);
        await publish("meeting-0", "second-open");
        await db
            .update(recordingFolderAssignments)
            .set({ withheld: true })
            .where(eq(recordingFolderAssignments.folderId, "second-open"));
        expect(await links(CEDAR, orgScope)).toEqual(["jitka"]);
        await db
            .update(recordingFolderAssignments)
            .set({ withheld: true })
            .where(
                and(
                    eq(recordingFolderAssignments.itemId, "meeting-0"),
                    eq(recordingFolderAssignments.folderId, "open"),
                ),
            );
        expect(await links(CEDAR, orgScope)).toEqual([]);
        await db.transaction((tx) =>
            withdrawMeetSourcesInTx(tx, ORG, ["meeting-0"]),
        );
        expect(await evidence("meeting-0")).toEqual([]);
        await publish("meeting-0", "reopened");
        expect(await links(CEDAR, orgScope)).toEqual(["jitka"]);
    });

    it("moves surviving votes and vetoes on merge and erases attributable roster memberships", async () => {
        await votes(3);
        await changePersonMeetAccount(OWNER, "jitka", { action: "unlink" });
        await mergePeople(OWNER, "pat", "jitka");
        expect(await evidence("meeting-0")).toMatchObject([
            { personId: "pat" },
        ]);
        expect(await links()).toEqual([]);
        await undoLatest(OWNER, "pat");
        expect(await links()).toEqual(["pat"]);
        await deletePerson(OWNER, "pat");
        expect(await links()).toEqual([]);
        expect(await evidence("meeting-0")).toEqual([]);
        expect(
            await db
                .select()
                .from(meetRosterMembers)
                .where(eq(meetRosterMembers.userId, OWNER)),
        ).toEqual([]);
    });

    it("round-trips rekeyed accounts and vetoes with remapped sources and refuses newer conflicting answers", async () => {
        await votes(3);
        const archived = await collectMeetIdentityArchive(
            db,
            { kind: "personal", userId: OWNER },
            ["meeting-0", "meeting-1", "meeting-2"],
            await db.select().from(transcriptions),
            new Set(["jitka"]),
        );
        expect(archived?.sources).toHaveLength(3);
        await changePersonMeetAccount(OWNER, "jitka", { action: "unlink" });
        const vetoArchive = await collectMeetIdentityArchive(
            db,
            { kind: "personal", userId: OWNER },
            [],
            [],
            new Set(["jitka"]),
        );
        if (!archived || !vetoArchive) throw new Error("Missing test archive");
        expect(
            await collectMeetIdentityArchive(
                db,
                { kind: "organization", orgUserId: ORG, publishedOnly: true },
                [],
                [],
                new Set(),
            ),
        ).toBeNull();

        mocks.env.ENCRYPTION_KEY = "abcdef0123456789".repeat(4);
        mocks.env.API_TOKEN_HASH_SECRET = "test-destination-hash";
        const recordingIds: Record<string, string> = {};
        const transcriptionIds: Record<string, string> = {};
        for (let index = 0; index < 3; index++) {
            const oldId = `meeting-${index}`;
            const id = await add(`restored-${index}`, null, {
                userId: "other",
            });
            await answer(
                id,
                { kind: "name", personId: "other-person" },
                LABEL,
                "other",
            );
            recordingIds[oldId] = id;
            transcriptionIds[`transcript-${oldId}`] = `transcript-${id}`;
        }
        const target = { kind: "personal" as const, userId: "other" };
        const input = meetIdentityRestoreInput.parse({
            archive: { ...archived, unlinks: vetoArchive.unlinks },
            recordingIds,
            transcriptionIds,
            personIds: { jitka: "other-person" },
        });
        expect(await restoreMeetIdentityArchive(target, input)).toMatchObject({
            sources: 3,
            answers: 3,
            unlinks: 1,
        });
        expect(await restoreMeetIdentityArchive(target, input)).toMatchObject({
            sources: 0,
            skippedSources: 3,
            answers: 0,
            unlinks: 0,
        });
        const targetScope = { userId: "other", organization: false };
        expect(await links(CEDAR, targetScope)).toEqual([]);
        await undoLatest("other", "other-person");
        expect(await links(CEDAR, targetScope)).toEqual(["other-person"]);
        await answer("restored-0", { kind: "unknown" }, LABEL, "other");
        expect(
            await restoreMeetIdentityArchive(target, {
                ...input,
                archive: { ...archived, unlinks: [] },
            }),
        ).toMatchObject({ sources: 0, answers: 0, skippedAnswers: 3 });
        expect(await links(CEDAR, targetScope)).toEqual([]);
    });

    it("backs off from an opted-out, cut or disconnected source while retaining other sources", async () => {
        await votes(3);
        const key = { ownerId: OWNER, recordingId: "meeting-0" };
        const before = await db.transaction((tx) => lockMeetSource(tx, key));
        if (!before) throw new Error("Missing test source");
        const input = {
            ...key,
            source: before,
            subject: "owner-account",
            connectionId: "google-grant",
            orgId: ORG,
            eventId: "event",
            observedSnapshotId: undefined,
            capture: {
                conferenceName: "conferenceRecords/meeting-0",
                conferenceEnd: until,
                googleUserIds: [CEDAR],
            },
        };
        await db
            .update(oauthConnections)
            .set({ subject: "replacement-account" })
            .where(eq(oauthConnections.userId, OWNER));
        expect(await captureMeetRoster(input)).toBe(false);
        expect(await links()).toEqual(["jitka"]);
        await db
            .update(oauthConnections)
            .set({ subject: "owner-account" })
            .where(eq(oauthConnections.userId, OWNER));
        await db.transaction(async (tx) => {
            await lockMeetSource(tx, key);
            await tx
                .update(recordings)
                .set({ cutAt: new Date(), fileMd5: "1".repeat(32) })
                .where(
                    and(
                        eq(recordings.userId, OWNER),
                        eq(recordings.id, key.recordingId),
                    ),
                );
            await purgeItemLearnSeenSourcesInTx(tx, OWNER, key.recordingId);
        });
        expect(await captureMeetRoster(input)).toBe(false);
        expect(await evidence("meeting-0")).toEqual([]);
        expect(await evidence("meeting-1")).toHaveLength(1);
        expect(await links()).toEqual([]);
    });

    it("restores Organization evidence only for mapped recordings that are currently published", async () => {
        await votes(3);
        await db.transaction(async (tx) => {
            await lockOrgPeople(tx);
            await promotePersonInTx(tx, "jitka", ORG);
        });
        const sourceIds = ["meeting-0", "meeting-1", "meeting-2"];
        for (const id of sourceIds) await publish(id);
        const destination = { kind: "organization" as const, orgUserId: ORG };
        const archived = await collectMeetIdentityArchive(
            db,
            destination,
            sourceIds,
            await db.select().from(transcriptions),
            new Set(["jitka"]),
        );
        if (!archived) throw new Error("Missing test archive");
        expect(archived.sources.map(({ answers }) => answers.length)).toEqual([
            1, 1, 1,
        ]);
        expect(await links(CEDAR, orgScope)).toEqual(["jitka"]);

        mocks.env.ENCRYPTION_KEY = "abcdef0123456789".repeat(4);
        mocks.env.API_TOKEN_HASH_SECRET = "test-destination-hash";
        const recordingIds: Record<string, string> = {};
        const transcriptionIds: Record<string, string> = {};
        for (const sourceId of sourceIds) {
            const id = await add(`restored-${sourceId}`, null);
            recordingIds[sourceId] = id;
            transcriptionIds[`transcript-${sourceId}`] = `transcript-${id}`;
        }
        const input = {
            archive: archived,
            recordingIds,
            transcriptionIds,
            personIds: { jitka: "org-person" },
        };
        expect(
            await restoreMeetIdentityArchive(destination, input),
        ).toMatchObject({ skippedSources: 3, answers: 0 });
        for (const id of Object.values(recordingIds)) {
            await publish(id);
            await answer(
                id,
                { kind: "name", personId: "org-person" },
                LABEL,
                OWNER,
                true,
            );
        }
        expect(
            await restoreMeetIdentityArchive(destination, input),
        ).toMatchObject({ sources: 3, answers: 3 });
        expect(await links(CEDAR, orgScope)).toEqual(["org-person"]);
        const withdrawn = recordingIds["meeting-0"];
        await db
            .update(recordingFolderAssignments)
            .set({ withheld: true })
            .where(
                and(
                    eq(recordingFolderAssignments.itemId, withdrawn),
                    eq(recordingFolderAssignments.userId, OWNER),
                ),
            );
        await db.transaction((tx) =>
            withdrawMeetSourcesInTx(tx, ORG, [withdrawn]),
        );
        expect(await links(CEDAR, orgScope)).toEqual([]);
    });

    it("serializes capture, confirmations and person corrections from separate transactions", async () => {
        await add("capture-race", null);
        const key = { ownerId: OWNER, recordingId: "capture-race" };
        const before = await db.transaction((tx) => lockMeetSource(tx, key));
        if (!before) throw new Error("Missing test source");
        await Promise.all([
            captureMeetRoster({
                ...key,
                source: before,
                orgId: ORG,
                eventId: "event",
                subject: "owner-account",
                connectionId: "google-grant",
                observedSnapshotId: undefined,
                capture: {
                    conferenceName: "conferenceRecords/race",
                    conferenceEnd: until,
                    googleUserIds: [CEDAR],
                },
            }),
            answer(key.recordingId, { kind: "name", personId: "jitka" }),
        ]);
        expect(await evidence(key.recordingId)).toMatchObject([
            { personId: "jitka" },
        ]);
        await votes(2);
        await add("while-unlinking");
        await Promise.all([
            changePersonMeetAccount(OWNER, "jitka", { action: "unlink" }),
            answer("while-unlinking", { kind: "name", personId: "jitka" }),
        ]);
        expect(await links()).toEqual([]);
        await Promise.all([
            mergePeople(OWNER, "pat", "jitka"),
            answer(key.recordingId, { kind: "name", personId: "jitka" }),
        ]);
        expect(await evidence(key.recordingId)).toMatchObject([
            { personId: "pat" },
        ]);
        const [erasure] = await Promise.allSettled([
            deletePerson(OWNER, "pat"),
            answer(key.recordingId, { kind: "name", personId: "pat" }),
        ]);
        expect(erasure.status).toBe("fulfilled");
        expect(await evidence(key.recordingId)).toEqual([]);
        expect(await links()).toEqual([]);
    });

    it("ignores superseded transcript revisions", async () => {
        await votes(3);
        await db
            .update(transcriptions)
            .set({ revision: 1 })
            .where(eq(transcriptions.id, "transcript-meeting-0"));
        expect(await links()).toEqual([]);
        await db
            .delete(transcriptSpeakers)
            .where(
                eq(transcriptSpeakers.transcriptionId, "transcript-meeting-0"),
            );
        expect(await evidence("meeting-0")).toEqual([]);
    });
    it("old genuine archive after a different owner event selection", async () => {
        await votes(3);
        const ids = ["meeting-0", "meeting-1", "meeting-2"];
        const archive = await collectMeetIdentityArchive(
            db,
            { kind: "personal", userId: OWNER },
            ids,
            await db.select().from(transcriptions),
            new Set(["jitka"]),
        );
        for (const id of ids) {
            await db.transaction((tx) =>
                selectMeetEventInTx(
                    tx,
                    { ownerId: OWNER, recordingId: id },
                    "different-event",
                ),
            );
            await answer(id, { kind: "name", personId: "jitka" });
        }
        expect(await links()).toEqual([]);
        if (!archive) throw new Error("Missing test archive");
        const mapping = (keys: string[]) =>
            Object.fromEntries(keys.map((k) => [k, k]));
        const result = await restoreMeetIdentityArchive(
            { kind: "personal", userId: OWNER },
            {
                archive,
                recordingIds: mapping(ids),
                transcriptionIds: mapping(ids.map((k) => `transcript-${k}`)),
                personIds: mapping(["jitka"]),
            },
        );
        expect(result).toMatchObject({
            sources: 0,
            skippedSources: 3,
            answers: 0,
        });
        expect(await links()).toEqual([]);
    });
    it("reapplies an archived unlink after Undo and lets the person undo it again", async () => {
        await votes(3);
        await changePersonMeetAccount(OWNER, "jitka", { action: "unlink" });
        const archive = await collectMeetIdentityArchive(
            db,
            { kind: "personal", userId: OWNER },
            [],
            [],
            new Set(["jitka"]),
        );
        if (!archive) throw new Error("Missing test archive");
        const args = {
            archive,
            personIds: { jitka: "jitka" },
            recordingIds: {},
            transcriptionIds: {},
        };
        await restoreMeetIdentityArchive(
            { kind: "personal", userId: OWNER },
            args,
        );
        await undoLatest(OWNER, "jitka");
        expect(await links()).toEqual(["jitka"]);
        expect(await db.$count(meetPersonUnlinks)).toBe(0);
        const restored = await restoreMeetIdentityArchive(
            { kind: "personal", userId: OWNER },
            args,
        );
        expect(restored).toMatchObject({ unlinks: 1 });
        expect(await links()).toEqual([]);
        await undoLatest(OWNER, "jitka");
        expect(await links()).toEqual(["jitka"]);
    });
    it("pair-specific Undo across two successive accounts", async () => {
        await votes(3);
        const first = await changePersonMeetAccount(OWNER, "jitka", {
            action: "unlink",
        });
        for (let i = 0; i < 3; i++)
            await answer(`meeting-${i}`, { kind: "clear" });
        await votes(3, "jitka", [REED], "new-account");
        const second = await changePersonMeetAccount(OWNER, "jitka", {
            action: "unlink",
        });
        const id = first.undos[0].id;
        expect(second.undos).toHaveLength(2);
        expect(
            await changePersonMeetAccount(OWNER, "jitka", {
                action: "undo",
                id,
            }),
        ).toEqual({
            linked: false,
            undos: second.undos.filter((undo) => undo.id !== id),
        });
        expect(await links(REED)).toEqual([]);
        expect(await db.select().from(meetPersonUnlinks)).toMatchObject([
            { googleIdHash: googleMeetAccountHash(OWNER, REED) },
        ]);
    });
    it("recorder exclusion after merging the duplicate into the known recorder", async () => {
        await votes(3);
        await mergePeople(OWNER, "recorder", "jitka");
        expect(await links()).toEqual([]);
        expect(await evidence("meeting-0")).toMatchObject([
            { personId: "recorder", recorder: true },
        ]);
    });
    it("leaves existing evidence untouched on repeated published capture", async () => {
        const id = await add("published");
        await publish(id);
        await answer(
            id,
            { kind: "name", personId: "org-person" },
            LABEL,
            OWNER,
            true,
        );
        const key = { recordingId: id, ownerId: OWNER };
        const source = await db.transaction((tx) => lockMeetSource(tx, key));
        if (!source) throw new Error("Missing test source");
        const stamp = async () =>
            (
                await postgres.sql`select xmin::text as version from meet_speaker_evidence where user_id=${ORG}`
            )[0].version;
        const before = await stamp();
        expect(
            await captureMeetRoster({
                ...key,
                source,
                orgId: ORG,
                eventId: "test",
                subject: "owner-account",
                connectionId: "google-grant",
                observedSnapshotId: undefined,
                capture: {
                    conferenceName: "conferenceRecords/published",
                    conferenceEnd: until,
                    googleUserIds: [CEDAR],
                },
            }),
        ).toBe(true);
        expect(await stamp()).toBe(before);
    });
    it("Organization erasure followed by withdrawal and republishing", async () => {
        for (let i = 0; i < 3; i++) {
            const id = await add(`org-erase-${i}`);
            await publish(id);
            await answer(
                id,
                { kind: "name", personId: "org-person" },
                LABEL,
                OWNER,
                true,
            );
        }
        expect(await links(CEDAR, orgScope)).toEqual(["org-person"]);
        await deletePerson(ORG, "org-person");
        const rows = async () =>
            await db
                .select({ id: meetRosterMembers.snapshotId })
                .from(meetRosterMembers)
                .where(eq(meetRosterMembers.userId, ORG));
        expect(await rows()).toHaveLength(0);
        await db
            .delete(recordingFolderAssignments)
            .where(eq(recordingFolderAssignments.itemId, "org-erase-0"));
        await db.transaction((tx) =>
            withdrawMeetSourcesInTx(tx, ORG, ["org-erase-0"]),
        );
        await publish("org-erase-0");
        expect(await rows()).toHaveLength(0);
    });
    it("hosted direct attribution with no membership and balanced versus skewed room", async () => {
        mocks.env.IS_HOSTED = true;
        try {
            await answer(await add("hosted", null), {
                kind: "name",
                personId: "jitka",
            });
            expect(await evidence("hosted")).toHaveLength(0);
            expect(await personMeetAccountStatus(OWNER, "jitka")).toBeNull();
        } finally {
            mocks.env.IS_HOSTED = false;
        }
        await votes(5, "jitka", ["users/room"], "a");
        await votes(5, "pat", ["users/room"], "b");
        expect(await links("users/room")).toEqual([]);
        await votes(2, "jitka", ["users/room"], "more");
        expect(await links("users/room")).toEqual([]);
        await votes(13, "jitka", ["users/room"], "mostly-one-speaker");
        expect(await links("users/room")).toEqual(["jitka"]);
    });
    it("restores a source with 20,000 members and 5,000 answers despite non-unique fingerprints", async () => {
        await add("morning", [CEDAR]);
        await add("afternoon", [REED]);
        const target = await add("big-roster", null);
        const labels = Array.from(
            { length: 5000 },
            (_, index) => `speaker_${index}`,
        );
        const turns = encryptJsonField(
            labels.map((label) => ({
                speaker: label,
                startMs: 0,
                endMs: 1,
                text: "Fixture",
            })),
        );
        for (const id of ["morning", "afternoon", target]) {
            await db
                .update(transcriptions)
                .set({ turns })
                .where(eq(transcriptions.id, `transcript-${id}`));
        }
        for (const id of ["morning", "afternoon"])
            await answer(id, { kind: "name", personId: "jitka" });
        const archive = await collectMeetIdentityArchive(
            db,
            { kind: "personal", userId: OWNER },
            ["morning", "afternoon"],
            await db.select().from(transcriptions),
            new Set(["jitka"]),
        );
        if (!archive) throw new Error("Missing test archive");
        const [left, right] = archive.sources;
        expect(left.recordingFingerprint).toBe(right.recordingFingerprint);
        expect(left.answers[0].transcriptFingerprint).toBe(
            right.answers[0].transcriptFingerprint,
        );
        expect(left.conferenceName).not.toBe(right.conferenceName);
        expect(left.googleUserIds).not.toEqual(right.googleUserIds);
        const n = 20000;
        const accounts = Array.from(
            { length: n },
            (_, i) => `users/account-${i}`,
        );
        for (let offset = 0; offset < labels.length; offset += 2000) {
            await db.insert(transcriptSpeakers).values(
                labels.slice(offset, offset + 2000).map((label) => ({
                    userId: OWNER,
                    transcriptionId: `transcript-${target}`,
                    label,
                    personId: "jitka",
                    source: "user" as const,
                    status: "confirmed" as const,
                    confirmedByUserId: OWNER,
                    meetConfirmationRevision: 0,
                    meetConfirmationGeneration: 0,
                })),
            );
        }
        const result = await restoreMeetIdentityArchive(
            { kind: "personal", userId: OWNER },
            meetIdentityRestoreInput.parse({
                archive: {
                    ...archive,
                    sources: [
                        {
                            ...left,
                            googleUserIds: accounts,
                            answers: labels.map((label) => ({
                                ...left.answers[0],
                                label,
                            })),
                        },
                    ],
                },
                recordingIds: { [left.recordingId]: target },
                transcriptionIds: {
                    [left.answers[0].transcriptionId]: `transcript-${target}`,
                },
                personIds: { jitka: "jitka" },
            }),
        );
        expect(result).toMatchObject({ sources: 1, answers: 5000 });
        const [snapshot] = await db
            .select()
            .from(meetRosterSnapshots)
            .where(eq(meetRosterSnapshots.recordingId, target));
        expect(
            await db.$count(
                meetRosterMembers,
                eq(meetRosterMembers.snapshotId, snapshot.id),
            ),
        ).toBe(n);
    });
    it("requires an explicit ID for two linked people with the same Almanac name", async () => {
        await votes(3);
        await votes(3, "pat", [REED], "reed");
        await updatePerson(OWNER, "pat", { displayName: ALMANAC_NAME });
        expect(await links(REED)).toEqual(["pat"]);
        const id = await add("next", null);
        const fetchImpl = vi.fn(async (request: RequestInfo | URL) => {
            const path = new URL(String(request)).pathname;
            if (path.endsWith("/events"))
                return Response.json({
                    items: [
                        {
                            id: "event-next",
                            summary: "Invented meeting",
                            start: { dateTime: weeksAgo.toISOString() },
                            end: { dateTime: until.toISOString() },
                            hangoutLink: "https://meet.google.com/abc-defg-hij",
                            attendees: [
                                {
                                    displayName: "Unrelated guest",
                                    responseStatus: "accepted",
                                },
                            ],
                        },
                    ],
                });
            if (path.endsWith("/conferenceRecords"))
                return Response.json({
                    conferenceRecords: [
                        {
                            name: "conferenceRecords/next",
                            startTime: weeksAgo.toISOString(),
                            endTime: until.toISOString(),
                            expireTime: new Date(
                                Date.now() + 86400_000,
                            ).toISOString(),
                        },
                    ],
                });
            return Response.json({
                participants: [
                    {
                        signedinUser: {
                            displayName: "Account nickname",
                            user: CEDAR,
                        },
                    },
                    {
                        signedinUser: {
                            displayName: "Second account nickname",
                            user: REED,
                        },
                    },
                    {
                        signedinUser: {
                            displayName: "Recording owner",
                            user: "users/owner-account",
                        },
                    },
                    { anonymousUser: { displayName: "Guest" } },
                    { phoneUser: { displayName: "+1 ***" } },
                ],
            });
        });
        const roster = await resolveMeetingRoster({
            ownerUserId: OWNER,
            itemId: id,
            includeLikelyPeople: true,
            fetchImpl,
        });
        const reviewGuess = (personId: string | null = null) =>
            validateLearnOutput(
                {
                    speakers: [
                        {
                            label: LABEL,
                            personId,
                            rosterName: ALMANAC_NAME,
                            evidence: [],
                            reason: "In the roster",
                            guess: { confidence: 0.4, clues: ["meet"] },
                        },
                    ],
                    facts: [],
                    corrections: [],
                    newRecords: [],
                },
                {
                    revision: 0,
                    currentRevision: 0,
                    language: "en",
                    provider: null,
                    turns: [
                        {
                            speaker: LABEL,
                            text: "The test is ready.",
                            startMs: 0,
                            endMs: 1000,
                        },
                    ],
                    people: new Map([
                        ["jitka", { name: ALMANAC_NAME }],
                        ["pat", { name: ALMANAC_NAME }],
                    ]),
                    entities: new Map(),
                    relations: new Map(),
                    answeredLabels: new Map(),
                    confirmedHeardAs: new Set(),
                    knownFacts: new Map(),
                    dismissed: new Set(),
                    speakerCandidates: roster?.attendees,
                    likelyRosterIds: roster?.likelyPersonIds,
                },
            );

        expect(roster?.attendees).toEqual(
            expect.arrayContaining([
                { name: ALMANAC_NAME, personId: "jitka", source: "meet" },
                { name: ALMANAC_NAME, personId: "pat", source: "meet" },
            ]),
        );
        expect(
            reviewGuess().items.find((item) => item.kind === "speaker")?.payload
                .personId,
        ).toBeNull();
        expect(
            reviewGuess("pat").items.find((item) => item.kind === "speaker")
                ?.payload.personId,
        ).toBe("pat");
    });
    it("skips recorder history when a destination already has a local roster", async () => {
        for (let i = 0; i < 3; i++) {
            const id = await add(`old-recorder-${i}`);
            await answer(id, { kind: "name", personId: "recorder" });
        }
        const keys = [0, 1, 2].map((n) => `old-recorder-${n}`);
        const archived = await collectMeetIdentityArchive(
            db,
            { kind: "personal", userId: OWNER },
            keys,
            await db.select().from(transcriptions),
            new Set(["recorder"]),
        );
        expect(archived?.sources.every((s) => s.answers[0].recorder)).toBe(
            true,
        );
        const personIds = { recorder: "other-person" };
        const recordingIds: Record<string, string> = {};
        const transcriptionIds: Record<string, string> = {};
        if (!archived) throw new Error("Missing test archive");
        for (const row of archived.sources) {
            const id = `dest-${row.recordingId}`;
            await add(id, [CEDAR], {
                userId: "other",
                conference: row.recordingId,
            });
            await answer(
                id,
                { kind: "name", personId: "other-person" },
                LABEL,
                "other",
            );
            recordingIds[row.recordingId] = id;
            transcriptionIds[`transcript-${row.recordingId}`] =
                `transcript-${id}`;
        }
        const r = await restoreMeetIdentityArchive(
            { kind: "personal", userId: "other" },
            { archive: archived, personIds, recordingIds, transcriptionIds },
        );
        const speakers = await db
            .select({ excluded: transcriptSpeakers.meetRecorder })
            .from(transcriptSpeakers)
            .where(eq(transcriptSpeakers.userId, "other"));
        const ev = await db
            .select({ excluded: meetSpeakerEvidence.recorder })
            .from(meetSpeakerEvidence)
            .where(eq(meetSpeakerEvidence.userId, "other"));
        expect(r).toMatchObject({ sources: 0, answers: 0, skippedSources: 3 });
        expect(speakers.every((s) => !s.excluded)).toBe(true);
        expect(ev.every((e) => !e.excluded)).toBe(true);
        expect(
            await links(CEDAR, { userId: "other", organization: false }),
        ).toEqual(["other-person"]);
    });
    it.each([
        "alias@example.test",
        "+1 (202) 555-0147",
    ])("returns no roster on an Almanac read failure with Calendar contact %s or a Meet address", async (displayName) => {
        await votes(3);
        await votes(3, "pat", [REED], "reed");
        const id = await add("next", null);
        const fetchImpl = vi.fn(async (request: RequestInfo | URL) => {
            const path = new URL(String(request)).pathname;
            if (path.endsWith("/events"))
                return Response.json({
                    items: [
                        {
                            id: "event-next",
                            summary: "Invented meeting",
                            start: { dateTime: weeksAgo.toISOString() },
                            end: { dateTime: until.toISOString() },
                            hangoutLink: "https://meet.google.com/abc-defg-hij",
                            attendees: [
                                {
                                    displayName,
                                    email: "alias@example.test",
                                    responseStatus: "accepted",
                                },
                            ],
                        },
                    ],
                });
            if (path.endsWith("/conferenceRecords"))
                return Response.json({
                    conferenceRecords: [
                        {
                            name: "conferenceRecords/next",
                            startTime: weeksAgo.toISOString(),
                            endTime: until.toISOString(),
                            expireTime: new Date(
                                Date.now() + 86400_000,
                            ).toISOString(),
                        },
                    ],
                });
            return Response.json({
                participants: [
                    {
                        signedinUser: {
                            displayName: "Account nickname",
                            user: CEDAR,
                        },
                    },
                    {
                        signedinUser: {
                            displayName: "guest@intranet",
                            user: REED,
                        },
                    },
                    {
                        signedinUser: {
                            displayName: "Recording owner",
                            user: "users/owner-account",
                        },
                    },
                    { anonymousUser: { displayName: "Guest" } },
                    { phoneUser: { displayName: "+1 ***" } },
                ],
            });
        });
        mocks.almanacUnavailable = true;
        try {
            const roster = await resolveMeetingRoster({
                ownerUserId: OWNER,
                itemId: id,
                includeLikelyPeople: true,
                fetchImpl,
            });
            expect(roster).toBeNull();
        } finally {
            mocks.almanacUnavailable = false;
        }
    });

    it("matches the scope-wide oracle on 360 seeded lookups", async () => {
        let randomState = 0xc3ca41;
        function random(max: number) {
            randomState = (Math.imul(randomState, 1664525) + 1013904223) >>> 0;
            return (randomState >>> 8) % max;
        }
        const now = new Date();
        const edge = now.getTime() - 180 * 86400_000;
        const accounts = [
            "users/Quiet",
            "users/Room",
            "users/Shared",
            CEDAR,
            REED,
        ];
        await db.insert(people).values([
            {
                id: "anchor-person",
                userId: OWNER,
                displayName: encryptText("Private fixture"),
            },
            {
                id: "org-anchor-person",
                userId: ORG,
                displayName: encryptText("Organization fixture"),
            },
        ]);
        await votes(6, "anchor-person");
        for (let i = 0; i < 5; i++) {
            const id = await add(`org-seed-${i}`, [CEDAR]);
            await publish(id);
            await answer(
                id,
                { kind: "name", personId: "org-anchor-person" },
                LABEL,
                OWNER,
                true,
            );
        }
        const personal = ["jitka", "pat", "recorder"];
        const secondAnchor = "anchor-other";
        await db.insert(people).values({
            id: secondAnchor,
            userId: OWNER,
            displayName: encryptText("Other private fixture"),
        });
        await votes(6, secondAnchor, [REED], "anchor-other");
        for (let i = 0; i < 44; i++) {
            const members = accounts.filter((_, n) => n < 3 && random(4) === 0);
            const id = await add(`random-${i}`, members, {
                conference: `group-${i % 30}`,
                age: new Date(
                    [
                        edge - 1,
                        edge,
                        edge + 1,
                        until.getTime(),
                        now.getTime() + 1,
                    ][random(5)],
                ),
            });
            if (random(3) === 0) {
                await publish(id);
                await answer(
                    id,
                    { kind: "name", personId: "org-person" },
                    LABEL,
                    OWNER,
                    true,
                );
                if (random(2) === 0) {
                    await db
                        .update(meetSpeakerEvidence)
                        .set({ recorder: true })
                        .where(
                            eq(
                                meetSpeakerEvidence.transcriptionId,
                                `transcript-${id}`,
                            ),
                        );
                }
            } else {
                await answer(id, {
                    kind: "name",
                    personId: personal[random(personal.length)],
                });
                if (random(2) === 0)
                    await answer(
                        id,
                        {
                            kind: "name",
                            personId: personal[random(personal.length)],
                        },
                        "speaker_1",
                    );
            }
            if (i % 9 === 0)
                await db
                    .update(meetRosterSnapshots)
                    .set({ state: i % 2 ? "conflicting" : "erased" })
                    .where(eq(meetRosterSnapshots.recordingId, id));
        }
        await changePersonMeetAccount(OWNER, "anchor-person", {
            action: "unlink",
        });
        expect(await links()).toEqual([]);
        expect(await links(CEDAR, orgScope)).toEqual(["org-anchor-person"]);
        const ignored = "users/NotInAnyConference";
        const key = ({
            personId,
            googleIdHash,
        }: {
            personId: string;
            googleIdHash: string;
        }) => JSON.stringify([personId, googleIdHash]);
        let positives = 0;
        const cases = Array.from({ length: 360 }, (_, i) => {
            const target = random(2) ? scope : orgScope;
            const sourceAccounts = [...accounts, ignored];
            const selected = sourceAccounts.filter(() => random(3) === 0);
            const personIds = target.organization
                ? ["org-person", "org-anchor-person", "jitka"]
                : [...personal, "anchor-person", secondAnchor];
            const input = {
                ...(i % 3 === 0
                    ? { personId: personIds[random(personIds.length)] }
                    : {
                          hashes: selected.map((id) =>
                              googleMeetAccountHash(target.userId, id),
                          ),
                      }),
                now: new Date(now.getTime() + random(3) - 1),
                excludingConference:
                    i % 2 === 0
                        ? `conferenceRecords/group-${random(30)}`
                        : undefined,
            };
            return { target, input };
        });
        for (let offset = 0; offset < cases.length; offset += 8) {
            const results = await Promise.all(
                cases
                    .slice(offset, offset + 8)
                    .map(async ({ target, input }) => {
                        const expected = (
                            await readMeetBindingOracle(target, input)
                        )
                            .map(key)
                            .sort();
                        expect(
                            (await readMeetBindings(target, input))
                                .map(key)
                                .sort(),
                            JSON.stringify(input),
                        ).toEqual(expected);
                        return expected.length;
                    }),
            );
            positives += results.filter(Boolean).length;
        }
        expect(positives).toBeGreaterThan(30);
    }, 60_000);

    it("keeps focused lookups from scanning every conference's answers", async () => {
        for (const target of [scope, orgScope]) {
            if (target.organization) {
                await db.delete(recordings);
                await db.delete(people).where(eq(people.userId, OWNER));
            }
            const query = postgres.sql;
            await query`insert into people(id, user_id, display_name)
                select 'p'||i, ${target.userId}, 'Person '||i from generate_series(0,119) i
                on conflict(id) do update set user_id = excluded.user_id`;
            await query`insert into chatter_items(id,user_id,title,kind,occurred_at)
                select 'r'||i,${OWNER},'Meeting','audio',current_date-2 from generate_series(1,1200) i
                on conflict(id) do nothing`;
            await query`insert into recordings(id,user_id,device_sn,plaud_file_id,duration,end_time,filesize,file_md5,storage_type,storage_path,plaud_version)
                select id,user_id,'device',id,1000,occurred_at+interval '1 second',1,md5(id),'local',id,'1' from chatter_items`;
            await query`insert into transcriptions(id,recording_id,user_id,text,provider,model)
                select id,id,user_id,'Text','test','test' from recordings`;
            await query`insert into meet_roster_snapshots(id,user_id,recording_id,recording_owner_id,generation,audio_md5,recording_start,recording_end,conference_name,conference_hash,conference_end,state)
                select r.id,${target.userId},r.id,r.user_id,0,r.file_md5,i.occurred_at,r.end_time,r.id,md5(r.id),r.end_time,'valid'
                from recordings r join chatter_items i on i.id=r.id`;
            await query`insert into meet_roster_members(user_id,snapshot_id,google_id_hash,google_user_id)
                select ${target.userId},'r'||i,md5('acct'||((i+j)%120)), 'account'
                from generate_series(1,1200) i,generate_series(0,5) j`;
            await query`insert into transcript_speakers(id,user_id,transcription_id,label,person_id,source,status,confirmed_by_user_id,meet_confirmation_revision,meet_confirmation_generation)
                select i||'-'||j,${OWNER},'r'||i,'label'||j,'p'||((i+j)%120),'user','confirmed',${OWNER},0,0
                from generate_series(1,1200) i,generate_series(0,2) j`;
            await query`insert into meet_speaker_evidence(user_id,snapshot_id,transcription_id,transcript_revision,label,person_id,recorder)
                select ${target.userId},transcription_id,transcription_id,0,label,person_id,false from transcript_speakers`;
            if (target.organization) {
                await db.insert(recordingFolders).values({
                    id: "open",
                    userId: ORG,
                    name: encryptText("Open"),
                    nameHash: "open",
                    kind: "custom",
                });
                await query`insert into recording_folder_assignments (user_id,recording_id,folder_id)
                    select user_id,id,'open' from recordings`;
            }
            await query`analyze`;
            const hashes = (
                await query<{ hash: string }[]>`select md5('acct'||i) as hash
                from generate_series(1,8) i`
            ).map(({ hash }) => hash);
            for (const input of [
                { hashes: hashes.slice(4, 5) },
                { personId: "p5" },
                { hashes },
            ]) {
                const statements: (string | SQLWrapper)[] = [];
                await readMeetBindings(target, input, {
                    execute: (statement) => {
                        statements.push(statement);
                        return db.execute(statement);
                    },
                });
                expect(statements).toHaveLength(1);
                const [statement] = statements;
                if (typeof statement === "string")
                    throw new Error("Missing inference statement");
                const [result] = await db.execute<{
                    "QUERY PLAN": [
                        {
                            Plan: {
                                "Shared Hit Blocks": number;
                                "Shared Read Blocks": number;
                            };
                        },
                    ];
                }>(sql`explain (analyze,buffers,format json) ${statement}`);
                const { Plan } = result["QUERY PLAN"][0];
                const blocks =
                    Plan["Shared Hit Blocks"] + Plan["Shared Read Blocks"];
                expect(
                    blocks,
                    `${target.userId} ${JSON.stringify(input)}`,
                ).toBeLessThan(20_000);
            }
        }
    }, 60_000);

    it("checks source ownership, publication and matching transcript IDs with plain foreign keys", async () => {
        const extraParentKeys =
            await postgres.sql`select conname from pg_constraint where conname in (
            'people_id_scope_unique', 'recordings_id_owner_unique', 'transcriptions_id_recording_unique'
        )`;
        expect(extraParentKeys).toEqual([]);
        await votes(3);
        const id = await add("target", null);
        const key = { recordingId: id, ownerId: OWNER };
        await db.transaction(async (tx) => {
            const source = await lockMeetSource(tx, key);
            if (!source) throw new Error("Missing test source");
            const capture = {
                conferenceEnd: until,
                conferenceName: "conferenceRecords/target",
                googleUserIds: [CEDAR],
            };
            await expect(
                insertMeetSnapshot(
                    tx,
                    { ...key, ownerId: "other" },
                    "other",
                    source,
                    capture,
                ),
            ).rejects.toThrow("recording and scope");
            await expect(
                insertMeetSnapshot(tx, key, "other", source, capture),
            ).rejects.toThrow("recording and scope");
            await expect(
                insertMeetSnapshot(tx, key, ORG, source, capture),
            ).rejects.toThrow("recording and scope");
        });
        expect(
            await db.$count(
                meetRosterSnapshots,
                eq(meetRosterSnapshots.recordingId, id),
            ),
        ).toBe(0);
        const original = await collectMeetIdentityArchive(
            db,
            { kind: "personal", userId: OWNER },
            ["meeting-0"],
            await db.select().from(transcriptions),
            new Set(["jitka"]),
        );
        if (!original) throw new Error("Missing test archive");
        expect(
            await restoreMeetIdentityArchive(
                { kind: "personal", userId: OWNER },
                {
                    archive: original,
                    recordingIds: { "meeting-0": id },
                    transcriptionIds: {
                        "transcript-meeting-0": "transcript-meeting-1",
                    },
                    personIds: { jitka: "jitka" },
                },
            ),
        ).toMatchObject({ sources: 1, answers: 0 });
        expect(await evidence("target")).toEqual([]);
        const [snapshot] = await db
            .select()
            .from(meetRosterSnapshots)
            .where(eq(meetRosterSnapshots.recordingId, id));
        await db
            .update(meetSpeakerEvidence)
            .set({ snapshotId: snapshot.id })
            .where(
                eq(meetSpeakerEvidence.transcriptionId, "transcript-meeting-0"),
            );
        expect(await links()).toEqual([]);
    });

    it("restores recorder history into Organization evidence without changing the member's answer", async () => {
        await db
            .update(people)
            .set({ primaryEmailHash: lookupHash("owner@example.test") })
            .where(eq(people.id, "org-person"));
        const source = await add("source", [CEDAR]);
        await publish(source);
        await answer(
            source,
            { kind: "name", personId: "org-person" },
            LABEL,
            OWNER,
            true,
        );
        const destination = { kind: "organization" as const, orgUserId: ORG };
        const archive = await collectMeetIdentityArchive(
            db,
            destination,
            [source],
            await db.select().from(transcriptions),
            new Set(["org-person"]),
        );
        if (!archive) throw new Error("Missing test archive");
        expect(archive.sources[0].answers[0].recorder).toBe(true);
        await db
            .update(people)
            .set({ primaryEmailHash: null })
            .where(eq(people.id, "org-person"));
        const target = await add("destination", null);
        await publish(target);
        await answer(
            target,
            { kind: "name", personId: "org-person" },
            LABEL,
            OWNER,
            true,
        );
        const [before] = await db
            .select()
            .from(transcriptSpeakers)
            .where(
                eq(
                    transcriptSpeakers.transcriptionId,
                    "transcript-destination",
                ),
            );
        expect(before.meetRecorder).toBe(false);
        expect(
            await restoreMeetIdentityArchive(destination, {
                archive,
                recordingIds: { source: target },
                transcriptionIds: {
                    "transcript-source": "transcript-destination",
                },
                personIds: { "org-person": "org-person" },
            }),
        ).toMatchObject({ sources: 1, answers: 1 });
        expect(
            await db
                .select()
                .from(transcriptSpeakers)
                .where(
                    eq(
                        transcriptSpeakers.transcriptionId,
                        "transcript-destination",
                    ),
                ),
        ).toEqual([before]);
        expect(await evidence(target)).toMatchObject([
            { userId: ORG, recorder: true },
        ]);
        await answer(
            target,
            { kind: "name", personId: "org-person" },
            LABEL,
            OWNER,
            true,
        );
        expect(await evidence(target)).toMatchObject([
            { userId: ORG, recorder: true },
        ]);
    });

    it("skips an empty destination with a newer local roster generation", async () => {
        await votes(3);
        const target = await add("new-generation", null);
        await db
            .update(recordings)
            .set({ meetRosterGeneration: 1 })
            .where(eq(recordings.id, target));
        const archiveScope = { kind: "personal" as const, userId: OWNER };
        const archive = await collectMeetIdentityArchive(
            db,
            archiveScope,
            ["meeting-0"],
            await db.select().from(transcriptions),
            new Set(["jitka"]),
        );
        if (!archive) throw new Error("Missing test archive");
        expect(
            await restoreMeetIdentityArchive(archiveScope, {
                archive,
                recordingIds: { "meeting-0": target },
                transcriptionIds: {},
                personIds: {},
            }),
        ).toMatchObject({ sources: 0, skippedSources: 1 });
        expect(
            await db.$count(
                meetRosterSnapshots,
                eq(meetRosterSnapshots.recordingId, target),
            ),
        ).toBe(0);
    });
    it("checks erasure when a previously published source was withdrawn just before erasure", async () => {
        for (let i = 0; i < 4; i++) {
            const id = await add(`shared-${i}`);
            await publish(id);
            await answer(
                id,
                { kind: "name", personId: "org-person" },
                LABEL,
                OWNER,
                true,
            );
        }
        await db
            .delete(recordingFolderAssignments)
            .where(eq(recordingFolderAssignments.itemId, "shared-0"));
        await db.transaction((tx) =>
            withdrawMeetSourcesInTx(tx, ORG, ["shared-0"]),
        );
        expect(await links(CEDAR, orgScope)).toEqual(["org-person"]);
        await deletePerson(ORG, "org-person");
        expect(
            await db.$count(
                meetRosterMembers,
                eq(meetRosterMembers.userId, ORG),
            ),
        ).toBe(0);
        await publish("shared-0");
        const rows = await db
            .select()
            .from(meetRosterMembers)
            .where(eq(meetRosterMembers.userId, ORG));
        expect(rows.map((r) => r.googleIdHash)).toEqual([
            googleMeetAccountHash(ORG, CEDAR),
        ]);
        const archive = await collectMeetIdentityArchive(
            db,
            { kind: "organization", orgUserId: ORG },
            ["shared-0"],
            [],
        );
        expect(archive?.sources[0]?.googleUserIds).toEqual([CEDAR]);
        expect(archive?.sources[0]?.answers).toEqual([]);
        expect(await links(CEDAR, orgScope)).toEqual([]);
        expect(await evidence("shared-0")).toEqual([]);
    });
    it("keeps an active unlink when its pair was previously undone on the merge survivor", async () => {
        await votes(3, "pat");
        await changePersonMeetAccount(OWNER, "pat", { action: "unlink" });
        await undoLatest(OWNER, "pat");
        for (let i = 0; i < 3; i++)
            await answer(`meeting-${i}`, { kind: "name", personId: "jitka" });
        expect(await links()).toEqual(["jitka"]);
        await changePersonMeetAccount(OWNER, "jitka", { action: "unlink" });
        expect(await links()).toEqual([]);
        await mergePeople(OWNER, "pat", "jitka");
        expect(await links()).toEqual([]);
        expect(
            (await personMeetAccountStatus(OWNER, "pat"))?.undos,
        ).toHaveLength(1);
        await undoLatest(OWNER, "pat");
        expect(await links()).toEqual(["pat"]);
    });

    it("keeps a personal unlink from becoming an Organization veto on merge", async () => {
        await votes(3);
        await changePersonMeetAccount(OWNER, "jitka", { action: "unlink" });
        for (let i = 0; i < 3; i++) await publish(`meeting-${i}`);

        await mergePeople(OWNER, "org-person", "jitka");

        expect(await links(CEDAR, orgScope)).toEqual(["org-person"]);
        expect(
            (await personMeetAccountStatus(ORG, "org-person"))?.undos,
        ).toEqual([]);
    });

    it("preserves a member's unlink when the Organization erases its linked person", async () => {
        await votes(3);
        const unlink = await changePersonMeetAccount(OWNER, "jitka", {
            action: "unlink",
        });
        for (let i = 0; i < 3; i++)
            await addOrganizationVote(`org-vote-${i}`, "org-person", [CEDAR]);
        expect(await links(CEDAR, orgScope)).toEqual(["org-person"]);

        await deletePerson(ORG, "org-person");

        expect(await personMeetAccountStatus(OWNER, "jitka")).toEqual(unlink);
        expect(await links()).toEqual([]);
        await undoLatest(OWNER, "jitka");
        expect(await links()).toEqual(["jitka"]);
    });

    it.each([
        true,
        false,
    ])("preserves another person's link after erasing someone who unlinked the account (undone: %s)", async (undo) => {
        await votes(3, "pat");
        await changePersonMeetAccount(OWNER, "pat", { action: "unlink" });
        if (undo) await undoLatest(OWNER, "pat");
        for (let i = 0; i < 3; i++)
            await answer(`meeting-${i}`, { kind: "clear" });
        await votes(3, "jitka", [CEDAR], "separate-new-recording");
        const recorded = await db.$count(
            meetSpeakerEvidence,
            eq(meetSpeakerEvidence.personId, "pat"),
        );
        expect(recorded).toBe(0);
        expect(await links()).toEqual(["jitka"]);
        await deletePerson(OWNER, "pat");
        expect(await links()).toEqual(["jitka"]);
        expect(
            await db.$count(
                meetRosterMembers,
                eq(meetRosterMembers.userId, OWNER),
            ),
        ).toBe(6);
        expect(
            await db.$count(
                meetSpeakerEvidence,
                eq(meetSpeakerEvidence.personId, "jitka"),
            ),
        ).toBe(3);
        expect(
            await db.$count(
                meetPersonUnlinks,
                eq(meetPersonUnlinks.personId, "pat"),
            ),
        ).toBe(0);
    });

    it("checks filling a missing roster after the confirmed destination person was merged into the recorder", async () => {
        const recordingIds: Record<string, string> = {};
        const transcriptionIds: Record<string, string> = {};
        for (let i = 0; i < 3; i++) {
            const src = await add(`old-${i}`, [CEDAR]);
            await answer(src, { kind: "name", personId: "jitka" });
            const dest = await add(`new-${i}`, null);
            await answer(dest, { kind: "name", personId: "jitka" });
            recordingIds[src] = dest;
            transcriptionIds[`transcript-${src}`] = `transcript-${dest}`;
        }
        const archive = await collectMeetIdentityArchive(
            db,
            { kind: "personal", userId: OWNER },
            Object.keys(recordingIds),
            await db.select().from(transcriptions),
        );
        expect(archive?.sources.map((s) => s.answers[0].recorder)).toEqual([
            false,
            false,
            false,
        ]);
        if (!archive) throw Error("missing archive");
        for (const original of Object.keys(recordingIds))
            await db.delete(recordings).where(eq(recordings.id, original));
        await mergePeople(OWNER, "recorder", "jitka");
        const restored = await restoreMeetIdentityArchive(
            { kind: "personal", userId: OWNER },
            {
                archive,
                recordingIds,
                transcriptionIds,
                personIds: { jitka: "recorder" },
            },
        );
        expect(restored).toMatchObject({ sources: 3, answers: 3 });
        expect(await links()).toEqual([]);
        for (const destination of Object.values(recordingIds))
            expect(await evidence(destination)).toMatchObject([
                { personId: "recorder", recorder: true },
            ]);
    });
    it("prunes only the erased account from shared meetings and freezes their surviving rosters", async () => {
        await db.insert(people).values({
            id: "org-other",
            userId: ORG,
            displayName: encryptText("Other person"),
        });
        const shared = ["together-0", "together-1", "together-2"];
        for (const id of shared) {
            await add(id, [CEDAR, REED]);
            await publish(id);
            await answer(
                id,
                { kind: "name", personId: "org-person" },
                LABEL,
                OWNER,
                true,
            );
            await answer(
                id,
                { kind: "name", personId: "org-other" },
                "speaker_1",
                OWNER,
                true,
            );
        }
        for (const [personId, account] of [
            ["org-person", CEDAR],
            ["org-other", REED],
        ]) {
            for (let i = 0; i < 2; i++) {
                const id = await add(`${personId}-solo-${i}`, [account]);
                await publish(id);
                await answer(
                    id,
                    { kind: "name", personId },
                    LABEL,
                    OWNER,
                    true,
                );
            }
        }
        expect(await links(CEDAR, orgScope)).toEqual(["org-person"]);
        expect(await links(REED, orgScope)).toEqual(["org-other"]);
        const before = await Promise.all(
            shared.map(async (id) =>
                (await evidence(id)).filter(
                    ({ personId }) => personId === "org-other",
                ),
            ),
        );
        await deletePerson(ORG, "org-person");
        expect(await links(CEDAR, orgScope)).toEqual([]);
        expect(await links(REED, orgScope)).toEqual(["org-other"]);
        expect(await Promise.all(shared.map(evidence))).toEqual(before);
        async function expectSurvivingRosters() {
            for (const target of [
                { kind: "personal" as const, userId: OWNER },
                { kind: "organization" as const, orgUserId: ORG },
            ]) {
                const archive = await collectMeetIdentityArchive(
                    db,
                    target,
                    shared,
                    await db.select().from(transcriptions),
                );
                expect(
                    archive?.sources.map(({ googleUserIds }) => googleUserIds),
                ).toEqual([[REED], [REED], [REED]]);
            }
        }
        await expectSurvivingRosters();
        for (const recordingId of shared) {
            const key = { recordingId, ownerId: OWNER, orgId: ORG };
            const source = await db.transaction((tx) =>
                lockMeetSource(tx, key),
            );
            if (!source) throw new Error("Missing test source");
            expect(
                await captureMeetRoster({
                    ...key,
                    source,
                    eventId: "test",
                    subject: "owner-account",
                    connectionId: "google-grant",
                    observedSnapshotId: undefined,
                    capture: {
                        conferenceName: `conferenceRecords/${recordingId}`,
                        conferenceEnd: until,
                        googleUserIds: [CEDAR, REED],
                    },
                }),
            ).toBe(true);
            await db.transaction(async (tx) => {
                await lockMeetSource(tx, key);
                await publishMeetRosterInTx(tx, key);
            });
        }
        await expectSurvivingRosters();
        expect(await links(REED, orgScope)).toEqual(["org-other"]);
        expect(
            await db.$count(
                meetRosterMembers,
                eq(
                    meetRosterMembers.googleIdHash,
                    googleMeetAccountHash(OWNER, CEDAR),
                ),
            ),
        ).toBe(0);
        expect(
            await db.$count(
                meetRosterMembers,
                eq(
                    meetRosterMembers.googleIdHash,
                    googleMeetAccountHash(ORG, CEDAR),
                ),
            ),
        ).toBe(0);

        await db
            .delete(recordingFolderAssignments)
            .where(eq(recordingFolderAssignments.itemId, shared[0]));
        await db.transaction((tx) =>
            withdrawMeetSourcesInTx(tx, ORG, [shared[0]]),
        );
        await publish(shared[0]);
        expect(await evidence(shared[0])).toEqual([]);
        expect(await links(REED, orgScope)).toEqual(["org-other"]);
        const orgArchive = await collectMeetIdentityArchive(
            db,
            { kind: "organization", orgUserId: ORG },
            [shared[0]],
            [],
        );
        expect(orgArchive?.sources[0]).toMatchObject({
            state: "erased",
            googleUserIds: [],
            answers: [],
        });

        const archiveScope = { kind: "personal" as const, userId: OWNER };
        const archive = await collectMeetIdentityArchive(
            db,
            archiveScope,
            [shared[0]],
            [],
        );
        if (!archive) throw new Error("Missing test archive");
        expect(archive.sources[0]).toMatchObject({
            state: "valid",
            pruned: true,
            googleUserIds: [REED],
        });
        const restored = await add("restored-pruned", null);
        expect(
            await restoreMeetIdentityArchive(archiveScope, {
                archive,
                recordingIds: { [shared[0]]: restored },
                personIds: {},
                transcriptionIds: {},
            }),
        ).toMatchObject({ sources: 1 });
        const key = { recordingId: restored, ownerId: OWNER };
        async function recapture() {
            const source = await db.transaction((tx) =>
                lockMeetSource(tx, key),
            );
            if (!source) throw new Error("Missing test source");
            return captureMeetRoster({
                ...key,
                source,
                orgId: null,
                eventId: "test",
                subject: "owner-account",
                connectionId: "google-grant",
                observedSnapshotId: undefined,
                capture: {
                    conferenceName: `conferenceRecords/${shared[0]}`,
                    conferenceEnd: until,
                    googleUserIds: [CEDAR, REED],
                },
            });
        }
        expect(await recapture()).toBe(true);
        const restoredArchive = await collectMeetIdentityArchive(
            db,
            archiveScope,
            [restored],
            [],
        );
        expect(restoredArchive?.sources[0]).toMatchObject({
            pruned: true,
            googleUserIds: [REED],
        });
        await db
            .update(recordings)
            .set({ endTime: new Date(until.getTime() + 1000) })
            .where(
                and(eq(recordings.userId, OWNER), eq(recordings.id, restored)),
            );
        expect(await recapture()).toBe(false);
        await db.transaction((tx) =>
            purgeItemLearnSeenSourcesInTx(tx, OWNER, restored),
        );
        expect(await recapture()).toBe(true);
        const nextGeneration = await collectMeetIdentityArchive(
            db,
            archiveScope,
            [restored],
            [],
        );
        expect(nextGeneration?.sources[0]).toMatchObject({
            generation: 1,
            pruned: false,
            googleUserIds: [CEDAR, REED].sort(),
        });
    });

    it("can bind a silent account that consistently accompanies an off-roster speaker", async () => {
        await votes(4, "jitka", ["users/SilentAttendee"]);
        expect(await links("users/SilentAttendee")).toEqual(["jitka"]);
    });
    it.each([
        true,
        false,
    ])("keeps the ordinary roster on an Almanac outage only when Calendar email is absent (email: %s)", async (withEmail) => {
        await votes(3);
        expect(await links()).toEqual(["jitka"]);
        const id = await add("next", null);
        const fetchImpl = vi.fn(async (request: RequestInfo | URL) => {
            const path = new URL(String(request)).pathname;
            if (path.endsWith("/events"))
                return Response.json({
                    items: [
                        {
                            id: "event-next",
                            summary: "Invented meeting",
                            start: { dateTime: weeksAgo.toISOString() },
                            end: { dateTime: until.toISOString() },
                            hangoutLink: "https://meet.google.com/abc-defg-hij",
                            attendees: [
                                {
                                    displayName: "Calendar guest",
                                    ...(withEmail
                                        ? { email: "guest@example.test" }
                                        : {}),
                                    responseStatus: "accepted",
                                },
                            ],
                        },
                    ],
                });
            if (path.endsWith("/conferenceRecords"))
                return Response.json({
                    conferenceRecords: [
                        {
                            name: "conferenceRecords/next",
                            startTime: weeksAgo.toISOString(),
                            endTime: until.toISOString(),
                            expireTime: new Date(
                                Date.now() + 86400_000,
                            ).toISOString(),
                        },
                    ],
                });
            return Response.json({
                participants: [
                    {
                        signedinUser: {
                            displayName: "Account nickname",
                            user: CEDAR,
                        },
                    },
                    {
                        signedinUser: {
                            displayName: "Second Guest",
                            user: REED,
                        },
                    },
                    {
                        signedinUser: {
                            displayName: "Recording owner",
                            user: "users/owner-account",
                        },
                    },
                    { anonymousUser: { displayName: "Guest" } },
                    { phoneUser: { displayName: "+1 ***" } },
                ],
            });
        });
        mocks.almanacUnavailable = true;
        try {
            const roster = await resolveMeetingRoster({
                ownerUserId: OWNER,
                itemId: id,
                includeLikelyPeople: true,
                fetchImpl,
            });
            expect(roster).toEqual(
                withEmail
                    ? null
                    : {
                          eventId: "event-next",
                          attendees: [
                              { name: "Calendar guest", source: "calendar" },
                              { name: "Account nickname", source: "meet" },
                              { name: "Second Guest", source: "meet" },
                              { name: "Recording owner", source: "meet" },
                              { name: "Guest", source: "meet" },
                          ],
                      },
            );
        } finally {
            mocks.almanacUnavailable = false;
        }
    });

    async function recaptureRoster(
        recordingId: string,
        conference: string,
        googleUserIds: string[],
        orgId: string | null = null,
    ) {
        const key = { recordingId, ownerId: OWNER };
        const source = await db.transaction((tx) => lockMeetSource(tx, key));
        if (!source) throw new Error("Missing test source");
        return captureMeetRoster({
            ...key,
            source,
            orgId,
            eventId: "test",
            subject: "owner-account",
            connectionId: "google-grant",
            observedSnapshotId: undefined,
            capture: {
                conferenceName: `conferenceRecords/${conference}`,
                conferenceEnd: until,
                googleUserIds,
            },
        });
    }

    it.each([
        false,
        true,
    ])("preserves duplicate conference agreement through pruning (agreed: %s)", async (agreed) => {
        await votes(4, "jitka", [CEDAR], "erased-account");
        await votes(2, "pat", [REED], "survivor");
        for (const [id, members] of [
            ["both", [CEDAR, REED]],
            ["one", agreed ? [CEDAR, REED] : [REED]],
        ] as const) {
            await answer(
                await add(id, [...members], { conference: "duplicate" }),
                { kind: "name", personId: "pat" },
            );
        }
        expect(await links(REED)).toEqual(agreed ? ["pat"] : []);
        expect(await links(CEDAR)).toEqual(["jitka"]);
        await deletePerson(OWNER, "jitka");
        expect(await links(REED)).toEqual(agreed ? ["pat"] : []);
        const archive = await collectMeetIdentityArchive(
            db,
            { kind: "personal", userId: OWNER },
            ["both", "one"],
            await db.select().from(transcriptions),
        );
        expect(
            archive?.sources.map(
                ({ recordingId, state, pruned, googleUserIds }) => ({
                    recordingId,
                    state,
                    pruned,
                    googleUserIds,
                }),
            ),
        ).toEqual([
            {
                recordingId: "both",
                state: agreed ? "valid" : "conflicting",
                pruned: true,
                googleUserIds: [REED],
            },
            {
                recordingId: "one",
                state: agreed ? "valid" : "conflicting",
                pruned: agreed,
                googleUserIds: [REED],
            },
        ]);
    });

    it("stops a contradicted pruned snapshot and its Organization projection from voting", async () => {
        await votes(4, "jitka", [CEDAR], "erased-account");
        for (const [id, members] of [
            ["survivor-0", [REED]],
            ["survivor-1", [REED]],
            ["both", [CEDAR, REED]],
        ] as const) {
            await add(id, [...members]);
            await answer(id, { kind: "name", personId: "pat" });
            await publish(id);
            await answer(
                id,
                { kind: "name", personId: "org-person" },
                "speaker_1",
                OWNER,
                true,
            );
        }
        expect(await links(CEDAR)).toEqual(["jitka"]);
        await deletePerson(OWNER, "jitka");
        expect(await links(REED)).toEqual(["pat"]);
        expect(await links(REED, orgScope)).toEqual(["org-person"]);
        expect(await recaptureRoster("both", "both", [CEDAR], ORG)).toBe(false);
        expect(await links(REED)).toEqual([]);
        expect(await links(REED, orgScope)).toEqual([]);
        for (const target of [
            { kind: "personal" as const, userId: OWNER },
            { kind: "organization" as const, orgUserId: ORG },
        ]) {
            const archive = await collectMeetIdentityArchive(
                db,
                target,
                ["both"],
                await db.select().from(transcriptions),
            );
            expect(archive?.sources[0]).toMatchObject({
                state: "conflicting",
                pruned: true,
                googleUserIds: [REED],
                answers: [],
            });
        }
        expect(await recaptureRoster("both", "both", [CEDAR, REED], ORG)).toBe(
            false,
        );
        expect(await links(REED, orgScope)).toEqual([]);
    });

    it.each([
        { fetched: [CEDAR, REED], verified: false },
        { fetched: [REED], verified: true },
    ])("publishes a restored pruned roster only when Google confirms the full membership ($verified)", async ({
        fetched,
        verified,
    }) => {
        await votes(4, "jitka", [CEDAR], "erased-account");
        const old = await add("old-pruned", [CEDAR, REED]);
        await deletePerson(OWNER, "jitka");
        const personal = { kind: "personal" as const, userId: OWNER };
        const org = { kind: "organization" as const, orgUserId: ORG };
        const archive = await collectMeetIdentityArchive(
            db,
            personal,
            [old],
            [],
        );
        if (!archive) throw new Error("Missing test archive");
        expect(archive.sources[0]).toMatchObject({
            pruned: true,
            googleUserIds: [REED],
        });
        const dest = await add("already-published", null);
        await publish(dest);
        await answer(
            dest,
            { kind: "name", personId: "org-person" },
            LABEL,
            OWNER,
            true,
        );
        expect(
            await restoreMeetIdentityArchive(personal, {
                archive,
                recordingIds: { [old]: dest },
                personIds: {},
                transcriptionIds: {},
            }),
        ).toMatchObject({ sources: 1 });
        const transcripts = await db.select().from(transcriptions);
        expect(
            await collectMeetIdentityArchive(db, org, [dest], transcripts),
        ).toBeNull();
        expect(await recaptureRoster(dest, old, fetched, ORG)).toBe(true);
        const projected = await collectMeetIdentityArchive(
            db,
            org,
            [dest],
            transcripts,
        );
        if (verified) {
            expect(projected?.sources[0]).toMatchObject({
                state: "valid",
                pruned: true,
                googleUserIds: [REED],
                answers: [{ personId: "org-person" }],
            });
        } else {
            expect(projected).toBeNull();
        }
    });

    it.each([
        CEDAR,
        REED,
    ])("publishes the fresh Google roster after personal restore (%s)", async (fetched) => {
        const personal = { kind: "personal" as const, userId: OWNER };
        const org = { kind: "organization" as const, orgUserId: ORG };
        const original = await add("original");
        const archive = await collectMeetIdentityArchive(
            db,
            personal,
            [original],
            [],
        );
        if (!archive) throw new Error("Missing test archive");
        const restored = await add("restored", null);
        expect(
            await restoreMeetIdentityArchive(personal, {
                archive,
                recordingIds: { [original]: restored },
                personIds: {},
                transcriptionIds: {},
            }),
        ).toMatchObject({ sources: 1 });
        await publish(restored);
        await answer(
            restored,
            { kind: "name", personId: "org-person" },
            LABEL,
            OWNER,
            true,
        );
        const transcripts = await db.select().from(transcriptions);
        expect(
            await collectMeetIdentityArchive(db, org, [restored], transcripts),
        ).toBeNull();

        expect(await recaptureRoster(restored, original, [fetched], ORG)).toBe(
            true,
        );

        expect(
            await collectMeetIdentityArchive(db, org, [restored], transcripts),
        ).toMatchObject({
            sources: [
                {
                    googleUserIds: [fetched],
                    answers: [{ personId: "org-person" }],
                },
            ],
        });
    });

    it("keeps a published roster when a personal link depends on restored evidence", async () => {
        await votes(2);
        const personal = { kind: "personal" as const, userId: OWNER };
        const ids = ["meeting-0", "meeting-1"];
        const archive = await collectMeetIdentityArchive(
            db,
            personal,
            ids,
            await db.select().from(transcriptions),
        );
        if (!archive) throw new Error("Missing test archive");
        for (const id of ids) {
            await db
                .delete(meetRosterSnapshots)
                .where(
                    and(
                        eq(meetRosterSnapshots.userId, OWNER),
                        eq(meetRosterSnapshots.recordingId, id),
                    ),
                );
        }
        expect(
            await restoreMeetIdentityArchive(personal, {
                archive,
                recordingIds: {
                    "meeting-0": "meeting-0",
                    "meeting-1": "meeting-1",
                },
                personIds: { jitka: "jitka" },
                transcriptionIds: {
                    "transcript-meeting-0": "transcript-meeting-0",
                    "transcript-meeting-1": "transcript-meeting-1",
                },
            }),
        ).toMatchObject({ sources: 2, answers: 2 });
        const shared = await add("shared-0");
        await answer(shared, { kind: "name", personId: "jitka" }, "speaker_1");
        await publish(shared);
        await answer(
            shared,
            { kind: "name", personId: "org-person" },
            LABEL,
            OWNER,
            true,
        );
        for (let i = 1; i < 3; i++)
            await addOrganizationVote(`shared-${i}`, "org-person", [CEDAR]);
        expect(await links()).toEqual(["jitka"]);
        expect(await links(CEDAR, orgScope)).toEqual(["org-person"]);

        await deletePerson(OWNER, "jitka");

        expect(await links(CEDAR, orgScope)).toEqual(["org-person"]);
    });

    async function addOrganizationVote(
        id: string,
        personId: string,
        members: string[],
        conference = id,
    ) {
        await add(id, members, { conference });
        await publish(id);
        await answer(id, { kind: "name", personId }, LABEL, OWNER, true);
    }

    it.each([
        "joint",
        "different",
    ])("keeps the live coverage denominator beside a withdrawn marker from %s", async (withdrawnConference) => {
        const past = "users/PastAccount";
        const remaining = "users/Other";
        await db.insert(people).values([
            {
                id: "earlier",
                userId: ORG,
                displayName: encryptText("Earlier person"),
            },
            {
                id: "erasing",
                userId: ORG,
                displayName: encryptText("Erased person"),
            },
        ]);
        for (let i = 0; i < 3; i++)
            await addOrganizationVote(`earlier-${i}`, "earlier", [past]);
        await addOrganizationVote(
            "withdrawn",
            "earlier",
            [past, remaining],
            withdrawnConference,
        );
        expect(await links(past, orgScope)).toEqual(["earlier"]);
        await deletePerson(ORG, "earlier");
        await db
            .delete(recordingFolderAssignments)
            .where(eq(recordingFolderAssignments.itemId, "withdrawn"));
        await db.transaction((tx) =>
            withdrawMeetSourcesInTx(tx, ORG, ["withdrawn"]),
        );
        const [marker] = await db
            .select({ state: meetRosterSnapshots.state })
            .from(meetRosterSnapshots)
            .where(
                and(
                    eq(meetRosterSnapshots.userId, ORG),
                    eq(meetRosterSnapshots.recordingId, "withdrawn"),
                ),
            );
        expect(marker).toEqual({ state: "erased" });
        for (let i = 0; i < 4; i++)
            await addOrganizationVote(`erasing-${i}`, "erasing", [CEDAR]);
        for (let i = 0; i < 3; i++)
            await addOrganizationVote(`support-${i}`, "org-person", [REED]);
        await addOrganizationVote(
            "fourth",
            "org-person",
            [CEDAR, remaining],
            "joint",
        );
        expect(await links(REED, orgScope)).toEqual([]);
        expect(await links(CEDAR, orgScope)).toEqual(["erasing"]);
        const before = await evidence("fourth");
        expect(before).toMatchObject([{ personId: "org-person" }]);
        await deletePerson(ORG, "erasing");
        expect(await links(REED, orgScope)).toEqual([]);
        expect(await evidence("fourth")).toEqual(before);
        const archive = await collectMeetIdentityArchive(
            db,
            { kind: "organization", orgUserId: ORG },
            ["fourth"],
            await db.select().from(transcriptions),
        );
        expect(archive?.sources[0]).toMatchObject({
            state: "valid",
            pruned: true,
            googleUserIds: [remaining],
            answers: [{ personId: "org-person" }],
        });
    });

    it.each([
        { caseName: "live erased", state: "erased", stale: false },
        { caseName: "live conflicting", state: "conflicting", stale: false },
        { caseName: "stale conflicting", state: "conflicting", stale: true },
        {
            caseName: "out-of-window conflicting",
            state: "conflicting",
            stale: false,
            expired: true,
        },
    ] as const)("keeps the live vote and binding eligibility beside a $caseName copy", async ({
        state,
        stale,
        ...fixture
    }) => {
        await db.insert(people).values({
            id: "erasing",
            userId: ORG,
            displayName: encryptText("Erased person"),
        });
        for (let i = 0; i < 5; i++)
            await addOrganizationVote(`anchor-${i}`, "erasing", [CEDAR]);
        for (let i = 0; i < 2; i++)
            await addOrganizationVote(`ordinary-${i}`, "org-person", [REED]);
        await addOrganizationVote(
            "voter",
            "org-person",
            [CEDAR, REED],
            "duplicate",
        );
        await add("peer", null);
        await publish("peer");
        const expired = "expired" in fixture;
        await db.transaction(async (tx) => {
            const key = { ownerId: OWNER, recordingId: "peer" };
            const source = await lockMeetSource(tx, key);
            if (!source) throw new Error("Missing test source");
            await insertMeetSnapshot(
                tx,
                key,
                ORG,
                source,
                {
                    conferenceName: "conferenceRecords/duplicate",
                    conferenceEnd: expired
                        ? new Date(until.getTime() - 181 * 86400_000)
                        : until,
                    googleUserIds: ["users/Other"],
                },
                { state, pruned: false },
            );
        });
        if (stale)
            await db
                .update(recordings)
                .set({ endTime: new Date(until.getTime() + 1000) })
                .where(
                    and(
                        eq(recordings.userId, OWNER),
                        eq(recordings.id, "peer"),
                    ),
                );
        expect(await links(CEDAR, orgScope)).toEqual(["erasing"]);
        const expected = stale || expired ? ["org-person"] : [];
        expect(await links(REED, orgScope)).toEqual(expected);
        const before = await evidence("voter");
        expect(before).toMatchObject([{ personId: "org-person" }]);
        await deletePerson(ORG, "erasing");
        expect(await links(REED, orgScope)).toEqual(expected);
        expect(await evidence("voter")).toEqual(before);
        const [voter] = await db
            .select({
                state: meetRosterSnapshots.state,
                pruned: meetRosterSnapshots.pruned,
            })
            .from(meetRosterSnapshots)
            .where(
                and(
                    eq(meetRosterSnapshots.userId, ORG),
                    eq(meetRosterSnapshots.recordingId, "voter"),
                ),
            );
        expect(voter).toEqual({ state: "valid", pruned: true });
    });

    it.each([
        true,
        false,
    ])("reconciles an Organization-only pruned restore when the first capture retains its survivor (%s)", async (containsSurvivor) => {
        const org = { kind: "organization" as const, orgUserId: ORG };
        const personal = { kind: "personal" as const, userId: OWNER };
        await votes(4, "jitka", [CEDAR], "anchor");
        for (let i = 0; i < 2; i++)
            await addOrganizationVote(`regular-${i}`, "org-person", [REED]);
        await addOrganizationVote("old", "org-person", [CEDAR, REED]);
        await deletePerson(OWNER, "jitka");
        const archive = await collectMeetIdentityArchive(
            db,
            org,
            ["old"],
            await db.select().from(transcriptions),
        );
        if (!archive) throw new Error("Missing test archive");
        expect(archive.sources[0]).toMatchObject({
            pruned: true,
            googleUserIds: [REED],
            answers: [{ personId: "org-person" }],
        });
        await db
            .delete(recordings)
            .where(and(eq(recordings.userId, OWNER), eq(recordings.id, "old")));
        const dest = await add("dest", null);
        await publish(dest);
        await answer(
            dest,
            { kind: "name", personId: "org-person" },
            LABEL,
            OWNER,
            true,
        );
        expect(
            await restoreMeetIdentityArchive(org, {
                archive,
                recordingIds: { old: dest },
                transcriptionIds: { "transcript-old": "transcript-dest" },
                personIds: { "org-person": "org-person" },
            }),
        ).toMatchObject({ sources: 1, answers: 1 });
        expect(await links(REED, orgScope)).toEqual(["org-person"]);
        const fetched = containsSurvivor ? ["users/New", REED] : ["users/New"];
        expect(await recaptureRoster(dest, "old", fetched, ORG)).toBe(true);
        const transcripts = await db.select().from(transcriptions);
        const ownerArchive = await collectMeetIdentityArchive(
            db,
            personal,
            [dest],
            transcripts,
        );
        expect(ownerArchive?.sources[0]).toMatchObject({
            state: "valid",
            googleUserIds: fetched,
        });
        const organizationArchive = await collectMeetIdentityArchive(
            db,
            org,
            [dest],
            transcripts,
        );
        expect(organizationArchive?.sources[0]).toMatchObject({
            state: containsSurvivor ? "valid" : "conflicting",
            pruned: true,
            googleUserIds: [REED],
            answers: containsSurvivor ? [{ personId: "org-person" }] : [],
        });
        expect(await links(REED, orgScope)).toEqual(
            containsSurvivor ? ["org-person"] : [],
        );
    });
});
