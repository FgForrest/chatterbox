export const locales = ["en", "cs-CZ"] as const;

export type AppLocale = (typeof locales)[number];

export const defaultLocale: AppLocale = "en";

/** Resolve the UI locale from the saved preference and request header. */
export function resolveLocale(
    preference: string | null | undefined,
    acceptLanguage: string | null,
): AppLocale {
    return (
        normalizeLocale(preference) ?? localeFromAcceptLanguage(acceptLanguage)
    );
}

export function isSupportedLocale(value: unknown): value is AppLocale {
    return typeof value === "string" && locales.includes(value as AppLocale);
}

export function normalizeLocale(
    value: string | null | undefined,
): AppLocale | null {
    if (!value) return null;

    const normalized = value.trim().replaceAll("_", "-").toLowerCase();
    if (normalized === "cs" || normalized.startsWith("cs-")) return "cs-CZ";
    if (normalized === "en" || normalized.startsWith("en-")) return "en";
    return null;
}

export function localeFromAcceptLanguage(value: string | null): AppLocale {
    if (!value) return defaultLocale;

    let bestLocale = defaultLocale;
    let bestQuality = 0;
    for (const entry of value.split(",")) {
        const [tag, ...parameters] = entry.trim().split(";");
        const locale = normalizeLocale(tag);
        if (!locale) continue;
        const qualityParameter = parameters.find((parameter) =>
            parameter.trim().startsWith("q="),
        );
        const quality = qualityParameter
            ? Number.parseFloat(qualityParameter.trim().slice(2))
            : 1;
        if (Number.isFinite(quality) && quality > bestQuality) {
            bestLocale = locale;
            bestQuality = quality;
        }
    }
    return bestLocale;
}
