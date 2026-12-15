/**
 * Curators of the Organization (AUTHZ_MODE=idp) through the real routes,
 * against a real Keycloak:
 *
 * - a curator changes a shared recording's speakers under their own
 *   identity: the new person is the Organization's, its creator the
 *   curator, never the organization account;
 * - the owner writes shared content in the Organization scope on either view;
 * - a non-owner member and an administrator without `org.curate` are refused;
 * - taking `org.curate` away through access management refuses the
 *   curator's next request, and a run queued before the change (a summary,
 *   a Learn run) re-checks at execution and writes nothing.
 *
 * Opt-in: `TEST_DATABASE_URL` and `KEYCLOAK_TEST_ISSUER`.
 */

import type { Readable } from "node:stream";
import { and, eq, isNull } from "drizzle-orm";
import unzipper from "unzipper";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
    aiEnhancements,
    chatterItems,
    exportJobs,
    knowledgeFactEvidence,
    knowledgeFacts,
    mailAddresses,
    mailMessages,
    people,
    recordingFolderAssignments,
    recordingFolders,
    restrictedFolderMembers,
    sessionIdpCredentials,
    transcriptions,
    transcriptSpeakers,
    users,
} from "@/db/schema";
import {
    decryptText,
    encryptJsonField,
    encryptText,
} from "@/lib/encryption/fields";
import { keycloakLogin } from "@/tests/authz/keycloak-login";
import {
    keycloakTestBase,
    provisionTestRealm,
    TEST_APP_URL,
    type TestRealm,
} from "@/tests/identity/keycloak-fixture";
import {
    createMigratedTestDatabase,
    getTestDatabaseUrl,
    type TestPostgresDatabase,
} from "@/tests/integration/postgres";
import {
    insertRecording,
    insertTranscript,
    shareRecording,
} from "@/tests/mcp/fixtures";

const REALM = "chb-curator-it";
const REC = "rec-curated";

const { dbProxy, dbRef, mockEnv, storage, upload } = vi.hoisted(() => {
    const ref: { current: Record<PropertyKey, unknown> | null } = {
        current: null,
    };
    const proxy = new Proxy(
        {},
        {
            get: (_target, property: string | symbol) => {
                const current = ref.current;
                if (!current)
                    throw new Error("test database was not initialized");
                const value = current[property];
                return typeof value === "function"
                    ? value.bind(current)
                    : value;
            },
        },
    );
    const issuer = process.env.KEYCLOAK_TEST_ISSUER
        ? `${new URL(process.env.KEYCLOAK_TEST_ISSUER).origin}/realms/chb-curator-it`
        : undefined;
    return {
        dbProxy: proxy,
        dbRef: ref,
        upload: { bytes: Buffer.alloc(0) },
        storage: {
            exists: vi.fn().mockResolvedValue(false),
            downloadFile: vi.fn(),
            uploadStream: vi.fn(),
            deleteFile: vi.fn().mockResolvedValue(undefined),
            getSignedUrl: vi
                .fn()
                .mockResolvedValue("https://example.test/backup.zip"),
        },
        mockEnv: {
            IS_HOSTED: false,
            BILLING_ENABLED: undefined as boolean | undefined,
            SELF_HOST_MODE: "shared" as "shared" | "local",
            ORG_ACCOUNT_EMAIL: "org@example.test" as string | undefined,
            ORG_ACCOUNT_PASSWORD: undefined as string | undefined,
            ORG_ACCOUNT_NAME: undefined as string | undefined,
            OIDC_ISSUER_URL: issuer,
            OIDC_CLIENT_ID: "chatterbox",
            OIDC_CLIENT_SECRET: "chatterbox-curator-secret",
            OIDC_PROVIDER_NAME: "Keycloak",
            OIDC_SCOPES: ["openid", "profile", "email"],
            OIDC_SESSION_MAX_AGE: 24 * 60 * 60,
            DISABLE_REGISTRATION: false,
            APP_URL: "http://localhost:3000",
            ENCRYPTION_KEY:
                "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
            BETTER_AUTH_SECRET: "test-secret-test-secret-test-secret-00",
            DATABASE_URL: "postgres://unused",
            KNOWLEDGE_MEMORY_MB: 64,
            MAIL_DOMAIN: "mail.example.test",
            MAIL_ADDRESS_HASH_SECRET: "test-mail-secret-test-mail-secret",
            AUTHZ_MODE: "idp" as "idp" | "local",
            IDENTITY_PROVIDER: "keycloak" as const,
            KEYCLOAK_ROLES_CLIENT: undefined as string | undefined,
            KEYCLOAK_GROUP_USE_ID: undefined as string | undefined,
            KEYCLOAK_GROUP_CURATE_ID: undefined as string | undefined,
            KEYCLOAK_GROUP_ACCESS_MANAGE_ID: undefined as string | undefined,
            KEYCLOAK_VERIFIER_CLIENT_ID: "chatterbox-verifier" as
                | string
                | undefined,
            KEYCLOAK_VERIFIER_CLIENT_SECRET: "chatterbox-curator-verifier" as
                | string
                | undefined,
            AUTHZ_VERIFICATION_MAX_AGE: 1800,
            AUTHZ_ADMIN_MAX_AUTH_AGE: 8 * 3600,
            MCP_AUDIENCE: undefined as string | undefined,
            MCP_SERVICE_CLIENTS: [] as string[],
        },
    };
});

