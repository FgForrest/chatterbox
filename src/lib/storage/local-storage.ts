import { randomUUID } from "node:crypto";
import { type BigIntStats, createReadStream, createWriteStream } from "node:fs";
import {
    access,
    chmod,
    copyFile,
    mkdir,
    open,
    readdir,
    readFile,
    rename,
    rm,
    stat,
    unlink,
    writeFile,
} from "node:fs/promises";
import { dirname, join, relative, resolve } from "node:path";
import type { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { env } from "../env";
import { resolveByteRange } from "./byte-range";
import { StorageObjectChangedError, StorageObjectMissingError } from "./errors";
import { createReadBody } from "./read-body";
import type {
    RequestedByteRange,
    StorageProvider,
    StorageRead,
    StorageWriteOptions,
} from "./types";

const READ_CHUNK_SIZE = 64 * 1024;
const UNFINISHED_WRITE =
    /^\.[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.tmp$/;

async function flush(path: string): Promise<void> {
    const handle = await open(path, "r");
    try {
        await handle.sync();
    } finally {
        await handle.close();
    }
}

async function keepMode(from: string, to: string): Promise<void> {
    const previous = await stat(from).catch(() => null);
    // Best effort: some network mounts refuse chmod.
    if (previous) await chmod(to, previous.mode & 0o7777).catch(() => {});
}

function versionOf(stats: BigIntStats): string {
    return `${stats.ino}:${stats.size}:${stats.mtimeNs}:${stats.ctimeNs}`;
}

/** A file system error names the file, and a recording's file carries its title: keep the code only. */
function withoutPath(error: unknown): unknown {
    const { code, syscall } = (error ?? {}) as NodeJS.ErrnoException;
    if (!code || !syscall) return error;
    return Object.assign(new Error(`${code} (${syscall})`), { code });
}

/** A name too long for the file system cannot exist: a sidecar's is longer than its audio's. */
function isMissing(error: unknown): boolean {
    const { code } = (error ?? {}) as NodeJS.ErrnoException;
    return code === "ENOENT" || code === "ENAMETOOLONG";
}

function readError(error: unknown): unknown {
    return isMissing(error)
        ? new StorageObjectMissingError()
        : withoutPath(error);
}

function failed(action: string, error: unknown): Error {
    const cause = withoutPath(error);
    const failure = new Error(
        `Failed to ${action}: ${cause instanceof Error ? cause.message : String(cause)}`,
    );
    const { code } = (cause ?? {}) as NodeJS.ErrnoException;
    return code ? Object.assign(failure, { code }) : failure;
}

/**
 * Local filesystem storage provider
 * Stores files in configured local storage path
 */
export class LocalStorage implements StorageProvider {
    private baseDir: string;

    constructor(baseDir?: string) {
        this.baseDir = resolve(baseDir || env.LOCAL_STORAGE_PATH);
    }

    /**
     * Ensure base directory exists
     */
    private async ensureBaseDir(): Promise<void> {
        try {
            await access(this.baseDir);
        } catch {
            await mkdir(this.baseDir, { recursive: true });
        }
    }

    /**
     * Validate that the key doesn't contain path traversal attacks
     * and get the safe full file path
     */
    private getFilePath(key: string): string {
        const normalizedKey = key.replace(/\\/g, "/");

        if (
            normalizedKey.includes("..") ||
            normalizedKey.startsWith("/") ||
            normalizedKey.includes("\0")
        ) {
            throw new Error("Invalid file key: path traversal detected");
        }

        const fullPath = join(this.baseDir, normalizedKey);
        const resolvedPath = resolve(fullPath);

        const relativePath = relative(this.baseDir, resolvedPath);
        if (
            relativePath.startsWith("..") ||
            resolve(relativePath) === resolvedPath
        ) {
            throw new Error("Invalid file key: path outside storage directory");
        }

        return resolvedPath;
    }

    /**
     * Writes beside the target and renames over it: overlapping writes of one
     * key never mix, and a failed write leaves the previous object in place.
     * An existing object keeps its file mode.
     */
    private async replaceFile(
        filePath: string,
        write: (temporary: string) => Promise<void>,
    ): Promise<void> {
        const temporary = join(dirname(filePath), `.${randomUUID()}.tmp`);
        try {
            await write(temporary);
            await keepMode(filePath, temporary);
            await rename(temporary, filePath);
        } catch (error) {
            await rm(temporary, { force: true }).catch(() => {});
            throw error;
        }
    }

    async uploadFile(
        key: string,
        buffer: Buffer,
        contentType: string,
        options?: StorageWriteOptions,
    ): Promise<string> {
        try {
            await this.ensureBaseDir();
            const filePath = this.getFilePath(key);

            const fileDir = dirname(filePath);
            try {
                await access(fileDir);
            } catch {
                await mkdir(fileDir, { recursive: true });
            }

            void contentType;
            options?.signal.throwIfAborted();
            if (options) {
                await writeFile(filePath, buffer, {
                    signal: options.signal,
                    flag: "wx",
                });
            } else {
                await this.replaceFile(filePath, (temporary) =>
                    writeFile(temporary, buffer),
                );
            }
            return key;
        } catch (error) {
            throw failed("upload file to local storage", error);
        }
    }

    async downloadFile(key: string): Promise<Buffer> {
        try {
            const filePath = this.getFilePath(key);
            return await readFile(filePath);
        } catch (error) {
            if ((error as NodeJS.ErrnoException | null)?.code === "ENOENT") {
                throw new StorageObjectMissingError();
            }
            throw failed("download file from local storage", error);
        }
    }

    async downloadStream(key: string): Promise<Readable> {
        // Existence check up front so callers get a clean rejection
        // instead of a stream that errors after they've already started
        // piping it (e.g. mid-way through an archive entry).
        const filePath = this.getFilePath(key);
        try {
            await access(filePath);
        } catch (error) {
            throw withoutPath(error);
        }
        return createReadStream(filePath);
    }

    async openRead(
        key: string,
        requested: RequestedByteRange | null,
        signal?: AbortSignal,
        ifMatch?: string,
    ): Promise<StorageRead> {
        signal?.throwIfAborted();
        const filePath = this.getFilePath(key);
        try {
            const file = await open(filePath, "r");
            try {
                signal?.throwIfAborted();
                const stats = await file.stat({ bigint: true });
                signal?.throwIfAborted();
                if (!stats.isFile())
                    throw new Error("Storage path is not a file");
                const version = versionOf(stats);
                if (ifMatch !== undefined && ifMatch !== version)
                    throw new StorageObjectChangedError();
                const totalSize = Number(stats.size);
                if (!Number.isSafeInteger(totalSize))
                    throw new Error(
                        "Storage object exceeds the supported size",
                    );
                const range = resolveByteRange(requested, totalSize);
                let position = range?.start ?? 0;
                const end = (range?.end ?? totalSize - 1) + 1;
                const body = createReadBody(
                    {
                        async read() {
                            const data = Buffer.allocUnsafe(
                                Math.min(READ_CHUNK_SIZE, end - position),
                            );
                            const { bytesRead } = await file.read(
                                data,
                                0,
                                data.length,
                                position,
                            );
                            signal?.throwIfAborted();
                            const current = await file.stat({ bigint: true });
                            if (
                                current.nlink === BigInt(0) ||
                                current.size !== stats.size ||
                                current.mtimeNs !== stats.mtimeNs ||
                                current.ctimeNs !== stats.ctimeNs
                            ) {
                                throw new StorageObjectChangedError();
                            }
                            position += bytesRead;
                            return bytesRead === 0
                                ? null
                                : data.subarray(0, bytesRead);
                        },
                        close: () => file.close(),
                    },
                    end - position,
                    signal,
                );
                return { body, totalSize, range, version };
            } catch (error) {
                await file.close();
                throw error;
            }
        } catch (error) {
            throw readError(error);
        }
    }

    async getObjectSize(key: string, signal?: AbortSignal): Promise<number> {
        signal?.throwIfAborted();
        const filePath = this.getFilePath(key);
        try {
            const file = await stat(filePath);
            signal?.throwIfAborted();
            if (!file.isFile()) throw new Error("Storage path is not a file");
            return file.size;
        } catch (error) {
            throw readError(error);
        }
    }

    async getObjectInfo(
        key: string,
        signal?: AbortSignal,
    ): Promise<{ size: number; version: string }> {
        signal?.throwIfAborted();
        const filePath = this.getFilePath(key);
        try {
            const file = await stat(filePath, { bigint: true });
            signal?.throwIfAborted();
            if (!file.isFile()) throw new Error("Storage path is not a file");
            const size = Number(file.size);
            if (!Number.isSafeInteger(size))
                throw new Error("Storage object exceeds the supported size");
            return { size, version: versionOf(file) };
        } catch (error) {
            throw readError(error);
        }
    }

    async uploadStream(
        key: string,
        stream: Readable,
        contentType: string,
    ): Promise<string> {
        void contentType;
        try {
            await this.ensureBaseDir();
            const filePath = this.getFilePath(key);
            const fileDir = dirname(filePath);
            try {
                await access(fileDir);
            } catch {
                await mkdir(fileDir, { recursive: true });
            }
            await this.replaceFile(filePath, (temporary) =>
                pipeline(stream, createWriteStream(temporary)),
            );
            return key;
        } catch (error) {
            throw failed("stream upload to local storage", error);
        }
    }

    async exists(key: string): Promise<boolean> {
        try {
            await access(this.getFilePath(key));
            return true;
        } catch (error) {
            const { code } = error as NodeJS.ErrnoException;
            // Any other failure says nothing about the file.
            if (code && code !== "ENOTDIR" && !isMissing(error))
                throw withoutPath(error);
            return false;
        }
    }

    async copyFile(sourceKey: string, destinationKey: string): Promise<string> {
        try {
            await this.ensureBaseDir();
            const sourcePath = this.getFilePath(sourceKey);
            const destinationPath = this.getFilePath(destinationKey);
            await mkdir(dirname(destinationPath), { recursive: true });
            await copyFile(sourcePath, destinationPath);
            return destinationKey;
        } catch (error) {
            throw failed("copy file in local storage", error);
        }
    }

    async moveFile(sourceKey: string, destinationKey: string): Promise<void> {
        const sourcePath = this.getFilePath(sourceKey);
        const destinationPath = this.getFilePath(destinationKey);
        try {
            await mkdir(dirname(destinationPath), { recursive: true });
            await keepMode(destinationPath, sourcePath);
            // On disk before it replaces the only other copy.
            await flush(sourcePath);
            await rename(sourcePath, destinationPath);
            // Best effort: some file systems refuse to flush a directory.
            await flush(dirname(destinationPath)).catch(() => {});
        } catch (error) {
            throw failed("move file in local storage", error);
        }
    }

    async flushFile(key: string): Promise<void> {
        try {
            await flush(this.getFilePath(key));
        } catch (error) {
            throw withoutPath(error);
        }
    }

    async sweepUnfinishedWrites(olderThan: Date): Promise<number> {
        let removed = 0;
        const directories = [this.baseDir];
        for (
            let directory = directories.pop();
            directory !== undefined;
            directory = directories.pop()
        ) {
            const entries = await readdir(directory, {
                withFileTypes: true,
            }).catch(() => []);
            for (const entry of entries) {
                const path = join(directory, entry.name);
                if (entry.isDirectory()) directories.push(path);
                if (!entry.isFile() || !UNFINISHED_WRITE.test(entry.name))
                    continue;
                const file = await stat(path).catch(() => null);
                if (!file || file.mtime >= olderThan) continue;
                await rm(path, { force: true });
                removed++;
            }
        }
        return removed;
    }

    async getSignedUrl(key: string, expiresIn: number): Promise<string> {
        void expiresIn;
        return `/api/recordings/audio/${encodeURIComponent(key)}`;
    }

    async deleteFile(key: string, signal?: AbortSignal): Promise<void> {
        try {
            const filePath = this.getFilePath(key);
            signal?.throwIfAborted();
            await unlink(filePath);
        } catch (error) {
            const failure = readError(error);
            if (failure instanceof StorageObjectMissingError) throw failure;
            throw failed("delete file from local storage", error);
        }
    }

    async testConnection(): Promise<boolean> {
        try {
            await this.ensureBaseDir();
            const testKey = `test-${Date.now()}.txt`;
            const testBuffer = Buffer.from("test");
            await this.uploadFile(testKey, testBuffer, "text/plain");
            await this.deleteFile(testKey);
            return true;
        } catch {
            return false;
        }
    }
}
