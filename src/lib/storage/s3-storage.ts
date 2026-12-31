import type { Readable } from "node:stream";
import {
    CopyObjectCommand,
    DeleteObjectCommand,
    GetObjectCommand,
    type GetObjectCommandOutput,
    HeadBucketCommand,
    HeadObjectCommand,
    NotFound,
    PutObjectCommand,
    S3Client,
    type S3ClientConfig,
} from "@aws-sdk/client-s3";
import { Upload } from "@aws-sdk/lib-storage";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import { resolveByteRange } from "./byte-range";
import {
    isRequestAbort,
    StorageObjectChangedError,
    StorageObjectMissingError,
    StorageRangeNotSatisfiableError,
} from "./errors";
import { createReadBody, emptyRead } from "./read-body";
import type {
    RequestedByteRange,
    S3Config,
    StorageProvider,
    StorageRead,
    StorageWriteOptions,
} from "./types";
import { strongEntityTag } from "./version";

type S3ReadError = {
    name?: string;
    $metadata?: { httpStatusCode?: number };
    $response?: { headers: Record<string, string> };
    ActualObjectSize?: string;
};

class S3ReadMetadataError extends Error {
    constructor(message: string) {
        super(message);
        this.name = "S3ReadMetadataError";
    }
}

// With no part finished for this long the upload is given up. S3 may still store a request it already has.
const UPLOAD_IDLE_MS = 15 * 60_000;
const MAX_OFFSET = BigInt(Number.MAX_SAFE_INTEGER);

function isObjectMissing(error: unknown): boolean {
    return (error as S3ReadError | null)?.name === "NoSuchKey";
}

function isPreconditionFailed(error: unknown): boolean {
    const failure = error as S3ReadError | null;
    return (
        failure?.name === "PreconditionFailed" ||
        failure?.$metadata?.httpStatusCode === 412
    );
}

function rangeHeader(range: RequestedByteRange | null): string | undefined {
    if (!range) return undefined;
    const offset = (value: bigint) => (value > MAX_OFFSET ? MAX_OFFSET : value);
    return "suffixLength" in range
        ? `bytes=-${offset(range.suffixLength)}`
        : `bytes=${offset(range.start)}-${range.end === null ? "" : offset(range.end)}`;
}

function isObjectSize(size: number | undefined): size is number {
    return size !== undefined && Number.isSafeInteger(size) && size >= 0;
}

function invalidRangeSize(error: S3ReadError): number | undefined {
    const header = error.$response?.headers["content-range"];
    const size =
        /^bytes \*\/(\d+)$/i.exec(header ?? "")?.[1] ?? error.ActualObjectSize;
    if (size === undefined || !/^\d+$/.test(size)) return undefined;
    const parsed = Number(size);
    return isObjectSize(parsed) ? parsed : undefined;
}

/**
 * S3-compatible storage provider
 * Works with AWS S3, Cloudflare R2, MinIO, etc.
 */
export class S3Storage implements StorageProvider {
    private client: S3Client;
    private bucket: string;
    private readonly clientConfig: S3ClientConfig;
    private singleAttemptClient?: S3Client;

    constructor(config: S3Config) {
        this.clientConfig = {
            region: config.region,
            credentials: {
                accessKeyId: config.accessKeyId,
                secretAccessKey: config.secretAccessKey,
            },
            ...(config.endpoint && {
                endpoint: config.endpoint,
                forcePathStyle: true, // Required for some S3-compatible services
            }),
        };
        this.client = new S3Client(this.clientConfig);
        this.bucket = config.bucket;
    }

    private getSingleAttemptClient(): S3Client {
        this.singleAttemptClient ??= new S3Client({
            ...this.clientConfig,
            maxAttempts: 1,
        });
        return this.singleAttemptClient;
    }

    async uploadFile(
        key: string,
        buffer: Buffer,
        contentType: string,
        options?: StorageWriteOptions,
    ): Promise<string> {
        try {
            const command = new PutObjectCommand({
                Bucket: this.bucket,
                Key: key,
                Body: buffer,
                ContentType: contentType,
            });

            if (options) {
                options.signal.throwIfAborted();
                await this.getSingleAttemptClient().send(command, {
                    abortSignal: options.signal,
                });
            } else {
                await this.client.send(command);
            }
            return key;
        } catch (error) {
            throw new Error(
                `Failed to upload file to S3: ${error instanceof Error ? error.message : String(error)}`,
            );
        }
    }

