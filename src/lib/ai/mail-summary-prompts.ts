/**
 * What a summary of a mail is told: its own framing beside the shared
 * Markdown, content-is-data and language directives. Pure constants.
 */

import {
    assembleSummaryPrompt,
    type SummaryPromptParts,
} from "./summary-presets";

/** Localized built-in mail summary parts; skeletons remain app-owned. */
export const MAIL_SUMMARY_PROMPT_PARTS: SummaryPromptParts = {
    skeleton: {
        en: `Summarize this mail, then extract key points and action items if any exist.

Respond with a single JSON object and nothing else. Do not wrap it in code fences.
{
  "summary": "A Markdown summary of the mail",
  "keyPoints": ["key point 1", "key point 2"],
  "actionItems": ["action item 1", "action item 2"]
}

{focus} {outputFormat}

If there are no key points or action items, return empty arrays.

Mail:
{transcription}`,
        "cs-CZ": `Shrňte tento e-mail a poté z něj vyberte hlavní body a případné úkoly.

Odpovězte jediným objektem JSON a ničím jiným. Nevkládejte jej do bloku kódu.
{
  "summary": "Shrnutí e-mailu ve formátu Markdown",
  "keyPoints": ["hlavní bod 1", "hlavní bod 2"],
  "actionItems": ["úkol 1", "úkol 2"]
}

{focus} {outputFormat}

Pokud nejsou žádné hlavní body nebo úkoly, vraťte prázdná pole.

E-mail:
{transcription}`,
    },
    focus: {
        en: "Say who writes to whom and what they ask for, offer, decide or report.",
        "cs-CZ":
            "Uveďte, kdo komu píše a o co žádá, co nabízí, o čem rozhoduje nebo co sděluje.",
    },
    outputFormat: {
        en: 'Keep it to one tight paragraph unless the mail, with the messages it quotes, moves through several distinct topics; then use a short opening paragraph and a "###" section per topic.',
        "cs-CZ":
            "Shrnutí udržte v jednom výstižném odstavci, pokud e-mail spolu s citovanými zprávami neobsahuje několik odlišných témat; v takovém případě použijte krátký úvodní odstavec a pro každé téma oddíl s nadpisem úrovně „###“.",
    },
};

/** The built-in template a mail is summarized with unless one is chosen. */
export const MAIL_SUMMARY_PROMPT = assembleSummaryPrompt(
    MAIL_SUMMARY_PROMPT_PARTS,
    "en",
);

export const MAIL_SUMMARY_SYSTEM =
    "You are a helpful assistant that summarizes mail. Always respond with one raw JSON object and nothing else: no code fences, and no text before or after it. Markdown inside the JSON string values is expected.";

/** How a mail's participants and parts are to be read. */
export const MAIL_PARTICIPANT_DIRECTIVE = `PEOPLE AND PARTS OF A MAIL:

- The participants are listed as p1, p2, ... with the name and domain the mail gives. Refer to people by those names. Never infer or invent a name, title or organization the mail does not state.
- A part labelled "quoted" was written earlier by its stated author and is quoted here: attribute what it says to that author, never to the sender of this mail.
- "signature" and "disclaimer" parts describe their writer and organization. Do not summarize them.`;

/** The action-item contract for a mail; replaces the recording's. */
export const MAIL_TASKS_DIRECTIVE = `ACTION ITEMS: whatever the instructions above say about "actionItems", every entry in it is an object of this shape, and the reply also carries "taskUpdates" (an empty array unless told otherwise below):
{"text": string, "speaker": "pN" | null, "assignee": string | null, "due": {"phrase": string, "date": "YYYY-MM-DD" | null} | null, "quote": string | null, "candidates": ["T1", ...] | null}

- One entry per deliverable per person. Fold the steps of one deliverable into a single entry. Leave out what was only mentioned, offered without agreement, or is already done.
- "actionItems" contains new commitments only. When an entry could be the same commitment as several listed earlier tasks, keep it as an action item and put every plausible reference in "candidates". Otherwise "candidates" is null.
- "text": the action as one short line, without the person who does it ("Send the signed contract", not "p2 sends the signed contract").
- "speaker": the participant reference (p1, p2, ...) of the person who has to do it, when they take part in the mail; otherwise null.
- "assignee": when the person who has to do it is not a participant, their name as the mail gives it; otherwise null. Both null when nobody was named.
- "due": only when a deadline was given. "phrase" is the deadline as written, in the mail's language. "date" is the day it names, worked out from the mail's date given with it; the last day of a named week or month for "end of"; null when it names no single day.
- "quote": up to 12 words copied exactly from the mail where the action was asked for or agreed.`;

/** Appended to the multi-pass merge of mail summaries. */
export const MAIL_TASKS_MERGE_DIRECTIVE = `ACTION ITEMS: every "actionItems" entry is an object {"text", "speaker", "assignee", "due", "quote", "candidates"}; return it in that shape. Preserve every supported commitment found across the versions, including opening logistics, side remarks, closing follow-ups, unopposed promises, accepted requests, investigations and decisions to take. Promised work awaiting a stated prerequisite remains a task with that dependency; do not keep only the main items or impose a count or per-hour limit. Exclude merely floated options, unaccepted offers, conditional maybes and already completed work; never invent commitments to reconcile versions. Keep speaker, assignee, due phrase and date, evidence quote and candidates under the extraction rules; an organization or team as doer stays in assignee exactly as said, with speaker null. Entries for the same deliverable and person are one entry, also when one version split it into steps: keep the most complete text, the speaker or assignee most versions agree on, the most specific "due", one quote, and the union of plausible candidate references. Return "taskUpdates" as the union of the versions' entries, one per "ref" and "kind", with the same match from several versions only once. A match never carries a field change: a "match" entry states identity only, while deadline and completion entries stay separate. Keep drop and assignee entries separate in the same way.`;
