import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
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
import { z } from "zod";
import { lockProfileMutation } from "@/db/queries/profile-mutations";
import {
    apiCredentials,
    processingProfileRevisions,
    processingProfiles,
    recordingFolders,
    restrictedFolderMembers,
    userAccessStates,
    users,
} from "@/db/schema";
import { hasWaitingProfileMutation } from "@/tests/helpers/profile-mutation-lock";
import {
    createMigratedTestDatabase,
    getTestDatabaseUrl,
    type TestPostgresDatabase,
} from "@/tests/integration/postgres";

const { dbProxy, dbRef, mockEnv, holder } = vi.hoisted(() => {
    const ref: { current: Record<PropertyKey, unknown> | null } = {
        current: null,
    };
    return {
        holder: { curator: false },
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
            APP_URL: "https://chatterbox.example.com",
            ORG_ACCOUNT_EMAIL: "org@example.com",
            ORG_ACCOUNT_PASSWORD: "organization-password",
            ENCRYPTION_KEY:
                "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
            BETTER_AUTH_SECRET: "test-secret-test-secret-test-secret-00",
            DATABASE_URL: "postgres://db.example.com/test",
        },
    };
});

vi.mock("@/db", () => ({ db: dbProxy, sqlClient: null }));
vi.mock("@/lib/env", () => ({ env: mockEnv }));
vi.mock("@/lib/mcp/audit", () => ({ recordMcpAccess: vi.fn() }));
vi.mock("@/lib/identity/factory", () => ({ isIdpAuthorization: () => true }));
vi.mock("@/lib/authz/access-state", () => ({
    holderAccess: async () => ({
        ok: true,
        capabilities: new Set(holder.curator ? ["use", "org.curate"] : ["use"]),
        verifiedAt: new Date(),
    }),
}));

import { AI_OUTPUT_LANGUAGES } from "@/lib/ai/summary-presets";
import { encrypt } from "@/lib/encryption";
import { encryptText } from "@/lib/encryption/fields";
import type { McpCaller } from "@/lib/mcp/caller";
import { buildMcpServer } from "@/lib/mcp/registry";
import { ALL_TOOLS } from "@/lib/mcp/tools";
import { defaultProfileSettings } from "@/lib/profiles/settings";
import { transcriptionLanguageOptions } from "@/lib/recordings/language";
import { serviceCaller, userCaller } from "@/tests/mcp/fixtures";

const databaseUrl = getTestDatabaseUrl();
const ALICE = "alice";
const BOB = "bob";
const ORG = "org";
const KEY = "seeded-secret-key";
const URL = "https://provider.example.com/api";
const URL_WITH_CREDENTIALS =
    "https://endpoint-user:endpoint-password@another.example.com/private";
const profileIdentity = z.object({
    profile: z.object({ id: z.string(), version: z.number() }),
});
const CONSENT = { explicit_user_consent: true };
const CREATE = {
    name: "Meeting notes",
    scope: "personal",
    channel: "audio",
    ...CONSENT,
};
const alice = {
    ...userCaller(ALICE, "alice@example.com", ["profiles:manage"], ORG),
    isCurator: true,
};
const bob = userCaller(BOB, "bob@example.com", ["profiles:manage"], ORG);

