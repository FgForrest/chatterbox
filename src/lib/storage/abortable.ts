/** Bound the caller's wait and pass cancellation through to the storage adapter. */
export async function awaitStorageOperation<T>(
    signal: AbortSignal,
    operation: () => Promise<T>,
): Promise<T> {
    signal.throwIfAborted();
    let abort: (() => void) | undefined;
    const aborted = new Promise<never>((_, reject) => {
        abort = () => reject(signal.reason);
        signal.addEventListener("abort", abort, { once: true });
    });
    try {
        return await Promise.race([operation(), aborted]);
    } finally {
        if (abort) signal.removeEventListener("abort", abort);
    }
}
