/**
 * What a proposal says, as a string: how it is recognized when a person
 * turned it down. Pure; `fingerprint-hmac.ts` makes the hash that is kept.
 */

/** Text as fingerprints compare it. */
export function normalizeText(text: string): string {
    return text.trim().normalize("NFC").toLowerCase();
}

/** The target key of a rewrite turned down whatever record it names. */
export const ANY_TARGET = "";

/** What a correction says: what was heard, of whom or what, written how. */
export function correctionFingerprint(
    kind: "correct" | "link",
    targetKey: string,
    heard: string,
    replacement: string | null,
): string {
    return JSON.stringify([
        "correction",
        kind,
        targetKey,
        normalizeText(heard),
        replacement === null ? null : normalizeText(replacement),
    ]);
}