    async downloadFile(key: string): Promise<Buffer> {
        try {
            const command = new GetObjectCommand({
                Bucket: this.bucket,
                Key: key,
            });

            const response = await this.client.send(command);

            if (!response.Body) {
                throw new Error("Empty response body");
            }

            const chunks: Uint8Array[] = [];
            for await (const chunk of response.Body as AsyncIterable<Uint8Array>) {
                chunks.push(chunk);
            }
            return Buffer.concat(chunks);
        } catch (error) {
            if (isObjectMissing(error))
                throw new StorageObjectMissingError(error);
            throw new Error(
                `Failed to download file from S3: ${error instanceof Error ? error.message : String(error)}`,
            );
        }
    }

    async downloadStream(key: string): Promise<Readable> {
        try {
            const command = new GetObjectCommand({
                Bucket: this.bucket,
                Key: key,
            });
            const response = await this.client.send(command);
            if (!response.Body) {
                throw new Error("Empty response body");
            }
            // Node runtime: Body is a Readable (not a web ReadableStream or Blob).
            return response.Body as Readable;
        } catch (error) {
            throw new Error(
                `Failed to stream download from S3: ${error instanceof Error ? error.message : String(error)}`,
            );
        }
    }

    async openRead(
        key: string,
        requested: RequestedByteRange | null,
        signal?: AbortSignal,
        ifMatch?: string,
    ): Promise<StorageRead> {
        signal?.throwIfAborted();
        try {
            if (
                requested &&
                "suffixLength" in requested &&
                requested.suffixLength === BigInt(0)
            ) {
                throw new StorageRangeNotSatisfiableError(
                    (await this.versionedSize(key, signal, ifMatch)).size,
                );
            }

            let response: GetObjectCommandOutput;
            try {
                response = await this.client.send(
                    new GetObjectCommand({
                        Bucket: this.bucket,
                        Key: key,
                        Range: rangeHeader(requested),
                    }),
                    { abortSignal: signal },
                );
            } catch (error) {
                if (signal && isRequestAbort(error, signal))
                    throw signal.reason;
                if (isPreconditionFailed(error))
                    throw new StorageObjectChangedError();
                const failure = error as S3ReadError | null;
                if (
                    requested &&
                    (failure?.name === "InvalidRange" ||
                        failure?.$metadata?.httpStatusCode === 416)
                ) {
                    const reported = invalidRangeSize(failure);
                    const info =
                        reported !== undefined && ifMatch === undefined
                            ? { size: reported }
                            : await this.versionedSize(key, signal, ifMatch);
                    if (reported !== undefined && info.size !== reported)
                        throw new StorageObjectChangedError();
                    if (info.size === 0 && "suffixLength" in requested)
                        return emptyRead(info.version);
                    throw new StorageRangeNotSatisfiableError(info.size);
                }
                if (
                    requested &&
                    !signal?.aborted &&
                    failure?.name !== "AbortError" &&
                    !isObjectMissing(error)
                ) {
                    const info = await this.versionedSize(
                        key,
                        signal,
                        ifMatch,
                    ).catch(() => undefined);
                    if (info && isObjectSize(info.size))
                        resolveByteRange(requested, info.size);
                }
                throw error;
            }
            const source = response.Body as Readable | undefined;
            if (!source) throw new S3ReadMetadataError("Empty response body");

            try {
                signal?.throwIfAborted();
                const version = strongEntityTag(response.ETag);
                if (ifMatch !== undefined && version !== ifMatch)
                    throw new StorageObjectChangedError();
                const contentRange = requested
                    ? /^bytes (\d+)-(\d+)\/(\d+)$/i.exec(
                          response.ContentRange ?? "",
                      )
                    : null;
                const objectSize = contentRange
                    ? Number(contentRange[3])
                    : undefined;
                if (requested && !isObjectSize(objectSize)) {
                    source.destroy();
                    const info = await this.versionedSize(key, signal, ifMatch);
                    if (resolveByteRange(requested, info.size) === null)
                        return emptyRead(
                            info.version === version ? version : undefined,
                        );
                    throw new S3ReadMetadataError(
                        "S3 returned no usable Content-Range",
                    );
                }
                const totalSize = objectSize ?? response.ContentLength ?? null;
                if (totalSize !== null && !isObjectSize(totalSize))
                    throw new S3ReadMetadataError(
                        "S3 returned no usable object size",
                    );
                const range =
                    totalSize === null
                        ? null
                        : resolveByteRange(requested, totalSize);
                if (requested && range === null) {
                    source.destroy();
                    return emptyRead(version);
                }
                if (
                    contentRange &&
                    (!range ||
                        Number(contentRange[1]) !== range.start ||
                        Number(contentRange[2]) !== range.end)
                ) {
                    throw new S3ReadMetadataError(
                        "S3 returned an invalid Content-Range",
                    );
                }

                const iterator = (source as AsyncIterable<Uint8Array>)[
                    Symbol.asyncIterator
                ]();
                const body = createReadBody(
                    {
                        verifyEnd: true,
                        async read() {
                            const chunk = await iterator.next();
                            return chunk.done ? null : chunk.value;
                        },
                        close: () => {
                            source.destroy();
                        },
                        onError(fail) {
                            source.on("error", fail);
                            if (source.errored) fail(source.errored);
                        },
                    },
                    range ? range.end - range.start + 1 : totalSize,
                    signal,
                );
                return range && totalSize !== null
                    ? { body, totalSize, range, version }
                    : { body, totalSize, range: null, version };
            } catch (error) {
                if (!source.destroyed) source.destroy();
                throw error;
            }
        } catch (error) {
            if (signal && isRequestAbort(error, signal)) throw signal.reason;
            if (
                isObjectMissing(error) ||
                error instanceof StorageObjectMissingError
            ) {
                throw new StorageObjectMissingError();
            }
            if (
                error instanceof StorageRangeNotSatisfiableError ||
                error instanceof StorageObjectChangedError ||
                error instanceof S3ReadMetadataError
            ) {
                throw error;
            }
            const failure = error as S3ReadError | null;
            const code = failure?.name;
            const status = failure?.$metadata?.httpStatusCode;
            const details: string[] = [];
            if (typeof code === "string" && /^[A-Za-z][A-Za-z0-9]*$/.test(code))
                details.push(code);
            if (
                typeof status === "number" &&
                Number.isInteger(status) &&
                status >= 100 &&
                status <= 599
            ) {
                details.push(`HTTP ${status}`);
            }
            const diagnosis =
                details.length > 0 ? ` (${details.join(", ")})` : "";
            throw new Error(`Failed to download file from S3${diagnosis}`);
        }
    }

