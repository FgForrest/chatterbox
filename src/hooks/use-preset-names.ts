"use client";

import { useExtracted } from "next-intl";
import type { PromptPreset } from "@/lib/ai/prompt-presets";
import type { SummaryPreset } from "@/lib/ai/summary-presets";
import type { TopicPreset } from "@/lib/topics/topic-presets";

/** Localized names of the built-in summary templates. */
export function useSummaryPresetNames(): Record<SummaryPreset, string> {
    const i18n = useExtracted();
    return {
        general: i18n("General Summary"),
        "meeting-notes": i18n("Meeting Notes"),
        "key-points": i18n("Key Points"),
        "action-items": i18n("Action Items"),
    };
}

/** Localized names of the built-in title templates. */
export function useTitlePresetNames(): Record<PromptPreset, string> {
    const i18n = useExtracted();
    return {
        default: i18n("General"),
        meetings: i18n("Meetings"),
        lectures: i18n("Lectures"),
        "phone-calls": i18n("Phone Calls"),
        "audio-blog": i18n("Casual Audio Blog"),
        "idea-stormer": i18n("Idea Stormer"),
    };
}

/** Localized names of the built-in topic templates. */
export function useTopicPresetNames(): Record<TopicPreset, string> {
    const i18n = useExtracted();
    return {
        default: i18n("Chapters"),
    };
}
