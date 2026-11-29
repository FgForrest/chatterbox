import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { and, desc, eq, isNull } from "drizzle-orm";
import type { PreparedQueryConfig } from "drizzle-orm/pg-core";
import { PostgresJsPreparedQuery } from "drizzle-orm/postgres-js";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
    accounts,
    aiEnhancements,
    chatterItems,
    itemShares,
    mailMessages,
    recordingFolderAssignments,
    recordingFolders,
    restrictedFolderMembers,
    transcriptCorrections,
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
            SELF_HOST_MODE: "shared" as const,
            ORG_ACCOUNT_EMAIL: "org@example.com",
            ORG_ACCOUNT_PASSWORD: undefined,
            ORG_ACCOUNT_NAME: undefined,
            OIDC_ISSUER_URL: "https://sso.example.com/realms/test",
            OIDC_CLIENT_ID: "riffado",
            OIDC_CLIENT_SECRET: "secret",
            MAIL_DOMAIN: "mail.example.com",
            MAIL_ORG_NICKNAME: "team",
            MAIL_FORMER_ORG_NICKNAMES: [] as string[],
            MAIL_ADDRESS_HASH_SECRET: "m".repeat(40),
            MAIL_INGEST_SECRET: "i".repeat(40),
            MAIL_INACTIVE_DAYS: 180,
            MAIL_MAX_SIGNATURE_AGE_HOURS: 72,
            MAIL_DAILY_LIMIT: 500,
            MAIL_MAX_MESSAGE_MB: 36,
            DEFAULT_STORAGE_TYPE: "local" as const,
            LOCAL_STORAGE_PATH: "",
            ENCRYPTION_KEY:
                "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
            BETTER_AUTH_SECRET: "test-secret-test-secret-test-secret-00",
            DATABASE_URL: "postgres://unused",
            AUTO_SUMMARY_RATE_LIMIT_PER_HOUR: 100,
        },
    };
});

vi.mock("@/db", () => ({ db: dbProxy, sqlClient: null }));
vi.mock("@/lib/env", () => ({ env: mockEnv }));
vi.mock("@/lib/posthog-server", () => ({
    captureServerEvent: vi.fn().mockResolvedValue(undefined),
    captureServerException: vi.fn(),
}));
vi.mock("@/lib/jobs/nudge", () => ({ nudge: vi.fn() }));
vi.mock("@/lib/folder-exports/jobs", () => ({
    enqueueExportPlansForUser: vi.fn().mockResolvedValue(undefined),
}));

import { markRecordingDeleted } from "@/db/items";
import { deleteTranscriptsForRecording } from "@/db/queries/retention";
import * as fields from "@/lib/encryption/fields";
import { encryptJsonField, encryptText } from "@/lib/encryption/fields";
import { addRecordingToFolder, ensureRootFolders } from "@/lib/folders/folders";
import { domainLookupHash, lookupHash } from "@/lib/knowledge/lookup-hash";
import * as overlays from "@/lib/learn/llm-input";
import * as render from "@/lib/learn/render";
import * as addresses from "@/lib/mail/addresses";
import { createSecretAddress, ensureMailbox } from "@/lib/mail/addresses";
import { authenticateMessage } from "@/lib/mail/dkim";
import { ingestMail, precheckMail } from "@/lib/mail/ingest";
import { ensureOrgAccount } from "@/lib/org/account";
import { cutTranscript } from "@/lib/recordings/cut-range";
import {
    foldForSearch,
    type ItemSearchScope,
    searchItems,
} from "@/lib/search/item-search";
import type { RecordingView } from "@/lib/sharing/view";
import * as transcriptTurns from "@/lib/transcription/read-turns";
import {
    renderTurnsAsText,
    type TranscriptTurn,
} from "@/lib/transcription/turns";
import { insertRecordings } from "@/tests/integration/items";
import {
    rawMessage,
    signMessage,
    testResolver,
    testSigner,
} from "@/tests/mail/dkim-fixtures";
import { insertPerson, insertRecording } from "@/tests/mcp/fixtures";

const testDatabaseUrl = getTestDatabaseUrl();
const describeWithDatabase = testDatabaseUrl ? describe : describe.skip;

const senderSigner = testSigner("example.com");
const resolver = testResolver([senderSigner]);

const BODY = [
    "Příliš žluťoučký kůň: the pilot budget is approved.",
    "",
    "Best regards,",
    "Jan Novotny",
    "Head of Lighthouse",
    "",
    "On Thu, 8 Oct 2026 at 17:40, Eva Buyer <buyer@example.com> wrote:",
    "> The warehouse expects the samples on Monday.",
].join("\n");

type TurnRead = { id: string; turns: { c: string } | null };

function observeTurnReads(observe: (rows: TurnRead[]) => void) {
    const execute = PostgresJsPreparedQuery.prototype.execute;
    return vi
        .spyOn(PostgresJsPreparedQuery.prototype, "execute")
        .mockImplementation(function (
            this: PostgresJsPreparedQuery<PreparedQueryConfig>,
            placeholders,
        ) {
            const query = this.getQuery().sql;
            const result = execute.call(this, placeholders);
            if (
                query.startsWith("select ") &&
                query.includes(' from "transcriptions"') &&
                query.includes('"turns"')
            ) {
                return result.then((rows) => {
                    observe(rows as TurnRead[]);
                    return rows;
                });
            }
            return result;
        });
}

