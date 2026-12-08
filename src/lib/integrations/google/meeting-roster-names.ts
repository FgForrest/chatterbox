export const MAX_MEET_CANDIDATES = 80;

/** Compares attendee names without case, spacing or diacritics. */
export function attendeeNameKey(name: string): string {
    return name
        .normalize("NFD")
        .replace(/\p{M}/gu, "")
        .toLowerCase()
        .trim()
        .replace(/\s+/g, " ");
}

/** Removes names that expose a contact address, including without an Almanac match. */
export function safeRosterName(name: string, emails?: readonly string[]) {
    const normalized = name.toLowerCase();
    return (
        !/[^\s<>@]+@[^\s<>@]+/.test(name) &&
        !emails?.some(
            (email) =>
                email.trim() && normalized.includes(email.trim().toLowerCase()),
        )
    );
}
