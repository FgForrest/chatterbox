/**
 * Restoring erased audio from Plaud: the recording's fingerprint says which
 * audio it holds afterwards. Audio that changed in Plaud meanwhile gets a new
 * one, and the names on kept transcripts become suggestions, as after a sync.
 * The same audio keeps both, also where the stored fingerprint is Plaud's own
 * checksum and not the md5 of the download.
 *
 * Skipped unless `TEST_DATABASE_URL` points at a PostgreSQL the harness may
 * create scratch databases on.
 */

import { createHash } from "node:crypto";
import { eq } from "drizzle-orm";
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
import {
    people,
    plaudConnections,
    recordings,
    transcriptions,
    transcriptSpeakers,
    users,
} from "@/db/schema";
import type { PlaudRecording } from "@/types/plaud";

const mocks = vi.hoisted(() => {
    const ref: { current: Record<PropertyKey, unknown> | null } = {
        current: null,
    };
    return {
        ref,
        proxy: new Proxy(
            {},
            {
                get: (_target, key) => {
                    const current = ref.current;
                    if (!current) {
                        throw new Error("test database was not initialized");
                    }
                    const value = current[key];
                    return typeof value === "function"
                        ? value.bind(current)
                        : value;
                },
            },
        ),
        objects: new Map<string, Buffer>(),
        getRecordings: vi.fn(),
        downloadRecording: vi.fn(),
    };
});

vi.mock("@/db", () => ({ db: mocks.proxy, sqlClient: null }));
vi.mock("@/lib/env", () => ({
    env: {
        IS_HOSTED: false,
        SELF_HOST_MODE: "shared",
        ORG_ACCOUNT_EMAIL: "org@example.test",
        ORG_ACCOUNT_PASSWORD: "organization-password",
        DEFAULT_STORAGE_TYPE: "local",
        APP_URL: "https://app.example.test",
        ENCRYPTION_KEY:
            "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
        BETTER_AUTH_SECRET: "test-secret-test-secret-test-secret-00",
        DATABASE_URL: "postgres://unused",
    },
}));
vi.mock("@/lib/storage/factory", () => {
    const storage = {
        uploadFile: async (key: string, buffer: Buffer) => {
            mocks.objects.set(key, buffer);
            return key;
        },
    };
    return {
        createMediaStorage: () => storage,
        createPlainStorage: () => storage,
    };
});
vi.mock("@/lib/plaud/client-factory", () => ({
    createPlaudClient: async () => ({
        getRecordings: mocks.getRecordings,
        downloadRecording: mocks.downloadRecording,
    }),
}));
vi.mock("@/lib/posthog-server", () => ({
    captureServerEvent: vi.fn().mockResolvedValue(undefined),
    captureServerException: vi.fn(),
}));
vi.mock("@/lib/jobs/nudge", () => ({ nudge: vi.fn() }));
vi.mock("@/lib/webhooks/emit", () => ({
    emitEvent: vi.fn().mockResolvedValue(undefined),
}));

import { GET as readHandoff } from "@/app/api/audio/handoff/[token]/route";
import { encrypt } from "@/lib/encryption";
import { encryptText } from "@/lib/encryption/fields";
import { ensureOrgAccount } from "@/lib/org/account";
import { PLAUD_SERVERS } from "@/lib/plaud/servers";
import { audioHandoffUrl } from "@/lib/recordings/audio-handoff";
import { restoreAudioFromPlaud } from "@/lib/recordings/erase";
import { upsertTranscription } from "@/lib/transcription/persist";
import { insertRecordings } from "@/tests/integration/items";
import {
    createMigratedTestDatabase,
    getTestDatabaseUrl,
    type TestPostgresDatabase,
} from "@/tests/integration/postgres";

const testDatabaseUrl = getTestDatabaseUrl();
const describeWithDatabase = testDatabaseUrl ? describe : describe.skip;

const OWNER = "owner";
const REC = "rec-weekly";
const PLAUD_FILE = "plaud-weekly";
const AUDIO_KEY = `${OWNER}/Weekly-review.mp3`;
const OLD_AUDIO = Buffer.concat([Buffer.from("ID3"), Buffer.alloc(57, 1)]);
const NEW_AUDIO = Buffer.concat([Buffer.from("ID3"), Buffer.alloc(40, 2)]);
const PLAUD_CHECKSUM = "a".repeat(32);
const NEW_PLAUD_CHECKSUM = "b".repeat(32);
const md5 = (buffer: Buffer) => createHash("md5").update(buffer).digest("hex");

function listed(changes: Partial<PlaudRecording>): PlaudRecording {
    return {
        id: PLAUD_FILE,
        filename: "Weekly review",
        keywords: [],
        filesize: 0,
        filetype: "mp3",
        fullname: "Weekly review.mp3",
        file_md5: "",
        ori_ready: true,
        version: 5,
        version_ms: 5,
        edit_time: 5,
        edit_from: "web",
        is_trash: false,
        start_time: 0,
        end_time: 60_000,
        duration: 60_000,
        timezone: 0,
        zonemins: 0,
        scene: 0,
        filetag_id_list: [],
        serial_number: "SN-TEST",
        is_trans: false,
        is_summary: false,
        ...changes,
    };
}

