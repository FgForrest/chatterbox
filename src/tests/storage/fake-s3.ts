import { Readable } from "node:stream";
import {
    GetObjectCommand,
    HeadObjectCommand,
    NoSuchKey,
    NotFound,
    S3Client,
} from "@aws-sdk/client-s3";
import { vi } from "vitest";

type FakeObject = { bytes: Buffer; etag: string };

/** How the fake answers a ranged GET: like S3, with the whole object, with a 501, or with a 416 that names the size. */
export type RangeSupport = "honour" | "ignore" | "reject" | "reject416";

/** Options of `fakeS3`. */
export interface FakeS3Options {
    range?: RangeSupport;
    /** Whether the n-th GET (from 0) carries the object's ETag, or which ETag it carries. Defaults to the object's. */
    etag?: (getIndex: number) => boolean | string;
    /** The same for HeadObject. */
    headEtag?: () => boolean | string;
    /** Whether a GET reports its ContentLength. Defaults to true. */
    contentLength?: boolean;
    /** Runs before the n-th GET (from 0) is answered, e.g. to replace the object. */
    beforeGet?: (getIndex: number, input: Record<string, unknown>) => void;
    /** Runs before a HeadObject is answered; the fake answers whatever the request's signal says. */
    beforeHead?: () => void;
    /** Builds the response body of the n-th GET from the bytes it serves. */
    body?: (bytes: Buffer, getIndex: number) => Readable;
}

/** Bucket settings for an `S3Storage` talking to `fakeS3`. */
export const S3_TEST_CONFIG = {
    bucket: "recordings",
    region: "us-east-1",
    endpoint: "https://s3.example.test",
    accessKeyId: "test",
    secretAccessKey: "test",
};

function etagOf(object: FakeObject, choice: boolean | string | undefined) {
    if (choice === false) return {};
    return { ETag: typeof choice === "string" ? choice : object.etag };
}

function invalidRange(size: number) {
    return Object.assign(new Error("The requested range is not satisfiable"), {
        name: "InvalidRange",
        $metadata: { httpStatusCode: 416 },
        $response: { headers: { "content-range": `bytes */${size}` } },
    });
}

/** Replaces `S3Client.send` with an in-memory bucket that answers GetObject and HeadObject. */
export function fakeS3(options: FakeS3Options = {}) {
    const objects = new Map<string, FakeObject>();
    const calls: { command: string; input: Record<string, unknown> }[] = [];
    const bodies: Readable[] = [];
    let gets = 0;
    let generation = 0;
    const put = (name: string, bytes: Buffer) =>
        objects.set(name, { bytes, etag: `"etag-${++generation}"` });

    vi.spyOn(S3Client.prototype, "send").mockImplementation((async (command: {
        input: Record<string, unknown>;
    }) => {
        const input = command.input;
        const name = String(input.Key);
        if (command instanceof GetObjectCommand) {
            const index = gets++;
            calls.push({ command: "GetObject", input });
            options.beforeGet?.(index, input);
            const object = objects.get(name);
            if (!object)
                throw new NoSuchKey({
                    message: "missing",
                    $metadata: { httpStatusCode: 404 },
                });
            const etag = etagOf(object, options.etag?.(index));
            const body = (bytes: Buffer) => {
                const stream = options.body
                    ? options.body(bytes, index)
                    : Readable.from([bytes]);
                bodies.push(stream);
                return stream;
            };
            const size = object.bytes.length;
            if (options.range === "reject" && input.Range !== undefined)
                throw Object.assign(new Error("Range is not implemented"), {
                    name: "NotImplemented",
                    $metadata: { httpStatusCode: 501 },
                });
            if (options.range === "reject416" && input.Range !== undefined)
                throw invalidRange(size);
            const length = (bytes: number) =>
                options.contentLength === false ? {} : { ContentLength: bytes };
            const header =
                options.range !== "ignore" && typeof input.Range === "string"
                    ? input.Range
                    : undefined;
            if (!header) {
                return {
                    Body: body(object.bytes),
                    ...length(size),
                    ...etag,
                };
            }
            const match = /^bytes=(\d*)-(\d*)$/.exec(header);
            if (!match) throw new Error(`Unexpected range ${header}`);
            let start: number;
            let end: number;
            if (match[1] === "") {
                start = Math.max(0, size - Number(match[2]));
                end = size - 1;
            } else {
                start = Number(match[1]);
                end =
                    match[2] === ""
                        ? size - 1
                        : Math.min(Number(match[2]), size - 1);
            }
            if (start >= size || size === 0) throw invalidRange(size);
            return {
                Body: body(object.bytes.subarray(start, end + 1)),
                ContentRange: `bytes ${start}-${end}/${size}`,
                ...length(end - start + 1),
                ...etag,
            };
        }
        if (command instanceof HeadObjectCommand) {
            calls.push({ command: "HeadObject", input });
            options.beforeHead?.();
            const object = objects.get(name);
            if (!object)
                throw new NotFound({
                    message: "missing",
                    $metadata: { httpStatusCode: 404 },
                });
            return {
                ContentLength: object.bytes.length,
                ...etagOf(object, options.headEtag?.()),
            };
        }
        throw new Error(`Unexpected command ${command.constructor.name}`);
    }) as never);

    return { objects, calls, put, bodies };
}
