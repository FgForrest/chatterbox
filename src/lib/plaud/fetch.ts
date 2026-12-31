import {
    getPlaudProxyUrl,
    invalidatePlaudProxy,
    type SelectedProxy,
    shouldProxyPlaud,
} from "./proxy";

const MAX_PROXY_ROTATIONS = 1;
const PLAUD_WEB_ORIGIN = "https://web.plaud.ai";
const PLAUD_REQUEST_TIMEOUT_MS = 30_000;

/**
 * Limit for sign-in and token refresh. They cannot be repeated: when a late
 * answer is dropped, the code or refresh token in the request is already used.
 */
export const PLAUD_SIGN_IN_TIMEOUT_MS = 120_000;

/**
 * `fetch`-shaped wrapper. When `WEBSHARE_API_KEY` is configured and the URL
 * targets a Plaud host, routes the request through an HTTP proxy from the
 * configured pool with one rotation on 403/407. Otherwise behaves as a
 * pass-through to the global `fetch`.
 *
 * `signal` ends the request, reading the body included. The default gives up
 * after 30 seconds: without a limit one unanswered request holds up its caller
 * for good. A timed-out request is never repeated through another proxy.
 *
 * Uses the runtime's native `proxy` option so the same TLS stack handles
 * both proxied and direct requests.
 */
export async function plaudFetch(
    url: string,
    init?: RequestInit,
): Promise<Response> {
    const signal =
        init?.signal ?? AbortSignal.timeout(PLAUD_REQUEST_TIMEOUT_MS);
    const fetchDirect = () => fetch(url, { ...init, signal });
    if (!shouldProxyPlaud(url)) return fetchDirect();

    let currentProxy: SelectedProxy | null = await getPlaudProxyUrl();
    if (!currentProxy) return fetchDirect();

    const headers = mergeBrowserHeaders(init?.headers);

    let attempt = 0;
    while (true) {
        let response: Response;
        try {
            response = await fetch(url, {
                ...init,
                headers,
                signal,
                // @ts-expect-error -- Bun extension to RequestInit
                proxy: currentProxy.url,
            });
        } catch (err) {
            if (attempt < MAX_PROXY_ROTATIONS && !signal.aborted) {
                logProxyEvent(
                    "network-error",
                    url,
                    currentProxy.label,
                    err instanceof Error ? err.message : String(err),
                );
                invalidatePlaudProxy(currentProxy);
                const next = await getPlaudProxyUrl();
                if (!next) return fetchDirect();
                currentProxy = next;
                attempt += 1;
                continue;
            }
            throw err;
        }

        if (
            (response.status === 403 || response.status === 407) &&
            attempt < MAX_PROXY_ROTATIONS
        ) {
            logProxyEvent(
                `http-${response.status}`,
                url,
                currentProxy.label,
                response.statusText,
            );
            invalidatePlaudProxy(currentProxy);

            const next = await getPlaudProxyUrl();
            if (!next) return response;
            await response.body?.cancel().catch(() => undefined);
            currentProxy = next;
            attempt += 1;
            continue;
        }

        return response;
    }
}

/**
 * Layer browser-shaped headers under the caller's headers in insertion order.
 * Caller-provided headers always win.
 */
function mergeBrowserHeaders(callerHeaders: HeadersInit | undefined): Headers {
    const out = new Headers();

    out.append(
        "sec-ch-ua",
        '"Google Chrome";v="142", "Chromium";v="142", "Not?A_Brand";v="24"',
    );
    out.append("sec-ch-ua-mobile", "?0");
    out.append("sec-ch-ua-platform", '"Windows"');
    out.append("accept", "application/json, text/plain, */*");
    out.append(
        "user-agent",
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/142.0.0.0 Safari/537.36",
    );
    out.append("origin", PLAUD_WEB_ORIGIN);
    out.append("sec-fetch-site", "same-site");
    out.append("sec-fetch-mode", "cors");
    out.append("sec-fetch-dest", "empty");
    out.append("referer", `${PLAUD_WEB_ORIGIN}/`);
    out.append("accept-encoding", "gzip, deflate, br, zstd");
    out.append("accept-language", "en-US,en;q=0.9");
    out.append("priority", "u=1, i");

    if (callerHeaders) {
        const incoming = new Headers(callerHeaders);
        incoming.forEach((value, key) => {
            out.set(key, value);
        });
    }
    return out;
}

function logProxyEvent(
    kind: string,
    url: string,
    proxyLabel: string,
    detail: string,
): void {
    let host: string;
    try {
        host = new URL(url).host;
    } catch {
        host = "<invalid-url>";
    }
    console.warn(
        `[plaud/proxy] ${kind} via=${proxyLabel} host=${host} detail=${detail}`,
    );
}

/** Test-only: no-op kept for backward compat with existing test imports. */
export function _resetPlaudFetchForTest(): void {
    // Nothing to reset — proxy is now stateless (no agent cache).
}
