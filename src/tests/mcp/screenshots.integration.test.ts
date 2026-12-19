import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { and, eq } from "drizzle-orm";
import {
    afterAll,
    beforeAll,
    beforeEach,
    describe,
    expect,
    it,
    vi,
} from "vitest";
import { z } from "zod";
import {
    aiEnhancements,
    chatterItems,
    folderShares,
    itemShares,
    mcpAccessLog,
    recordingFolderAssignments,
    recordingFolders,
    recordingScreenshots,
    restrictedFolderMembers,
    transcriptions,
    users,
} from "@/db/schema";
import { encryptJsonField, encryptText } from "@/lib/encryption/fields";
import type { McpCaller } from "@/lib/mcp/caller";
import { mcpScreenshotSchema } from "@/lib/mcp/data/screenshots";
import { buildMcpServer } from "@/lib/mcp/registry";
import type { McpRole } from "@/lib/mcp/roles";
import { ALL_TOOLS } from "@/lib/mcp/tools";
import { MAX_SCREENSHOT_BYTES } from "@/lib/recording-sessions/screenshot-config";
import { requireRecordingView } from "@/lib/sharing/access";
import { StorageObjectMissingError } from "@/lib/storage/errors";
import { editSummary } from "@/lib/summary/edits";
import { insertAttachedScreenshot } from "@/tests/helpers/attached-screenshots";
import {
    createMigratedTestDatabase,
    getTestDatabaseUrl,
    type TestPostgresDatabase,
} from "@/tests/integration/postgres";
import {
    insertRecording,
    insertTranscript,
    serviceCaller,
    userCaller,
} from "@/tests/mcp/fixtures";

const mocks = vi.hoisted(() => ({
    database: null as TestPostgresDatabase | null,
    openRead: vi.fn(),
    curates: vi.fn(),
}));
vi.mock("@/db", () => ({
    get db() {
        return mocks.database?.db;
    },
    sqlClient: null,
}));
vi.mock("@/lib/org/config", () => ({
    getOrgUserId: async () => "org",
    isOrgScopeVisible: () => true,
}));
vi.mock("@/lib/env", () => ({
    env: {
        AUTHZ_MODE: "local",
        APP_URL: "https://app.example.test",
        ENCRYPTION_KEY:
            "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
    },
}));
vi.mock("@/lib/authz/curator", () => ({
    userCuratesOrganizationNow: mocks.curates,
}));
vi.mock("@/lib/mcp/rate-limit", () => ({ allowMcpScan: async () => true }));
vi.mock("@/lib/folder-exports/jobs", () => ({
    enqueueExportPlansForUser: vi.fn().mockResolvedValue(undefined),
}));
vi.mock("@/lib/storage/factory", () => {
    const make = () => ({ openRead: mocks.openRead });
    return {
        createMediaStorage: make,
        createPlainStorage: make,
    };
});

const url = getTestDatabaseUrl();
const owner = "owner";
const receiver = "receiver";
const roles: McpRole[] = ["transcripts:read"];

function caller(id = owner, permissions = roles) {
    return userCaller(id, `${id}@example.test`, permissions, "org");
}

async function withClient(
    caller: McpCaller,
    run: (client: Client) => Promise<void>,
    signal?: AbortSignal,
) {
    const server = buildMcpServer(ALL_TOOLS, caller, null, signal);
    const client = new Client({ name: "test-client", version: "1" });
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    await server.connect(serverSide);
    await client.connect(clientSide);
    try {
        await run(client);
    } finally {
        await client.close();
        await server.close();
    }
}

function getImage(client: Client, recording: string, screenshot: string) {
    return client.callTool({
        name: "get_screenshot",
        arguments: { recording, screenshot },
    });
}

function original(ciphertext: Buffer) {
    return {
        totalSize: ciphertext.length,
        body: new ReadableStream<Uint8Array>({
            start(controller) {
                controller.enqueue(new Uint8Array(ciphertext));
                controller.close();
            },
        }),
    };
}

