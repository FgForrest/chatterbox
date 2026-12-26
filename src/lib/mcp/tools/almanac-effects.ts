import type { AlmanacAdditionKind } from "@/db/schema";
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

function updateLines(update: ChangeView["update"]): string[] {
    const { name, type, description } = update ?? {};
    const now = (from: string | null) => (from ? ` Now: ${from}` : "");
    return [
        ...(name ? [`New name: ${name.to}.${now(name.from)}`] : []),
        ...(type
            ? [`New type: ${type.to.label}.${now(type.from?.label ?? null)}`]
            : []),
        ...(description
            ? [
                  `${description.to ? `New description: ${description.to}` : "The description is removed."}${now(description.from)}`,
              ]
            : []),
    ];
}

const ADDITIONS: Record<AlmanacAdditionKind, [one: string, many: string]> = {
    person: ["person", "people"],
    entity: ["thing", "things"],
    fact: ["fact", "facts"],
    correction: ["correction in a transcript", "corrections in transcripts"],
    alias: ["other name", "other names"],
    email: ["e-mail", "e-mails"],
};

/** What undoing a share takes: people and things by name, the rest only counted, since it may quote a recording or mail the client may not read. */
function undoneAdditions(share: ChangeView["share"]): string {
    const additions = share?.additions ?? [];
    const total = share?.removed ?? 0;
    if (additions.length === 0) return plural(total, "addition");
    const parts: string[] = [];
    for (const [kind, [one, many]] of Object.entries(ADDITIONS)) {
        const of = additions.filter((addition) => addition.kind === kind);
        if (of.length === 0) continue;
        const names =
            kind === "person" || kind === "entity"
                ? of.flatMap(({ label }) => label ?? [])
                : [];
        parts.push(
            `${plural(of.length, one, many)}${names.length > 0 ? ` (${names.join(", ")})` : ""}`,
        );
    }
    if (total > additions.length) {
        parts.push(`${total - additions.length} more`);
    }
    return parts.join(", ");
}

function relationShape(
    relation: Pick<ShapeView, "subjectTypes" | "objectTypes">,
    keepsOne: boolean,
): string {
    return shapeText({ ...relation, cardinality: keepsOne ? "one" : "many" });
}

/**
 * What applying an open change of the Almanac changes and does, in sentences
 * for an agent to show the person before it asks for their consent: as much as
 * the app says beside the change and in its confirmation, except what the
 * client could not read by itself (addresses, titles of recordings and mail).
 * `personal`: of the person's own Almanac, where no other member is concerned.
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
                ...(change.into?.layer === "new"
                    ? [
                          `Makes the relation ${change.into.label}: ${relationShape(change.into, false)}.`,
                      ]
                    : []),
                `Moves ${plural(facts, "fact")}; each keeps the old relation's name as its original wording, and the merged relations go.`,
                ...members("Members' facts with these relations move too."),
                FINAL,
            ];
        case "reject_relation":
            return [
                `Deletes the relation and ${plural(facts, "fact")} with it.`,
                ...members(
                    "Members' facts with it are deleted too; a member whose own relation was adopted as this one gets it back, with their facts.",
                ),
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
                ...(!personal && change.alsoNamed && change.alsoNamed.length > 0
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
                    : `Makes it a thing of the same name${change.into?.type ? `, of the type ${change.into.type.label}` : ""}. Its facts, nicknames, notes and corrections move along; as a person it is gone, with its e-mail.`,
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
                        ? "Members' own facts, notes and nicknames about this person are deleted too, and the person goes from their private recordings and tasks."
                        : "Members' own facts, notes and nicknames move too; their facts that do not fit are deleted, and the record goes as a person from their private recordings and tasks.",
                ),
                ...(gone
                    ? [
                          "The name is not remembered, so Learn may suggest it again. What proposals said about this person is taken out of them.",
                      ]
                    : []),
                FINAL,
            ];
        }
        case "set_email":
            return [
                change.email?.to
                    ? `The e-mail becomes ${change.email.to}.`
                    : "The e-mail is removed.",
                change.email?.from
                    ? "The one set now is replaced; the app shows it."
                    : "None is set now.",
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
        case "revert_correction": {
            const { correction } = change;
            if (!correction) {
                return [
                    "The correction is no longer there, or the person cannot open its recording.",
                ];
            }
            const { heard, replacement, recording } = correction;
            return [
                replacement
                    ? `Recording ${recording.id} reads "${heard}" there again, not "${replacement}".`
                    : `"${heard}" in recording ${recording.id} no longer points at anyone or anything.`,
                "The misheard form this correction taught is forgotten.",
                FINAL,
            ];
        }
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
            const stays = `Keeps ${list(true)}; not ${list(false)}.`;
            return change.conflict?.heard === undefined
                ? [stays, "The other values are kept as earlier ones."]
                : [
                      stays,
                      `Corrections of "${change.conflict.heard}" pointing at the others are deleted.`,
                      FINAL,
                  ];
        }
        case "decide_suggestion": {
            const { suggestion } = change;
            if (suggestion?.decision === "decline") {
                return [
                    "Declines it. Members keep their own relations of this name.",
                ];
            }
            const relation = suggestion?.relation?.label ?? "a relation";
            return [
                suggestion?.decision === "create"
                    ? `Makes the relation ${relation}: ${relationShape(suggestion, suggestion.keepsOne)}.`
                    : `Takes it to mean the relation ${relation}.`,
                `Members' own relations of this name use ${relation} from then on.`,
                FINAL,
            ];
        }
        case "reshape_relation":
            return [
                ...(change.reshape?.from
                    ? [`It now relates ${shapeText(change.reshape.from)}.`]
                    : []),
                ...(change.reshape
                    ? [`It will relate ${shapeText(change.reshape.to)}.`]
                    : []),
                ...deleted(),
                ...restored(),
                ...members(
                    "Members' own facts that do not fit are deleted too, and where the relation keeps one value now, their older ones become earlier values.",
                ),
                FINAL,
            ];
        case "allow_rejected":
            return [
                "Learn and sharing may add a thing of this name to the Organization again. The thing that was deleted does not come back.",
            ];
        case "undo_share_additions": {
            const { share } = change;
            const kept = (share?.kept ?? []).reduce(
                (sum, { count }) => sum + count,
                0,
            );
            return [
                ...(share?.sharedAt
                    ? [
                          `Of what ${share.sharer ?? "a member"} shared on ${share.sharedAt.slice(0, 10)}.`,
                      ]
                    : []),
                `Removes from the Organization's Almanac: ${undoneAdditions(share)}. The app, and \`list_almanac_care\` for a recent share, list them.`,
                ...(kept > 0
                    ? [
                          `Leaves ${plural(kept, "addition")} that someone changed or uses, or that is gone already.`,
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
            return [
                "Both stay, and Organization care no longer offers them as duplicates.",
            ];
        case "update_record":
            return updateLines(change.update);
        case "add_name":
            return [`Adds the other name "${change.name?.text ?? ""}".`];
        case "keep_type":
        case "keep_relation":
            return ["Stays as it is, no longer marked as from a share."];
        case "rename_type":
        case "rename_relation":
            return [`It will be called ${change.label ?? ""}.`];
        case "create_relation":
            return change.into
                ? [
                      `Relates ${relationShape(change.into, change.cardinality === "one")}.`,
                  ]
                : [];
        case "create_type":
            return ["Makes a type of thing."];
        case "create_thing":
            return [
                `Makes a thing of the type ${change.into?.type?.label ?? "given"}.`,
                ...(change.description
                    ? [`Description: ${change.description}`]
                    : []),
            ];
    }
}
