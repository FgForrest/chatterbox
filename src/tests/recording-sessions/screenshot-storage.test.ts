import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
    DeleteObjectCommand,
    NoSuchKey,
    PutObjectCommand,
    S3Client,
} from "@aws-sdk/client-s3";
import { afterEach, describe, expect, it, vi } from "vitest";
import { StorageObjectMissingError } from "@/lib/storage/errors";
import { LocalStorage } from "@/lib/storage/local-storage";
import { S3Storage } from "@/lib/storage/s3-storage";

vi.mock("@/lib/env", () => ({ env: {} }));
afterEach(() => vi.restoreAllMocks());

const key = "owner/.screenshots/example.enc";
const bytes = Buffer.from("encrypted bytes");
const mime = "application/octet-stream";
const config = {
    bucket: "example",
    region: "us-east-1",
    endpoint: "https://example.test",
    accessKeyId: "test",
    secretAccessKey: "test",
};

describe("screenshot storage adapters", () => {
    it("uses a separate lazy, single-attempt SDK client and forwards the abort signal", async () => {
        const seen: { client: S3Client; command: unknown; options: unknown }[] =
            [];
        vi.spyOn(S3Client.prototype, "send").mockImplementation(function (
            this: S3Client,
            command,
            options,
        ) {
            seen.push({ client: this, command, options });
            return Promise.resolve({});
        });
        const storage = new S3Storage(config);
        const signal = new AbortController().signal;
        await storage.uploadFile("audio.ogg", bytes, "audio/ogg");
        await storage.uploadFile(key, bytes, mime, {
            singleAttempt: true,
            signal,
        });
        await storage.deleteFile(key, signal);
        expect(seen).toHaveLength(3);
        expect(seen[0].client).not.toBe(seen[1].client);
        expect(await seen[1].client.config.maxAttempts()).toBe(1);
        expect(seen[1].command).toBeInstanceOf(PutObjectCommand);
        expect(seen[1].command).toMatchObject({
            input: { Key: key, Body: bytes, ContentType: mime },
        });
        expect(seen[1].options).toEqual({ abortSignal: signal });
        expect(seen[2].client).toBe(seen[1].client);
        expect(seen[2].command).toBeInstanceOf(DeleteObjectCommand);
        expect(seen[2].options).toEqual({ abortSignal: signal });
    });

    it("passes cancellation to a delayed single-attempt SDK put", async () => {
        const dispatched = Promise.withResolvers<void>();
        const send = vi
            .spyOn(S3Client.prototype, "send")
            .mockImplementation((_command, options) => {
                const signal = (options as { abortSignal: AbortSignal })
                    .abortSignal;
                return new Promise((_, reject) => {
                    signal.addEventListener(
                        "abort",
                        () => reject(signal.reason),
                        { once: true },
                    );
                    dispatched.resolve();
                });
            });
        const controller = new AbortController();
        const storage = new S3Storage(config);
        const upload = storage.uploadFile(key, bytes, mime, {
            singleAttempt: true,
            signal: controller.signal,
        });
        const failed = expect(upload).rejects.toThrow("deadline expired");
        await dispatched.promise;
        controller.abort(new Error("deadline expired"));
        await failed;
        expect(send).toHaveBeenCalledOnce();
    });

    it("types an S3 missing key without classifying a missing bucket or permission error", async () => {
        const send = vi.spyOn(S3Client.prototype, "send");
        const storage = new S3Storage(config);
        send.mockRejectedValueOnce(
            new NoSuchKey({
                message: "missing",
                $metadata: { httpStatusCode: 404 },
            }),
        );
        await expect(storage.deleteFile(key)).rejects.toBeInstanceOf(
            StorageObjectMissingError,
        );
        for (const name of ["NoSuchBucket", "AccessDenied", "TimeoutError"]) {
            send.mockRejectedValueOnce(
                Object.assign(new Error("storage failure"), { name }),
            );
            await expect(storage.deleteFile(key)).rejects.not.toBeInstanceOf(
                StorageObjectMissingError,
            );
        }
    });

    it("does not overwrite a local physical attempt and surfaces typed ENOENT on delete", async () => {
        const directory = await mkdtemp(join(tmpdir(), "screenshot-storage-"));
        try {
            const storage = new LocalStorage(directory);
            const options = {
                singleAttempt: true as const,
                signal: new AbortController().signal,
            };
            await storage.uploadFile(key, bytes, mime, options);
            await expect(
                storage.uploadFile(key, Buffer.from("other"), mime, options),
            ).rejects.toThrow();
            expect(await storage.downloadFile(key)).toEqual(bytes);
            await storage.deleteFile(key);
            await expect(storage.deleteFile(key)).rejects.toBeInstanceOf(
                StorageObjectMissingError,
            );
            await expect(
                storage.deleteFile("../outside"),
            ).rejects.not.toBeInstanceOf(StorageObjectMissingError);
        } finally {
            await rm(directory, { recursive: true, force: true });
        }
    });
});
