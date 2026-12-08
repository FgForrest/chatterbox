import { resolveAiOutputLanguage } from "@/lib/ai/summary-presets";

/** Compare heard-as forms while preserving opaque provider language tags. */
export function transcriptionLanguageKey(language: string | null): string {
    return resolveAiOutputLanguage(null, language) ?? language ?? "";
}

/** Compare transcription ranker inputs by their base language. */
export function transcriptionBaseLanguageKey(language: string | null): string {
    return (
        transcriptionLanguageKey(language)
            .trim()
            .toLowerCase()
            .split(/[-_]/)[0] ?? ""
    );
}
