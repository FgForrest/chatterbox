import type { ChangeView, ShapeView } from "@/lib/knowledge/change-proposals";
import type { RelationPageFact } from "@/lib/knowledge/fact-page";

/** Facts named one by one at most; the rest are counted. */
const NAMED_FACTS = 20;

const FINAL = "This cannot be undone.";

function plural(count: number, one: string, many = `${one}s`): string {
    return `${count} ${count === 1 ? one : many}`;
}

/** Facts in words; those from recordings or mail the person cannot open are only counted. */
function factsLine(
    lead: string,
    facts: readonly (RelationPageFact | null)[] | undefined,
): string[] {
    if (!facts || facts.length === 0) return [];
    const readable = facts.filter((fact) => fact !== null);
    const named = readable
        .slice(0, NAMED_FACTS)
        .map(
            (fact) =>
                `"${fact.subject.text} ${fact.relation.label} ${fact.object.text}"`,
        );
    const rest = facts.length - named.length;
    if (rest > 0) {
        named.push(
            `${plural(rest, "fact")} more, some perhaps from recordings or mail the person cannot open`,
        );
    }
    return [`${lead} ${named.join("; ")}.`];
}

function shapeText(shape: ShapeView): string {
    const names = (types: ShapeView["subjectTypes"]) =>
        types.map((type) => type.label).join(", ");
    const objects =
        shape.objectTypes.length > 0 ? names(shape.objectTypes) : "text";
    return `${names(shape.subjectTypes)} to ${objects}, ${shape.cardinality === "one" ? "one value at a time" : "several values"}`;
}

/**
 * What applying an open change of the Almanac does, in sentences for an agent
 * to show the person before it asks for their consent: as much as the app
 * says beside the change and in its confirmation. `personal`: of the person's
 * own Almanac, where no other member is concerned.
 */