vi.mock("@/db", () => ({ db: dbProxy, sqlClient: null }));
vi.mock("@/lib/env", () => ({ env: mockEnv }));
vi.mock("@/lib/posthog-server", () => ({
    captureServerEvent: vi.fn().mockResolvedValue(undefined),
    captureServerException: vi.fn(),
}));
vi.mock("@/lib/hosted/billing/cycle-close", () => ({
    closeCycleForUser: vi.fn().mockResolvedValue(undefined),
}));
vi.mock("@/lib/notifications/email", () => ({
    sendEmailChangeConfirm: vi.fn(),
    sendPasswordResetEmail: vi.fn(),
    sendVerifyEmail: vi.fn(),
    sendExportReadyEmail: vi.fn(),
}));
vi.mock("@/lib/folder-exports/jobs", () => ({
    enqueueExportPlansForUser: vi.fn().mockResolvedValue(undefined),
}));
vi.mock("@/lib/export/document-sidecars", () => ({
    refreshExistingRecordingSidecars: vi.fn().mockResolvedValue(undefined),
}));
vi.mock("@/lib/storage/factory", async (importOriginal) => ({
    ...(await importOriginal<Record<string, unknown>>()),
    backupStorageType: () => "s3",
    createBackupStorageProvider: () => storage,
    createMediaStorage: () => storage,
    createPlainStorage: () => storage,
}));

import {
    GET as accessDetailRoute,
    PATCH as changeAccessRoute,
} from "@/app/api/access/subjects/[subject]/route";
import { GET as downloadBackup } from "@/app/api/backup/[jobId]/download/route";
import { GET as pollBackup } from "@/app/api/backup/[jobId]/route";
import {
    GET as listBackups,
    POST as startBackup,
} from "@/app/api/backup/route";
import { POST as learnRoute } from "@/app/api/recordings/[id]/learn/route";
import {
    PUT as speakerChangeRoute,
    GET as speakersRoute,
} from "@/app/api/recordings/[id]/speakers/route";
import { auth } from "@/lib/auth";
import { loginRedirectPath } from "@/lib/auth/return-path";
import { tick as runBackupWorker } from "@/lib/export/worker";
import { ensureRootFolders } from "@/lib/folders/folders";
import { adminPath } from "@/lib/identity/providers/keycloak/http";
import { mayStillRun } from "@/lib/learn/learn-job-handler";
import { localPartHash } from "@/lib/mail/hash";
import { sendExportReadyEmail } from "@/lib/notifications/email";
import { ensureOrgAccount } from "@/lib/org/account";
import { generateSummaryForRecording } from "@/lib/summary/generate-summary";
import {
    upsertEnhancement,
    upsertTranscription,
} from "@/lib/transcription/persist";

