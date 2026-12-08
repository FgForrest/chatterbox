/** Read a request body up to `maxBytes`, including when the length is unknown. */
export async function readBoundedBody(
    request: Request,
    maxBytes: number,
): Promise<
    | { tooLarge: true }
    | { tooLarge: false; body: Buffer<ArrayBuffer> | undefined }
> {
    const declared = Number(request.headers.get("content-length"));
    if (declared > maxBytes) return { tooLarge: true };
    if (!request.body) return { tooLarge: false, body: undefined };
    const reader = request.body.getReader();
    let body = Buffer.alloc(0);
    let size = 0;
    try {
        for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            const nextSize = size + value.byteLength;
            if (nextSize > maxBytes) {
                await reader.cancel().catch(() => {});
                return { tooLarge: true };
            }
            if (nextSize > body.byteLength) {
                const capacity = Math.min(
                    maxBytes,
                    Math.max(nextSize, body.byteLength * 2),
                );
                const grown = Buffer.allocUnsafe(capacity);
                grown.set(body.subarray(0, size));
                body = grown;
            }
            body.set(value, size);
            size = nextSize;
        }
        return { tooLarge: false, body: body.subarray(0, size) };
    } finally {
        reader.releaseLock();
    }
}

/** Read bounded JSON, returning `body: undefined` for invalid or missing JSON. */
export async function readBoundedJson(
    request: Request,
    maxBytes: number,
): Promise<{ tooLarge: true } | { tooLarge: false; body: unknown }> {
    const read = await readBoundedBody(request, maxBytes);
    if (read.tooLarge || !read.body) return read;
    try {
        return {
            tooLarge: false,
            body: JSON.parse(new TextDecoder().decode(read.body)),
        };
    } catch {
        return { tooLarge: false, body: undefined };
    }
}
