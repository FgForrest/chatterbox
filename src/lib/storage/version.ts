const STRONG_ENTITY_TAG = /^"[\x21\x23-\x7e\x80-\xff]+"$/;

/**
 * The ETag if it is a strong entity tag (RFC 9110, section 8.8.3), otherwise undefined. A weak,
 * empty or malformed tag can name different bytes with the same value.
 */
export function strongEntityTag(etag: string | undefined): string | undefined {
    return etag !== undefined && STRONG_ENTITY_TAG.test(etag)
        ? etag
        : undefined;
}

/**
 * The version if it can tell two objects apart, otherwise undefined. An opaque token such as a
 * file version counts when it is not empty; anything that looks like an entity tag only when it
 * is a strong one.
 */
export function usableVersion(version: string | undefined): string | undefined {
    if (version === undefined || version === "") return undefined;
    return /^w\//i.test(version) || version.includes('"')
        ? strongEntityTag(version)
        : version;
}