    async getObjectSize(key: string, signal?: AbortSignal): Promise<number> {
        return (await this.getObjectInfo(key, signal)).size;
    }

    private async versionedSize(
        key: string,
        signal: AbortSignal | undefined,
        ifMatch: string | undefined,
    ): Promise<{ size: number; version?: string }> {
        const info = await this.getObjectInfo(key, signal);
        if (ifMatch !== undefined && info.version !== ifMatch)
            throw new StorageObjectChangedError();
        return info;
    }

    async getObjectInfo(
        key: string,
        signal?: AbortSignal,
    ): Promise<{ size: number; version?: string }> {
        signal?.throwIfAborted();
        try {
            const { ContentLength, ETag } = await this.client.send(
                new HeadObjectCommand({ Bucket: this.bucket, Key: key }),
                { abortSignal: signal },
            );
            signal?.throwIfAborted();
            if (ContentLength === undefined) {
                throw new Error("S3 HeadObject returned no ContentLength");
            }
            return { size: ContentLength, version: strongEntityTag(ETag) };
        } catch (error) {
            if (signal && isRequestAbort(error, signal)) throw signal.reason;
            if (isObjectMissing(error))
                throw new StorageObjectMissingError(error);
            const failure = error as S3ReadError | null;
            if (
                signal?.aborted ||
                failure?.name === "NoSuchBucket" ||
                (failure?.name !== "NotFound" &&
                    failure?.$metadata?.httpStatusCode !== 404)
            ) {
                throw error;
            }

            try {
                const { Body } = await this.client.send(
                    new GetObjectCommand({
                        Bucket: this.bucket,
                        Key: key,
                        Range: "bytes=0-0",
                    }),
                    { abortSignal: signal },
                );
                (Body as Readable | undefined)?.destroy();
            } catch (probeError) {
                if (isObjectMissing(probeError))
                    throw new StorageObjectMissingError(probeError);
                throw probeError;
            }
            throw error;
        }
    }

