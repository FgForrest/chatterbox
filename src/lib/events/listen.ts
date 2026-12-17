import { sqlClient } from "@/db";

/** One notification channel of this process, shared by its open event streams. */
export interface EventChannel {
    /** Resolves once notifications arrive. Starts listening on the first call. */
    ready: () => Promise<void>;
    /** Runs after a lost connection is back: notifications sent meanwhile are gone. */
    onRestored: (listener: () => void) => () => void;
}

/**
 * Listen on a channel for the life of the process. The driver keeps reconnecting by itself, also when
 * the first attempt fails, so this never listens twice: a second call would deliver every notification
 * twice.
 */
export function createEventChannel(
    channel: string,
    onPayload: (payload: string) => void,
): EventChannel {
    const restored = new Set<() => void>();
    let ready: Promise<void> | null = null;
    let latest: string | undefined;

    // After a failed first attempt the driver hands over each notification twice in a row.
    const receive = (payload: string) => {
        if (payload === latest) return;
        latest = payload;
        setImmediate(() => {
            latest = undefined;
        });
        onPayload(payload);
    };

    return {
        ready: () => {
            const client = sqlClient;
            if (!client) return Promise.resolve();
            ready ??= new Promise((resolve) => {
                let listening = false;
                const onListen = () => {
                    if (listening) for (const listener of restored) listener();
                    listening = true;
                    resolve();
                };
                client
                    .listen(channel, receive, onListen)
                    .catch((error: unknown) => {
                        console.error(
                            `[events] listen on ${channel} failed, the driver retries:`,
                            error,
                        );
                    });
            });
            return ready;
        },
        onRestored: (listener) => {
            restored.add(listener);
            return () => {
                restored.delete(listener);
            };
        },
    };
}
