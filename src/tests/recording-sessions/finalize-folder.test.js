import { EventEmitter } from "node:events";
import { readFileSync, writeFileSync } from "node:fs";
import { Readable } from "node:stream";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
    getSession: vi.fn(),
    save: vi.fn(),
    remuxInputs: [],
}));
vi.mock("@/lib/env", () => ({ env: {} }));

vi.mock("@/lib/recording-sessions/finalize-job", () => ({
    parseRecordingSessionFinalizePayload: (value) => value,
    RECORDING_SESSION_FINALIZE_JOB_KIND: "recording-session-finalize",
    RECORDING_SESSION_FINALIZE_MAX_ATTEMPTS: 1,
    RECORDING_SESSION_FINALIZE_TIMEOUT_MS: 10000,
}));
vi.mock("node:child_process", () => ({
    spawn: (_command, args) => {
        const child = new EventEmitter();
        child.stderr = Readable.from([]);
        queueMicrotask(() => {
            mocks.remuxInputs.push(readFileSync(args[args.indexOf("-i") + 1]));
            writeFileSync(args.at(-1), "remuxed audio");
            child.emit("close", 0);
        });
        return child;
    },
}));
vi.mock("@/lib/storage/factory", () => ({
    createMediaStorage: vi.fn(() => ({
        downloadStream: async () =>
            Readable.from([Buffer.from("captured audio")]),
    })),
    createPlainStorage: vi.fn(() => ({})),
}));
vi.mock("@/lib/uploads/save-uploaded-audio-file", () => ({
    saveUploadedAudioFile: mocks.save,
}));
vi.mock("@/lib/recording-sessions/store", () => ({
    getRecordingSessionForUser: mocks.getSession,
    getRecordingForCapture: vi.fn(async () => null),
    listRecordingSessionChunks: vi.fn(async () => [
        { index: 0, storageKey: "chunk-0" },
    ]),
    purgeRecordingSessionChunks: vi.fn(),
}));

vi.mock("@/lib/recording-sessions/finalize-publication", () => ({
    markRecordingSessionCompleted: vi.fn(),
    markRecordingSessionFailed: vi.fn(),
    publishRecordingSessionInTx: vi.fn(),
}));

import { encryptSegmentedBuffer } from "@/lib/encryption/segmented";
import { recordingSessionFinalizeJobHandler } from "@/lib/recording-sessions/finalize-job-handler";
import {
    markRecordingSessionCompleted,
    publishRecordingSessionInTx,
} from "@/lib/recording-sessions/finalize-publication";
import { listRecordingSessionChunks } from "@/lib/recording-sessions/store";
import { createMediaStorage } from "@/lib/storage/factory";
import { MediaStorage } from "@/lib/storage/media-storage";
import { readsFrom } from "@/tests/storage/memory-reads";

beforeEach(() => {
    vi.clearAllMocks();
    mocks.remuxInputs.length = 0;
    mocks.save.mockResolvedValue({
        recordingId: "recording",
        durationMs: 1000,
        filesize: 12,
    });
});

describe("finalize job folder target", () => {
    it.each([
        "changed",
        null,
    ])("files into the session's completed target %j", async (folderId) => {
        mocks.getSession.mockResolvedValue({
            id: "session",
            userId: "owner",
            status: "completing",
            folderId,
            clientRecordingId: "capture",
            startedAt: new Date("2026-10-20T10:00:00Z"),
            metadata: { channelLayout: ["mixed"] },
            expectedChunkCount: 1,
        });
        const result = await recordingSessionFinalizeJobHandler.run({
            payload: { sessionId: "session" },
            userId: "owner",
            jobId: "job",
            claimToken: "claim",
            attempt: 1,
            maxAttempts: 1,
            signal: new AbortController().signal,
        });
        expect(result.recordingId).toBe("recording");
        expect(markRecordingSessionCompleted).toHaveBeenCalledWith(
            expect.objectContaining({ jobId: "job", claimToken: "claim" }),
            "recording",
        );
        const tx = {};
        const recording = {
            recordingId: "recording",
            durationMs: 1000,
            userId: "owner",
        };
        await mocks.save.mock.calls[0][0].publishRecorderInTx(tx, recording);
        expect(publishRecordingSessionInTx).toHaveBeenCalledWith(
            tx,
            expect.objectContaining({ jobId: "job", claimToken: "claim" }),
            recording,
        );
        expect(mocks.getSession).toHaveBeenCalledWith("session", "owner");
        expect(mocks.save).toHaveBeenCalledWith(
            expect.objectContaining({
                folderId,
                userId: "owner",
                sessionId: "session",
            }),
        );
    });
});

describe("finalize job chunk assembly", () => {
    it("joins an encrypted chunk and an older plaintext chunk into plaintext", async () => {
        const masterKey = Buffer.alloc(32, 16);
        const first = Buffer.alloc(70_000, 1);
        const second = Buffer.from("plaintext chunk from before encryption");
        const objects = new Map([
            ["chunk-0", encryptSegmentedBuffer(first, masterKey)],
            ["chunk-1", second],
        ]);
        vi.mocked(listRecordingSessionChunks).mockResolvedValueOnce([
            { index: 0, storageKey: "chunk-0" },
            { index: 1, storageKey: "chunk-1" },
        ]);
        vi.mocked(createMediaStorage).mockReturnValueOnce(
            new MediaStorage(
                { openRead: readsFrom((key) => objects.get(key)) },
                { encryptWrites: false, masterKey: () => masterKey },
            ),
        );
        mocks.getSession.mockResolvedValue({
            id: "session",
            userId: "owner",
            status: "completing",
            folderId: null,
            clientRecordingId: "capture",
            startedAt: new Date("2026-10-20T10:00:00Z"),
            metadata: { channelLayout: ["mixed"] },
            expectedChunkCount: 2,
        });
        await recordingSessionFinalizeJobHandler.run({
            payload: { sessionId: "session" },
            userId: "owner",
            jobId: "job",
            claimToken: "claim",
            attempt: 1,
            maxAttempts: 1,
            signal: new AbortController().signal,
        });
        expect(mocks.remuxInputs).toHaveLength(1);
        expect(
            mocks.remuxInputs[0].equals(Buffer.concat([first, second])),
        ).toBe(true);
    });
});
