import { describe, expect, it, vi } from "vitest";
import { MAIL_TASKS_MERGE_DIRECTIVE } from "@/lib/ai/mail-summary-prompts";
import {
    assembleSummaryPrompt,
    localizedSummaryPrompt,
    SUMMARY_MARKDOWN_DIRECTIVE,
    SUMMARY_PRESETS,
    SUMMARY_PROMPT_PARTS,
} from "@/lib/ai/summary-presets";
import {
    SUMMARY_TASKS_DIRECTIVE,
    SUMMARY_TASKS_MERGE_DIRECTIVE,
} from "@/lib/tasks/directive";

vi.mock("@/lib/env", () => ({ env: { IS_HOSTED: false } }));

describe("minutes prompt contracts", () => {
    it.each([
        "general",
        "meeting-notes",
    ] as const)("uses the same localized built-in in both paths for %s", (preset) => {
        for (const [language, locale] of [
            ["cs", "cs-CZ"],
            ["en", "en"],
        ] as const) {
            expect(
                localizedSummaryPrompt(
                    preset,
                    SUMMARY_PRESETS[preset].prompt,
                    language,
                    true,
                ),
            ).toBe(assembleSummaryPrompt(SUMMARY_PROMPT_PARTS[preset], locale));
        }
        expect(
            localizedSummaryPrompt(preset, "Custom format", "cs", false),
        ).toBe("Custom format");
    });

    it.each([
        "general",
        "meeting-notes",
    ] as const)("extracts task objects before the minutes for %s", (preset) => {
        for (const locale of ["en", "cs-CZ"] as const) {
            const text = assembleSummaryPrompt(
                SUMMARY_PROMPT_PARTS[preset],
                locale,
            );
            expect(text.indexOf('"actionItems"')).toBeLessThan(
                text.indexOf('"summary"'),
            );
            expect(text).toContain('"candidates": null');
            expect(text.lastIndexOf("actionItems")).toBeGreaterThan(
                text.indexOf("{transcription}"),
            );
        }
    });

    it.each([
        "general",
        "meeting-notes",
    ] as const)("uses the commitment wording in both locales for %s", (preset) => {
        const parts = SUMMARY_PROMPT_PARTS[preset];
        expect(assembleSummaryPrompt(parts, "cs-CZ")).toContain(
            "Zachovejte každý odlišný výsledek, který někdo slíbil dodat, ohlásil jako svůj další krok, přijal jako požadavek, převzal za nepřítomného kolegu (i dříve dohodnuté zastoupení) nebo se zavázal rozhodnout či zjistit pro někoho, kdo na odpověď čeká, včetně krátkých vedlejších závazků a práce čekající na dohodnutý předpoklad. Zprávy o průběžné práci, trvalé povinnosti, záměry bez výsledku, drobnosti vyřízené hned na místě, přesuny příští schůzky a témata odložená na ni do actionItems nepatří.",
        );
        expect(assembleSummaryPrompt(parts, "en")).toContain(
            "Retain every distinct result someone promised to deliver, announced as their next step, accepted as a request, took over for an absent colleague (also when an earlier arrangement is only confirmed), or undertook to decide or to find out for someone awaiting the answer, including brief side commitments and work awaiting an agreed prerequisite. Progress reports, standing duties, intentions without a result, quick actions done on the spot, rescheduling the next meeting and topics left for it do not belong in actionItems.",
        );
    });

    it("keeps short recordings and lectures distinct from working meetings", () => {
        const format = SUMMARY_PROMPT_PARTS.general.outputFormat.en;
        expect(format).toContain("one tight paragraph");
        expect(format).toContain(
            "long monologue or lecture gets topic sections",
        );
        expect(format).toContain("Even a meeting focused on one topic");
        expect(SUMMARY_MARKDOWN_DIRECTIVE).toContain(
            "including meetings about one main topic",
        );
        expect(SUMMARY_MARKDOWN_DIRECTIVE).toContain(
            "Do not restate the key points or action items",
        );
        expect(SUMMARY_MARKDOWN_DIRECTIVE).toContain("single line");
        expect(SUMMARY_MARKDOWN_DIRECTIVE).toContain("one raw JSON object");
    });

    it("looks for concrete commitments throughout the transcript", () => {
        expect(SUMMARY_TASKS_DIRECTIVE).toContain(
            "whole transcript from beginning to end",
        );
        expect(SUMMARY_TASKS_DIRECTIVE).toContain(
            "who promised what, to whom and by when",
        );
        expect(SUMMARY_TASKS_DIRECTIVE).toContain(
            "a doer who took the work on, by promising it",
        );
        expect(SUMMARY_TASKS_DIRECTIVE).toContain(
            "announcing a concrete next step that follows a stated event or result",
        );
        expect(SUMMARY_TASKS_DIRECTIVE).toContain(
            "accepting a request or an assignment",
        );
        expect(SUMMARY_TASKS_DIRECTIVE).toContain(
            "a concrete result whose completion someone else could confirm",
        );
        expect(SUMMARY_TASKS_DIRECTIVE).toContain(
            "covering for a colleague during a stated absence, also when the meeting only confirms an arrangement made earlier",
        );
        expect(SUMMARY_TASKS_DIRECTIVE).toContain(
            "finding something out or measuring something when a named person or the group waits for the answer",
        );
        expect(SUMMARY_TASKS_DIRECTIVE).toContain("One entry per result");
        expect(SUMMARY_TASKS_DIRECTIVE).toContain(
            "make one entry for the person who leads it or promised it and name the others in the text",
        );
        expect(SUMMARY_TASKS_DIRECTIVE).toContain(
            "when said, to whom it is promised or delivered",
        );
        expect(SUMMARY_TASKS_DIRECTIVE).not.toContain("rarely holds");
    });

    it("excludes meeting logistics and work without a trackable result", () => {
        expect(SUMMARY_TASKS_DIRECTIVE).toContain(
            "These are not action items, even when phrased as plans",
        );
        for (const exclusion of [
            "progress reports and ongoing work",
            "standing duties and habits without an end",
            "intentions without a result anyone waits for",
            "quick actions done during the meeting or right after it",
            "steps of this meeting itself",
            "scheduling or moving the next session of this meeting",
            "topics left for a later meeting",
            "merely floated options, unaccepted offers, conditional maybes nobody took on",
            "hypothetical examples, demonstrations",
            "work already done during or before the recording",
        ]) {
            expect(SUMMARY_TASKS_DIRECTIVE).toContain(exclusion);
        }
        expect(SUMMARY_TASKS_DIRECTIVE).not.toContain("opening logistics");
    });

    it("keeps the task object fields through extraction and merge", () => {
        for (const field of [
            "text",
            "speaker",
            "assignee",
            "due",
            "quote",
            "candidates",
            "taskUpdates",
        ]) {
            expect(SUMMARY_TASKS_DIRECTIVE).toContain(`"${field}"`);
            expect(SUMMARY_TASKS_MERGE_DIRECTIVE).toContain(`"${field}"`);
        }
        expect(SUMMARY_TASKS_DIRECTIVE).toContain(
            'name exactly as said in "assignee"',
        );
    });

    it("applies the recording commitment rules again when merging passes", () => {
        expect(SUMMARY_TASKS_MERGE_DIRECTIVE).toContain(
            "a commitment with a doer who took the work on and a concrete result someone else could confirm",
        );
        expect(SUMMARY_TASKS_MERGE_DIRECTIVE).toContain(
            "announced next steps, cover for an absent colleague, findings someone awaits",
        );
        expect(SUMMARY_TASKS_MERGE_DIRECTIVE).toContain(
            "Promised work awaiting a stated prerequisite remains a task with that dependency",
        );
        expect(SUMMARY_TASKS_MERGE_DIRECTIVE).toContain(
            "Leave out what is not an action item, even when one version kept it: progress reports and ongoing work, standing duties, intentions without a result anyone waits for, quick actions done during or right after the meeting, steps of this meeting including scheduling its next session, topics left for a later meeting, merely floated options, unaccepted offers, conditional maybes and already completed work",
        );
        expect(SUMMARY_TASKS_MERGE_DIRECTIVE).not.toContain(
            "opening logistics",
        );
        expect(SUMMARY_TASKS_MERGE_DIRECTIVE).toContain(
            "Entries for the same result are one entry",
        );
        expect(SUMMARY_TASKS_MERGE_DIRECTIVE).toContain(
            'one per "ref" and "kind"',
        );
    });

    it("keeps the existing mail merge wording byte-identical", () => {
        expect(MAIL_TASKS_MERGE_DIRECTIVE).toBe(
            `ACTION ITEMS: every "actionItems" entry is an object {"text", "speaker", "assignee", "due", "quote", "candidates"}; return it in that shape. Preserve every supported commitment found across the versions, including opening logistics, side remarks, closing follow-ups, unopposed promises, accepted requests, investigations and decisions to take. Promised work awaiting a stated prerequisite remains a task with that dependency; do not keep only the main items or impose a count or per-hour limit. Exclude merely floated options, unaccepted offers, conditional maybes and already completed work; never invent commitments to reconcile versions. Keep speaker, assignee, due phrase and date, evidence quote and candidates under the extraction rules; an organization or team as doer stays in assignee exactly as said, with speaker null. Entries for the same deliverable and person are one entry, also when one version split it into steps: keep the most complete text, the speaker or assignee most versions agree on, the most specific "due", one quote, and the union of plausible candidate references. Return "taskUpdates" as the union of the versions' entries, one per "ref" and "kind", with the same match from several versions only once. A match never carries a field change: a "match" entry states identity only, while deadline and completion entries stay separate. Keep drop and assignee entries separate in the same way.`,
        );
    });
});