export function almanacChangeEffects(
    change: ChangeView,
    personal: boolean,
): string[] {
    const facts = change.subjects.reduce(
        (sum, subject) => sum + subject.orgFacts,
        0,
    );
    const members = (sentence: string) => (personal ? [] : [sentence]);
    const deleted = () =>
        factsLine("Deletes, with their quotes:", change.affected);
    const restored = () =>
        factsLine("Makes earlier values current again:", change.restored);
    switch (change.op) {
        case "merge_relations":
            return [
                `Moves ${plural(facts, "fact")}; each keeps the old relation's name as its original wording, and the merged relations go.`,
                ...members("Members' facts with these relations move too."),
                FINAL,
            ];
        case "reject_relation":
            return [
                `Deletes the relation and ${plural(facts, "fact")} with it.`,
                ...members("Members' facts with it are deleted too."),
                FINAL,
            ];
        case "merge_types":
            return [
                `Moves ${plural(facts, "thing")} to the other type.`,
                ...(change.joined
                    ? [
                          `Joins ${plural(change.joined, "thing")} into another of the same name.`,
                      ]
                    : []),
                ...members("Members' things of these types move too."),
                FINAL,
            ];
        case "merge_records":
            return [
                `Moves ${plural(facts, "fact")}, other names, recordings, mail and notes to the record that stays.`,
                ...(change.label ? [`It is called ${change.label}.`] : []),
                ...(change.recordKind === "person"
                    ? [
                          "Tasks assigned to the merged people move as well, and with them the access to tasks assigned directly.",
                      ]
                    : []),
                ...(change.kept ?? []).map((kept) => {
                    const relation = kept.relation?.label ?? "A relation";
                    const others = (kept.replaced ?? [])
                        .map((value) => value ?? "a value you cannot open")
                        .join(", ");
                    return `${relation} keeps ${kept.value ?? "a value you cannot open"}${others ? `; kept as earlier: ${others}` : ""}.`;
                }),
                ...members("Members' own facts and notes move too."),
                FINAL,
            ];
        case "reject_record":
            return [
                `Deletes the thing and ${plural(facts, "fact")} about it, with its nicknames and the corrections in transcripts that link to it.`,
                personal
                    ? "Its name is not remembered, so Learn may suggest it again."
                    : "Members' facts and notes about it are deleted too. Its name is remembered: neither Learn nor sharing adds it to the Organization again until a curator allows it.",
                ...(change.alsoNamed && change.alsoNamed.length > 0
                    ? [
                          `Also remembered as rejected: ${change.alsoNamed.join(", ")}.`,
                      ]
                    : []),
                FINAL,
            ];
        case "delete_person":
        case "person_to_thing": {
            const { usage } = change;
            const gone = change.op === "delete_person";
            return [
                gone
                    ? `Deletes the person and ${plural(facts, "fact")} about them, with their nicknames, notes and the corrections in transcripts that link to them.`
                    : "Makes it a thing of the same name. Its facts, nicknames, notes and corrections move along; as a person it is gone.",
                ...(usage?.recordings
                    ? [
                          `No longer the speaker in ${plural(usage.recordings, "recording")}.`,
                      ]
                    : []),
                ...(usage?.tasks
                    ? [
                          `${plural(usage.tasks, "task")} assigned to nobody from then on.`,
                      ]
                    : []),
                ...deleted(),
                ...restored(),
                ...members(
                    gone
                        ? "Members' own facts, notes and nicknames about this person are deleted too."
                        : "Members' own facts that do not fit are deleted.",
                ),
                FINAL,
            ];
        }
        case "set_email":
            return [
                `The e-mail is now ${change.email?.from ?? "not set"} and becomes ${change.email?.to ?? "empty"}.`,
                ...(change.email?.account
                    ? [
                          personal
                              ? "Someone signs in here with this e-mail."
                              : "Someone signs in here with this e-mail: tasks assigned to this person become theirs, with access to those assigned directly.",
                      ]
                    : []),
            ];
        case "remove_name":
            return [
                "The name no longer stands for the record. Corrections already made in transcripts stay.",
            ];
        case "revert_correction":
            return [
                change.correction
                    ? "The transcript reads as it was heard there again, and the misheard form this correction taught is forgotten."
                    : "The correction is no longer there, or the person cannot open its recording.",
            ];
        case "add_fact":
            return [
                "Counts as stated by hand by the person: no recording or mail is quoted for it.",
                ...factsLine(
                    "The relation keeps one value; this becomes an earlier one:",
                    change.affected,
                ),
            ];
        case "replace_fact":
            return [
                "Counts as stated by hand by the person: no recording or mail is quoted for it.",
                ...deleted(),
                FINAL,
            ];
        case "delete_facts":
            return [...deleted(), ...restored(), FINAL];
        case "settle_conflict": {
            const options = change.conflict?.options ?? [];
            const list = (stays: boolean) =>
                options
                    .filter((option) => option.stays === stays)
                    .map((option) => option.label)
                    .join(", ");
            if (options.length === 0) {
                return [
                    "The conflict is no longer there or has changed since the proposal.",
                ];
            }
            return [
                `Keeps ${list(true)}; not ${list(false)}.`,
                change.conflict?.heard === undefined
                    ? "The other values are kept as earlier ones."
                    : `Corrections of "${change.conflict.heard}" pointing at the others are deleted.`,
            ];
        }
        case "decide_suggestion":
            return change.suggestion?.decision === "decline"
                ? ["Members keep their own relations of this name."]
                : [
                      "Members' own relations of this name use this one from then on.",
                      FINAL,
                  ];
        case "reshape_relation":
            return [
                ...(change.reshape
                    ? [`It then relates ${shapeText(change.reshape.to)}.`]
                    : []),
                ...deleted(),
                ...restored(),
                ...members(
                    "Members' own facts that do not fit are deleted too.",
                ),
                FINAL,
            ];
        case "allow_rejected":
            return [
                "Learn and sharing may add a thing of this name to the Organization again. The thing that was deleted does not come back.",
            ];
        case "undo_share_additions": {
            const { share } = change;
            const labels = (share?.additions ?? []).map(({ label }) => label);
            const more = (share?.removed ?? 0) - labels.length;
            const kept = (share?.kept ?? []).reduce(
                (sum, { count }) => sum + count,
                0,
            );
            return [
                `Removes from the Organization's Almanac: ${labels.join("; ")}${more > 0 ? ` and ${more} more` : ""}.`,
                ...(kept > 0
                    ? [
                          `${plural(kept, "addition")} stay, as someone touched or uses them.`,
                      ]
                    : []),
                "The recording or mail stays shared.",
                FINAL,
            ];
        }
        case "unknown":
            return [
                "A newer version of the app stored it; it can only be declined.",
            ];
        case "not_duplicates":
        case "update_record":
        case "add_name":
        case "keep_type":
        case "rename_type":
        case "keep_relation":
        case "rename_relation":
        case "create_relation":
        case "create_type":
        case "create_thing":
            return [];
    }
}