const testDatabaseUrl = getTestDatabaseUrl();
const describeWithKeycloak =
    testDatabaseUrl && keycloakTestBase() ? describe : describe.skip;

const TURNS = [
    { speaker: "speaker_0", startMs: 0, endMs: 4000, text: "Hello everyone." },
    { speaker: "speaker_1", startMs: 4000, endMs: 9000, text: "Thanks, hi." },
];

describeWithKeycloak("curators of the Organization (Keycloak)", () => {
    let database: TestPostgresDatabase | null = null;
    let realm: TestRealm;
    let orgUserId = "";
    const cookies: Record<string, string> = {};

    function db() {
        if (!database) throw new Error("test database was not initialized");
        return database.db;
    }

    async function userId(username: string): Promise<string> {
        const [row] = await db()
            .select({ id: users.id })
            .from(users)
            .where(eq(users.email, `${username}@example.test`))
            .limit(1);
        if (!row) throw new Error(`no local user ${username}`);
        return row.id;
    }

    function recordingRequest(
        as: string,
        path: string,
        init: RequestInit = {},
    ) {
        return new Request(`${TEST_APP_URL}${path}`, {
            ...init,
            headers: {
                cookie: cookies[as] ?? "",
                "content-type": "application/json",
                origin: TEST_APP_URL,
            },
        });
    }

    const params = { params: Promise.resolve({ id: REC }) };

    async function seen(as: string) {
        const response = await speakersRoute(
            recordingRequest(as, `/api/recordings/${REC}/speakers?view=org`),
            params,
        );
        expect(response.status).toBe(200);
        return (await response.json()) as {
            transcriptionId: string;
            revision: number;
        };
    }

    async function nameSpeaker(as: string, label: string, displayName: string) {
        const version = await seen("cora");
        return speakerChangeRoute(
            recordingRequest(as, `/api/recordings/${REC}/speakers?view=org`, {
                method: "PUT",
                body: JSON.stringify({ ...version, label, displayName }),
            }),
            params,
        );
    }

    async function removeCurator(username: string) {
        const subject = realm.people[username]?.id ?? "";
        const params = { params: Promise.resolve({ subject }) };
        const path = `/api/access/subjects/${subject}`;
        const detail = await accessDetailRoute(
            recordingRequest("adam", path),
            params,
        );
        const { access } = (await detail.json()) as {
            access: { revision: string };
        };
        const change = await changeAccessRoute(
            recordingRequest("adam", path, {
                method: "PATCH",
                body: JSON.stringify({
                    remove: ["org.curate"],
                    revision: access.revision,
                }),
            }),
            params,
        );
        expect(change.status).toBe(200);
    }

    beforeAll(async () => {
        realm = await provisionTestRealm(
            "curator",
            {
                olga: ["use"],
                cora: ["use", "org.curate"],
                archivist: ["use", "org.curate"],
                mia: ["use"],
                adam: ["use", "access.manage"],
            },
            {
                realmName: REALM,
                secrets: {
                    chatterbox: "chatterbox-curator-secret",
                    "chatterbox-verifier": "chatterbox-curator-verifier",
                },
            },
        );
        mockEnv.KEYCLOAK_GROUP_USE_ID = realm.groupIds.use;
        mockEnv.KEYCLOAK_GROUP_CURATE_ID = realm.groupIds["org.curate"];
        mockEnv.KEYCLOAK_GROUP_ACCESS_MANAGE_ID =
            realm.groupIds["access.manage"];
        database = await createMigratedTestDatabase(
            testDatabaseUrl ?? "",
            "curator",
        );
        dbRef.current = database.db as unknown as Record<PropertyKey, unknown>;
        orgUserId = (await ensureOrgAccount()) ?? "";
        for (const username of Object.keys(realm.people)) {
            const person = realm.people[username];
            if (!person) continue;
            const { location, cookie } = await keycloakLogin(
                auth.handler,
                person,
            );
            expect(location).toBe("/dashboard");
            cookies[username] = cookie;
        }
        const owner = await userId("olga");
        await ensureRootFolders(owner);
        await insertRecording(db(), { id: REC, userId: owner });
        await db()
            .insert(transcriptions)
            .values({
                recordingId: REC,
                userId: owner,
                text: encryptText(
                    TURNS.map((t) => `${t.speaker}: ${t.text}`).join("\n"),
                ),
                turns: encryptJsonField(TURNS),
                provider: "elevenlabs",
                model: "scribe_v1",
                source: "riffado",
            });
        await shareRecording(db(), REC, orgUserId);
    }, 240_000);

    afterAll(async () => {
        dbRef.current = null;
        await database?.dispose();
        await realm?.dispose();
    }, 60_000);

    it("lets a curator name a speaker on the Organization view, as themselves", async () => {
        const response = await nameSpeaker("cora", "speaker_0", "Nora Novak");
        expect(response.status).toBe(200);
        const curator = await userId("cora");
        const created = (
            await db().select().from(people).where(eq(people.userId, orgUserId))
        ).find((row) => decryptText(row.displayName) === "Nora Novak");
        expect(created).toMatchObject({
            userId: orgUserId,
            createdByUserId: curator,
        });
        const [speaker] = await db()
            .select()
            .from(transcriptSpeakers)
            .where(
                and(
                    eq(transcriptSpeakers.label, "speaker_0"),
                    eq(transcriptSpeakers.personId, created?.id ?? ""),
                ),
            );
        expect(speaker).toMatchObject({
            status: "confirmed",
            confirmedByUserId: curator,
        });
        expect(speaker?.confirmedByUserId).not.toBe(orgUserId);
    });

    it.each([
        ["a member", "mia"],
        ["an administrator without curation", "adam"],
    ])("refuses %s on the Organization view", async (_label, as) => {
        const response = await nameSpeaker(as, "speaker_1", "Someone");
        expect(response.status).toBe(403);
    });

    it.each([
        "org",
        "private",
    ] as const)("lets the owner name a speaker in the Organization scope from the %s view (#221)", async (view) => {
        const owner = await userId("olga");
        const displayName = `Owner ${view}`;
        const version = await seen("cora");
        const response = await speakerChangeRoute(
            recordingRequest(
                "olga",
                `/api/recordings/${REC}/speakers?view=${view}`,
                {
                    method: "PUT",
                    body: JSON.stringify({
                        ...version,
                        label: "speaker_1",
                        displayName,
                    }),
                },
            ),
            params,
        );
        expect(response.status).toBe(200);
        const created = (
            await db().select().from(people).where(eq(people.userId, orgUserId))
        ).find((row) => decryptText(row.displayName) === displayName);
        expect(created).toMatchObject({
            userId: orgUserId,
            createdByUserId: owner,
        });
        const [speaker] = await db()
            .select()
            .from(transcriptSpeakers)
            .where(
                and(
                    eq(transcriptSpeakers.label, "speaker_1"),
                    eq(transcriptSpeakers.personId, created?.id ?? ""),
                ),
            );
        expect(speaker).toMatchObject({
            status: "confirmed",
            confirmedByUserId: owner,
        });
    });

    it.each([
        ["a member", "mia"],
        ["an administrator without curation", "adam"],
    ])("refuses %s on the private view while it is shared", async (_label, as) => {
        const version = await seen("cora");
        const response = await speakerChangeRoute(
            recordingRequest(
                as,
                `/api/recordings/${REC}/speakers?view=private`,
                {
                    method: "PUT",
                    body: JSON.stringify({
                        ...version,
                        label: "speaker_1",
                        displayName: "Someone",
                    }),
                },
            ),
            params,
        );
        expect(response.status).toBe(404);
    });

    it("authorizes a curator's Learn run and refuses a member's", async () => {
        const curator = await learnRoute(
            recordingRequest("cora", `/api/recordings/${REC}/learn?view=org`, {
                method: "POST",
            }),
            params,
        );
        expect(curator.status).toBe(400);
        expect(await curator.json()).toMatchObject({
            code: "AI_PROVIDER_NOT_CONFIGURED",
        });
        const member = await learnRoute(
            recordingRequest("mia", `/api/recordings/${REC}/learn?view=org`, {
                method: "POST",
            }),
            params,
        );
        expect(member.status).toBe(403);
    });

    it("builds a published Organization archive with access shared by current curators", async () => {
        const owner = await userId("olga");
        const requester = await userId("archivist");
        const [root] = await db()
            .select({ id: recordingFolders.id })
            .from(recordingFolders)
            .where(
                and(
                    eq(recordingFolders.userId, orgUserId),
                    isNull(recordingFolders.parentId),
                ),
            );
        const [restricted, restricting] = await db()
            .insert(recordingFolders)
            .values([
                {
                    userId: orgUserId,
                    parentId: root.id,
                    name: encryptText("Restricted marker"),
                    nameHash: "a".repeat(64),
                    restrictedAt: new Date(),
                },
                {
                    userId: orgUserId,
                    parentId: root.id,
                    name: encryptText("Restriction in progress"),
                    nameHash: "b".repeat(64),
                    restrictingAt: new Date(),
                },
            ])
            .returning({ id: recordingFolders.id });
        await db().insert(restrictedFolderMembers).values({
            folderId: restricted.id,
            userId: owner,
            role: "manager",
        });
        await insertRecording(db(), {
            id: "restricted-member-recording",
            userId: owner,
        });
        await insertRecording(db(), {
            id: "restricted-account-recording",
            userId: orgUserId,
        });
        await insertRecording(db(), {
            id: "unpublished-account-recording",
            userId: orgUserId,
        });
        await insertRecording(db(), {
            id: "restricting-recording",
            userId: orgUserId,
        });
        const restrictedTranscript = await insertTranscript(
            db(),
            "restricted-account-recording",
            orgUserId,
            { text: "Restricted transcript marker" },
        );
        const personId = "almanac-person";
        await db()
            .insert(people)
            .values({
                id: personId,
                userId: orgUserId,
                displayName: encryptText("Published person"),
                notes: encryptText("Private Organization note"),
            });
        const [restrictedFact] = await db()
            .insert(knowledgeFacts)
            .values([
                {
                    userId: orgUserId,
                    subjectPersonId: personId,
                    subjectKey: `p:${personId}`,
                    relationKey: "role",
                    objectKey: "l:private",
                    objectLiteral: encryptText("Restricted fact marker"),
                    origin: "recording",
                },
                {
                    userId: orgUserId,
                    subjectPersonId: personId,
                    subjectKey: `p:${personId}`,
                    relationKey: "role",
                    objectKey: "l:public",
                    objectLiteral: encryptText("Published manual fact"),
                    origin: "manual",
                },
            ])
            .returning({ id: knowledgeFacts.id });
        await db()
            .insert(knowledgeFactEvidence)
            .values({
                factId: restrictedFact.id,
                userId: orgUserId,
                itemId: "restricted-account-recording",
                transcriptionId: restrictedTranscript,
                transcriptRevision: 0,
                startMs: 0,
                endMs: 500,
                quote: encryptText("Restricted evidence marker"),
            });
        await db()
            .insert(recordingFolderAssignments)
            .values([
                {
                    itemId: REC,
                    userId: owner,
                    folderId: restricted.id,
                    withheld: true,
                },
                {
                    itemId: "restricted-member-recording",
                    userId: owner,
                    folderId: restricted.id,
                    withheld: true,
                },
                {
                    itemId: "restricted-account-recording",
                    userId: orgUserId,
                    folderId: restricted.id,
                    withheld: true,
                },
                {
                    itemId: "restricting-recording",
                    userId: orgUserId,
                    folderId: restricting.id,
                },
            ]);
        const mailId = "published-mail";
        const localPart = "inbox.secret-token";
        const secret = `${localPart}@mail.example.test`;
        const [mailbox] = await db()
            .insert(mailAddresses)
            .values({
                namespaceUserId: owner,
                localPart: encryptText("inbox"),
                localPartHash: localPartHash("inbox"),
                kind: "mailbox",
            })
            .returning({ id: mailAddresses.id });
        await db()
            .insert(mailAddresses)
            .values({
                namespaceUserId: owner,
                localPart: encryptText(localPart),
                localPartHash: localPartHash(localPart),
                kind: "secret",
                baseAddressId: mailbox.id,
            });
        await db()
            .insert(chatterItems)
            .values({
                id: mailId,
                userId: owner,
                kind: "mail",
                title: encryptText(`Send a note to ${secret}`),
                occurredAt: new Date(),
            });
        await db()
            .insert(mailMessages)
            .values({
                id: mailId,
                userId: owner,
                rawHash: "c".repeat(64),
                receivedAt: new Date(),
                sizeBytes: 120,
                rawStoragePath: "test/raw.eml",
                auth: encryptJsonField({}),
                senderVerified: true,
            });
        await db().insert(recordingFolderAssignments).values({
            itemId: mailId,
            userId: owner,
            folderId: root.id,
        });
        const [fullAccount] = await db()
            .insert(exportJobs)
            .values({
                userId: orgUserId,
                status: "processing",
            })
            .returning();

        const start = (as: string) =>
            startBackup(
                recordingRequest(as, "/api/backup?view=org", {
                    method: "POST",
                }),
            );
        const list = (as: string) =>
            listBackups(recordingRequest(as, "/api/backup?view=org"));
        const poll = (as: string, jobId: string) =>
            pollBackup(recordingRequest(as, `/api/backup/${jobId}`), {
                params: Promise.resolve({ jobId }),
            });
        const download = (as: string, jobId: string) =>
            downloadBackup(
                recordingRequest(as, `/api/backup/${jobId}/download`),
                { params: Promise.resolve({ jobId }) },
            );
        expect((await start("mia")).status).toBe(403);
        expect((await start("adam")).status).toBe(403);
        expect((await start("cora")).status).toBe(409);
        expect(await (await list("cora")).json()).toMatchObject({ jobs: [] });
        await db()
            .update(exportJobs)
            .set({
                status: "completed",
                storageKey: "exports/account-only.zip",
                completedAt: new Date(),
            })
            .where(eq(exportJobs.id, fullAccount.id));

        const started = await start("archivist");
        expect(started.status).toBe(202);
        const { job } = (await started.json()) as { job: { id: string } };
        expect(await (await start("cora")).json()).toMatchObject({
            job: { id: job.id },
        });
        expect(await (await list("cora")).json()).toMatchObject({
            scope: "organization",
            jobs: [{ id: job.id, status: "pending" }],
        });
        const [stored] = await db()
            .select()
            .from(exportJobs)
            .where(eq(exportJobs.id, job.id));
        expect(stored).toMatchObject({
            userId: orgUserId,
            requestedByUserId: requester,
        });
        expect((await download("cora", fullAccount.id)).status).toBe(404);

        storage.uploadStream.mockImplementationOnce(
            async (key: string, stream: Readable) => {
                const chunks: Buffer[] = [];
                for await (const chunk of stream)
                    chunks.push(Buffer.from(chunk));
                upload.bytes = Buffer.concat(chunks);
                return key;
            },
        );
        await runBackupWorker();
        const readyPath = `/settings?section=export&view=org&export=${job.id}`;
        expect(sendExportReadyEmail).toHaveBeenCalledWith(
            expect.objectContaining({
                userId: requester,
                email: "archivist@example.test",
                jobId: job.id,
                publishedOnly: true,
                downloadUrl: `${TEST_APP_URL}${readyPath}`,
            }),
        );
        const zip = await unzipper.Open.buffer(upload.bytes);
        const entries = Object.fromEntries(
            await Promise.all(
                zip.files.map(async (file) => [
                    file.path,
                    (await file.buffer()).toString("utf8"),
                ]),
            ),
        );
        const manifest = JSON.parse(entries["manifest.json"]);
        expect(manifest).toMatchObject({
            scope: "organization",
            limitations: expect.arrayContaining([
                expect.stringContaining("Restricted folders"),
            ]),
        });
        expect(
            manifest.recordings.map((row: { id: string }) => row.id),
        ).toEqual([REC]);
        const contents = Object.values(entries).join("\n");
        expect(contents).toContain("Hello everyone.");
        expect(contents).not.toContain("restricted-account-recording");
        expect(contents).not.toContain("restricted-member-recording");
        expect(contents).not.toContain("unpublished-account-recording");
        expect(contents).not.toContain("restricting-recording");
        expect(contents).not.toContain("Restricted transcript marker");
        expect(contents).not.toContain("Restricted evidence marker");
        expect(contents).not.toContain("Restricted fact marker");
        expect(contents).not.toContain("Private Organization note");
        expect(contents).toContain("Published person");
        expect(contents).toContain("Published manual fact");
        expect(contents).not.toContain(restricted.id);
        expect(Object.keys(entries)).not.toContain(
            "organization/restrictions.json",
        );
        expect(contents).toContain("Send a note to inbox.");
        expect(contents).not.toContain(secret);
        expect(
            Object.keys(entries).some((path) => path.endsWith("/message.eml")),
        ).toBe(false);
        expect(storage.downloadFile).not.toHaveBeenCalled();

        expect((await download("cora", job.id)).status).toBe(307);
        expect(storage.getSignedUrl).toHaveBeenLastCalledWith(
            expect.stringContaining("-curator-v2-"),
            300,
        );
        expect((await download("mia", job.id)).status).toBe(404);
        expect(await (await poll("cora", job.id)).json()).toMatchObject({
            job: { status: "completed" },
        });

        const [oldWorker] = await db()
            .insert(exportJobs)
            .values({
                userId: orgUserId,
                requestedByUserId: requester,
                status: "completed",
                storageKey: "exports/old-worker.zip",
                claimToken: "legacy-token",
            })
            .returning();
        storage.getSignedUrl.mockClear();
        expect((await download("cora", oldWorker.id)).status).toBe(404);
        expect(storage.getSignedUrl).not.toHaveBeenCalled();

        const person = realm.people.archivist;
        if (!person) throw new Error("Missing curator fixture");
        const returnTo = new URL(
            loginRedirectPath(readyPath),
            TEST_APP_URL,
        ).searchParams.get("returnTo");
        const renewed = await keycloakLogin(
            auth.handler,
            person,
            returnTo ?? "",
        );
        expect(renewed.location).toBe(readyPath);
        cookies["archivist-renewed"] = renewed.cookie;
        const secondSession = await auth.api.getSession({
            headers: new Headers({ cookie: renewed.cookie }),
        });
        if (!secondSession) throw new Error("Missing second curator session");
        expect(
            await (await poll("archivist-renewed", job.id)).json(),
        ).toMatchObject({
            job: { status: "completed" },
        });
        const queued = await start("archivist");
        expect(queued.status).toBe(202);
        const { job: queuedJob } = (await queued.json()) as {
            job: { id: string };
        };
        expect(queuedJob.id).not.toBe(job.id);

        await realm.admin.http.delete(
            adminPath`/users/${person.id}/groups/${realm.groupIds["org.curate"]}`,
        );
        await db()
            .update(sessionIdpCredentials)
            .set({ verifiedAt: new Date(0) })
            .where(
                eq(sessionIdpCredentials.sessionId, secondSession.session.id),
            );
        expect((await list("archivist-renewed")).status).toBe(403);
        expect((await list("archivist")).status).toBe(403);
        expect((await start("archivist")).status).toBe(403);
        expect((await poll("archivist", job.id)).status).toBe(404);
        expect((await download("archivist", job.id)).status).toBe(404);
        expect(storage.getSignedUrl).not.toHaveBeenCalled();
        expect(
            (await listBackups(recordingRequest("archivist", "/api/backup")))
                .status,
        ).toBe(200);
        storage.uploadStream.mockClear();
        storage.exists.mockClear();
        await runBackupWorker();
        expect(storage.uploadStream).not.toHaveBeenCalled();
        expect(storage.exists).not.toHaveBeenCalled();

        await db().delete(users).where(eq(users.id, requester));
        await runBackupWorker();
        expect(storage.uploadStream).not.toHaveBeenCalled();
        expect(storage.exists).not.toHaveBeenCalled();
        const [refused] = await db()
            .select()
            .from(exportJobs)
            .where(eq(exportJobs.id, queuedJob.id));
        expect(refused).toMatchObject({
            requestedByUserId: requester,
            attempts: 2,
            status: "pending",
            storageKey: null,
        });
        await runBackupWorker();
        const [failed] = await db()
            .select()
            .from(exportJobs)
            .where(eq(exportJobs.id, queuedJob.id));
        expect(failed).toMatchObject({ status: "failed", storageKey: null });
        expect(storage.uploadStream).not.toHaveBeenCalled();
        expect((await download("cora", job.id)).status).toBe(307);
    }, 30_000);

    it("stops a curator whose curation was taken away, also in work queued before", async () => {
        const curator = await userId("cora");
        const owner = await userId("olga");
        const run = {
            actorUserId: curator,
            itemId: REC,
            userId: owner,
            view: "org" as const,
        };
        expect(await mayStillRun(run, orgUserId)).toBe(true);
        await expect(
            generateSummaryForRecording(curator, REC, { view: "org" }),
        ).rejects.not.toMatchObject({ code: "RECORDING_SHARED" });

        await removeCurator("cora");

        const before = await db()
            .select()
            .from(transcriptions)
            .where(eq(transcriptions.recordingId, REC));
        const staleRun = {
            userId: owner,
            recordingId: REC,
            actorUserId: curator,
            actsForOrganization: true,
            source: "riffado" as const,
            provider: "test",
            model: "test",
        };
        expect(
            await upsertTranscription({
                ...staleRun,
                text: "Late transcript",
                detectedLanguage: "en",
            }),
        ).toEqual({ committed: false, reason: "shared" });
        expect(
            await upsertEnhancement({
                ...staleRun,
                transcriptionId: before[0]?.id ?? null,
                summary: "Late summary",
                keyPoints: [],
                actionItems: [],
            }),
        ).toEqual({ committed: false, reason: "shared" });
        expect(
            await db()
                .select()
                .from(transcriptions)
                .where(eq(transcriptions.recordingId, REC)),
        ).toEqual(before);
        expect(
            await db()
                .select()
                .from(aiEnhancements)
                .where(eq(aiEnhancements.itemId, REC)),
        ).toEqual([]);

        const refused = await nameSpeaker("cora", "speaker_1", "Late Name");
        expect(refused.status).toBe(403);
        expect(await mayStillRun(run, orgUserId)).toBe(false);
        await expect(
            generateSummaryForRecording(curator, REC, { view: "org" }),
        ).rejects.toMatchObject({ code: "RECORDING_SHARED" });
    });
});
