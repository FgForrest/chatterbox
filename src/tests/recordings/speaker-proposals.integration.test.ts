/**
 * Names an agent proposes for the speakers of a person's own recordings,
 * against a real PostgreSQL: what is refused, that the words it rests on are
 * in the transcript, that one new person is made once, and that nothing of an
 * erased person or transcript stays in a proposal.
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
    mailPendingShares,
    people,
    recordingChangeProposals,
    recordingFolders,
    taskUpdateProposals,
    transcriptions,
    transcriptSpeakers,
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
    return {
        dbRef: ref,
        dbProxy: new Proxy(
            {},
            {
                get: (_target, key) => {
                    const value = ref.current?.[key];
                    return typeof value === "function"
                        ? value.bind(ref.current)
                        : value;
                },
            },
        ),
        mockEnv: {
            SELF_HOST_MODE: "shared",
            APP_URL: "https://chatterbox.example.test",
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
vi.mock("@/lib/auth-server", () => ({
    requireApiSession: vi.fn(async () => ({
        user: { id: "user-alice", email: "alice@example.test" },
    })),
}));
vi.mock("@/lib/storage/factory", () => ({
    createMediaStorage: () => ({ deleteFile: vi.fn(async () => {}) }),
}));
vi.mock("@/lib/folder-exports/jobs", () => ({
    enqueueExportPlansForUser: vi.fn().mockResolvedValue(undefined),
}));

import { DELETE } from "@/app/api/recordings/[id]/route";
import { deleteTranscriptsForRecording } from "@/db/queries/retention";
import {
    decryptJsonField,
    decryptText,
    encryptJsonField,
    encryptText,
} from "@/lib/encryption/fields";
import { AppError } from "@/lib/errors";
import { ensureRootFolders } from "@/lib/folders/folders";
import { lockOrgPeople } from "@/lib/knowledge/org-people";
import { deletePerson } from "@/lib/knowledge/people";
import type { McpRole } from "@/lib/mcp/roles";
import { ALL_TOOLS } from "@/lib/mcp/tools";
import { ensureOrgAccount } from "@/lib/org/account";
import { isHarmlessRecordingChange } from "@/lib/recordings/change-consent";
import type { RecordingChange } from "@/lib/recordings/change-proposal-store";
import {
    collectRecordingProposals,
    decideRecordingChanges,
    listRecordingProposals,
    proposeRecordingChanges,
    restoreRecordingProposalsInTx,
    type SpeakerChangeView,
} from "@/lib/recordings/change-proposals";
import {
    attributeSpeaker,
    insertPerson,
    insertRecording,
    insertTask,
    shareRecording,
    userCaller,
} from "@/tests/mcp/fixtures";

const testDatabaseUrl = getTestDatabaseUrl();
const describeWithDatabase = testDatabaseUrl ? describe : describe.skip;

const ALICE = "user-alice";
const BOB = "user-bob";
const JITKA = "Jitka Dvořáková";
const SAID = "Dobrý den, tady Jitka Dvořáková";

describeWithDatabase("speakers named by an agent (PostgreSQL)", () => {
    let testDatabase: TestPostgresDatabase;
    let orgUserId: string;
    const db = () => testDatabase.db;

    /** A recording where one speaker says who they are and another answers. */
    async function talk(id: string, userId = ALICE): Promise<string> {
        await insertRecording(db(), { id, userId });
        const [row] = await db()
            .insert(transcriptions)
            .values({
                recordingId: id,
                userId,
                text: encryptText(`${SAID}.\nAhoj Jitko, tady je Petr.`),
                turns: encryptJsonField([
                    {
                        speaker: "speaker_0",
                        startMs: 1_000,
                        endMs: 4_000,
                        text: `${SAID}.`,
                    },
                    {
                        speaker: "speaker_1",
                        startMs: 5_000,
                        endMs: 9_000,
                        text: "Ahoj Jitko, tady je Petr.",
                    },
                ]),
                provider: "speechmatics",
                model: "enhanced",
                source: "riffado",
            })
            .returning({ id: transcriptions.id });
        return row?.id ?? "";
    }
    type Named = Extract<RecordingChange, { op: "name_speaker" }>;
    const name = (
        recording: string,
        transcript: string,
        person: Named["person"],
        rest: Partial<Named> = {},
    ): RecordingChange => ({
        op: "name_speaker",
        recording,
        transcript,
        revision: 0,
        label: "speaker_0",
        person,
        quote: SAID,
        reason: "Introduces herself",
        ...rest,
    });
    async function propose(...changes: RecordingChange[]): Promise<string> {
        const { id } = await proposeRecordingChanges({
            userId: ALICE,
            clientId: "test-client",
            title: "Name the speakers",
            changes,
        });
        return id;
    }
    async function apply(id: string, ...indexes: number[]) {
        const decided = await decideRecordingChanges(
            ALICE,
            id,
            "apply",
            indexes.length > 0 ? indexes : [0],
        );
        return decided.map(({ outcome }) =>
            outcome.reason
                ? `${outcome.state}:${outcome.reason}`
                : outcome.state,
        );
    }
    async function issues(...changes: RecordingChange[]): Promise<string[]> {
        const error = await propose(...changes).then(
            () => null,
            (thrown: unknown) => thrown,
        );
        if (!(error instanceof AppError)) throw new Error("not refused");
        const { issues } = error.details as { issues: { reason: string }[] };
        return issues.map((issue) => issue.reason);
    }
    async function speakerOf(transcript: string) {
        return db()
            .select({
                label: transcriptSpeakers.label,
                personId: transcriptSpeakers.personId,
                status: transcriptSpeakers.status,
                by: transcriptSpeakers.confirmedByUserId,
            })
            .from(transcriptSpeakers)
            .where(eq(transcriptSpeakers.transcriptionId, transcript));
    }
    async function views(): Promise<SpeakerChangeView[]> {
        const proposals = await listRecordingProposals(ALICE);
        return proposals.flatMap(({ changes }) =>
            changes.filter((change) => "speaker" in change),
        );
    }
    async function storedText(): Promise<string> {
        const rows = await db().select().from(recordingChangeProposals);
        return JSON.stringify(
            rows.map((row) => [
                decryptText(row.title),
                decryptJsonField(row.changes),
            ]),
        );
    }
    async function peopleCalled(wanted: string) {
        const rows = await db().select().from(people);
        return rows.filter((row) => decryptText(row.displayName) === wanted);
    }
    function client(...roles: McpRole[]) {
        const context = {
            caller: userCaller(ALICE, "alice@example.test", roles, orgUserId),
            touched: [] as string[],
        };
        return (tool: string, args: Record<string, unknown>) => {
            const found = ALL_TOOLS.find((each) => each.name === tool);
            if (!found) throw new Error(`no tool ${tool}`);
            return found.run(context, args);
        };
    }

    beforeAll(async () => {
        testDatabase = await createMigratedTestDatabase(
            testDatabaseUrl ?? "",
            "speaker_proposals",
        );
        dbRef.current = testDatabase.db as unknown as Record<
            PropertyKey,
            unknown
        >;
    }, 120_000);
    afterAll(async () => {
        dbRef.current = null;
        await testDatabase?.dispose();
    }, 30_000);
    beforeEach(async () => {
        await db().delete(users);
        await db()
            .insert(users)
            .values([
                { id: ALICE, email: "alice@example.test" },
                { id: BOB, email: "bob@example.test" },
            ]);
        const org = await ensureOrgAccount();
        if (!org) throw new Error("no organization account");
        orgUserId = org;
        await ensureRootFolders(ALICE);
    });

    it("names a speaker only once the person applied it", async () => {
        const transcript = await talk("a");
        const jitka = await insertPerson(db(), ALICE, JITKA);
        const id = await propose(name("a", transcript, { id: jitka }));
        expect(await speakerOf(transcript)).toEqual([]);
        const [view] = await views();
        expect(view).toMatchObject({
            speaker: { label: "speaker_0", name: null },
            person: { name: JITKA, isNew: false },
            quote: { text: SAID, label: "speaker_0", startMs: 1_000 },
            waitsToBeShared: false,
        });
        expect(view && isHarmlessRecordingChange(view)).toBe(true);
        expect(await apply(id)).toEqual(["applied"]);
        expect(await speakerOf(transcript)).toEqual([
            {
                label: "speaker_0",
                personId: jitka,
                status: "confirmed",
                by: ALICE,
            },
        ]);
    });

    it("finds a quote in any case and spacing, whoever says it", async () => {
        const transcript = await talk("a");
        await propose(
            name(
                "a",
                transcript,
                { name: JITKA },
                { quote: "ahoj  JITKO, tady je" },
            ),
        );
        expect((await views())[0]?.quote).toMatchObject({
            label: "speaker_1",
            startMs: 5_000,
        });
    });

    it("refuses what the transcript or the Almanac does not bear out", async () => {
        const transcript = await talk("a");
        const jitka = await insertPerson(db(), ALICE, JITKA);
        const bobs = await insertPerson(db(), BOB, "Karel Novák");
        await talk("theirs", BOB);
        const known = { id: jitka };
        expect(
            await issues(
                name("a", transcript, known, { quote: "I am the walrus" }),
            ),
        ).toEqual(["quote_not_found"]);
        expect(
            await issues(name("a", transcript, known, { revision: 1 })),
        ).toEqual(["transcript_changed"]);
        expect(
            await issues(name("a", transcript, known, { label: "speaker_7" })),
        ).toEqual(["speaker_not_found"]);
        expect(await issues(name("a", transcript, { id: bobs }))).toEqual([
            "person_not_found",
        ]);
        expect(
            await issues(name("a", transcript, { name: "jitka dvorakova" })),
        ).toEqual(["person_exists"]);
        expect(await issues(name("a", transcript, { name: "Jitka" }))).toEqual([
            "invalid_name",
        ]);
        expect(await issues(name("theirs", transcript, known))).toEqual([
            "recording_not_found",
        ]);
        expect(
            await issues(
                name("a", transcript, known),
                name("a", transcript, { name: "Petr Malý" }),
            ),
        ).toEqual(["claimed_twice"]);
        await attributeSpeaker(db(), {
            userId: ALICE,
            transcriptionId: transcript,
            label: "speaker_0",
            personId: jitka,
        });
        expect(await issues(name("a", transcript, known))).toEqual([
            "already_named",
        ]);
    });

    it("makes one new person for all they speak in, renamed meanwhile too", async () => {
        const [a, b, c] = [await talk("a"), await talk("b"), await talk("c")];
        const id = await propose(
            name("a", a, { name: JITKA }),
            name("b", b, { name: JITKA }),
            name("c", c, { name: JITKA }),
        );
        expect((await views())[0]?.person).toEqual({
            name: JITKA,
            isNew: true,
        });
        expect(await Promise.all([apply(id, 0), apply(id, 1)])).toEqual([
            ["applied"],
            ["applied"],
        ]);
        const [made, ...others] = await peopleCalled(JITKA);
        expect(others).toEqual([]);
        await db()
            .update(people)
            .set({ displayName: encryptText("Jitka Malá") })
            .where(eq(people.id, made?.id ?? ""));
        expect(await apply(id, 2)).toEqual(["applied"]);
        expect((await speakerOf(c))[0]?.personId).toBe(made?.id);
        expect((await views())[2]?.person.name).toBe("Jitka Malá");
    });

    it("makes one person for two proposals applied at once", async () => {
        const [a, b] = [await talk("a"), await talk("b")];
        const first = await propose(name("a", a, { name: JITKA }));
        const second = await propose(name("b", b, { name: JITKA }));
        expect(await Promise.all([apply(first), apply(second)])).toEqual([
            ["applied"],
            ["applied"],
        ]);
        expect(await peopleCalled(JITKA)).toHaveLength(1);
    });

    it("names who the person it made was merged into", async () => {
        const [a, b] = [await talk("a"), await talk("b")];
        const id = await propose(
            name("a", a, { name: JITKA }),
            name("b", b, { name: JITKA }),
        );
        await apply(id, 0);
        const [made] = await peopleCalled(JITKA);
        const kept = await insertPerson(db(), orgUserId, "Jitka Malá");
        await db()
            .update(people)
            .set({ mergedIntoId: kept })
            .where(eq(people.id, made?.id ?? ""));
        await shareRecording(db(), "b", orgUserId);
        expect((await views())[1]?.person).toEqual({
            name: "Jitka Malá",
            isNew: false,
        });
        expect(await apply(id, 1)).toEqual(["applied"]);
        expect((await speakerOf(b))[0]?.personId).toBe(kept);
    });

    it("takes somebody of that name who is there by now, unless there are two", async () => {
        const [a, b] = [await talk("a"), await talk("b")];
        const id = await propose(
            name("a", a, { name: JITKA }),
            name("b", b, { name: "Petr Malý" }),
        );
        const jitka = await insertPerson(db(), ALICE, JITKA);
        await insertPerson(db(), ALICE, "Petr Malý");
        await insertPerson(db(), orgUserId, "Petr Malý");
        expect(await apply(id, 0, 1)).toEqual(["applied", "stale:conflict"]);
        expect((await speakerOf(a))[0]?.personId).toBe(jitka);
        expect(await speakerOf(b)).toEqual([]);
    });

    it("does not apply what is out of date", async () => {
        const ids = ["a", "b", "c"];
        const [a = "", b = "", c = ""] = await Promise.all(
            ids.map((id) => talk(id)),
        );
        const jitka = await insertPerson(db(), ALICE, JITKA);
        const petr = await insertPerson(db(), ALICE, "Petr Malý");
        const id = await propose(
            name("a", a, { id: jitka }),
            name("b", b, { id: jitka }),
            name("c", c, { id: jitka }),
        );
        await db()
            .update(transcriptions)
            .set({ revision: 1 })
            .where(eq(transcriptions.id, a));
        await attributeSpeaker(db(), {
            userId: ALICE,
            transcriptionId: b,
            label: "speaker_0",
            personId: petr,
        });
        // A guess of the app is no answer.
        await attributeSpeaker(db(), {
            userId: ALICE,
            transcriptionId: c,
            label: "speaker_0",
            personId: petr,
            status: "suggested",
        });
        expect(await apply(id, 0, 1, 2)).toEqual([
            "stale:changed",
            "stale:changed",
            "applied",
        ]);
    });

    it("asks for a fresh look before it replaces an answer", async () => {
        const transcript = await talk("a");
        const jitka = await insertPerson(db(), ALICE, JITKA);
        const petr = await insertPerson(db(), ALICE, "Petr Malý");
        await attributeSpeaker(db(), {
            userId: ALICE,
            transcriptionId: transcript,
            label: "speaker_0",
            personId: petr,
        });
        const id = await propose(name("a", transcript, { id: jitka }));
        const [view] = await views();
        expect(view?.speaker.name).toBe("Petr Malý");
        expect(view && isHarmlessRecordingChange(view)).toBe(false);
        expect(await apply(id)).toEqual(["applied"]);
        expect((await speakerOf(transcript))[0]?.personId).toBe(jitka);
    });

    it("names only the Organization's people in what it shares, and adds a new one there", async () => {
        const [a, b] = [await talk("a"), await talk("b")];
        const jitka = await insertPerson(db(), ALICE, JITKA);
        const id = await propose(name("a", a, { id: jitka }));
        await shareRecording(db(), "a", orgUserId);
        expect(await apply(id)).toEqual(["stale:conflict"]);
        expect(await speakerOf(a)).toEqual([]);

        expect(await issues(name("a", a, { id: jitka }))).toEqual([
            "private_person",
        ]);
        await shareRecording(db(), "b", orgUserId);
        const shared = await propose(name("b", b, { name: "Petr Malý" }));
        const view = (await views()).find(({ state }) => state === "open");
        expect(view && isHarmlessRecordingChange(view)).toBe(false);
        expect(await apply(shared)).toEqual(["applied"]);
        expect(await peopleCalled("Petr Malý")).toMatchObject([
            { userId: orgUserId, createdByUserId: ALICE },
        ]);
    });

    it("says when naming may let a recording be shared", async () => {
        const transcript = await talk("a");
        const [root] = await db()
            .select({ id: recordingFolders.id })
            .from(recordingFolders)
            .where(eq(recordingFolders.userId, orgUserId));
        await db()
            .insert(mailPendingShares)
            .values({ itemId: "a", userId: ALICE, folderId: root?.id ?? "" });
        await propose(name("a", transcript, { name: JITKA }));
        const [view] = await views();
        expect(view?.waitsToBeShared).toBe(true);
        expect(view && isHarmlessRecordingChange(view)).toBe(false);
    });

    it("forgets an erased person, and never makes them again", async () => {
        const [a, b, c] = [await talk("a"), await talk("b"), await talk("c")];
        const jitka = await insertPerson(db(), ALICE, "Jitka Malá");
        const known = await propose(name("a", a, { id: jitka }));
        const fresh = await propose(
            name("b", b, { name: JITKA }),
            name("c", c, { name: JITKA }),
        );
        await deletePerson(ALICE, jitka);
        expect(await apply(known)).toEqual(["stale:gone"]);
        expect(await apply(fresh, 0)).toEqual(["applied"]);
        const [made] = await peopleCalled(JITKA);
        await deletePerson(ALICE, made?.id ?? "");
        expect(await apply(fresh, 1)).toEqual(["stale:gone"]);
        expect(await peopleCalled(JITKA)).toEqual([]);
        expect(await storedText()).not.toMatch(/Jitka|Dvořák|Introduces/);
        expect((await views()).map(({ person }) => person.name)).toEqual([
            null,
            null,
            null,
        ]);
    });

    it("stores nothing about somebody deleted while it was checked", async () => {
        const transcript = await talk("a");
        const jitka = await insertPerson(db(), ALICE, JITKA);
        let release = () => {};
        const held = new Promise<void>((resolve) => {
            release = resolve;
        });
        let locked = () => {};
        const ready = new Promise<void>((resolve) => {
            locked = resolve;
        });
        const deleting = db().transaction(async (tx) => {
            await lockOrgPeople(tx as never);
            locked();
            await held;
            await tx.delete(people).where(eq(people.id, jitka));
        });
        await ready;
        const proposing = propose(name("a", transcript, { id: jitka })).then(
            () => null,
            (thrown: unknown) => thrown,
        );
        await new Promise((resolve) => setTimeout(resolve, 300));
        release();
        await deleting;
        expect(await proposing).toMatchObject({ statusCode: 409 });
        expect(await db().select().from(recordingChangeProposals)).toEqual([]);
    });

    it("forgets what a person was called when it was proposed", async () => {
        const transcript = await talk("a");
        const [b, c] = [await talk("b"), await talk("c")];
        const { id } = await proposeRecordingChanges({
            userId: ALICE,
            clientId: null,
            title: `Name ${JITKA}`,
            changes: [name("a", transcript, { name: JITKA })],
        });
        await propose(name("b", b, { name: JITKA }));
        await apply(id);
        const [known] = await peopleCalled(JITKA);
        await proposeRecordingChanges({
            userId: ALICE,
            clientId: null,
            title: `Speaker 0 is ${JITKA}`,
            changes: [name("c", c, { id: known?.id ?? "" })],
        });
        const [made] = await peopleCalled(JITKA);
        await db()
            .update(people)
            .set({ displayName: encryptText("Hana Malá") })
            .where(eq(people.id, made?.id ?? ""));
        await deletePerson(ALICE, made?.id ?? "");
        expect(await storedText()).not.toMatch(/Jitka/);
    });

    it("deletes a person beside a recording with a task of theirs", async () => {
        const jitka = await insertPerson(db(), orgUserId, JITKA);
        const ids = ["a", "b", "c", "d", "e", "f"];
        for (const id of ids) {
            const transcript = await talk(id);
            const theirs = ids.indexOf(id) % 2 === 0;
            const taskId = await insertTask(db(), {
                userId: ALICE,
                recordingId: id,
                text: "Call back",
                assigneePersonId: theirs ? jitka : null,
            });
            // Heard in the same recording: the task may be theirs.
            await db()
                .insert(taskUpdateProposals)
                .values({
                    taskId,
                    itemId: id,
                    userId: ALICE,
                    kind: "assignee",
                    proposedAssigneePersonId: jitka,
                } as typeof taskUpdateProposals.$inferInsert);
            await propose(name(id, transcript, { id: jitka }));
        }
        await Promise.all([
            deletePerson(orgUserId, jitka),
            ...ids.map(async (id) => {
                const response = await DELETE(
                    new Request(`https://x.test/api/recordings/${id}`, {
                        method: "DELETE",
                    }),
                    { params: Promise.resolve({ id }) },
                );
                expect(response.status).toBe(200);
            }),
        ]);
        expect(await storedText()).not.toMatch(/Jitka/);
    });

    it("says that a person made privately is added to the Organization too", async () => {
        const [a, b] = [await talk("a"), await talk("b")];
        const id = await propose(
            name("a", a, { name: JITKA }),
            name("b", b, { name: JITKA }),
        );
        await apply(id, 0);
        await shareRecording(db(), "b", orgUserId);
        expect((await views())[1]?.person).toEqual({
            name: JITKA,
            isNew: true,
        });
        expect(await apply(id, 1)).toEqual(["applied"]);
        expect(
            (await peopleCalled(JITKA)).map(({ userId }) => userId).sort(),
        ).toEqual([ALICE, orgUserId].sort());
    });

    it("forgets a person of the Organization in everyone's proposals", async () => {
        const transcript = await talk("a");
        const jitka = await insertPerson(db(), orgUserId, JITKA);
        await propose(name("a", transcript, { id: jitka }));
        await deletePerson(orgUserId, jitka);
        expect(await storedText()).not.toMatch(/Jitka/);
        expect((await views())[0]).toMatchObject({
            state: "stale",
            staleReason: "gone",
            quote: null,
        });
    });

    it("forgets the words of a transcript that is gone", async () => {
        const transcript = await talk("a");
        await propose(name("a", transcript, { name: JITKA }));
        await deleteTranscriptsForRecording(
            "a",
            ALICE,
            { isOrg: false, orgUserId },
            new Date(),
        );
        expect(await storedText()).not.toMatch(/Jitka|Introduces/);
        expect((await views())[0]?.staleReason).toBe("gone");
    });

    it("comes back from a backup as history", async () => {
        const transcript = await talk("a");
        const jitka = await insertPerson(db(), ALICE, JITKA);
        await propose(name("a", transcript, { id: jitka }));
        const archive = await collectRecordingProposals(ALICE);
        await db().delete(recordingChangeProposals);
        const moved: Record<string, string> = { [jitka]: "other-person" };
        await db().transaction((tx) =>
            restoreRecordingProposalsInTx(
                tx,
                ALICE,
                archive,
                (id) => moved[id] ?? id,
            ),
        );
        expect(await storedText()).toContain("other-person");
        expect((await views())[0]).toMatchObject({
            staleReason: "restored",
            quote: { text: SAID },
        });
    });

    it("works over MCP from the list of speakers to the decision", async () => {
        await talk("a");
        const call = client("recordings:organize", "transcripts:read");
        const listed = (await call("list_recording_speakers", {
            recording_id: "a",
        })) as { transcript: string; speakers: unknown[] };
        expect(listed.speakers).toEqual([
            {
                speaker: "speaker_0",
                shown_as: "Speaker 0",
                state: "open",
                person_id: null,
                turns: 1,
                first_ms: 1_000,
                spoken_ms: 3_000,
            },
            expect.objectContaining({ speaker: "speaker_1" }),
        ]);
        const change = {
            op: "name_speaker",
            recording_id: "a",
            transcript: listed.transcript,
            speaker: "speaker_0",
            person: { new_name: JITKA },
            quote: SAID,
        };
        const proposed = (await call("propose_recording_changes", {
            title: `Speaker 0 is ${JITKA}`,
            changes: [change],
        })) as { id: string; changes: unknown[] };
        expect(proposed.changes).toEqual([
            {
                index: 0,
                effects: [expect.stringContaining(`Adds ${JITKA}`)],
                needs_consent_to_effects: false,
            },
        ]);
        expect(
            await call("list_recording_proposals", { state: "open" }),
        ).toMatchObject({
            proposals: [
                {
                    changes: [
                        {
                            speaker: {
                                shown_as: "Speaker 0",
                                person: JITKA,
                                quote: SAID,
                                quote_ms: 1_000,
                            },
                        },
                    ],
                },
            ],
        });

        // Without the permission to read transcripts, nothing of one is told.
        const blind = client("recordings:organize");
        await expect(
            blind("list_recording_speakers", { recording_id: "a" }),
        ).rejects.toMatchObject({ outcome: "denied" });
        await expect(
            blind("propose_recording_changes", {
                title: "Guess",
                changes: [{ ...change, quote: "Is this said here" }],
            }),
        ).rejects.toMatchObject({ outcome: "denied" });
        const seen = JSON.stringify(
            await blind("list_recording_proposals", { state: "open" }),
        );
        expect(seen).not.toMatch(/Jitka|speaker_0|Speaker 0/);
        const decision = {
            proposal_id: proposed.id,
            decision: "apply",
            changes: [0],
            explicit_user_consent: true,
        };
        await expect(
            blind("decide_recording_changes", decision),
        ).rejects.toMatchObject({ outcome: "denied" });

        expect(await call("decide_recording_changes", decision)).toMatchObject({
            decided: [{ index: 0, state: "applied" }],
        });
        expect(
            await call("list_recording_speakers", { recording_id: "a" }),
        ).toMatchObject({
            speakers: [{ shown_as: JITKA, state: "named" }, { state: "open" }],
        });
    });
});
