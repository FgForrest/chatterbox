import type { RelationType, Vocabulary } from "@/lib/knowledge/vocabulary";

const LEARN_CORE_RELATIONS = new Set([
    "has_role",
    "works_for",
    "member_of",
    "works_on",
    "leads",
    "contact_for",
    "reports_to",
    "means",
]);

/**
 * Whether Learn proposes facts with this relation: the preset of core relations,
 * and the Organization's that a curator made, kept or renamed.
 */
export function isLearnRelation(relation: RelationType): boolean {
    return (
        (relation.layer === "core" && LEARN_CORE_RELATIONS.has(relation.key)) ||
        (relation.layer === "org" && !relation.adoptedFromShare)
    );
}

/** The relations of a vocabulary Learn proposes facts with. */
export function learnRelationTypes(vocabulary: Vocabulary): RelationType[] {
    return vocabulary.relationTypes.filter(isLearnRelation);
}
