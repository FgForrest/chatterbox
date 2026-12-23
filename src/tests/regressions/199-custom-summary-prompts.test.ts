import { describe, expect, it } from "vitest";
import { resolveTemplate } from "@/lib/ai/prompt-templates";
import {
    normalizeSummaryPromptConfig,
    SUMMARY_TEMPLATE_KIND,
} from "@/lib/ai/summary-presets";

// Regression coverage for #199: custom summary prompts were unreachable in
// the UI, and a preset change silently wiped them. Prompts saved in that
// legacy shape must still be read.
describe("legacy custom prompts after the move to templates", () => {
    const legacy = {
        selectedPrompt: "custom-1",
        customPrompts: [
            {
                id: "custom-1",
                name: "My Custom Prompt",
                prompt: "Custom instructions {transcription}",
                createdAt: "2026-01-01T00:00:00.000Z",
            },
        ],
    };

    it("reads as the built-ins followed by the custom prompts", () => {
        const config = normalizeSummaryPromptConfig(legacy);
        expect(config.templates.map((t) => t.id)).toEqual([
            "general",
            "meeting-notes",
            "key-points",
            "action-items",
            "custom-1",
        ]);
        expect(config.templates.at(-1)?.name).toBe("My Custom Prompt");
        expect(config.selectedPrompt).toBe("custom-1");
    });

    it("resolves a custom prompt id from the config", () => {
        const config = normalizeSummaryPromptConfig(legacy);
        expect(
            resolveTemplate(config, "custom-1", SUMMARY_TEMPLATE_KIND),
        ).toEqual({
            id: "custom-1",
            prompt: "Custom instructions {transcription}",
        });
    });

    it("falls back to the user's default for a deleted id, and says so", () => {
        const config = normalizeSummaryPromptConfig(legacy);
        const resolved = resolveTemplate(
            config,
            "deleted-custom-id",
            SUMMARY_TEMPLATE_KIND,
        );
        expect(resolved.id).toBe("custom-1");
    });
});
