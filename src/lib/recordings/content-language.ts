import { detectLanguage } from "@/lib/knowledge/stemming/detect-language";
import { knownLanguageCode } from "@/lib/profiles/prompts";

interface ContentLanguageSource {
    /** The language a person confirmed for the recording. */
    confirmed?: string | null;
    /** The language the transcription provider reported, if it did. */
    detected?: string | null;
    /** What is read when neither names a language. */
    text: string;
}

/**
 * The language a prompt is chosen by: confirmed, then reported by the
 * provider, then read from the text. Null when the text does not tell.
 *
 * Chooses the wording of the instructions only. It never names the output
 * language and is not stored.
 */
export function promptContentLanguage({
    confirmed,
    detected,
    text,
}: ContentLanguageSource): string | null {
    return (
        knownLanguageCode(confirmed) ??
        knownLanguageCode(detected) ??
        detectLanguage(text)
    );
}
