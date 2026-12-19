export type ProductNameCase =
    | "nominative"
    | "accusative"
    | "genitive"
    | "locative";

/** Returns the product name for the current interface language and grammatical case. */
export function productName(
    locale: string,
    grammaticalCase: ProductNameCase = "nominative",
): string {
    if (locale === "cs-CZ") {
        if (grammaticalCase === "locative") return "Klepně";
        if (grammaticalCase === "genitive") return "Klepny";
        return grammaticalCase === "accusative" ? "Klepnu" : "Klepna";
    }
    return "Chatterbox";
}
