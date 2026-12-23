import { beforeEach, describe, expect, it, vi } from "vitest";
import {
    copyExistingRecordingFiles,
    deleteOldRecordingFiles,
} from "@/lib/recordings/storage-files";
import type { StorageProvider } from "@/lib/storage/types";

const exists = vi.fn<(key: string) => Promise<boolean>>();
const copyFile = vi.fn(async () => {});
const deleteFile = vi.fn<(key: string) => Promise<void>>();
const storage = { exists, copyFile, deleteFile } as unknown as StorageProvider;

beforeEach(() => {
    vi.clearAllMocks();
    deleteFile.mockResolvedValue(undefined);
});

describe("recording storage files", () => {
    it("copies legacy audio and every sidecar to the title-based name", async () => {
        exists.mockResolvedValue(true);

        const copied = await copyExistingRecordingFiles(
            storage,
            "user-1/legacy.mp3",
            "user-1/Board_meeting.mp3",
        );

        const suffixes = [
            ".transcript.md",
            ".summary.md",
            ".plaud.transcript.md",
            ".plaud.summary.md",
            ".custom.transcript.md",
            ".custom.summary.md",
            ".mp3",
        ];
        expect(copyFile.mock.calls).toEqual(
            suffixes.map((suffix) => [
                `user-1/legacy${suffix}`,
                `user-1/Board_meeting${suffix}`,
            ]),
        );
        expect(copied).toEqual(
            suffixes.map((suffix) => `user-1/legacy${suffix}`),
        );
    });

    it("copies only the files that exist", async () => {
        exists.mockImplementation(async (key) => key.endsWith(".mp3"));

        await expect(
            copyExistingRecordingFiles(
                storage,
                "user-1/legacy.mp3",
                "user-1/Board_meeting.mp3",
            ),
        ).resolves.toEqual(["user-1/legacy.mp3"]);
        expect(copyFile).toHaveBeenCalledOnce();
    });

    it("removes the other old files when one cannot be removed", async () => {
        const log = vi.spyOn(console, "error").mockImplementation(() => {});
        deleteFile.mockRejectedValueOnce(new Error("storage is unavailable"));

        await deleteOldRecordingFiles(
            storage,
            ["user-1/legacy.transcript.md", "user-1/legacy.mp3"],
            "rec-1",
        );

        expect(deleteFile.mock.calls).toEqual([
            ["user-1/legacy.transcript.md"],
            ["user-1/legacy.mp3"],
        ]);
        expect(log).toHaveBeenCalledOnce();
        log.mockRestore();
    });
});