describe.skipIf(!url)("MCP meeting screenshots", () => {
    let database: TestPostgresDatabase;
    beforeAll(async () => {
        database = await createMigratedTestDatabase(
            url ?? "",
            "mcp_screenshot",
        );
        mocks.database = database;
        await database.db.insert(users).values(
            [owner, receiver, "org"].map<typeof users.$inferInsert>((id) => ({
                id,
                email: `${id}@example.test`,
                name: id,
                role: id === "org" ? "org" : "user",
            })),
        );
        await database.db.insert(recordingFolders).values([
            {
                id: "published",
                userId: "org",
                name: "Published",
                nameHash: "c".repeat(64),
                kind: "custom",
            },
            {
                id: "restricted",
                userId: "org",
                name: "Restricted",
                nameHash: "d".repeat(64),
                kind: "custom",
                restrictedAt: new Date(),
            },
        ]);
    }, 120_000);
    afterAll(async () => {
        await database?.dispose();
    }, 30_000);
    beforeEach(async () => {
        mocks.openRead.mockReset();
        mocks.curates.mockReset().mockResolvedValue(false);
        await database.db.delete(mcpAccessLog);
    });

    async function setup(id: string) {
        await insertRecording(database.db, { id, userId: owner });
        const shot = await insertAttachedScreenshot(database.db, id, owner);
        mocks.openRead.mockImplementation(async () =>
            original(shot.ciphertext),
        );
        return shot;
    }

    it("returns structured metadata, a single authenticated image and one audit with both target IDs", async () => {
        const id = "tool-audit";
        const shot = await setup(id);
        await withClient(caller(), async (client) => {
            expect(
                (await client.listTools()).tools.some(
                    ({ name }) => name === "get_screenshot",
                ),
            ).toBe(true);
            const result = await getImage(client, id, "#screenshot-3");
            const expected = {
                recording_id: id,
                id: shot.id,
                number: 3,
                at_ms: 4100,
                width: 128,
                height: 72,
                mime_type: "image/jpeg",
            };
            expect(result.structuredContent).toEqual(expected);
            expect(result.content).toEqual([
                { type: "text", text: expect.any(String) },
                {
                    type: "image",
                    data: shot.image.toString("base64"),
                    mimeType: "image/jpeg",
                },
            ]);
        });
        expect(
            await database.db
                .select({
                    tool: mcpAccessLog.tool,
                    outcome: mcpAccessLog.outcome,
                    targets: mcpAccessLog.targetIds,
                })
                .from(mcpAccessLog),
        ).toEqual([
            { tool: "get_screenshot", outcome: "ok", targets: [id, shot.id] },
        ]);
    });

    it("shares images with Organization services and accepted recipients, while filtering denied and mismatched IDs", async () => {
        const id = "scoped";
        const shot = await setup(id);
        await insertRecording(database.db, { id: "different", userId: owner });
        await withClient(caller(receiver), async (client) => {
            expect(await getImage(client, id, shot.id)).toMatchObject({
                isError: true,
                content: [{ text: '{"error":"Not found"}' }],
            });
        });
        expect(mocks.openRead).not.toHaveBeenCalled();
        await database.db
            .insert(recordingFolderAssignments)
            .values({ userId: owner, itemId: id, folderId: "published" });
        await withClient(serviceCaller("org", roles), async (client) => {
            expect(
                (await getImage(client, id, shot.id)).structuredContent,
            ).toMatchObject({ id: shot.id });
        });
        await database.db
            .delete(recordingFolderAssignments)
            .where(eq(recordingFolderAssignments.itemId, id));
        await database.db.insert(itemShares).values({
            userId: owner,
            itemId: id,
            state: "accepted",
            receiverUserId: receiver,
        });
        await withClient(
            caller(receiver, ["transcripts:read", "summaries:read"]),
            async (client) => {
                expect(
                    (await getImage(client, id, shot.id)).structuredContent,
                ).toMatchObject({ id: shot.id });
            },
        );
        await withClient(caller(), async (client) => {
            for (const [recording, screenshot] of [
                ["different", shot.id],
                [id, "#screenshot-03"],
                [id, "#screenshot-2"],
            ]) {
                expect(
                    (await getImage(client, recording, screenshot)).isError,
                ).toBe(true);
            }
        });
        expect(mocks.openRead).toHaveBeenCalledTimes(2);
    });

    it.each([
        "private folder",
        "restricted folder",
    ])("gives the image to a reader of a shared %s until the access ends", async (place) => {
        const id = place.replace(" ", "-");
        const shot = await setup(id);
        const restricted = place === "restricted folder";
        const folderId = restricted ? "restricted" : "owner-folder";
        if (restricted)
            await database.db
                .insert(restrictedFolderMembers)
                .values({ folderId, userId: receiver });
        else {
            await database.db.insert(recordingFolders).values({
                id: folderId,
                userId: owner,
                name: "Interviews",
                nameHash: "e".repeat(64),
                kind: "custom",
            });
            await database.db.insert(folderShares).values({
                folderId,
                userId: owner,
                receiverUserId: receiver,
                state: "accepted",
            });
        }
        await database.db.insert(recordingFolderAssignments).values({
            itemId: id,
            userId: owner,
            folderId,
            withheld: restricted,
        });
        const notFound = {
            isError: true,
            content: [{ text: '{"error":"Not found"}' }],
        };
        await withClient(serviceCaller("org", roles), async (client) => {
            expect(await getImage(client, id, shot.id)).toMatchObject(notFound);
        });
        await withClient(caller(receiver), async (client) => {
            expect(
                (await getImage(client, id, "#screenshot-3")).structuredContent,
            ).toMatchObject({ id: shot.id });
            if (restricted) await database.db.delete(restrictedFolderMembers);
            else await database.db.delete(folderShares);
            expect(await getImage(client, id, shot.id)).toMatchObject(notFound);
        });
        expect(mocks.openRead).toHaveBeenCalledTimes(1);
    });

    it("keeps equal numbers of two recordings apart", async () => {
        const first = await setup("same-number-first");
        const second = await setup("same-number-second");
        await withClient(caller(), async (client) => {
            for (const [recording, shot] of [
                ["same-number-first", first],
                ["same-number-second", second],
            ] as const) {
                mocks.openRead.mockImplementation(async (key: string) => {
                    expect(key).toBe(shot.storageKey);
                    return original(shot.ciphertext);
                });
                expect(
                    (await getImage(client, recording, "#screenshot-3"))
                        .structuredContent,
                ).toMatchObject({ recording_id: recording, id: shot.id });
            }
            expect(
                (await getImage(client, "same-number-first", second.id))
                    .isError,
            ).toBe(true);
        });
        expect(mocks.openRead).toHaveBeenCalledTimes(2);
    });

    it("serves the hundredth image, and nothing of a recording in the trash", async () => {
        const id = "hundredth";
        await setup(id);
        const last = await insertAttachedScreenshot(
            database.db,
            id,
            owner,
            100,
            9000,
        );
        await database.db
            .update(recordingScreenshots)
            .set({ mimeType: "image/webp" })
            .where(eq(recordingScreenshots.id, last.id));
        mocks.openRead.mockImplementation(async () =>
            original(last.ciphertext),
        );
        await withClient(caller(), async (client) => {
            expect(await getImage(client, id, "#screenshot-100")).toMatchObject(
                {
                    structuredContent: {
                        id: last.id,
                        number: 100,
                        mime_type: "image/webp",
                    },
                    content: [{ type: "text" }, { mimeType: "image/webp" }],
                },
            );
            await database.db
                .update(chatterItems)
                .set({ deletedAt: new Date() })
                .where(eq(chatterItems.id, id));
            for (const name of ["#screenshot-100", last.id])
                expect((await getImage(client, id, name)).isError).toBe(true);
        });
        expect(mocks.openRead).toHaveBeenCalledTimes(1);
    });

    it("returns no image, and says no more than it must, when the stored original is unusable", async () => {
        const id = "unusable";
        const shot = await setup(id);
        const other = await insertAttachedScreenshot(
            database.db,
            id,
            owner,
            4,
            5000,
        );
        const damaged = Buffer.from(shot.ciphertext);
        damaged[damaged.length - 1] ^= 1;
        const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
        const reads = [
            [
                "Not found",
                () => Promise.reject(new StorageObjectMissingError()),
            ],
            ["Internal error", () => Promise.reject(new Error("bucket down"))],
            ["Internal error", async () => original(damaged)],
            ["Internal error", async () => original(other.ciphertext)],
            [
                "Internal error",
                async () => original(shot.ciphertext.subarray(0, -1)),
            ],
            [
                "Internal error",
                async () => ({
                    ...original(
                        Buffer.concat([shot.ciphertext, Buffer.from([0])]),
                    ),
                    totalSize: null,
                }),
            ],
        ] as const;
        await withClient(caller(), async (client) => {
            for (const [error, read] of reads) {
                mocks.openRead.mockImplementationOnce(read);
                const result = await getImage(client, id, shot.id);
                expect(result.isError).toBe(true);
                expect(result.content).toEqual([
                    { type: "text", text: JSON.stringify({ error }) },
                ]);
            }
            await database.db
                .update(recordingScreenshots)
                .set({ byteSize: MAX_SCREENSHOT_BYTES + 1 })
                .where(eq(recordingScreenshots.id, shot.id));
            expect((await getImage(client, id, shot.id)).isError).toBe(true);
        });
        expect(mocks.openRead).toHaveBeenCalledTimes(reads.length);
        warn.mockRestore();
        const logged = await database.db
            .select({
                outcome: mcpAccessLog.outcome,
                targets: mcpAccessLog.targetIds,
            })
            .from(mcpAccessLog);
        expect(logged).toHaveLength(reads.length + 1);
        expect(logged.every(({ targets }) => targets?.length === 0)).toBe(true);
        expect(logged.some(({ outcome }) => outcome === "ok")).toBe(false);
    });

    it("does not list or run the image tool without a transcript or summary permission", async () => {
        await withClient(caller(owner, ["tasks:read"]), async (client) => {
            expect(
                (await client.listTools()).tools.map(({ name }) => name),
            ).not.toContain("get_screenshot");
            expect(await getImage(client, "private", "image")).toMatchObject({
                isError: true,
                content: [{ text: '{"error":"Unknown tool"}' }],
            });
        });
        expect(mocks.openRead).not.toHaveBeenCalled();
    });

    async function addSummary(
        recordingId: string,
        values: {
            prose: string;
            source?: "riffado" | "plaud";
            points?: string[];
            actions?: string[];
            id?: string;
        },
    ) {
        const source = values.source ?? "riffado";
        const id = values.id ?? `${recordingId}-${source}`;
        await database.db.insert(aiEnhancements).values({
            id,
            userId: owner,
            itemId: recordingId,
            source,
            provider: "test",
            model: "test",
            summary: encryptText(values.prose),
            keyPoints: encryptJsonField(values.points ?? []),
            actionItems: encryptJsonField(values.actions ?? []),
        });
        return id;
    }

    function getSummary(client: Client, recording: string) {
        return client.callTool({
            name: "get_summary",
            arguments: { recording },
        });
    }

    it.each([
        ["unused footnote", "Prose.\n\n[^unused]: ![Diagram](#screenshot-3)"],
        ["speaker link", "[![Diagram](#screenshot-3)](#speaker-1)"],
    ])("denies a summary-only image referenced inside a %s", async (example, prose) => {
        const id = `hidden-${example.replaceAll(" ", "-")}`;
        const shot = await setup(id);
        await addSummary(id, { prose });
        await withClient(caller(owner, ["summaries:read"]), async (client) => {
            expect(
                (await getSummary(client, id)).structuredContent,
            ).toMatchObject({
                summary: prose,
                screenshots: [],
            });
            expect(await getImage(client, id, shot.id)).toMatchObject({
                isError: true,
                content: [{ text: '{"error":"Not found"}' }],
            });
        });
        expect(mocks.openRead).not.toHaveBeenCalled();
    });

    it.each([
        {
            grant: "curator only",
            retained: false,
            permissions: ["transcripts:read"] as McpRole[],
        },
        {
            grant: "summary via curator only",
            retained: false,
            permissions: ["summaries:read"] as McpRole[],
        },
        {
            grant: "curator and direct share",
            retained: true,
            permissions: ["transcripts:read"] as McpRole[],
        },
    ])("rechecks current grants after curator revocation with $grant", async ({
        grant,
        retained,
        permissions,
    }) => {
        const id = grant.replaceAll(" ", "-");
        const shot = await setup(id);
        await addSummary(id, { prose: "![Diagram](#screenshot-3)" });
        await database.db.insert(recordingFolderAssignments).values({
            itemId: id,
            userId: owner,
            folderId: "restricted",
            withheld: true,
        });
        if (retained) {
            await database.db.insert(itemShares).values({
                itemId: id,
                userId: owner,
                receiverUserId: receiver,
                state: "accepted",
            });
        }
        mocks.curates.mockResolvedValue(true);
        mocks.openRead.mockImplementationOnce(async () => {
            mocks.curates.mockResolvedValue(false);
            return original(shot.ciphertext);
        });
        await withClient(
            { ...caller(receiver, permissions), isCurator: true },
            async (client) => {
                const result = await getImage(client, id, shot.id);
                if (retained)
                    expect(result.structuredContent).toMatchObject({
                        id: shot.id,
                    });
                else
                    expect(result).toMatchObject({
                        isError: true,
                        content: [{ text: '{"error":"Not found"}' }],
                    });
            },
        );
        expect(mocks.openRead).toHaveBeenCalledTimes(1);
        expect(mocks.curates).toHaveBeenCalledExactlyOnceWith(receiver);
    });

    it("shares the selected prose and key-point references between get_summary and the summary-only image tool", async () => {
        const id = "summary-scope";
        const shot = await setup(id);
        const fourth = await insertAttachedScreenshot(
            database.db,
            id,
            owner,
            4,
            5000,
        );
        const fifth = await insertAttachedScreenshot(
            database.db,
            id,
            owner,
            5,
            6000,
        );
        await addSummary(id, {
            source: "plaud",
            prose: "![Older](#screenshot-5)",
        });
        await addSummary(id, {
            prose: "![Prose](#screenshot-3)",
            points: [
                "![Key point](#screenshot-4)",
                "![Repeated](#screenshot-3)",
                "![Missing](#screenshot-7)",
            ],
            actions: ["![Task only](#screenshot-5)"],
        });
        await withClient(
            caller(owner, ["summaries:read", "tasks:read"]),
            async (client) => {
                expect(
                    (await client.listTools()).tools.map(({ name }) => name),
                ).toContain("get_screenshot");
                expect(
                    (await getSummary(client, id)).structuredContent,
                ).toMatchObject({
                    source: "riffado",
                    action_items: ["![Task only](#screenshot-5)"],
                    screenshots: [
                        { id: shot.id, number: 3 },
                        { id: fourth.id, number: 4 },
                    ],
                });
                expect(
                    (await getImage(client, id, "#screenshot-3"))
                        .structuredContent,
                ).toMatchObject({ id: shot.id });
                mocks.openRead.mockImplementationOnce(async () =>
                    original(fourth.ciphertext),
                );
                expect(
                    (await getImage(client, id, fourth.id)).structuredContent,
                ).toMatchObject({ id: fourth.id });
                expect(await getImage(client, id, fifth.id)).toMatchObject({
                    isError: true,
                    content: [{ text: '{"error":"Not found"}' }],
                });
            },
        );
        await withClient(
            caller(owner, ["summaries:read", "transcripts:read"]),
            async (client) => {
                mocks.openRead.mockImplementationOnce(async () =>
                    original(fifth.ciphertext),
                );
                expect(
                    (await getImage(client, id, fifth.id)).structuredContent,
                ).toMatchObject({ id: fifth.id });
            },
        );
        expect(mocks.openRead).toHaveBeenCalledTimes(3);
    });

    it("uses an authorized manual edit on the next read, falls back to Plaud, and denies a reaped summary", async () => {
        const id = "summary-edit";
        const shot = await setup(id);
        await addSummary(id, {
            source: "plaud",
            prose: "![Plaud chart](#screenshot-3)",
        });
        const summaryId = await addSummary(id, { prose: "Just text." });
        const access = await requireRecordingView(owner, id, "private");
        await withClient(caller(owner, ["summaries:read"]), async (client) => {
            expect((await getImage(client, id, shot.id)).isError).toBe(true);
            const edited = await editSummary({
                access,
                actorUserId: owner,
                itemId: id,
                summaryId,
                revision: 0,
                summary: "![Added by the owner](#screenshot-3)",
                keyPoints: [],
            });
            expect(
                (await getImage(client, id, shot.id)).structuredContent,
            ).toMatchObject({ id: shot.id });
            await editSummary({
                access,
                actorUserId: owner,
                itemId: id,
                summaryId,
                revision: edited.revision,
                summary:
                    "![Encoded](#screenshot-%33)\n\n![Ref][r]\n\n[r]: #screenshot-3",
                keyPoints: [],
            });
            expect(
                (await getSummary(client, id)).structuredContent,
            ).toMatchObject({ screenshots: [] });
            expect((await getImage(client, id, shot.id)).isError).toBe(true);
            await database.db
                .delete(aiEnhancements)
                .where(
                    and(
                        eq(aiEnhancements.id, summaryId),
                        eq(aiEnhancements.userId, owner),
                    ),
                );
            expect(
                (await getSummary(client, id)).structuredContent,
            ).toMatchObject({
                source: "plaud",
                screenshots: [{ id: shot.id }],
            });
            expect(
                (await getImage(client, id, shot.id)).structuredContent,
            ).toMatchObject({ id: shot.id });
            await database.db
                .update(chatterItems)
                .set({ summaryReapedAt: new Date() })
                .where(eq(chatterItems.id, id));
            expect(
                (await getSummary(client, id)).structuredContent,
            ).toMatchObject({ summary: null, screenshots: [] });
            expect((await getImage(client, id, shot.id)).isError).toBe(true);
        });
        expect(mocks.openRead).toHaveBeenCalledTimes(2);
    });

    it.each([
        "edit",
        "replace",
        "erase",
        "withdraw",
    ] as const)("drops the image when %s changes the authorized summary during the blob read", async (change) => {
        const id = `summary-${change}-in-flight`;
        const shot = await setup(id);
        const prose = "![Still referenced](#screenshot-3)";
        const summaryId = await addSummary(id, { prose });
        await database.db.insert(itemShares).values({
            itemId: id,
            userId: owner,
            receiverUserId: receiver,
            state: "accepted",
        });
        mocks.openRead.mockImplementationOnce(async () => {
            if (change === "edit")
                await database.db
                    .update(aiEnhancements)
                    .set({ revision: 1 })
                    .where(eq(aiEnhancements.id, summaryId));
            else if (change === "withdraw")
                await database.db
                    .delete(itemShares)
                    .where(eq(itemShares.itemId, id));
            else {
                await database.db
                    .delete(aiEnhancements)
                    .where(eq(aiEnhancements.id, summaryId));
                if (change === "replace")
                    await addSummary(id, {
                        prose,
                        id: `${summaryId}-replacement`,
                    });
            }
            return original(shot.ciphertext);
        });
        await withClient(
            caller(receiver, ["summaries:read"]),
            async (client) => {
                expect(await getImage(client, id, shot.id)).toMatchObject({
                    isError: true,
                    content: [{ text: '{"error":"Not found"}' }],
                });
            },
        );
        expect(mocks.openRead).toHaveBeenCalledTimes(1);
        expect(
            await database.db
                .select({
                    outcome: mcpAccessLog.outcome,
                    targets: mcpAccessLog.targetIds,
                })
                .from(mcpAccessLog),
        ).toEqual([{ outcome: "not_found", targets: [] }]);
    });

    it.each([
        "withdraw",
        "cut",
        "delete",
    ] as const)("fails closed when %s wins during storage I/O", async (change) => {
        const id = `during-${change}`;
        const shot = await setup(id);
        await database.db.insert(itemShares).values({
            userId: owner,
            itemId: id,
            state: "accepted",
            receiverUserId: receiver,
        });
        mocks.openRead.mockImplementationOnce(async () => {
            if (change === "withdraw")
                await database.db
                    .delete(itemShares)
                    .where(eq(itemShares.itemId, id));
            else if (change === "cut")
                await database.db
                    .update(recordingScreenshots)
                    .set({ offsetMs: 200 })
                    .where(eq(recordingScreenshots.id, shot.id));
            else
                await database.db
                    .delete(recordingScreenshots)
                    .where(eq(recordingScreenshots.id, shot.id));
            return original(shot.ciphertext);
        });
        await withClient(caller(receiver), async (client) => {
            expect(await getImage(client, id, shot.id)).toMatchObject({
                isError: true,
                content: [{ text: '{"error":"Not found"}' }],
            });
        });
        expect(
            await database.db
                .select({
                    outcome: mcpAccessLog.outcome,
                    targets: mcpAccessLog.targetIds,
                })
                .from(mcpAccessLog),
        ).toEqual([{ outcome: "not_found", targets: [] }]);
    });

    it("uses the request abort signal for the image read", async () => {
        const id = "aborted-image";
        const shot = await setup(id);
        const abort = new AbortController();
        let captured: AbortSignal | undefined;
        mocks.openRead.mockImplementationOnce(
            async (_key, _range, signal: AbortSignal) => {
                captured = signal;
                abort.abort();
                return original(shot.ciphertext);
            },
        );
        await withClient(
            caller(),
            async (client) => {
                expect(await getImage(client, id, shot.id)).toMatchObject({
                    isError: true,
                    content: [{ text: '{"error":"Internal error"}' }],
                });
            },
            abort.signal,
        );
        expect(mocks.openRead).toHaveBeenCalledTimes(1);
        expect(captured?.aborted).toBe(true);
    });

    it.each([
        "overlapping",
        "untimed",
    ] as const)("assigns screenshots to their first piece across sequential %s transcript pages", async (timing) => {
        const id = `paginated-${timing}`;
        await setup(id);
        await insertAttachedScreenshot(database.db, id, owner, 4, 11000);
        await insertAttachedScreenshot(database.db, id, owner, 5, 100);
        await insertTranscript(database.db, id, owner);
        await database.db
            .update(transcriptions)
            .set({
                turns: encryptJsonField([
                    {
                        startMs: 1000,
                        endMs: timing === "untimed" ? 1000 : 10000,
                        speaker: "speaker_1",
                        text: "a".repeat(81_000),
                    },
                    {
                        startMs: 5000,
                        endMs: timing === "untimed" ? 5000 : 6000,
                        speaker: "speaker_2",
                        text: "Next.",
                    },
                ]),
            })
            .where(eq(transcriptions.recordingId, id));
        await withClient(caller(), async (client) => {
            let cursor: string | undefined;
            const pages =
                timing === "untimed" ? [[5, 3, 4], [], []] : [[5, 3], [], [4]];
            for (const [page, expected] of pages.entries()) {
                const result = await client.callTool({
                    name: "get_transcript",
                    arguments: { recording: id, cursor },
                });
                expect(result.isError).not.toBe(true);
                const content = z
                    .object({
                        screenshots: z.array(mcpScreenshotSchema),
                        next_cursor: z.string().nullable(),
                    })
                    .parse(result.structuredContent);
                expect(content.screenshots.map(({ number }) => number)).toEqual(
                    expected,
                );
                if (page === pages.length - 1) {
                    expect(content.next_cursor).toBeNull();
                } else {
                    expect(content.next_cursor).toEqual(expect.any(String));
                    expect(content.next_cursor).not.toBe(cursor);
                    cursor = content.next_cursor ?? undefined;
                }
            }
        });
    });
});
