import { resolveByteRange } from "@/lib/storage/byte-range";
import { StorageObjectMissingError } from "@/lib/storage/errors";
import type { RequestedByteRange, StorageRead } from "@/lib/storage/types";

/** A `StorageRead` of `bytes` for `requested`, the way a byte-exact backend answers it. */
export function bufferRead(
    bytes: Uint8Array,
    requested: RequestedByteRange | null,
): StorageRead {
    const range = resolveByteRange(requested, bytes.byteLength);
    const served = range ? bytes.subarray(range.start, range.end + 1) : bytes;
    const body = new ReadableStream<Uint8Array>({
        start(controller) {
            if (served.byteLength > 0) controller.enqueue(served.slice());
            controller.close();
        },
    });
    return range
        ? { body, totalSize: bytes.byteLength, range }
        : {
              body,
              totalSize:
                  requested !== null && range === null ? 0 : bytes.byteLength,
              range: null,
          };
}

/** An `openRead` over objects looked up by key; an unknown key is missing. */
export function readsFrom(lookup: (key: string) => Uint8Array | undefined) {
    return async (
        key: string,
        requested: RequestedByteRange | null,
    ): Promise<StorageRead> => {
        const bytes = lookup(key);
        if (!bytes) throw new StorageObjectMissingError();
        return bufferRead(bytes, requested);
    };
}