describe.skipIf(!databaseUrl)("processing profiles over MCP", () => {
    let database: TestPostgresDatabase;
    let client: Client;

    async function connect(caller: McpCaller = alice) {
        await client?.close();
        client = new Client({ name: "test", version: "1" });
        const server = buildMcpServer(ALL_TOOLS, caller, null);
        const [a, b] = InMemoryTransport.createLinkedPair();
        await Promise.all([server.connect(a), client.connect(b)]);
    }

    async function call(name: string, args: Record<string, unknown> = {}) {
        return client.callTool({ name, arguments: args });
    }

    async function success(name: string, args?: Record<string, unknown>) {
        const result = await call(name, args);
        expect(result.isError, JSON.stringify(result.content)).toBeFalsy();
        return result.structuredContent;
    }

    async function failure(
        name: string,
        args: Record<string, unknown>,
        message: string,
    ) {
        const result = await call(name, args);
        expect(result.isError).toBe(true);
        expect(result.content).toEqual([
            expect.objectContaining({ text: expect.stringContaining(message) }),
        ]);
        return result.content;
    }

    async function create(args: Record<string, unknown> = {}) {
        const result = await success("create_profile", { ...CREATE, ...args });
        return profileIdentity.parse(result).profile;
    }

    beforeAll(async () => {
        database = await createMigratedTestDatabase(
            databaseUrl ?? "",
            "mcp_profiles",
        );
        dbRef.current = database.db as unknown as Record<PropertyKey, unknown>;
    }, 120_000);

    afterAll(async () => {
        await client?.close();
        dbRef.current = null;
        await database?.dispose();
    }, 30_000);

    beforeEach(async () => {
        holder.curator = false;
        const { db } = database;
        await db.delete(users);
        await db.insert(users).values([
            { id: ALICE, email: "alice@example.com" },
            { id: BOB, email: "bob@example.com" },
            { id: ORG, email: "org@example.com", role: "org" },
        ]);
        await db.insert(apiCredentials).values([
            {
                id: "personal",
                userId: ALICE,
                provider: "Codex",
                defaultModel: "text-model",
                isDefaultEnhancement: true,
                apiKey: encrypt(KEY),
                baseUrl: URL,
            },
            {
                id: "disabled",
                userId: ALICE,
                provider: "Custom",
                disabledAt: new Date(),
                apiKey: encrypt(KEY),
                baseUrl: URL,
            },
            {
                id: "org-asr",
                userId: ORG,
                provider: "ElevenLabs",
                isDefaultTranscription: true,
                apiKey: encrypt(KEY),
                baseUrl: URL_WITH_CREDENTIALS,
            },
            {
                id: "foreign",
                userId: BOB,
                provider: "Custom",
                apiKey: encrypt(KEY),
                baseUrl: URL,
            },
        ]);
        for (const [id, userId, parentId, restricted] of [
            ["root", ALICE, null, false],
            ["folder", ALICE, "root", false],
            ["child", ALICE, "folder", false],
            ["other", BOB, null, false],
            ["org-root", ORG, null, false],
            ["org-folder", ORG, "org-root", false],
            ["restricted", ORG, "org-root", true],
        ] as const) {
            await db.insert(recordingFolders).values({
                id,
                userId,
                parentId,
                name: encryptText(id),
                nameHash: id,
                kind: parentId
                    ? "custom"
                    : userId === ORG
                      ? "public"
                      : "private",
                restrictedAt: restricted ? new Date() : null,
            });
        }
        await connect();
    });

    it("lists available profiles and hides another person's profile, even when copying it", async () => {
        await connect(bob);
        const foreign = await create();
        await connect();
        const own = await create({
            channel: "mail",
            description: "For correspondence",
        });
        holder.curator = true;
        const org = await create({ scope: "organization" });
        await database.db
            .update(processingProfiles)
            .set({ isDefault: true })
            .where(eq(processingProfiles.id, org.id));
        holder.curator = false;
        expect(
            await success("list_profiles", {
                channel: "mail",
                scope: "personal",
            }),
        ).toMatchObject({
            profiles: [
                {
                    id: own.id,
                    description: "For correspondence",
                    can_edit: true,
                },
            ],
        });
        expect(
            await success("list_profiles", { scope: "organization" }),
        ).toMatchObject({
            profiles: [
                {
                    id: org.id,
                    can_edit: false,
                    is_your_default: true,
                    is_organization_default: true,
                },
            ],
        });
        const hidden = await failure(
            "get_profile",
            { id: foreign.id },
            "Not found",
        );
        expect(
            await failure("get_profile", { id: "missing" }, "Not found"),
        ).toEqual(hidden);
        await failure(
            "create_profile",
            { ...CREATE, copy_from: foreign.id },
            "Not found",
        );
        await failure(
            "update_profile",
            { id: foreign.id, version: 1, name: "Other", ...CONSENT },
            "Not found",
        );
        await failure(
            "update_profile",
            { id: org.id, version: 1, name: "Other", ...CONSENT },
            "cannot edit",
        );
    });

    it("checks current curation for every call and omits the tools for services", async () => {
        await failure(
            "create_profile",
            { ...CREATE, scope: "organization" },
            "curator",
        );
        holder.curator = true;
        const org = await create({ scope: "organization" });
        await success("update_profile", {
            id: org.id,
            version: 1,
            name: "Curated",
            ...CONSENT,
        });
        await success("set_folder_profile", {
            folder_id: "org-folder",
            channel: "audio",
            mode: "profile_id",
            profile_id: org.id,
            ...CONSENT,
        });
        holder.curator = false;
        await failure(
            "update_profile",
            { id: org.id, version: 2, name: "Refused", ...CONSENT },
            "cannot edit",
        );
        await failure(
            "set_folder_profile",
            {
                folder_id: "org-folder",
                channel: "audio",
                mode: "inherit",
                ...CONSENT,
            },
            "cannot change",
        );
        await connect(serviceCaller(ORG, ["profiles:manage"]));
        expect((await client.listTools()).tools).toEqual([]);
        await failure("list_profiles", {}, "Unknown tool");
    });

    it("says when the instance has no Organization profiles", async () => {
        mockEnv.SELF_HOST_MODE = "local";
        try {
            await failure(
                "create_profile",
                { ...CREATE, scope: "organization" },
                "not available on this instance",
            );
        } finally {
            mockEnv.SELF_HOST_MODE = "shared";
        }
    });

    it("rejects malformed ids before looking them up without returning the values", async () => {
        const { id } = await create();
        using select = vi.spyOn(database.db, "select");
        const pastedKey = "key+example=";
        const folderArgs = { channel: "audio", mode: "profile_id", ...CONSENT };
        const cases = [
            ["get_profile", { id: URL }, URL],
            ["update_profile", { id: `${id}\n`, version: 1, ...CONSENT }, id],
            ["get_folder_profiles", { folder_id: "folder\t" }, "folder\t"],
            [
                "set_folder_profile",
                { ...folderArgs, folder_id: URL, profile_id: id },
                URL,
            ],
            [
                "set_folder_profile",
                { ...folderArgs, folder_id: "folder", profile_id: URL },
                URL,
            ],
            ["create_profile", { ...CREATE, copy_from: URL }, URL],
            [
                "create_profile",
                { ...CREATE, changes: { summary: { provider: pastedKey } } },
                pastedKey,
            ],
        ] as const;
        for (const [tool, args, value] of cases) {
            const result = await call(tool, args);
            expect.soft(result.isError).toBe(true);
            expect.soft(result.content).toEqual([
                expect.objectContaining({
                    text: expect.stringContaining("Invalid arguments"),
                }),
            ]);
            expect.soft(result.content).toEqual([
                expect.objectContaining({
                    text: expect.not.stringContaining(
                        JSON.stringify(value).slice(1, -1),
                    ),
                }),
            ]);
        }
        expect(select).not.toHaveBeenCalled();
    });

    it.each([
        "create_profile",
        "update_profile",
    ])("%s refuses a newly selected disabled provider", async (tool) => {
        const input =
            tool === "create_profile"
                ? CREATE
                : {
                      ...(await create({
                          changes: { summary: { provider: "personal" } },
                      })),
                      ...CONSENT,
                  };
        await failure(
            tool,
            {
                ...input,
                changes: { summary: { provider: "disabled" } },
            },
            "Invalid provider for summary. The pinned provider is disabled",
        );
    });

    it("copies disabled pins within their scope and refuses to copy personal pins into the Organization", async () => {
        const { id } = await create({
            changes: { summary: { provider: "personal" } },
        });
        await database.db
            .update(apiCredentials)
            .set({ disabledAt: new Date() })
            .where(eq(apiCredentials.id, "personal"));
        expect(
            await success("create_profile", { ...CREATE, copy_from: id }),
        ).toMatchObject({
            profile: {
                settings: {
                    steps: {
                        summary: {
                            provider: { id: "personal", state: "disabled" },
                        },
                    },
                },
            },
        });
        holder.curator = true;
        await failure(
            "create_profile",
            { ...CREATE, copy_from: id, scope: "organization" },
            "Organization profiles may only pin Organization providers",
        );
    });

    it("validates pin visibility, scope and both directions of provider capability", async () => {
        holder.curator = true;
        await failure(
            "create_profile",
            {
                ...CREATE,
                scope: "organization",
                changes: { summary: { provider: "personal" } },
            },
            "Organization providers",
        );
        await failure(
            "create_profile",
            { ...CREATE, changes: { summary: { provider: "foreign" } } },
            "summary",
        );
        await failure(
            "create_profile",
            { ...CREATE, changes: { summary: { provider: "org-asr" } } },
            "summary",
        );
        await failure(
            "create_profile",
            { ...CREATE, changes: { transcribe: { provider: "personal" } } },
            "transcribe",
        );
        const profile = await create({
            changes: {
                summary: { provider: "personal" },
                transcribe: { provider: "org-asr" },
            },
        });
        const copy = await create({
            copy_from: profile.id,
            changes: { summary: { provider: null } },
        });
        expect(await success("get_profile", { id: copy.id })).toMatchObject({
            profile: {
                settings: {
                    steps: {
                        summary: { provider: null },
                        transcribe: {
                            provider: { id: "org-asr", state: "ok" },
                        },
                    },
                },
            },
        });
        await database.db
            .update(apiCredentials)
            .set({ disabledAt: new Date() })
            .where(eq(apiCredentials.id, "personal"));
        await database.db
            .delete(apiCredentials)
            .where(eq(apiCredentials.id, "org-asr"));
        expect(await success("get_profile", { id: profile.id })).toMatchObject({
            profile: {
                settings: {
                    steps: {
                        summary: {
                            provider: { id: "personal", state: "disabled" },
                        },
                        transcribe: {
                            provider: { id: "org-asr", state: "missing" },
                        },
                    },
                },
            },
        });
        expect(
            await success("update_profile", {
                id: profile.id,
                version: 1,
                changes: { tasks: { enabled: false } },
                ...CONSENT,
            }),
        ).toMatchObject({
            profile: {
                settings: {
                    steps: {
                        tasks: { enabled: false },
                        summary: {
                            provider: { id: "personal", state: "disabled" },
                        },
                        transcribe: {
                            provider: { id: "org-asr", state: "missing" },
                        },
                    },
                },
            },
        });
        expect(
            await success("update_profile", {
                id: profile.id,
                version: 2,
                changes: {
                    summary: { provider: "personal" },
                    transcribe: { provider: "org-asr" },
                },
                ...CONSENT,
            }),
        ).toMatchObject({
            profile: {
                settings: {
                    steps: {
                        summary: {
                            provider: { id: "personal", state: "disabled" },
                        },
                        transcribe: {
                            provider: { id: "org-asr", state: "missing" },
                        },
                    },
                },
            },
        });
    });

    it("resets blank prompt overrides to the built-ins without trimming custom text", async () => {
        const profile = await create({
            changes: {
                title: {
                    prompt: { en: "Custom title", "cs-CZ": "Vlastní název" },
                    fullPrompt: "Full title",
                },
                summary: {
                    focus: "Focus",
                    outputFormat: { en: "Format" },
                    fullPrompt: "Full summary",
                    multiPass: { mergePrompt: "Merge" },
                },
            },
        });
        await success("update_profile", {
            ...profile,
            ...CONSENT,
            changes: {
                title: { prompt: { en: " \n" }, fullPrompt: "" },
                topics: { prompt: { en: "" }, fullPrompt: "\t" },
                agenda: { prompt: { en: " Custom agenda\n", "cs-CZ": " " } },
                summary: {
                    focus: " \t",
                    outputFormat: { en: "" },
                    fullPrompt: " ",
                    multiPass: { mergePrompt: "\n" },
                },
            },
        });
        const read = await success("get_profile", { id: profile.id });
        expect(read).toMatchObject({
            profile: {
                settings: {
                    steps: {
                        title: {
                            prompt: { "cs-CZ": "Vlastní název" },
                            fullPrompt: null,
                        },
                        topics: { prompt: {}, fullPrompt: null },
                        agenda: { prompt: { en: " Custom agenda\n" } },
                        summary: {
                            focus: null,
                            outputFormat: {},
                            fullPrompt: null,
                            multiPass: { mergePrompt: null },
                        },
                    },
                },
            },
        });
        for (const path of [
            "title.prompt.en",
            "topics.prompt.en",
            "agenda.prompt.cs-CZ",
            "summary.outputFormat.en",
        ]) {
            expect(read).not.toHaveProperty(`profile.settings.steps.${path}`);
        }
    });

    it("stores transcription detection as null and keeps the editor's summary language values", async () => {
        const { id, version } = await create({
            changes: {
                transcribe: { language: "cs" },
                summary: { outputLanguage: "sk" },
            },
        });
        expect(
            await success("update_profile", {
                id,
                version,
                ...CONSENT,
                changes: {
                    transcribe: { language: "auto" },
                    summary: { outputLanguage: "auto" },
                },
            }),
        ).toMatchObject({
            profile: {
                settings: {
                    steps: {
                        transcribe: { language: null },
                        summary: { outputLanguage: "auto" },
                    },
                },
            },
        });
        await success("update_profile", {
            id,
            version: version + 1,
            ...CONSENT,
            changes: { transcribe: { language: null } },
        });
    });

    it.each([
        { transcribe: { language: "sk" } },
        { summary: { outputLanguage: "cs-CZ" } },
    ])("refuses languages absent from the editor picker (%j)", async (changes) => {
        await failure(
            "create_profile",
            { ...CREATE, changes },
            "Invalid arguments",
        );
    });

    it("publishes the editor's language choices in the input schema", async () => {
        const tools = (await client.listTools()).tools;
        for (const name of ["create_profile", "update_profile"]) {
            const tool = tools.find((tool) => tool.name === name);
            expect(tool?.inputSchema).toMatchObject({
                properties: {
                    changes: {
                        properties: {
                            transcribe: {
                                properties: {
                                    language: {
                                        anyOf: [
                                            {
                                                enum: transcriptionLanguageOptions(
                                                    "en",
                                                    "Auto",
                                                ).map(({ value }) => value),
                                            },
                                            { type: "null" },
                                        ],
                                    },
                                },
                            },
                            summary: {
                                properties: {
                                    outputLanguage: {
                                        enum: AI_OUTPUT_LANGUAGES.map(
                                            ({ code }) => code,
                                        ),
                                    },
                                },
                            },
                        },
                    },
                },
            });
        }
    });

    it("keeps all omitted step fields, reports a conflict and returns built-ins in both languages", async () => {
        const profile = await create({
            changes: {
                title: {
                    fullPrompt: "Title override",
                    prompt: { "cs-CZ": "Název" },
                },
                summary: {
                    multiPass: { enabled: true, rounds: 2 },
                    focus: "Decisions",
                },
            },
        });
        const { id, version } = profile;
        const saved = await success("update_profile", {
            id,
            version,
            changes: {
                title: { prompt: { en: "Title", "cs-CZ": null } },
                summary: { multiPass: { automaticToo: true } },
            },
            ...CONSENT,
        });
        expect(saved).toMatchObject({
            profile: {
                version: 2,
                settings: {
                    steps: {
                        title: {
                            fullPrompt: "Title override",
                            prompt: { en: "Title" },
                        },
                        summary: {
                            focus: "Decisions",
                            multiPass: {
                                enabled: true,
                                rounds: 2,
                                automaticToo: true,
                            },
                        },
                    },
                },
            },
        });
        expect(saved).not.toHaveProperty("builtins");
        await failure(
            "update_profile",
            { id, version, name: "Stale", ...CONSENT },
            '"current_version":2',
        );
        const read = await success("get_profile", { id });
        expect(read).toMatchObject({
            profile: {
                name: CREATE.name,
                version: 2,
                steps_on_default_provider: expect.arrayContaining([
                    "summary",
                    "transcribe",
                ]),
            },
            builtins: {
                summary: {
                    output_format: {
                        en: expect.any(String),
                        "cs-CZ": expect.any(String),
                    },
                },
                title: { "cs-CZ": expect.any(String) },
            },
        });
        expect(read).toMatchObject(saved ?? {});
        await failure(
            "update_profile",
            {
                id,
                version: 2,
                changes: { title: { api_key: KEY } },
                ...CONSENT,
            },
            "Invalid arguments",
        );
        await failure(
            "update_profile",
            { id, version: 2, changes: { title: { automatic: false } } },
            "Invalid arguments",
        );
        const mail = await create({ channel: "mail" });
        await failure(
            "update_profile",
            {
                id: mail.id,
                version: 1,
                changes: { transcribe: { automatic: true } },
                ...CONSENT,
            },
            "Invalid changes for the mail profile",
        );
    });

    it("shares the folder rules for inheritance, manual mode, channels, roots and restricted folders", async () => {
        const { id } = await create();
        const bind = { folder_id: "folder", channel: "audio", ...CONSENT };
        await failure(
            "set_folder_profile",
            { ...bind, mode: "profile_id", profile_id: id, channel: "mail" },
            "another channel",
        );
        await failure(
            "set_folder_profile",
            {
                ...bind,
                mode: "profile_id",
                profile_id: id,
                explicit_user_consent: false,
            },
            "Invalid arguments",
        );
        await success("set_folder_profile", {
            ...bind,
            mode: "profile_id",
            profile_id: id,
        });
        expect(
            await success("get_folder_profiles", {
                folder_id: "child",
                channel: "audio",
            }),
        ).toMatchObject({
            defaults: {
                audio: {
                    own: null,
                    effective: { id },
                    inheritedFromFolderId: "folder",
                },
            },
        });
        await success("set_folder_profile", {
            ...bind,
            mode: "nothing_automatic",
        });
        expect(
            await success("get_folder_profiles", { folder_id: "child" }),
        ).toMatchObject({
            defaults: {
                audio: { effectiveManualOnly: true },
                mail: { effectiveManualOnly: false },
            },
        });
        await success("set_folder_profile", { ...bind, mode: "inherit" });
        await failure(
            "get_folder_profiles",
            { folder_id: "root" },
            "Root folders",
        );
        await failure(
            "get_folder_profiles",
            { folder_id: "other" },
            "Not found",
        );
        await failure(
            "get_folder_profiles",
            { folder_id: "restricted" },
            "Not found",
        );
        await database.db.insert(userAccessStates).values({
            userId: ALICE,
            issuer: "https://id.example.com/realms/acme",
            subject: "alice-sub",
            capabilities: ["use"],
            source: "login",
            verifiedAt: new Date(),
        });
        await database.db
            .insert(restrictedFolderMembers)
            .values({ folderId: "restricted", userId: ALICE });
        expect(
            await success("get_folder_profiles", { folder_id: "restricted" }),
        ).toMatchObject({ can_edit: false });
        holder.curator = true;
        await failure(
            "set_folder_profile",
            {
                ...bind,
                folder_id: "org-folder",
                mode: "profile_id",
                profile_id: id,
            },
            "Organization profile",
        );
        await success("set_folder_profile", {
            ...bind,
            folder_id: "restricted",
            mode: "nothing_automatic",
        });
    });

    it("returns the selected revision after a concurrent profile update", async () => {
        const { id } = await create();
        const { db } = database;
        const { binding } = await db.transaction(async (tx) => {
            await lockProfileMutation(tx, ALICE);
            const binding = success("set_folder_profile", {
                folder_id: "folder",
                channel: "audio",
                mode: "profile_id",
                profile_id: id,
                ...CONSENT,
            });
            await vi.waitFor(async () => {
                expect(await hasWaitingProfileMutation(db, ALICE)).toBe(true);
            });
            const settings = defaultProfileSettings("audio");
            settings.steps.summary.focus = "Concurrent focus";
            await tx.insert(processingProfileRevisions).values({
                id: "concurrent_revision",
                profileId: id,
                settings: encryptText(JSON.stringify(settings)),
            });
            await tx
                .update(processingProfiles)
                .set({
                    name: encryptText("Concurrent name"),
                    version: 2,
                    currentRevisionId: "concurrent_revision",
                })
                .where(eq(processingProfiles.id, id));
            return { binding };
        });
        expect(await binding).toMatchObject({
            defaults: { audio: { own: { id, name: "Concurrent name" } } },
            profile: {
                id,
                name: "Concurrent name",
                version: 2,
                settings: { steps: { summary: { focus: "Concurrent focus" } } },
            },
        });
    });

    it("never exposes seeded provider keys or URLs in any profile tool result or error", async () => {
        const created = await success("create_profile", {
            ...CREATE,
            changes: {
                summary: { provider: "personal" },
                transcribe: { provider: "org-asr" },
            },
        });
        const { id, version } = profileIdentity.parse(created).profile;
        const providers = await success("list_ai_providers");
        expect(providers).toMatchObject({
            providers: expect.arrayContaining([
                {
                    id: "personal",
                    name: "Codex",
                    model: "text-model",
                    scope: "personal",
                    enabled: true,
                    usable_for_transcription: false,
                    usable_for_text: true,
                    default_for: ["summary"],
                },
                {
                    id: "org-asr",
                    name: "ElevenLabs",
                    model: null,
                    scope: "organization",
                    enabled: true,
                    usable_for_transcription: true,
                    usable_for_text: false,
                    default_for: ["transcription"],
                },
                expect.objectContaining({ id: "disabled", enabled: false }),
            ]),
        });
        expect(JSON.stringify(providers)).not.toContain("foreign");
        const results = [
            created,
            providers,
            await success("list_profiles"),
            await success("get_profile", { id }),
            await success("update_profile", {
                id,
                version,
                name: "Edited",
                ...CONSENT,
            }),
            await success("get_folder_profiles", { folder_id: "folder" }),
            await success("set_folder_profile", {
                folder_id: "folder",
                channel: "audio",
                mode: "profile_id",
                profile_id: id,
                ...CONSENT,
            }),
            await failure(
                "create_profile",
                { ...CREATE, changes: { summary: { provider: "org-asr" } } },
                "summary",
            ),
            await failure(
                "create_profile",
                { ...CREATE, api_key: KEY, base_url: URL },
                "Invalid arguments",
            ),
            await failure(
                "update_profile",
                { id, version, name: "Stale", ...CONSENT },
                "current_version",
            ),
            await failure("get_profile", { id: "missing" }, "Not found"),
            await failure(
                "get_folder_profiles",
                { folder_id: "root" },
                "Root folders",
            ),
            await failure(
                "set_folder_profile",
                { folder_id: "folder", channel: "audio", mode: "inherit" },
                "Invalid arguments",
            ),
        ];
        for (const secret of [
            KEY,
            URL,
            URL_WITH_CREDENTIALS,
            "endpoint-user",
            "endpoint-password",
            "another.example.com",
            "provider.example.com",
        ]) {
            expect(JSON.stringify(results)).not.toContain(secret);
        }
    });
});
