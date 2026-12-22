/** What a choice of a relation's object holds for a text; type keys have no colon. */
export const TEXT_OBJECT = ":text";

/** The object of a new relation as the API takes it, from a choice of an entity type or `TEXT_OBJECT`. */
export function relationObject(choice: string): {
    objectTypes: string[];
    objectKind: "entity" | "literal";
} {
    return choice === TEXT_OBJECT
        ? { objectTypes: [], objectKind: "literal" }
        : { objectTypes: [choice], objectKind: "entity" };
}
