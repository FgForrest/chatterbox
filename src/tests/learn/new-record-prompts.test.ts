import { describe, expect, it } from "vitest";
import { runBridgePass } from "@/lib/learn/run-bridge";
import {
    type LearnChatMessage,
    runFallbackPass,
} from "@/lib/learn/run-fallback";

const EMPTY_ANSWER = JSON.stringify({
    newRecords: [],
    corrections: [],
    facts: [],
    speakers: [],
});

const input = {
    turns: [
        {
            speaker: "speaker_0",
            startMs: 0,
            endMs: 10_000,
            text: "We cover Velnatrix today.",
        },
    ],
    language: "en",
    relations: [],
    unnamedLabels: [],
};

function expectNewRecordGuidance(prompt: string) {
    expect(prompt).toMatch(/\bthree\b|\b3\b/i);
    expect(prompt).toMatch(/\bsurname\b/i);
    expect(prompt).toMatch(/\bmisheard\b/i);
    expect(prompt).toMatch(/\b(?:seen again|seen before|later item)\b/i);
    expect(prompt).toMatch(/\b(?:candidate|remember)\b/i);
}

describe("Learn prompts for new Almanac records", () => {
    it("gives the bridge both the proposal grounds and the purpose of cold candidates", async () => {
        const prompts: string[] = [];
        await runBridgePass({
            ...input,
            token: "lr1.example.1.sig",
            chat: {
                async complete({ system }) {
                    prompts.push(system);
                    return EMPTY_ANSWER;
                },
            },
        });
        expect(prompts).toHaveLength(1);
        expectNewRecordGuidance(prompts.join(" "));
    });

    it.each([
        "transcript",
        "mail",
    ] as const)("gives the %s fallback both the proposal grounds and the purpose of cold candidates", async (framing) => {
        const requests: LearnChatMessage[][] = [];
        await runFallbackPass({
            ...input,
            framing,
            chat: {
                async complete(messages) {
                    requests.push(messages);
                    return requests.length === 1
                        ? '{"mentions":[{"text":"Velnatrix","turn":0,"forms":[]}]}'
                        : EMPTY_ANSWER;
                },
            },
            lookup: {
                async findEntities() {
                    return { byMeaning: false, entities: [] };
                },
            },
        });
        expect(requests).toHaveLength(2);
        expectNewRecordGuidance(
            (requests[1] ?? [])
                .filter(({ role }) => role === "system")
                .map(({ content }) => content)
                .join(" "),
        );
    });
});
