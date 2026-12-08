import {
    type ClassifiedName,
    classifyNewRecordNameWithReason,
    cleanNewPersonName,
    hasSurname,
} from "@/lib/learn/new-record-names";

export type SuggestedEntityType = "team" | "organization" | "product";

export type PersonNameIssue =
    | { status: "reject"; reason: "email" }
    | {
          status: "warn";
          reason:
              | "single_name"
              | Extract<ClassifiedName, { record: null }>["reason"]
              | SuggestedEntityType;
          suggestion?: { kind: "entity"; typeKey: SuggestedEntityType };
      };

export type PersonNameCheck = { status: "ok" } | PersonNameIssue;

/** Checks a manual name. Only types in the supplied vocabulary are suggested. */
export function checkPersonName(
    name: string,
    availableTypes?: ReadonlySet<string>,
): PersonNameCheck {
    if (name.includes("@")) return { status: "reject", reason: "email" };

    const result = classifyNewRecordNameWithReason({
        kind: "person",
        typeKey: null,
        name: cleanNewPersonName(name),
    });
    if (!result.record) return { status: "warn", reason: result.reason };

    const { typeKey } = result.record;
    if (isSuggestedEntityType(typeKey)) {
        return {
            status: "warn",
            reason: typeKey,
            ...(availableTypes?.has(typeKey) && {
                suggestion: { kind: "entity", typeKey },
            }),
        };
    }
    return hasSurname(result.record.name)
        ? { status: "ok" }
        : { status: "warn", reason: "single_name" };
}

/** Whether a value is a thing type that a person-name check can suggest instead. */
export function isSuggestedEntityType(
    value: unknown,
): value is SuggestedEntityType {
    return value === "team" || value === "organization" || value === "product";
}
