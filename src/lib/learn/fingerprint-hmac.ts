/** Fingerprints as `learn_dismissals` keeps them: keyed hashes. */

import type { KnowledgeTarget } from "@/lib/knowledge/aliases";
import { nodeKey } from "@/lib/knowledge/fact-rules";
import { domainLookupHash } from "@/lib/knowledge/lookup-hash";
import { ANY_TARGET, correctionFingerprint } from "@/lib/learn/fingerprint";

const FINGERPRINT_DOMAIN = "learn-fingerprint";

/** A fingerprint as `learn_dismissals` keeps it. */
export function learnFingerprintHmac(fingerprint: string): string {
    return domainLookupHash(FINGERPRINT_DOMAIN, fingerprint);
}

/**
 * The hashes under which an automatic fix may have been turned down: as the
 * words alone, which undoing it records, and as the correction of what it
 * names, which a review records too.
 */
export function fixDismissalHmacs(
    target: KnowledgeTarget | null,
    heard: string,
    replacement: string,
): string[] {
    return [ANY_TARGET, ...(target ? [nodeKey(target)] : [])].map((key) =>
        learnFingerprintHmac(
            correctionFingerprint("correct", key, heard, replacement),
        ),
    );
}
