import {
    DEFAULT_ENDPOINTS,
    getTranscriptionStyle,
} from "@/lib/ai/provider-presets";
import { env } from "@/lib/env";
import { AppError, ErrorCode } from "@/lib/errors";
import { isNamedHost } from "@/lib/net/allowed-hosts";
import { requireHttpUrl } from "@/lib/net/http-url";
import {
    type PublicAddress,
    PublicHostnameResolutionError,
    resolvePublicHostname,
} from "@/lib/net/public-target";

/** `AI_PROVIDER_ALLOWED_HOSTS` does not cover the provider's host. */
export class ProviderHostNotAllowedError extends AppError {
    constructor(url: URL) {
        super(
            ErrorCode.INVALID_INPUT,
            `This instance does not allow AI requests to ${url.host}. Its administrator can allow the host in AI_PROVIDER_ALLOWED_HOSTS.`,
            400,
            { field: "baseUrl" },
        );
    }
}

export type BaseUrlValidationResult =
    | { ok: true }
    | { ok: false; message: string };

/** Check a stored base URL before using it to build a provider request. */
export function providerBaseUrl(
    input: string | null | undefined,
): string | undefined {
    if (input == null || input.trim() === "") return undefined;
    requireHttpUrl(input, { field: "baseUrl", allowCredentials: true });
    return input;
}

/**
 * Check a provider URL against `AI_PROVIDER_ALLOWED_HOSTS`. Returns the
 * addresses the request must be pinned to when only `public` allows the
 * host, and `null` when the host may be reached as it is.
 */
export async function checkProviderHost(
    url: URL,
): Promise<PublicAddress[] | null> {
    const allowed = env.AI_PROVIDER_ALLOWED_HOSTS;
    if (!allowed || isNamedHost(allowed, url)) return null;
    if (!allowed.publicInternet) throw new ProviderHostNotAllowedError(url);
    requireHttpUrl(url.href, { field: "baseUrl", allowCredentials: false });
    try {
        return await resolvePublicHostname(url.hostname);
    } catch (error) {
        if (!(error instanceof PublicHostnameResolutionError)) {
            throw new ProviderHostNotAllowedError(url);
        }
        const failure = new AppError(
            ErrorCode.SERVICE_UNAVAILABLE,
            "The AI provider host could not be resolved. Please try again later.",
            503,
        );
        Object.defineProperty(failure, "cause", { value: error });
        throw failure;
    }
}

/**
 * The same check for a vendor address fixed in our code, which needs no
 * look-up: `public` covers it.
 */
export function checkVendorHost(url: URL): void {
    const allowed = env.AI_PROVIDER_ALLOWED_HOSTS;
    if (!allowed || allowed.publicInternet || isNamedHost(allowed, url)) return;
    throw new ProviderHostNotAllowedError(url);
}

/** Check the vendor address a provider without a base URL is reached at. */
export function checkDefaultEndpoint(provider: string): void {
    checkVendorHost(
        new URL(DEFAULT_ENDPOINTS[getTranscriptionStyle(provider)]),
    );
}

/** Validate an AI provider `baseUrl` before it is saved or probed. */
export async function validateAiBaseUrl(
    input: unknown,
    provider: string,
): Promise<BaseUrlValidationResult> {
    try {
        if (input == null || (typeof input === "string" && !input.trim())) {
            checkDefaultEndpoint(provider);
        } else {
            await checkProviderHost(
                requireHttpUrl(input, {
                    field: "baseUrl",
                    allowCredentials: false,
                }),
            );
        }
        return { ok: true };
    } catch (error) {
        if (!(error instanceof AppError)) throw error;
        return { ok: false, message: error.message };
    }
}
