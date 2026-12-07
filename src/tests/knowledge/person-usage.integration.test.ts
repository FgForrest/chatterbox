import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { GET } from "@/app/api/people/[id]/usage/route";
import {
    knowledgeFacts,
    people,
    recordingFolderAssignments,
    recordingFolders,
    recordingTasks,
    taskUpdateProposals,
    transcriptions,
    transcriptSpeakers,
    userAccessStates,
    users,
} from "@/db/schema";
import { encryptText } from "@/lib/encryption/fields";
import { lookupHash } from "@/lib/knowledge/lookup-hash";
import {
    createMigratedTestDatabase,
    getTestDatabaseUrl,
    type TestPostgresDatabase,
} from "@/tests/integration/postgres";
import { insertRecording } from "@/tests/mcp/fixtures";

const { dbRef, dbProxy, testEnv } = vi.hoisted(() => {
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
        testEnv: {
            IS_HOSTED: false,
            SELF_HOST_MODE: "shared",
            ORG_ACCOUNT_EMAIL: "org@example.test",
            ORG_ACCOUNT_PASSWORD: "test-password",
            OIDC_ISSUER_URL: "https://identity.example.test/realms/test",
            OIDC_CLIENT_ID: "chatterbox",
            OIDC_CLIENT_SECRET: "test-secret",
            AUTHZ_MODE: "idp" as "idp" | "local",
            AUTHZ_VERIFICATION_MAX_AGE: 1800,
            BETTER_AUTH_SECRET: "test-person-usage-lookup-secret",
            ENCRYPTION_KEY:
                "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
        },
    };
});

vi.mock("@/db", () => ({ db: dbProxy }));
vi.mock("@/lib/env", () => ({ env: testEnv }));
vi.mock("@/lib/auth-server", () => ({
    requireApiSession: async (request: Request) => ({
        user: { id: request.headers.get("x-test-user") },
    }),
}));
vi.mock("@/lib/posthog-server", () => ({ captureServerException: vi.fn() }));

const testDatabaseUrl = getTestDatabaseUrl();
const subject = "org-person";
const colleague = "private-colleague";
const privateItem = "private-recording";
const privateTitle = "Confidential inventory";
const privateTask = "private-task";
const privateTaskText = "Check inventory at Acme";
const privateFactText = "Internal coordinator";
const privatePerson = "private-person";

function usage(actorId: string, id = subject) {
    return GET(
        new Request(`http://localhost/api/people/${id}/usage`, {
            headers: { "x-test-user": actorId },
        }),
        { params: Promise.resolve({ id }) },
    );
}

