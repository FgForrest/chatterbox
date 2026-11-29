import { afterEach, describe, expect, it, vi } from "vitest";
import {
    recordingLanguageName,
    SELECTABLE_RECORDING_LANGUAGES,
} from "@/lib/recordings/language";

afterEach(() => vi.restoreAllMocks());

describe.each(["cs", "cs-CZ", "en"])("language names in %s", (locale) => {
    it.each(
        SELECTABLE_RECORDING_LANGUAGES,
    )("uses the expected initial case for $code", ({ code }) => {
        const initial = locale === "en" ? /^\p{Lu}/u : /^\p{Ll}/u;
        expect(recordingLanguageName(code, locale)).toMatch(initial);
    });

    it.each([
        ["cs-CZ", "čeština", "Czech"],
        ["eng", "angličtina", "English"],
        ["de-DE", "němčina", "German"],
        ["slk", "slovenština", "Slovak"],
        ["uk-UA", "ukrajinština", "Ukrainian"],
        ["zho", "čínština", "Chinese"],
    ])("localizes the provider language %s", (code, czech, english) => {
        expect(recordingLanguageName(code, locale)).toBe(
            locale === "en" ? english : czech,
        );
    });

    it("returns the original unknown code", () => {
        expect(recordingLanguageName("QZZ", locale)).toBe("QZZ");
    });
});

it.each([
    "cs",
    "cs-CZ",
])("lowercases only the first code point of the runtime's name in %s", (locale) => {
    const of = vi.spyOn(Intl.DisplayNames.prototype, "of");
    of.mockReturnValueOnce("Čeština (Česko)").mockReturnValueOnce("𐐀 Test");

    expect(recordingLanguageName("cs", locale)).toBe("čeština (Česko)");
    expect(recordingLanguageName("cs", locale)).toBe("𐐨 Test");
});