function plaudLists(...items: PlaudRecording[]) {
    mocks.getRecordings.mockResolvedValue({
        status: 0,
        msg: "success",
        data_file_total: items.length,
        data_file_list: items,
    });
}

describeWithDatabase("restoring audio from Plaud (PostgreSQL)", () => {
    let database: TestPostgresDatabase | null = null;

    function db() {
        if (!database) throw new Error("test database was not initialized");
        return database.db;
    }

    beforeAll(async () => {
        database = await createMigratedTestDatabase(
            testDatabaseUrl ?? "",
            "restore_audio",
        );
        mocks.ref.current = database.db as unknown as Record<
            PropertyKey,
            unknown
        >;
    }, 120_000);

    afterAll(async () => {
        mocks.ref.current = null;
        await database?.dispose();
    }, 30_000);

    beforeEach(async () => {
        mocks.objects.clear();
        mocks.getRecordings.mockReset();
        mocks.downloadRecording.mockReset();
        await db().delete(users);
        await db()
            .insert(users)
            .values({ id: OWNER, email: "owner@example.test" });
        await ensureOrgAccount();
        await db()
            .insert(plaudConnections)
            .values({
                userId: OWNER,
                bearerToken: encrypt("ut-test"),
                apiBase: PLAUD_SERVERS.eu.apiBase,
                workspaceId: "ws_test",
            });
    });

    afterEach(() => {
        vi.restoreAllMocks();
    });

    /** A recording synced at version 5 with one confirmed name, audio erased. */
    async function seedErased(fileMd5: string) {
        await insertRecordings(db(), {
            id: REC,
            userId: OWNER,
            filename: encryptText("Weekly review"),
            plaudFileId: PLAUD_FILE,
            startTime: new Date(0),
            endTime: new Date(60_000),
            duration: 60_000,
            deviceSn: "SN-TEST",
            filesize: OLD_AUDIO.length,
            fileMd5,
            storageType: "local",
            storagePath: AUDIO_KEY,
            downloadedAt: new Date(0),
            plaudVersion: "5",
        });
        await upsertTranscription({
            userId: OWNER,
            recordingId: REC,
            text: "Ahoj.",
            detectedLanguage: "cs",
            source: "plaud",
            provider: "plaud",
            model: "plaud",
            turns: [
                {
                    speaker: "speaker_0",
                    startMs: 0,
                    endMs: 5_000,
                    text: "Ahoj.",
                },
            ],
        });
        const [transcript] = await db()
            .select({ id: transcriptions.id })
            .from(transcriptions);
        const [person] = await db()
            .insert(people)
            .values({
                userId: OWNER,
                displayName: encryptText("Jitka Dvořáková"),
            })
            .returning({ id: people.id });
        await db()
            .insert(transcriptSpeakers)
            .values({
                userId: OWNER,
                transcriptionId: transcript?.id ?? "",
                label: "speaker_0",
                personId: person?.id ?? null,
                source: "user",
                status: "confirmed",
                markedUnknown: false,
                confirmedByUserId: OWNER,
            });
        await db()
            .update(recordings)
            .set({ audioReapedAt: new Date() })
            .where(eq(recordings.id, REC));
    }

    async function state() {
        const [row] = await db()
            .select({
                fileMd5: recordings.fileMd5,
                filesize: recordings.filesize,
                plaudVersion: recordings.plaudVersion,
                audioReapedAt: recordings.audioReapedAt,
                name: transcriptSpeakers.status,
            })
            .from(recordings)
            .innerJoin(
                transcriptions,
                eq(transcriptions.recordingId, recordings.id),
            )
            .innerJoin(
                transcriptSpeakers,
                eq(transcriptSpeakers.transcriptionId, transcriptions.id),
            )
            .where(eq(recordings.id, REC));
        return row;
    }

    it("keeps the fingerprint and the confirmed names when the same audio comes back, without asking Plaud for its list", async () => {
        await seedErased(md5(OLD_AUDIO));
        mocks.downloadRecording.mockResolvedValue(OLD_AUDIO);

        await restoreAudioFromPlaud(OWNER, REC);

        expect(await state()).toMatchObject({
            fileMd5: md5(OLD_AUDIO),
            audioReapedAt: null,
            name: "confirmed",
        });
        expect(mocks.objects.get(AUDIO_KEY)).toEqual(OLD_AUDIO);
        expect(mocks.getRecordings).not.toHaveBeenCalled();
    });

    it("gives audio trimmed in Plaud a new fingerprint and only suggests the names", async () => {
        await seedErased(md5(OLD_AUDIO));
        mocks.downloadRecording.mockResolvedValue(NEW_AUDIO);
        plaudLists(listed({ source: "v4", version_ms: 6 }));

        await restoreAudioFromPlaud(OWNER, REC);

        expect(await state()).toMatchObject({
            fileMd5: md5(NEW_AUDIO),
            filesize: NEW_AUDIO.length,
            // Left for the next sync, which brings the new times and title.
            plaudVersion: "5",
            audioReapedAt: null,
            name: "suggested",
        });
    });

    it("ends an audio link issued before the audio changed", async () => {
        await seedErased(md5(OLD_AUDIO));
        const link = new URL(
            audioHandoffUrl(
                "mynah",
                {
                    recordingId: REC,
                    ownerUserId: OWNER,
                    fileMd5: md5(OLD_AUDIO),
                    cutAt: null,
                },
                3600,
            ),
        );
        mocks.downloadRecording.mockResolvedValue(NEW_AUDIO);
        plaudLists(listed({ source: "v4", version_ms: 6 }));

        await restoreAudioFromPlaud(OWNER, REC);

        const response = await readHandoff(new Request(link), {
            params: Promise.resolve({
                token: link.pathname.split("/").at(-1) ?? "",
            }),
        });
        expect(response.status).toBe(410);
        expect(await response.json()).toMatchObject({
            code: "RECORDING_AUDIO_CHANGED",
        });
    });

    describe("a fingerprint that is Plaud's own checksum", () => {
        beforeEach(async () => {
            await seedErased(PLAUD_CHECKSUM);
        });

        it("stays while Plaud still holds the version synced last", async () => {
            mocks.downloadRecording.mockResolvedValue(OLD_AUDIO);
            plaudLists(
                listed({ id: "another", version_ms: 9 }),
                listed({ version_ms: 5 }),
            );

            await restoreAudioFromPlaud(OWNER, REC);

            expect(await state()).toMatchObject({
                fileMd5: PLAUD_CHECKSUM,
                audioReapedAt: null,
                name: "confirmed",
            });
        });

        it("stays when a newer version changed only the title", async () => {
            mocks.downloadRecording.mockResolvedValue(OLD_AUDIO);
            plaudLists(listed({ version_ms: 6, file_md5: PLAUD_CHECKSUM }));

            await restoreAudioFromPlaud(OWNER, REC);

            expect(await state()).toMatchObject({
                fileMd5: PLAUD_CHECKSUM,
                name: "confirmed",
            });
        });

        it("becomes the checksum Plaud lists for a newer version with other audio", async () => {
            mocks.downloadRecording.mockResolvedValue(NEW_AUDIO);
            plaudLists(listed({ version_ms: 6, file_md5: NEW_PLAUD_CHECKSUM }));

            await restoreAudioFromPlaud(OWNER, REC);

            expect(await state()).toMatchObject({
                // What the next sync stores too, so it sees no second change.
                fileMd5: NEW_PLAUD_CHECKSUM,
                name: "suggested",
            });
        });

        it("stays when Plaud does not list the recording, as in its trash", async () => {
            mocks.downloadRecording.mockResolvedValue(OLD_AUDIO);
            plaudLists();

            await restoreAudioFromPlaud(OWNER, REC);

            expect(await state()).toMatchObject({
                fileMd5: PLAUD_CHECKSUM,
                audioReapedAt: null,
                name: "confirmed",
            });
        });

        it("restores the audio also when Plaud's list fails", async () => {
            const warned = vi
                .spyOn(console, "warn")
                .mockImplementation(() => undefined);
            mocks.downloadRecording.mockResolvedValue(OLD_AUDIO);
            mocks.getRecordings.mockRejectedValue(new Error("Plaud is down"));

            await restoreAudioFromPlaud(OWNER, REC);

            expect(await state()).toMatchObject({
                fileMd5: PLAUD_CHECKSUM,
                audioReapedAt: null,
                name: "confirmed",
            });
            expect(mocks.objects.get(AUDIO_KEY)).toEqual(OLD_AUDIO);
            expect(warned).toHaveBeenCalledOnce();
        });
    });

    it("leaves the audio a sync brought during the download", async () => {
        await seedErased(md5(OLD_AUDIO));
        mocks.objects.set(AUDIO_KEY, NEW_AUDIO);
        mocks.downloadRecording.mockImplementation(async () => {
            await db()
                .update(recordings)
                .set({
                    plaudVersion: "6",
                    fileMd5: md5(NEW_AUDIO),
                    audioReapedAt: null,
                })
                .where(eq(recordings.id, REC));
            return OLD_AUDIO;
        });

        await restoreAudioFromPlaud(OWNER, REC);

        expect(await state()).toMatchObject({
            fileMd5: md5(NEW_AUDIO),
            plaudVersion: "6",
        });
        expect(mocks.objects.get(AUDIO_KEY)).toEqual(NEW_AUDIO);
    });

    it("writes the audio where the recording points after a rename during the download", async () => {
        await seedErased(md5(OLD_AUDIO));
        const renamedKey = `${OWNER}/Monthly-review.mp3`;
        mocks.downloadRecording.mockImplementation(async () => {
            await db()
                .update(recordings)
                .set({ storagePath: renamedKey })
                .where(eq(recordings.id, REC));
            return OLD_AUDIO;
        });

        await restoreAudioFromPlaud(OWNER, REC);

        expect([...mocks.objects.keys()]).toEqual([renamedKey]);
    });
});
