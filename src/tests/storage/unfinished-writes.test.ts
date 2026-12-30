import {
    chmod,
    mkdir,
    mkdtemp,
    readdir,
    readFile,
    rm,
    stat,
    symlink,
    utimes,
    writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
    CopyObjectCommand,
    DeleteObjectCommand,
    S3Client,
} from "@aws-sdk/client-s3";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const env = vi.hoisted(() => ({
    DEFAULT_STORAGE_TYPE: "local",
    LOCAL_STORAGE_PATH: "",
    BACKUP_STORAGE_PATH: undefined as string | undefined,
}));
vi.mock("@/lib/env", () => ({ env }));

import { LocalStorage } from "@/lib/storage/local-storage";
import { S3Storage } from "@/lib/storage/s3-storage";
import { sweepUnfinishedWrites } from "@/lib/storage/unfinished-writes";
import { S3_TEST_CONFIG } from "./fake-s3";

const NAME = ".0a1b2c3d-0a1b-4a1b-8a1b-0a1b2c3d4e5f.tmp";
const OLD = new Date(Date.now() - 25 * 60 * 60 * 1000);
let root: string;

beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "unfinished-"));
    env.LOCAL_STORAGE_PATH = join(root, "audio");
    env.BACKUP_STORAGE_PATH = undefined;
    await mkdir(join(root, "audio", "owner", ".pending"), { recursive: true });
});
afterEach(async () => {
    vi.restoreAllMocks();
    await rm(root, { recursive: true, force: true });
});

async function old(path: string) {
    await writeFile(path, "half");
    await utimes(path, OLD, OLD);
}

describe("unfinished local writes", () => {
    it("removes old temporary files and nothing else", async () => {
        const owner = join(root, "audio", "owner");
        await old(join(owner, NAME));
        await old(join(owner, ".pending", NAME));
        await old(join(owner, "Meeting.tmp"));
        await old(join(owner, ".hidden.tmp"));
        await old(join(owner, "Meeting.mp3"));
        await writeFile(join(owner, NAME.replace("0a1b2c3d", "ffffffff")), "");
        expect(await sweepUnfinishedWrites()).toBe(2);
        expect((await readdir(owner)).sort()).toEqual(
            [
                ".hidden.tmp",
                ".pending",
                NAME.replace("0a1b2c3d", "ffffffff"),
                "Meeting.mp3",
                "Meeting.tmp",
            ].sort(),
        );
    });

    it("does not follow links out of the storage", async () => {
        await mkdir(join(root, "elsewhere"));
        await old(join(root, "elsewhere", NAME));
        await symlink(join(root, "elsewhere"), join(root, "audio", "link"));
        expect(await sweepUnfinishedWrites()).toBe(0);
    });

    it("covers a separate backup folder and a storage that does not exist yet", async () => {
        env.LOCAL_STORAGE_PATH = join(root, "none");
        env.BACKUP_STORAGE_PATH = join(root, "backups");
        await mkdir(env.BACKUP_STORAGE_PATH);
        await old(join(env.BACKUP_STORAGE_PATH, NAME));
        expect(await sweepUnfinishedWrites()).toBe(1);
    });
});

describe("moveFile", () => {
    it("replaces a local file, keeps its mode and removes the source", async () => {
        const storage = new LocalStorage(root);
        await writeFile(join(root, "target"), "old");
        await chmod(join(root, "target"), 0o600);
        await writeFile(join(root, "source"), "new");
        await storage.moveFile("source", "target");
        expect(await readFile(join(root, "target"), "utf8")).toBe("new");
        expect((await stat(join(root, "target"))).mode & 0o777).toBe(0o600);
        await expect(stat(join(root, "source"))).rejects.toThrow("ENOENT");
    });

    it("leaves the target alone when the source is gone", async () => {
        await writeFile(join(root, "target"), "old");
        await expect(
            new LocalStorage(root).moveFile("source", "target"),
        ).rejects.toThrow("Failed to move");
        expect(await readFile(join(root, "target"), "utf8")).toBe("old");
    });

    it("refuses keys outside the storage", async () => {
        await expect(
            new LocalStorage(root).moveFile("../a", "b"),
        ).rejects.toThrow("path traversal");
    });

    it("copies over the target on S3 before it deletes the source", async () => {
        const sent: unknown[] = [];
        vi.spyOn(S3Client.prototype, "send").mockImplementation((async (
            command: unknown,
        ) => {
            sent.push(command);
            return {};
        }) as never);
        await new S3Storage(S3_TEST_CONFIG).moveFile("source", "target");
        expect(sent).toHaveLength(2);
        expect(sent[0]).toBeInstanceOf(CopyObjectCommand);
        expect(sent[1]).toBeInstanceOf(DeleteObjectCommand);
        expect((sent[1] as DeleteObjectCommand).input.Key).toBe("source");
    });

    it("keeps the source on S3 when the copy fails", async () => {
        const send = vi
            .spyOn(S3Client.prototype, "send")
            .mockRejectedValue(new Error("down") as never);
        await expect(
            new S3Storage(S3_TEST_CONFIG).moveFile("source", "target"),
        ).rejects.toThrow("Failed to copy");
        expect(send).toHaveBeenCalledTimes(1);
    });
});
