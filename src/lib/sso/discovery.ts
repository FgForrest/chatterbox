import {
    type GenericOAuthConfig,
    genericOAuth,
} from "better-auth/plugins/generic-oauth";

/** Stop waiting for an operation after `timeoutMs`; the operation itself keeps running. */
export async function withSsoDeadline<T>(
    operation: Promise<T>,
    timeoutMs: number,
): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
        return await Promise.race([
            operation,
            new Promise<never>((_resolve, reject) => {
                timer = setTimeout(() => {
                    reject(new Error("SSO initialization timed out"));
                }, timeoutMs);
                timer.unref?.();
            }),
        ]);
    } finally {
        clearTimeout(timer);
    }
}

/**
 * The provider plugin with discovery bounded by `timeoutMs`: past the
 * deadline the instance initializes without the provider, and the late
 * discovery result is discarded. The library's own retry during a sign-in is
 * off: auth retries in the background and no request waits for discovery.
 * Provider and token validation stay the library's.
 */
export function boundedSsoProvider(
    config: GenericOAuthConfig & { discoveryUrl: string },
    timeoutMs: number,
) {
    const plugin = genericOAuth({ config: [config] });
    const bounded: typeof plugin = {
        ...plugin,
        async init(context) {
            let socialProviders = context.socialProviders;
            try {
                const built = await withSsoDeadline(
                    plugin.init(context),
                    timeoutMs,
                );
                socialProviders = built.context.socialProviders;
            } catch {
                context.logger.warn("SSO discovery unavailable");
            }
            return {
                context: {
                    socialProviders,
                    genericOAuthPendingDiscovery: new Map(),
                },
            };
        },
    };
    return bounded;
}