describe.skipIf(!testDatabaseUrl)("person erasure usage", () => {
    let database: TestPostgresDatabase;

    beforeAll(async () => {
        database = await createMigratedTestDatabase(
            testDatabaseUrl ?? "",
            "person_usage",
        );
        const { db } = database;
        dbRef.current = db as unknown as Record<PropertyKey, unknown>;

        await db.insert(users).values([
            { id: "org", email: testEnv.ORG_ACCOUNT_EMAIL, role: "org" },
            { id: "curator", email: "curator@example.test" },
            { id: colleague, email: "member@example.test" },
        ]);
        await db.insert(userAccessStates).values(
            ["curator", colleague].map((userId) => ({
                userId,
                issuer: testEnv.OIDC_ISSUER_URL,
                subject: userId,
                capabilities:
                    userId === "curator" ? ["use", "org.curate"] : ["use"],
                verifiedAt: new Date(),
                source: "login" as const,
            })),
        );
        await db.insert(people).values([
            {
                id: subject,
                userId: "org",
                displayName: encryptText("Jitka Dvořáková"),
            },
            {
                id: privatePerson,
                userId: colleague,
                displayName: encryptText("Eva Malá"),
            },
        ]);

        const sharedItem = "shared-recording";
        const suggestedItem = "suggested-recording";
        const rejectedItem = "rejected-recording";
        const trashedItem = "trashed-recording";
        for (const id of [
            sharedItem,
            privateItem,
            suggestedItem,
            rejectedItem,
            trashedItem,
        ]) {
            await insertRecording(db, {
                id,
                userId: colleague,
                title: id === privateItem ? privateTitle : undefined,
                deletedAt:
                    id === trashedItem
                        ? new Date("2026-09-02T10:00:00Z")
                        : null,
            });
        }
        await db.insert(recordingFolders).values({
            id: "org-folder",
            userId: "org",
            name: encryptText("Shared"),
            nameHash: lookupHash("Shared"),
        });
        await db.insert(recordingFolderAssignments).values({
            userId: "org",
            itemId: sharedItem,
            folderId: "org-folder",
        });

        const transcripts = [
            {
                id: "shared-transcript",
                recordingId: sharedItem,
                source: "riffado",
            },
            {
                id: "shared-alternate",
                recordingId: sharedItem,
                source: "plaud",
            },
            {
                id: "private-transcript",
                recordingId: privateItem,
                source: "riffado",
            },
            {
                id: "suggested-transcript",
                recordingId: suggestedItem,
                source: "riffado",
            },
            {
                id: "rejected-transcript",
                recordingId: rejectedItem,
                source: "riffado",
            },
            {
                id: "trashed-transcript",
                recordingId: trashedItem,
                source: "riffado",
            },
        ] as const;
        await db.insert(transcriptions).values(
            transcripts.map((row) => ({
                ...row,
                userId: colleague,
                text: encryptText("Sample transcript"),
                provider: "test",
                model: "test",
            })),
        );
        await db.insert(transcriptSpeakers).values(
            transcripts.map<typeof transcriptSpeakers.$inferInsert>(
                ({ id }) => ({
                    transcriptionId: id,
                    userId: colleague,
                    label: "speaker_0",
                    personId: subject,
                    source: "user",
                    status:
                        id === "suggested-transcript"
                            ? "suggested"
                            : id === "rejected-transcript"
                              ? "rejected"
                              : "confirmed",
                }),
            ),
        );
        await db.insert(transcriptSpeakers).values({
            transcriptionId: "private-transcript",
            userId: colleague,
            label: "speaker_1",
            personId: subject,
            source: "user",
            status: "confirmed",
        });

        await db.insert(recordingTasks).values([
            {
                id: "direct-task",
                userId: "curator",
                source: "direct",
                status: "open",
                assigneePersonId: subject,
                text: encryptText("Review plan"),
            },
            {
                id: privateTask,
                userId: colleague,
                itemId: privateItem,
                source: "riffado",
                status: "proposed",
                assigneePersonId: subject,
                text: encryptText(privateTaskText),
            },
            {
                id: "done-task",
                userId: colleague,
                itemId: privateItem,
                source: "manual",
                status: "done",
                assigneePersonId: subject,
                text: encryptText("File plan"),
            },
            {
                id: "dropped-task",
                userId: colleague,
                itemId: privateItem,
                source: "manual",
                status: "dropped",
                assigneePersonId: subject,
                text: encryptText("Copy plan"),
            },
            {
                id: "trashed-task",
                userId: colleague,
                itemId: trashedItem,
                source: "manual",
                status: "open",
                assigneePersonId: subject,
                text: encryptText("Archive plan"),
            },
            {
                id: "own-task",
                userId: "curator",
                source: "personal",
                status: "open",
                text: encryptText("Review notes"),
            },
        ]);
        const states = [
            "awaiting_source_review",
            "awaiting_share",
            "awaiting_target_review",
            "applied",
            "rejected",
            "obsolete",
        ] as const;
        const taskIds = [
            privateTask,
            "done-task",
            "direct-task",
            "direct-task",
            "direct-task",
            "direct-task",
        ];
        await db.insert(taskUpdateProposals).values(
            states.map<typeof taskUpdateProposals.$inferInsert>(
                (state, index) => ({
                    id: `private-update-${state}`,
                    taskId: taskIds[index],
                    itemId: privateItem,
                    userId: colleague,
                    kind: "assignee",
                    state,
                    proposedAssigneePersonId: subject,
                }),
            ),
        );
        await db.insert(taskUpdateProposals).values({
            id: "trashed-task-update",
            taskId: "trashed-task",
            itemId: privateItem,
            userId: colleague,
            kind: "assignee",
            state: "awaiting_source_review",
            proposedAssigneePersonId: subject,
        });

        const subjectKey = `p:${subject}`;
        const privateKey = `p:${privatePerson}`;
        await db.insert(knowledgeFacts).values([
            {
                id: "current-role",
                userId: colleague,
                subjectPersonId: subject,
                subjectKey,
                relationKey: "has_role",
                objectKey: "l:current",
                objectLiteral: encryptText(privateFactText),
                origin: "manual",
            },
            {
                id: "incoming-fact",
                userId: colleague,
                subjectPersonId: privatePerson,
                subjectKey: privateKey,
                relationKey: "knows",
                objectPersonId: subject,
                objectKey: subjectKey,
                origin: "manual",
            },
            {
                id: "both-sides",
                userId: "org",
                subjectPersonId: subject,
                subjectKey,
                relationKey: "knows",
                objectPersonId: subject,
                objectKey: subjectKey,
                origin: "manual",
            },
        ]);
        await db.insert(knowledgeFacts).values({
            id: "old-role",
            userId: colleague,
            subjectPersonId: subject,
            subjectKey,
            relationKey: "has_role",
            objectKey: "l:old",
            objectLiteral: encryptText("Former coordinator"),
            origin: "manual",
            replacedByFactId: "current-role",
        });
    }, 120_000);

    afterAll(async () => {
        dbRef.current = null;
        await database?.dispose();
    }, 30_000);

    const totals = {
        openTasks: 2,
        otherTasks: 2,
        pendingTaskUpdates: 3,
        recordings: 2,
        currentFacts: 3,
    };

    it("counts live dependencies and itemless direct tasks without exposing details", async () => {
        const response = await usage("curator");
        expect(response.status).toBe(200);
        const body = await response.text();
        expect(JSON.parse(body)).toEqual({ usage: totals });
        for (const privateValue of [
            colleague,
            privateItem,
            privateTitle,
            privateTask,
            privateTaskText,
            "private-transcript",
            "private-update-",
            "current-role",
            privateFactText,
        ]) {
            expect(body).not.toContain(privateValue);
        }
    });

    it("refuses a member and a curator whose current access has been revoked", async () => {
        const memberResponse = await usage(colleague);
        expect(memberResponse.status).toBe(403);
        expect(await memberResponse.json()).not.toHaveProperty("usage");

        const { db } = database;
        await db
            .update(userAccessStates)
            .set({ capabilities: ["use"] })
            .where(eq(userAccessStates.userId, "curator"));
        try {
            const response = await usage("curator");
            expect(response.status).toBe(403);
            expect(await response.json()).not.toHaveProperty("usage");
        } finally {
            await db
                .update(userAccessStates)
                .set({ capabilities: ["use", "org.curate"] })
                .where(eq(userAccessStates.userId, "curator"));
        }
    });

    it("lets the organization account manage its person in local authorization mode", async () => {
        testEnv.AUTHZ_MODE = "local";
        try {
            const response = await usage("org");
            expect(response.status).toBe(200);
            expect(await response.json()).toEqual({ usage: totals });
        } finally {
            testEnv.AUTHZ_MODE = "idp";
        }
    });

    it("lets a private owner see usage and hides the person from a curator", async () => {
        const ownerResponse = await usage(colleague, privatePerson);
        expect(ownerResponse.status).toBe(200);
        expect(await ownerResponse.json()).toEqual({
            usage: {
                openTasks: 0,
                otherTasks: 0,
                pendingTaskUpdates: 0,
                recordings: 0,
                currentFacts: 1,
            },
        });

        const otherResponse = await usage("curator", privatePerson);
        expect(otherResponse.status).toBe(404);
        expect(await otherResponse.json()).not.toHaveProperty("usage");
    });
});