    async uploadStream(
        key: string,
        stream: Readable,
        contentType: string,
    ): Promise<string> {
        try {
            // lib-storage's Upload handles multipart automatically once the
            // stream crosses the part-size threshold, so archives of any
            // size stream straight through without buffering the whole
            // thing in server memory.
            const upload = new Upload({
                client: this.client,
                params: {
                    Bucket: this.bucket,
                    Key: key,
                    Body: stream,
                    ContentType: contentType,
                },
            });
            let idle: ReturnType<typeof setTimeout> | undefined;
            const restartIdleTimer = () => {
                clearTimeout(idle);
                idle = setTimeout(() => void upload.abort(), UPLOAD_IDLE_MS);
            };
            restartIdleTimer();
            upload.on("httpUploadProgress", restartIdleTimer);
            try {
                await upload.done();
            } finally {
                clearTimeout(idle);
            }
            return key;
        } catch (error) {
            throw new Error(
                `Failed to stream upload to S3: ${error instanceof Error ? error.message : String(error)}`,
            );
        }
    }

    async exists(key: string): Promise<boolean> {
        try {
            await this.client.send(
                new HeadObjectCommand({ Bucket: this.bucket, Key: key }),
            );
            return true;
        } catch (error) {
            if (error instanceof NotFound) return false;
            // Some S3-compatible services return a generic 404 error that
            // isn't typed as NotFound -- treat any "not found"-shaped error
            // as missing rather than surfacing a hard failure here, since
            // this check exists purely to decide whether to skip a file.
            const status = (
                error as { $metadata?: { httpStatusCode?: number } }
            )?.$metadata?.httpStatusCode;
            if (status === 404) return false;
            throw error;
        }
    }

    async copyFile(sourceKey: string, destinationKey: string): Promise<string> {
        try {
            await this.client.send(
                new CopyObjectCommand({
                    Bucket: this.bucket,
                    CopySource: `${this.bucket}/${sourceKey}`,
                    Key: destinationKey,
                }),
            );
            return destinationKey;
        } catch (error) {
            throw new Error(
                `Failed to copy file in S3: ${error instanceof Error ? error.message : String(error)}`,
            );
        }
    }

    async moveFile(sourceKey: string, destinationKey: string): Promise<void> {
        await this.copyFile(sourceKey, destinationKey);
        await this.deleteFile(sourceKey);
    }

    async getSignedUrl(key: string, expiresIn: number): Promise<string> {
        try {
            const command = new GetObjectCommand({
                Bucket: this.bucket,
                Key: key,
            });

            return await getSignedUrl(this.client, command, { expiresIn });
        } catch (error) {
            throw new Error(
                `Failed to generate signed URL: ${error instanceof Error ? error.message : String(error)}`,
            );
        }
    }

    async deleteFile(key: string, signal?: AbortSignal): Promise<void> {
        try {
            const command = new DeleteObjectCommand({
                Bucket: this.bucket,
                Key: key,
            });

            if (signal) {
                signal.throwIfAborted();
                await this.getSingleAttemptClient().send(command, {
                    abortSignal: signal,
                });
            } else {
                await this.client.send(command);
            }
        } catch (error) {
            if (error instanceof StorageObjectMissingError) throw error;
            if (isObjectMissing(error))
                throw new StorageObjectMissingError(error);
            throw new Error(
                `Failed to delete file from S3: ${error instanceof Error ? error.message : String(error)}`,
            );
        }
    }

    async testConnection(): Promise<boolean> {
        try {
            const command = new HeadBucketCommand({
                Bucket: this.bucket,
            });

            await this.client.send(command);
            return true;
        } catch {
            return false;
        }
    }
}
