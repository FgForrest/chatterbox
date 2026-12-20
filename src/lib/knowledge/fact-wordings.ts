/**
 * How a fact was worded before the relation it was stated with was merged
 * into another: the names of those relations
 * (`knowledge_facts.earlier_wordings`). Merging makes five similar relations
 * one; this keeps what each of them said.
 */

import { decryptJsonField, encryptJsonField } from "@/lib/encryption/fields";

/** The stored wordings of a fact, decrypted. */
export function readWordings(stored: unknown): string[] {
    return decryptJsonField<string[]>(stored) ?? [];
}

/** Every wording once, as the column stores them; null for none. */
export function storedWordings(wordings: readonly string[]) {
    return wordings.length > 0
        ? encryptJsonField([...new Set(wordings)])
        : null;
}