describeWithDatabase("searching the pile (PostgreSQL)", () => {
    let database: TestPostgresDatabase | null = null;
    let storageDir = "";
    let orgUserId = "";
    let janMail = "";
    let evaMail = "";
    let token = "";
    let janMailboxAddress = "";
    let orgRootId = "";

    function db() {
        if (!database) throw new Error("test database was not initialized");
        return database.db;
    }

    function afterSnapshot(change: () => Promise<void>) {
        const database = db();
        const transaction = database.transaction.bind(database);
        return vi
            .spyOn(database, "transaction")
            .mockImplementationOnce(async (callback, config) => {
                const result = await transaction(callback, config);
                await change();
                return result;
            });
    }

    async function deliver(
        userMailbox: string,
        subject: string,
        body: string,
        from = "Jan Novotny <jan@example.com>",
        options: {
            messageId?: string;
            inReplyTo?: string;
            contentType?: string;
        } = {},
    ): Promise<string> {
        const raw = await signMessage(
            rawMessage(
                [
                    `From: ${from}`,
                    `To: ${userMailbox}`,
                    `Subject: ${subject}`,
                    "Date: Fri, 09 Oct 2026 14:02:00 +0200",
                    `Message-ID: <${options.messageId ?? Math.random().toString(36).slice(2)}@example.com>`,
                    ...(options.inReplyTo
                        ? [`In-Reply-To: <${options.inReplyTo}@example.com>`]
                        : []),
                    "MIME-Version: 1.0",
                    `Content-Type: ${options.contentType ?? "text/plain; charset=utf-8"}`,
                ],
                body,
            ),
            senderSigner,
        );
        const now = new Date();
        const facts = await authenticateMessage(raw, { resolver, now });
        await precheckMail({ recipients: [userMailbox], facts });
        const result = await ingestMail({
            raw,
            recipients: [userMailbox],
            spf: "pass",
            receivedAt: now,
            resolver,
        });
        const [message] = await db()
            .select({ id: mailMessages.id })
            .from(mailMessages)
            .orderBy(desc(mailMessages.createdAt))
            .limit(1);
        if (!message) {
            throw new Error(
                `mail not stored: ${JSON.stringify(result.outcomes)}`,
            );
        }
        return message.id;
    }

    async function share(itemId: string) {
        await addRecordingToFolder({
            userId: "u-jan",
            recordingId: itemId,
            folderId: orgRootId,
        });
    }

    const ids = async (
        viewerUserId: string,
        query: string,
        view: RecordingView | readonly RecordingView[] = "private",
        scopes?: readonly ItemSearchScope[],
    ) =>
        (await searchItems({ viewerUserId, view, query, scopes })).hits.map(
            (hit) => hit.id,
        );

    async function addTranscript(
        id: string,
        turns: TranscriptTurn[],
        userId = "u-jan",
    ) {
        await insertRecording(db(), { id, userId, title: `Recording ${id}` });
        await db()
            .insert(transcriptions)
            .values({
                id,
                recordingId: id,
                userId,
                provider: "browser",
                model: "test",
                text: encryptText(renderTurnsAsText(turns)),
                turns: encryptJsonField(turns),
            });
    }

    function correction(
        transcriptionId: string,
        userId: string,
        heard: string,
        replacement: string,
        turnIndex = 0,
    ): typeof transcriptCorrections.$inferInsert {
        return {
            transcriptionId,
            userId,
            turnIndex,
            charStart: 0,
            charEnd: heard.length,
            transcriptRevision: 0,
            kind: "fix",
            heard: encryptText(heard),
            heardHmac: domainLookupHash("correction-heard", heard),
            replacement: encryptText(replacement),
        };
    }

    function turn(text: string, startMs = 0): TranscriptTurn {
        return { speaker: "", startMs, endMs: startMs + 1000, text };
    }

    beforeAll(async () => {
        storageDir = mkdtempSync(path.join(tmpdir(), "riffado-search-"));
        mockEnv.LOCAL_STORAGE_PATH = storageDir;
        database = await createMigratedTestDatabase(
            testDatabaseUrl ?? "",
            "item_search",
        );
        dbRef.current = database.db as unknown as Record<PropertyKey, unknown>;
        orgUserId = (await ensureOrgAccount()) ?? "";
        const [orgRoot] = await db()
            .select({ id: recordingFolders.id })
            .from(recordingFolders)
            .where(
                and(
                    eq(recordingFolders.userId, orgUserId),
                    isNull(recordingFolders.parentId),
                ),
            );
        orgRootId = orgRoot?.id ?? "";
        for (const [id, email, sub] of [
            ["u-jan", "jan@example.com", "sub-jan"],
            ["u-eva", "eva@example.com", "sub-eva"],
        ] as const) {
            await db().insert(users).values({
                id,
                email,
                emailVerified: true,
                lastSsoLoginAt: new Date(),
            });
            await db()
                .insert(accounts)
                .values({ userId: id, accountId: sub, providerId: "oidc" });
            await ensureRootFolders(id);
        }
        const mailbox = await ensureMailbox("u-jan");
        const evaMailbox = await ensureMailbox("u-eva");
        janMailboxAddress = `${mailbox?.localPart}@mail.example.com`;
        const secret = await createSecretAddress({
            userId: "u-jan",
            baseAddressId: mailbox?.id ?? "",
            label: null,
        });
        token = secret.localPart;
        janMail = await deliver(
            `${mailbox?.localPart}@mail.example.com`,
            "Flight plan",
            `${BODY}\n\nFile the receipts through ${secret.localPart}@mail.example.com please.`,
        );
        evaMail = await deliver(
            `${evaMailbox?.localPart}@mail.example.com`,
            "Eva's own",
            "The pilot budget is Eva's secret too.",
            "Eva Buyer <eva@example.com>",
        );
        expect(evaMail).not.toBe(janMail);
        await insertRecordings(db(), {
            id: "rec-jan",
            userId: "u-jan",
            deviceSn: "SN-1",
            plaudFileId: "plaud-rec-jan",
            filename: encryptText("Weekly sync"),
            duration: 60_000,
            startTime: new Date("2026-09-01T10:00:00Z"),
            endTime: new Date("2026-09-01T10:01:00Z"),
            filesize: 1000,
            fileMd5: "0".repeat(32),
            storageType: "local",
            storagePath: "u-jan/rec-jan.mp3",
            plaudVersion: "1",
        });
        await db()
            .insert(transcriptions)
            .values({
                recordingId: "rec-jan",
                userId: "u-jan",
                text: encryptText("We talked about the zeppelin roadmap."),
                provider: "openai",
                model: "whisper-1",
                source: "riffado",
            });
        await db()
            .insert(aiEnhancements)
            .values([
                {
                    itemId: "rec-jan",
                    userId: "u-jan",
                    summary: encryptText(
                        "The constellation schedule is approved.",
                    ),
                    provider: "openai",
                    model: "test-model",
                    source: "riffado",
                },
                {
                    itemId: janMail,
                    userId: "u-jan",
                    summary: encryptText("The harbor launch is ready."),
                    provider: "openai",
                    model: "test-model",
                    source: "riffado",
                },
            ]);
        await addTranscript("private-words", [turn("Kestrel met at dawn.")]);
        await addTranscript("shared-words", [turn("Osprey met at dawn.")]);
        await share("shared-words");
        await db()
            .insert(transcriptCorrections)
            .values([
                correction("private-words", "u-jan", "Kestrel", "Vlaštovka"),
                correction("shared-words", "u-jan", "Osprey", "Waitingprivate"),
                correction("shared-words", orgUserId, "Osprey", "Ledňáček"),
            ]);
    }, 120_000);

    afterAll(async () => {
        dbRef.current = null;
        await database?.dispose();
        rmSync(storageDir, { recursive: true, force: true });
    }, 30_000);

    it("folds case and accents", () => {
        expect(foldForSearch("Příliš ŽLUŤOUČKÝ")).toBe("prilis zlutoucky");
    });

    it("finds a mail by what it says itself, accents and case aside", async () => {
        const result = await searchItems({
            viewerUserId: "u-jan",
            view: "private",
            query: "zlutoucky BUDGET",
        });
        expect(result.complete).toBe(true);
        expect(result.hits).toEqual([
            expect.objectContaining({
                id: janMail,
                kind: "mail",
                snippet: expect.stringContaining("žluťoučký kůň"),
            }),
        ]);
    });

    it("finds quoted text but never a signature", async () => {
        expect(await ids("u-jan", "warehouse")).toEqual([janMail]);
        expect(await ids("u-jan", "Lighthouse")).toEqual([]);
        expect(await ids("u-jan", "pilot")).toEqual([janMail]);
    });

    it("finds the Czech Gmail forward's words but not its quoted signature", async () => {
        const forwarded = await deliver(
            janMailboxAddress,
            "Forwarded offer",
            readFileSync(
                path.join(__dirname, "../mail/fixtures/gmail-forward-cs.html"),
                "utf8",
            ),
            undefined,
            { contentType: "text/html; charset=utf-8" },
        );
        const result = await searchItems({
            viewerUserId: "u-jan",
            view: "private",
            query: "cenu listopadu",
        });
        expect(result.hits).toEqual([
            expect.objectContaining({
                id: forwarded,
                kind: "mail",
                snippet: expect.stringContaining("můžeme přijmout cenu"),
            }),
        ]);
        expect(await ids("u-jan", "nakupu")).toEqual([]);
    });

    it.each([
        "",
        "> ",
    ])("never searches a disclaimer at quote prefix %j", async (prefix) => {
        await deliver(
            janMailboxAddress,
            "Notice",
            `The documents are ready.\n\n${prefix}This email is confidential and intended solely for its recipient; disclaimerneedle must not be disclosed.`,
        );
        expect(await ids("u-jan", "disclaimerneedle")).toEqual([]);
    });

    it("never searches attachment names or text", async () => {
        await deliver(
            janMailboxAddress,
            "Documents",
            [
                "--search-boundary",
                "Content-Type: text/plain; charset=utf-8",
                "",
                "The documents are enclosed.",
                "--search-boundary",
                "Content-Type: text/plain; charset=utf-8",
                'Content-Disposition: attachment; filename="attachmentname.txt"',
                "",
                "attachmentword",
                "--search-boundary--",
            ].join("\r\n"),
            undefined,
            { contentType: 'multipart/mixed; boundary="search-boundary"' },
        );
        expect(await ids("u-jan", "attachmentname")).toEqual([]);
        expect(await ids("u-jan", "attachmentword")).toEqual([]);
    });

    it("skips known quotes only when the original is a candidate in the searched library", async () => {
        const original = await deliver(
            janMailboxAddress,
            "Original",
            "The juniper shipment is ready. Privateoriginalword.",
            undefined,
            { messageId: "known-original" },
        );
        const reply = await deliver(
            janMailboxAddress,
            "Reply",
            [
                "Acknowledged.",
                "",
                "On Thu, 8 Oct 2026 at 17:40, Eva Buyer <buyer@example.com> wrote:",
                "> The juniper shipment is ready.",
            ].join("\n"),
            undefined,
            { inReplyTo: "known-original" },
        );
        await share(reply);
        for (const scopes of [undefined, ["content"] as const]) {
            expect(await ids("u-jan", "juniper", "private", scopes)).toEqual([
                original,
            ]);
            const ownOrg = await searchItems({
                viewerUserId: "u-jan",
                view: "org",
                query: "juniper",
                scopes,
            });
            expect(ownOrg.hits).toEqual([
                expect.objectContaining({
                    id: reply,
                    kind: "mail",
                    snippet: expect.stringContaining("juniper"),
                }),
            ]);
            expect(JSON.stringify(ownOrg)).not.toContain(original);
        }
        const result = await searchItems({
            viewerUserId: "u-eva",
            view: "org",
            query: "juniper",
        });
        expect(result.hits).toEqual([
            expect.objectContaining({
                id: reply,
                kind: "mail",
                snippet: expect.stringContaining("juniper"),
            }),
        ]);
        expect(JSON.stringify(result)).not.toContain(original);
        expect(await ids("u-eva", "privateoriginalword", "org")).toEqual([]);
        expect(await ids("u-eva", "juniper")).toEqual([]);
        await share(original);
        expect(await ids("u-jan", "juniper")).toEqual([original]);
        expect(await ids("u-jan", "juniper", "org")).toEqual([original]);
        expect(await ids("u-eva", "juniper", "org")).toEqual([original]);
        await markRecordingDeleted(db(), {
            id: original,
            userId: "u-jan",
            at: new Date(),
        });
        expect(await ids("u-jan", "juniper")).toEqual([reply]);
        expect(await ids("u-eva", "juniper", "org")).toEqual([reply]);
    });

    it("keeps a quoted match when the original gains Organization visibility after the batch snapshot", async () => {
        const quoted = "The cypress shipment is ready.";
        const original = await deliver(
            janMailboxAddress,
            "Shipment",
            quoted,
            undefined,
            { messageId: "snapshot-original" },
        );
        const reply = await deliver(
            janMailboxAddress,
            "Shipment reply",
            `Acknowledged.\n\n> ${quoted}`,
            undefined,
            { inReplyTo: "snapshot-original" },
        );
        await share(reply);
        const search = () =>
            searchItems({
                viewerUserId: "u-jan",
                view: ["private", "org"],
                query: "cypress shipment",
                scopes: ["content"],
                itemIds: [original, reply],
            });
        const snapshot = afterSnapshot(() => share(original));
        try {
            const result = await search();
            expect(result.scanned).toBe(2);
            const matches = new Map(
                result.hits.map((hit) => [hit.id, hit.matches]),
            );
            expect(matches.get(original)).toEqual({ private: quoted });
            expect(matches.get(reply)).toEqual({ org: quoted });
            expect((await search()).hits).toMatchObject([
                { id: original, matches: { private: quoted, org: quoted } },
            ]);
        } finally {
            snapshot.mockRestore();
        }
    });

    it("cuts app search snippets at word boundaries in both libraries", async () => {
        const text = `${"amber lanterns shimmer gently ".repeat(12)}snippetneedle ${"violet ribbons flutter softly ".repeat(12)}`;
        const mail = await deliver(
            janMailboxAddress,
            "Excerpt discussion",
            text,
        );
        await share(mail);
        for (const view of ["private", "org"] as const) {
            const result = await searchItems({
                viewerUserId: "u-jan",
                view,
                query: "snippetneedle",
                scopes: ["content"],
            });
            expect(result.hits).toHaveLength(1);
            expect(result.hits[0]?.id).toBe(mail);
            const snippet = result.hits[0]?.snippet ?? "";
            expect(snippet).toContain("snippetneedle");
            expect(snippet.startsWith("…")).toBe(true);
            expect(snippet.endsWith("…")).toBe(true);
            const literal = snippet.replace(/^…|…$/g, "");
            const start = text.indexOf(literal);
            const end = start + literal.length;
            expect(start).toBeGreaterThanOrEqual(0);
            expect(/\s/u.test(text[start - 1])).toBe(true);
            expect(/\s/u.test(text[end])).toBe(true);
        }
    });

    it("masks secret addresses in a colleague's quoted text before matching", async () => {
        const quoted = await deliver(
            janMailboxAddress,
            "Quoted address",
            [
                "Please handle this.",
                "",
                "On Thu, 8 Oct 2026 at 17:40, Eva Buyer <buyer@example.com> wrote:",
                `> Use the quotedaddress ${token}@mail.example.com for delivery.`,
            ].join("\n"),
        );
        await share(quoted);
        const result = await searchItems({
            viewerUserId: "u-eva",
            view: "org",
            query: "quotedaddress",
        });
        expect(result.hits).toEqual([
            expect.objectContaining({
                id: quoted,
                kind: "mail",
                snippet: expect.stringContaining("jan."),
            }),
        ]);
        expect(JSON.stringify(result)).not.toContain(token);
        expect(
            await ids("u-eva", `quotedaddress ${token.slice(0, 7)}`, "org"),
        ).toEqual([]);
        expect(
            await ids("u-jan", `quotedaddress ${token.slice(0, 7)}`),
        ).toEqual([quoted]);
        const own = await searchItems({
            viewerUserId: "u-jan",
            view: "private",
            query: "quotedaddress",
        });
        expect(own.hits[0]?.snippet).toContain(token);
    });

    it("finds a recording by its transcript", async () => {
        expect(await ids("u-jan", "zeppelin")).toEqual(["rec-jan"]);
    });

    describe.each([
        {
            scope: "title" as const,
            audioQuery: "weekly",
            mailQuery: "flight",
        },
        {
            scope: "content" as const,
            audioQuery: "zeppelin",
            mailQuery: "zlutoucky",
        },
        {
            scope: "summary" as const,
            audioQuery: "constellation",
            mailQuery: "harbor",
        },
    ])("$scope search scope", ({ scope, audioQuery, mailQuery }) => {
        it("finds audio and mail only from that field", async () => {
            expect(await ids("u-jan", audioQuery, "private", [scope])).toEqual([
                "rec-jan",
            ]);
            expect(await ids("u-jan", mailQuery, "private", [scope])).toEqual([
                janMail,
            ]);
        });
    });

    it("reads only the library asked for", async () => {
        expect(await ids("u-eva", "pilot")).toEqual([evaMail]);
        expect(await ids("u-eva", "zeppelin")).toEqual([]);
        expect(await ids("u-eva", "pilot", "org")).toEqual([]);
    });

    it("masks a colleague's secret addresses in the Organization library", async () => {
        await share(janMail);
        const { hits } = await searchItems({
            viewerUserId: "u-eva",
            view: "org",
            query: "receipts",
        });
        expect(hits.map((hit) => hit.id)).toEqual([janMail]);
        expect(hits[0]?.snippet).toContain("jan.");
        expect(hits[0]?.snippet).not.toContain(token);
        expect(await ids("u-eva", token.slice(0, 7), "org")).toEqual([]);
        expect(await ids("u-jan", `receipts ${token.slice(0, 7)}`)).toEqual([
            janMail,
        ]);
        const own = await searchItems({
            viewerUserId: "u-jan",
            view: "private",
            query: "receipts",
        });
        expect(own.hits[0]?.snippet).toContain(token);
    });

    it("leaves deleted items out", async () => {
        await markRecordingDeleted(db(), {
            id: "rec-jan",
            userId: "u-jan",
            at: new Date(),
        });
        expect(await ids("u-jan", "zeppelin")).toEqual([]);
    });
    it("matches original and corrected words in the owner and Organization views", async () => {
        const privateResult = await searchItems({
            viewerUserId: "u-jan",
            view: ["private"],
            query: "vlastovka",
            scopes: ["content"],
        });
        expect(privateResult.hits).toMatchObject([
            {
                id: "private-words",
                view: "private",
                snippet: "Vlaštovka met at dawn.",
            },
        ]);
        for (const [query, snippet] of [
            ["Kestrel", "Kestrel met at dawn."],
            ["Kestrel vlastovka", "Vlaštovka met at dawn."],
        ]) {
            const rawMatch = await searchItems({
                viewerUserId: "u-jan",
                view: ["private"],
                query,
                scopes: ["content"],
            });
            expect(rawMatch.hits).toMatchObject([
                { id: "private-words", snippet },
            ]);
        }
        expect(
            await ids("u-eva", "vlastovka", ["private", "org", "received"]),
        ).toEqual([]);
        const orgResult = await searchItems({
            viewerUserId: "u-eva",
            view: "org",
            query: "dawn",
            scopes: ["content"],
        });
        expect(orgResult.hits).toMatchObject([
            {
                id: "shared-words",
                view: "org",
                snippet: "Ledňáček met at dawn.",
            },
        ]);
        expect(await ids("u-eva", "Osprey", "org")).toEqual(["shared-words"]);
        expect(await ids("u-eva", "lednacek", "org")).toEqual(["shared-words"]);
        expect(await ids("u-jan", "lednacek", ["private"])).toEqual([
            "shared-words",
        ]);
        expect(
            await ids("u-jan", "Waitingprivate", ["private", "org"]),
        ).toEqual([]);
        expect(await ids("u-eva", "vlastovka", "org")).toEqual([]);
    });

    it("matches substrings across either edge of a replacement", async () => {
        const id = "replacement-edges";
        await addTranscript(id, [turn("foredeadcast")]);
        await db()
            .insert(transcriptCorrections)
            .values({
                ...correction(id, "u-jan", "dead", "hand"),
                charStart: 4,
                charEnd: 8,
            });
        for (const query of ["foreha", "ndcast", "forehandcast"]) {
            const result = await searchItems({
                viewerUserId: "u-jan",
                view: ["private"],
                query,
                scopes: ["content"],
            });
            expect(result.hits).toMatchObject([
                { id, snippet: "forehandcast" },
            ]);
        }
    });

    it.each([
        {
            location: "outside",
            padding: `${"The crates are ready. ".repeat(15)}The microonix label is attached. `,
        },
        { location: "inside", padding: "" },
    ])("uses the raw snippet unless a correction is $location the window", async ({
        location,
        padding,
    }) => {
        const id = `snippet-correction-${location}`;
        const query = `windowneedle${location}`;
        await addTranscript(id, [turn(`Ônix is packed. ${padding}${query}.`)]);
        const search = () =>
            searchItems({
                viewerUserId: "u-jan",
                view: ["private"],
                query,
                scopes: ["content"],
            });
        const raw = await search();
        expect(raw.hits).toHaveLength(1);
        await db()
            .insert(transcriptCorrections)
            .values(correction(id, "u-jan", "Ônix", "Agate"));
        const read = vi.spyOn(transcriptTurns, "readTranscriptTurns");
        const batches: string[][] = [];
        const queries = observeTurnReads((rows) => {
            batches.push(rows.map((row) => row.id));
        });
        try {
            const { hits } = await search();
            if (location === "outside") {
                expect(hits).toEqual(raw.hits);
                expect(read).not.toHaveBeenCalled();
                expect(batches).toEqual([]);
            } else {
                expect(hits).toMatchObject([
                    { id, snippet: `Agate is packed. ${query}.` },
                ]);
                expect(read).toHaveBeenCalledTimes(1);
                expect(batches).toEqual([[id]]);
            }
        } finally {
            read.mockRestore();
            queries.mockRestore();
        }
    });

    it("shows the replacement that makes an item match across transcript variants", async () => {
        const id = "two-variants";
        const raw = [turn("Garnet is in the cabinet.")];
        await addTranscript(id, [turn("Ruby is next to it.")]);
        await db()
            .insert(transcriptions)
            .values({
                id: "other-variant",
                recordingId: id,
                userId: "u-jan",
                provider: "plaud",
                model: "test",
                source: "plaud",
                text: encryptText(renderTurnsAsText(raw)),
                turns: encryptJsonField(raw),
            });
        await db()
            .insert(transcriptCorrections)
            .values([
                correction(id, "u-jan", "Ruby", "Moonstone"),
                correction("other-variant", "u-jan", "Garnet", "Opal"),
            ]);
        const result = await searchItems({
            viewerUserId: "u-jan",
            view: ["private"],
            query: "cabinet moonstone",
            scopes: ["content"],
        });
        expect(result.hits).toMatchObject([
            { id, snippet: "Moonstone is next to it." },
        ]);
    });

    it("keeps the corrected word in the snippet after text that expands when folded", async () => {
        const id = "replacement-after-ligatures";
        await addTranscript(id, [turn("ﬃ ".repeat(200)), turn("Tern", 2000)]);
        await db()
            .insert(transcriptCorrections)
            .values(correction(id, "u-jan", "Tern", "Cinnabar", 1));
        const result = await searchItems({
            viewerUserId: "u-jan",
            view: ["private"],
            query: "ffi cinnabar",
            scopes: ["content"],
            itemIds: [id],
        });
        expect(result.hits).toMatchObject([
            { id, snippet: expect.stringContaining("Cinnabar") },
        ]);
    });

    it("matches a folded word whose final sigma changes next to a correction", async () => {
        const id = "sigma-edge";
        await addTranscript(id, [turn("ΟΣ Β")]);
        await db()
            .insert(transcriptCorrections)
            .values({
                ...correction(id, "u-jan", " Β", "Κ"),
                charStart: 2,
                charEnd: 4,
            });
        expect(await ids("u-jan", "οσ", ["private"], ["content"])).toEqual([
            id,
        ]);
    });

    it("preserves turn-only matches on a legacy browser transcript with stale turns", async () => {
        const id = "legacy-browser";
        await addTranscript(id, [turn("Jasper is in the strongbox.")]);
        await db()
            .update(transcriptions)
            .set({
                transcriptionType: "browser",
                text: encryptText("A later browser transcript."),
            })
            .where(eq(transcriptions.id, id));
        await db()
            .insert(transcriptCorrections)
            .values(correction(id, "u-jan", "Jasper", "Emerald"));
        expect(
            await ids("u-jan", "strongbox", ["private"], ["content"]),
        ).toEqual([id]);
    });

    it("uses the stored replacement when a correction target is outside the view", async () => {
        await addTranscript("target-words", [turn("Jetty is ready.")]);
        await share("target-words");
        const personalTarget = await insertPerson(
            db(),
            "u-jan",
            "Private target label",
        );
        await db()
            .insert(transcriptCorrections)
            .values({
                ...correction("target-words", orgUserId, "Jetty", "Breakwater"),
                kind: "correct",
                targetPersonId: personalTarget,
            });
        expect(await ids("u-eva", "breakwater", "org")).toEqual([
            "target-words",
        ]);
        expect(await ids("u-eva", "private target label", "org")).toEqual([]);
    });

    it("keeps raw text in a received view even when the same item is shared", async () => {
        const [share] = await db()
            .insert(itemShares)
            .values({
                itemId: "shared-words",
                userId: "u-jan",
                receiverUserId: "u-eva",
                state: "accepted",
            })
            .returning({ id: itemShares.id });
        if (!share) throw new Error("Missing accepted share");
        const query = (
            q: string,
            view: RecordingView | readonly RecordingView[],
        ) =>
            searchItems({
                viewerUserId: "u-eva",
                view,
                query: q,
                scopes: ["content"],
            });
        expect(
            (await query("lednacek", ["org", "received"])).hits,
        ).toMatchObject([
            {
                id: "shared-words",
                view: "org",
                matches: { org: "Ledňáček met at dawn." },
            },
        ]);
        expect((await query("lednacek", "received")).hits).toEqual([]);
        expect((await query("Osprey", "received")).hits).toMatchObject([
            {
                id: "shared-words",
                view: "received",
                snippet: "Osprey met at dawn.",
            },
        ]);
        const views = (await query("dawn", ["org", "received"])).hits[0]
            ?.matches;
        expect(views).toEqual({
            org: "Ledňáček met at dawn.",
            received: "Osprey met at dawn.",
        });
        await db()
            .update(itemShares)
            .set({ state: "removed" })
            .where(eq(itemShares.id, share.id));
        expect((await query("Osprey", "received")).hits).toEqual([]);
    });

    it("searches a withheld recording only through an authorized view", async () => {
        await addTranscript("restricted-words", [
            turn("Sextant is in the cupboard."),
        ]);
        const folderId = "restricted-search";
        await db()
            .insert(recordingFolders)
            .values({
                id: folderId,
                name: encryptText("Restricted search"),
                nameHash: lookupHash("Restricted search"),
                kind: "custom",
                parentId: orgRootId,
                userId: orgUserId,
                restrictedAt: new Date(),
            });
        await db().insert(recordingFolderAssignments).values({
            itemId: "restricted-words",
            folderId,
            userId: "u-jan",
            withheld: true,
        });
        await db()
            .insert(transcriptCorrections)
            .values(
                correction("restricted-words", "u-jan", "Sextant", "Compass"),
            );
        expect(await ids("u-eva", "sextant", ["org", "received"])).toEqual([]);
        await db()
            .insert(restrictedFolderMembers)
            .values({ folderId, userId: "u-eva" });
        expect(await ids("u-eva", "sextant", "org")).toEqual([]);
        expect(await ids("u-eva", "sextant", "received")).toEqual([
            "restricted-words",
        ]);
        expect(await ids("u-eva", "compass", "received")).toEqual([]);
        expect(await ids("u-jan", "compass", ["private"])).toEqual([
            "restricted-words",
        ]);
    });

    it("searches the retained cut and stops matching content after it is reaped", async () => {
        const turns = [
            turn("Sandstone was removed."),
            turn("Limestone was retained.", 2000),
        ];
        const itemId = "cut-words";
        await addTranscript(itemId, turns);
        await db()
            .insert(transcriptCorrections)
            .values([
                correction(itemId, "u-jan", "Sandstone", "Obsidian"),
                correction(itemId, "u-jan", "Limestone", "Flint", 1),
            ]);
        expect(await ids("u-jan", "obsidian")).toEqual([itemId]);
        const cut = cutTranscript(turns, { startMs: 2000, endMs: 3000 });
        await db().transaction(async (tx) => {
            await tx
                .delete(transcriptCorrections)
                .where(eq(transcriptCorrections.transcriptionId, itemId));
            await tx
                .update(transcriptions)
                .set({
                    revision: 1,
                    text: encryptText(cut.text),
                    turns: encryptJsonField(cut.turns),
                })
                .where(eq(transcriptions.id, itemId));
            await tx.insert(transcriptCorrections).values({
                ...correction(itemId, "u-jan", "Limestone", "Flint"),
                transcriptRevision: 1,
            });
        });
        for (const word of ["sandstone", "obsidian"])
            expect(await ids("u-jan", word)).toEqual([]);
        for (const word of ["limestone", "flint"])
            expect(await ids("u-jan", word)).toEqual([itemId]);
        expect(
            await deleteTranscriptsForRecording(
                itemId,
                "u-jan",
                { isOrg: false, orgUserId },
                new Date(),
            ),
        ).toBe(1);
        for (const word of ["limestone", "flint"])
            expect(await ids("u-jan", word)).toEqual([]);
        expect(await ids("u-jan", "cut-words")).toEqual([itemId]);
    });

    it("fetches turns once and only for relevant transcripts with applicable corrections", async () => {
        const userId = "cost-owner";
        await db()
            .insert(users)
            .values({ id: userId, email: "cost@example.test" });
        await addTranscript("with-overlay", [turn("Alumina")], userId);
        await addTranscript("without-overlay", [turn("Aluminum")], userId);
        await addTranscript("another-candidate", [turn("Alumina")], userId);
        await addTranscript("irrelevant-overlay", [turn("Zircon")], userId);
        await db()
            .insert(transcriptCorrections)
            .values([
                correction("with-overlay", userId, "Alumina", "Aluminum"),
                correction("another-candidate", userId, "Alumina", "Aluminum"),
                correction("irrelevant-overlay", userId, "Zircon", "Jade"),
            ]);
        await db().insert(itemShares).values({
            itemId: "with-overlay",
            userId,
            receiverUserId: "u-eva",
            state: "accepted",
        });
        const read = vi.spyOn(transcriptTurns, "readTranscriptTurns");
        const batches: string[][] = [];
        const queries = observeTurnReads((rows) => {
            batches.push(rows.map((row) => row.id));
        });
        try {
            await ids(userId, "overlay", ["private"], ["title"]);
            await ids(userId, "overlay", ["private"], ["summary"]);
            expect(await ids("u-eva", "alumina", "received")).toEqual([
                "with-overlay",
            ]);
            expect(
                await ids(userId, "quartz", ["private"], ["content"]),
            ).toEqual([]);
            expect(await ids(userId, "with-overlay", ["private"])).toEqual([
                "with-overlay",
            ]);
            expect(read).not.toHaveBeenCalled();
            expect(batches).toEqual([]);
            expect(
                await ids(userId, "aluminum", ["private"], ["content"]),
            ).toHaveLength(3);
            expect(read).toHaveBeenCalledTimes(2);
            expect(batches.map((batch) => batch.sort())).toEqual([
                ["another-candidate", "with-overlay"],
            ]);
        } finally {
            read.mockRestore();
            queries.mockRestore();
        }
    });

    it("caps each scan at 100 hits and 1,000 items, then continues after the last visit", async () => {
        const userId = "bounds-owner";
        await db()
            .insert(users)
            .values({ id: userId, email: "bounds@example.test" });
        await db()
            .insert(chatterItems)
            .values(
                Array.from({ length: 1002 }, (_, index) => ({
                    id: `bounds-${index}`,
                    userId,
                    kind: "audio" as const,
                    title: encryptText(
                        index >= 901 ? "Common needle" : "Plain recording",
                    ),
                    occurredAt: new Date(1_780_000_000_000 + index),
                })),
            );
        const scan = (query: string, before?: string | null) =>
            searchItems({
                viewerUserId: userId,
                view: ["private"],
                query,
                before,
                scopes: ["title"],
            });
        const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now());
        try {
            const misses = await scan("absent");
            expect(misses).toMatchObject({
                scanned: 1000,
                complete: false,
                hits: [],
            });
            expect(misses.continueBefore).toBeTruthy();
            expect(await scan("absent", misses.continueBefore)).toMatchObject({
                scanned: 2,
                complete: true,
            });
            const page = await scan("needle");
            expect(page.hits).toHaveLength(100);
            expect(page.complete).toBe(false);
            expect(page.continueBefore).toBeTruthy();
            const next = await scan("needle", page.continueBefore);
            expect(next.hits.map((hit) => hit.id)).toEqual(["bounds-901"]);
            expect(
                await searchItems({
                    viewerUserId: userId,
                    view: ["private"],
                    query: "plain",
                    itemIds: ["bounds-0", "private-words"],
                }),
            ).toMatchObject({
                scanned: 1,
                complete: true,
                hits: [{ id: "bounds-0" }],
            });
        } finally {
            clock.mockRestore();
        }
    });

    it("discards a received hit when the share is revoked before its transcript is read", async () => {
        const itemId = "revoked-during-search";
        await addTranscript(itemId, [turn("Saffron original.")]);
        await db().insert(itemShares).values({
            itemId,
            userId: "u-jan",
            receiverUserId: "u-eva",
            state: "accepted",
        });
        expect(await ids("u-eva", "saffron", "received")).toContain(itemId);
        const afterCandidates = vi.fn(async () => {
            await db().transaction(async (tx) => {
                await tx
                    .delete(itemShares)
                    .where(
                        and(
                            eq(itemShares.itemId, itemId),
                            eq(itemShares.userId, "u-jan"),
                        ),
                    );
                await tx
                    .update(transcriptions)
                    .set({
                        revision: 1,
                        text: encryptText("Saffron rewritten in private."),
                    })
                    .where(
                        and(
                            eq(transcriptions.id, itemId),
                            eq(transcriptions.userId, "u-jan"),
                        ),
                    );
            });
        });
        const result = await searchItems({
            viewerUserId: "u-eva",
            view: "received",
            query: "saffron",
            scopes: ["content"],
            itemIds: [itemId],
            afterCandidates,
        });
        expect(afterCandidates).toHaveBeenCalledOnce();
        expect(result.hits).toEqual([]);
    });

    it.each([
        {
            viewerUserId: "u-eva",
            before: { org: null, received: null },
            after: [],
        },
        {
            viewerUserId: "u-jan",
            before: { private: null, org: null },
            after: [{ private: null }],
        },
    ])("rechecks shared title matches after the batch snapshot for $viewerUserId", async ({
        viewerUserId,
        before,
        after,
    }) => {
        const itemId = `shared-title-${viewerUserId}`;
        await addTranscript(itemId, [turn("Winter inventory.")]);
        await share(itemId);
        await db().insert(itemShares).values({
            itemId,
            userId: "u-jan",
            receiverUserId: "u-eva",
            state: "accepted",
        });
        const search = () =>
            searchItems({
                viewerUserId,
                view: ["private", "org", "received"],
                query: itemId,
                scopes: ["title"],
                itemIds: [itemId],
            });
        expect((await search()).hits.map(({ matches }) => matches)).toEqual([
            before,
        ]);
        const snapshot = afterSnapshot(async () => {
            await db().transaction(async (tx) => {
                await tx
                    .delete(recordingFolderAssignments)
                    .where(
                        and(
                            eq(recordingFolderAssignments.itemId, itemId),
                            eq(recordingFolderAssignments.userId, "u-jan"),
                            eq(recordingFolderAssignments.folderId, orgRootId),
                        ),
                    );
                await tx
                    .update(itemShares)
                    .set({ state: "removed" })
                    .where(
                        and(
                            eq(itemShares.itemId, itemId),
                            eq(itemShares.userId, "u-jan"),
                            eq(itemShares.receiverUserId, "u-eva"),
                        ),
                    );
            });
        });
        try {
            const result = await search();
            expect(result.scanned).toBe(1);
            expect(result.hits.map(({ matches }) => matches)).toEqual(after);
        } finally {
            snapshot.mockRestore();
        }
    });

    it("drops a corrected-only hit after Organization access is revoked between the reads", async () => {
        const itemId = "org-revoked-before-turns";
        await addTranscript(itemId, [turn("Hemlock was planted.")]);
        await share(itemId);
        await db().insert(itemShares).values({
            itemId,
            userId: "u-jan",
            receiverUserId: "u-eva",
            state: "accepted",
        });
        await db()
            .insert(transcriptCorrections)
            .values(correction(itemId, orgUserId, "Hemlock", "Cypress"));
        const search = (query: string) =>
            searchItems({
                viewerUserId: "u-eva",
                view: ["org", "received"],
                query,
                scopes: ["content"],
                itemIds: [itemId],
            });
        expect((await search("cypress")).hits).toMatchObject([
            { id: itemId, matches: { org: "Cypress was planted." } },
        ]);
        const snapshot = afterSnapshot(async () => {
            await db()
                .update(recordingFolderAssignments)
                .set({ withheld: true })
                .where(
                    and(
                        eq(recordingFolderAssignments.itemId, itemId),
                        eq(recordingFolderAssignments.userId, "u-jan"),
                        eq(recordingFolderAssignments.folderId, orgRootId),
                    ),
                );
        });
        const batches: string[][] = [];
        const queries = observeTurnReads((rows) => {
            batches.push(rows.map((row) => row.id));
        });
        try {
            expect((await search("cypress")).hits).toEqual([]);
            expect(batches).toEqual([[]]);
            expect((await search("hemlock")).hits).toMatchObject([
                { id: itemId, matches: { received: "Hemlock was planted." } },
            ]);
        } finally {
            snapshot.mockRestore();
            queries.mockRestore();
        }
    });

    it.each([
        { query: "reef", snippet: "Heron flew over the reef." },
        { query: "egret", snippet: null },
    ])("keeps the snapshot text for $query when the transcript revision changes between reads", async ({
        query,
        snippet,
    }) => {
        const itemId = `revised-before-turns-${query}`;
        await addTranscript(itemId, [turn("Heron flew over the reef.")]);
        await db()
            .insert(transcriptCorrections)
            .values(correction(itemId, "u-jan", "Heron", "Egret"));
        const search = () =>
            searchItems({
                viewerUserId: "u-jan",
                view: ["private"],
                query,
                scopes: ["content"],
                itemIds: [itemId],
            });
        expect((await search()).hits).toMatchObject([
            { id: itemId, snippet: "Egret flew over the reef." },
        ]);
        const snapshot = afterSnapshot(async () => {
            const newTurns = [turn("Heron landed by a different reef.")];
            await db()
                .update(transcriptions)
                .set({
                    revision: 1,
                    text: encryptText(renderTurnsAsText(newTurns)),
                    turns: encryptJsonField(newTurns),
                })
                .where(
                    and(
                        eq(transcriptions.id, itemId),
                        eq(transcriptions.userId, "u-jan"),
                    ),
                );
        });
        const batches: string[][] = [];
        const queries = observeTurnReads((rows) => {
            batches.push(rows.map((row) => row.id));
        });
        try {
            expect((await search()).hits).toMatchObject(
                snippet ? [{ id: itemId, snippet }] : [],
            );
            expect(batches).toEqual([[]]);
        } finally {
            snapshot.mockRestore();
            queries.mockRestore();
        }
    });

    it("stops foreign mail masking between address lookups", async () => {
        const mailbox = await ensureMailbox("u-jan");
        const itemId = await deliver(
            `${mailbox?.localPart}@mail.example.com`,
            "Address masking",
            "Send to first@mail.example.com or second@mail.example.com.",
        );
        await share(itemId);
        const controller = new AbortController();
        const lookup = vi
            .spyOn(addresses, "resolveLocalPart")
            .mockImplementation(async () => {
                controller.abort();
                return null;
            });
        try {
            await expect(
                searchItems({
                    viewerUserId: "u-eva",
                    view: "org",
                    query: "send",
                    itemIds: [itemId],
                    signal: controller.signal,
                }),
            ).rejects.toMatchObject({ name: "AbortError" });
            expect(lookup).toHaveBeenCalledOnce();
        } finally {
            lookup.mockRestore();
        }
    });

    it("releases the snapshot before decrypting or rendering search content", async () => {
        const database = db();
        const transaction = database.transaction.bind(database);
        let inTransaction = false;
        const snapshot = vi
            .spyOn(database, "transaction")
            .mockImplementation(async (callback, config) => {
                inTransaction = true;
                try {
                    return await transaction(callback, config);
                } finally {
                    inTransaction = false;
                }
            });
        const decryptText = fields.decryptText;
        const decryptJson = fields.decryptJsonField;
        const readText = render.readTextOf;
        const text = vi
            .spyOn(fields, "decryptText")
            .mockImplementation((value) => {
                expect(inTransaction).toBe(false);
                return decryptText(value);
            });
        const json = vi
            .spyOn(fields, "decryptJsonField")
            .mockImplementation(function decrypt<T>(value: unknown) {
                expect(inTransaction).toBe(false);
                return decryptJson<T>(value);
            });
        const corrected = vi
            .spyOn(render, "readTextOf")
            .mockImplementation((turns, corrections) => {
                expect(inTransaction).toBe(false);
                return readText(turns, corrections);
            });
        const fetched = vi.fn(() => {
            expect(inTransaction).toBe(false);
        });
        const queries = observeTurnReads(fetched);
        try {
            expect(await ids("u-jan", "kestrel", ["private"])).toContain(
                "private-words",
            );
            expect(snapshot).toHaveBeenCalled();
            expect(text).toHaveBeenCalled();
            expect(json).toHaveBeenCalled();
            expect(fetched).toHaveBeenCalledOnce();
            expect(corrected).toHaveBeenCalled();
        } finally {
            snapshot.mockRestore();
            text.mockRestore();
            json.mockRestore();
            queries.mockRestore();
            corrected.mockRestore();
        }
    });

    it.each([
        "aborted",
        "superseded",
        "different surface",
    ] as const)("stops an %s scan before decrypting turns", async (mode) => {
        const controller = new AbortController();
        const entered = Promise.withResolvers<void>();
        const release = Promise.withResolvers<void>();
        const original = overlays.loadSearchOverlayRows;
        const pending = vi
            .spyOn(overlays, "loadSearchOverlayRows")
            .mockImplementationOnce(async (input) => {
                entered.resolve();
                await release.promise;
                return original(input);
            });
        const read = vi.spyOn(transcriptTurns, "readTranscriptTurns");
        const scan = (
            query: string,
            signal?: AbortSignal,
            key = "list-1",
            sequence = 1,
        ) =>
            searchItems({
                viewerUserId: "u-jan",
                view: ["private"],
                query,
                signal,
                order: { key, sequence },
                scopes: ["content"],
            });
        try {
            const old = scan("kestrel", controller.signal);
            const rejected =
                mode === "different surface"
                    ? null
                    : expect(old).rejects.toMatchObject({ name: "AbortError" });
            await entered.promise;
            if (mode === "different surface") {
                expect(
                    (await scan("vlastovka", undefined, "palette-1")).hits.map(
                        (hit) => hit.id,
                    ),
                ).toEqual(["private-words"]);
                release.resolve();
                expect((await old).hits.map((hit) => hit.id)).toEqual([
                    "private-words",
                ]);
                return;
            }
            const next =
                mode === "superseded"
                    ? scan("vlastovka", undefined, "list-1", 2)
                    : null;
            if (!next) controller.abort();
            expect(read).not.toHaveBeenCalled();
            release.resolve();
            await rejected;
            if (next)
                expect((await next).hits.map((hit) => hit.id)).toEqual([
                    "private-words",
                ]);
            else expect(read).not.toHaveBeenCalled();
        } finally {
            release.resolve();
            pending.mockRestore();
            read.mockRestore();
        }
    });

    it("finishes the batch and returns a continuation at the 400 ms scan budget", async () => {
        const started = Date.now();
        const clock = vi.spyOn(Date, "now").mockReturnValue(started);
        const original = overlays.loadSearchOverlayRows;
        const pending = vi
            .spyOn(overlays, "loadSearchOverlayRows")
            .mockImplementationOnce(async (input) => {
                const result = await original(input);
                clock.mockReturnValue(started + 400);
                return result;
            });
        const scan = (before?: string | null) =>
            searchItems({
                viewerUserId: "u-jan",
                view: ["private"],
                query: "kestrel",
                scopes: ["content"],
                before,
            });
        try {
            const result = await scan();
            expect(result.hits.map((hit) => hit.id)).toEqual(["private-words"]);
            expect(result.scanned).toBeGreaterThan(0);
            expect(result.complete).toBe(false);
            expect(result.continueBefore).toBeTruthy();
            expect(await scan(result.continueBefore)).toEqual({
                hits: [],
                scanned: 0,
                complete: true,
                continueBefore: null,
            });
        } finally {
            clock.mockRestore();
            pending.mockRestore();
        }
    });

    it.runIf(process.env.MEASURE_ITEM_SEARCH === "1")(
        "reports full-library search wall time for 160 long transcripts under Node",
        async () => {
            const userId = "benchmark-owner";
            await db()
                .insert(users)
                .values({ id: userId, email: "benchmark@example.test" });
            const itemCount = 160;
            const correctedCount = 120;
            let largestBytes = 0;
            let totalBytes = 0;
            const paragraphs = [
                "The depot logs each consignment before the outbound vehicle is loaded.",
                "Several suppliers agreed to share a revised estimate after the inspection.",
                "We set aside two crates and compared the labels against the manifest.",
                "The group moved the rehearsal indoors once the afternoon rain started.",
                "Write the measurements on the case and bring it to the afternoon review.",
            ];
            for (let item = 0; item < itemCount; item++) {
                const id = `benchmark-${item}`;
                const turnCount = item === 0 ? 10_700 : 350 + (item % 11) * 160;
                const turns = Array.from({ length: turnCount }, (_, index) =>
                    turn(
                        `${paragraphs[(item + index) % paragraphs.length]} ${item}-${index}.`,
                        index * 1_000,
                    ),
                );
                const first = turns[0];
                if (!first) throw new Error("Missing benchmark turn");
                first.text = `Tern ${first.text}`;
                const bytes = Buffer.byteLength(renderTurnsAsText(turns));
                largestBytes = Math.max(largestBytes, bytes);
                totalBytes += bytes;
                await addTranscript(id, turns, userId);
                if (item < correctedCount) {
                    const replacement = item === 0 ? "Beryllium" : "Tourmaline";
                    await db()
                        .insert(transcriptCorrections)
                        .values(correction(id, userId, "Tern", replacement));
                }
            }
            const original = transcriptTurns.readTranscriptTurns;
            let turnsMs = 0;
            let turnBlobsRead = 0;
            let turnBytesRead = 0;
            const turnReads = observeTurnReads((rows) => {
                for (const { turns } of rows) {
                    if (!turns) continue;
                    turnBlobsRead++;
                    turnBytesRead += Buffer.byteLength(turns.c);
                }
            });
            const timed = vi
                .spyOn(transcriptTurns, "readTranscriptTurns")
                .mockImplementation((row) => {
                    const start = performance.now();
                    try {
                        return original(row);
                    } finally {
                        turnsMs += performance.now() - start;
                    }
                });
            async function measure(
                query: string,
                expectedHits: number,
                expectedId?: string,
            ) {
                turnsMs = 0;
                turnBlobsRead = 0;
                turnBytesRead = 0;
                turnReads.mockClear();
                timed.mockClear();
                const started = performance.now();
                let scanned = 0;
                let calls = 0;
                let firstResponseMs = 0;
                let before: string | null = null;
                const hits: string[] = [];
                for (;;) {
                    const result = await searchItems({
                        viewerUserId: userId,
                        view: ["private"],
                        query,
                        scopes: ["content"],
                        before,
                    });
                    if (calls === 0)
                        firstResponseMs = performance.now() - started;
                    calls++;
                    scanned += result.scanned;
                    hits.push(...result.hits.map((hit) => hit.id));
                    if (result.complete) break;
                    if (
                        !result.continueBefore ||
                        result.continueBefore === before
                    )
                        throw new Error("Benchmark scan did not advance");
                    before = result.continueBefore;
                }
                const wallMs = performance.now() - started;
                expect(scanned).toBe(itemCount);
                expect(hits).toHaveLength(expectedHits);
                if (expectedId) expect(hits).toEqual([expectedId]);
                return {
                    firstResponseMs: Math.round(firstResponseMs),
                    wallMs: Math.round(wallMs),
                    turnsMs: Math.round(turnsMs),
                    turnsLoaded: timed.mock.calls.length,
                    turnBlobsRead,
                    turnBytesRead,
                    calls,
                };
            }
            const queries = [
                { query: "rehearsal", correctedHits: 160, rawHits: 160 },
                {
                    query: "0-10699",
                    correctedHits: 1,
                    rawHits: 1,
                    id: "benchmark-0",
                },
                {
                    query: "beryllium",
                    correctedHits: 1,
                    rawHits: 0,
                    id: "benchmark-0",
                },
            ];
            try {
                await measure("beryllium", 1, "benchmark-0");
                const corrected = new Map<
                    string,
                    Awaited<ReturnType<typeof measure>>[]
                >();
                for (const { query, correctedHits, id } of queries) {
                    const samples = [];
                    for (let sample = 0; sample < 5; sample++) {
                        samples.push(await measure(query, correctedHits, id));
                    }
                    corrected.set(query, samples);
                }
                await db()
                    .delete(transcriptCorrections)
                    .where(eq(transcriptCorrections.userId, userId));
                const results = [];
                for (const { query, rawHits, id } of queries) {
                    const raw = [];
                    for (let sample = 0; sample < 5; sample++) {
                        raw.push(
                            await measure(
                                query,
                                rawHits,
                                rawHits ? id : undefined,
                            ),
                        );
                    }
                    results.push({
                        query,
                        corrected: corrected.get(query),
                        raw,
                    });
                }
                console.info(
                    "[item-search benchmark]",
                    JSON.stringify({
                        node: process.version,
                        itemCount,
                        correctedCount,
                        largestBytes,
                        totalBytes,
                        results,
                    }),
                );
            } finally {
                timed.mockRestore();
                turnReads.mockRestore();
                await db().delete(users).where(eq(users.id, userId));
            }
        },
        120_000,
    );
});
