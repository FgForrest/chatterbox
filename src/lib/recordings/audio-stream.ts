import { NextResponse } from "next/server";
import { AppError, type AppErrorJSON, ErrorCode } from "@/lib/errors";
import {
    isRequestAbort,
    StorageObjectMissingError,
    StorageRangeNotSatisfiableError,
} from "@/lib/storage/errors";
import { createMediaStorage } from "@/lib/storage/factory";
import type { RequestedByteRange } from "@/lib/storage/types";
import { getAudioMimeType } from "@/lib/utils";

const SINGLE_BYTE_RANGE = /^bytes=(\d*)-(\d*)$/i;

function parseRange(header: string | null): RequestedByteRange | null {
    const match = header?.match(SINGLE_BYTE_RANGE);
    if (!match) return null;

    const [, startText, endText] = match;
    if (startText === "") {
        return endText === "" ? null : { suffixLength: BigInt(endText) };
    }

    const start = BigInt(startText);
    const end = endText === "" ? null : BigInt(endText);
    return end !== null && end < start ? null : { start, end };
}

/** How one route answers for a recording's audio. */
export interface AudioStreamOptions {
    /** Sent with a 200, a 206 and a HEAD, besides `Content-Type`, `Accept-Ranges` and `Content-Length`. */
    headers?: Record<string, string>;
    /** Send the whole object whatever `Range` asks for, as a download does. */
    ignoreRange?: boolean;
    /** The JSON body of a 416 for a route whose errors carry the API envelope; without it a 416 has no body. */
    rangeErrorBody?: (range: string, totalSize: number) => AppErrorJSON;
}

/**
 * Answer a GET or HEAD for a recording's stored audio through the media
 * store, so a sealed object is served decrypted: 200 with the whole object,
 * 206 for one byte range, 416 for a range past its end, 499 when the client
 * went away. The body is streamed, never held whole in memory. A missing
 * object throws a 404 `AppError`; any other failure is rethrown.
 */
export async function streamRecordingAudio(
    request: Request,
    storagePath: string,
    options: AudioStreamOptions = {},
): Promise<Response> {
    const headers = new Headers({
        "Content-Type": getAudioMimeType(storagePath),
        "Accept-Ranges": "bytes",
        ...options.headers,
    });
    // There is no HTTP validator to match against If-Range.
    const rangeHeader =
        options.ignoreRange || request.headers.has("if-range")
            ? null
            : request.headers.get("range");
    try {
        const storage = createMediaStorage();
        if (request.method === "HEAD") {
            const size = await storage.getObjectSize(
                storagePath,
                request.signal,
            );
            headers.set("Content-Length", String(size));
            return new NextResponse(null, { headers });
        }

        const { body, totalSize, range } = await storage.openRead(
            storagePath,
            parseRange(rangeHeader),
            request.signal,
        );
        if (range) {
            headers.set("Content-Length", String(range.end - range.start + 1));
            headers.set(
                "Content-Range",
                `bytes ${range.start}-${range.end}/${totalSize}`,
            );
            return new NextResponse(body, { status: 206, headers });
        }

        if (totalSize !== null)
            headers.set("Content-Length", String(totalSize));
        return new NextResponse(body, { headers });
    } catch (error) {
        if (isRequestAbort(error, request.signal)) {
            return new NextResponse(null, { status: 499 });
        }
        if (error instanceof StorageRangeNotSatisfiableError) {
            const notSatisfiable = {
                "Content-Range": `bytes */${error.totalSize}`,
                "Cache-Control": "private, no-store",
            };
            return options.rangeErrorBody
                ? NextResponse.json(
                      options.rangeErrorBody(
                          rangeHeader ?? "",
                          error.totalSize,
                      ),
                      { status: 416, headers: notSatisfiable },
                  )
                : new NextResponse(null, {
                      status: 416,
                      headers: notSatisfiable,
                  });
        }
        if (error instanceof StorageObjectMissingError) {
            throw new AppError(
                ErrorCode.RECORDING_NOT_FOUND,
                "Recording audio not found",
                404,
            );
        }
        throw error;
    }
}
