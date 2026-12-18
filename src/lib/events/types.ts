export type OrgClientEvent =
    | { type: "tree" }
    | {
          type: "recording";
          recordingId: string;
          origin?: string;
          screenshots?: true;
      };

export type ClientEvent =
    | OrgClientEvent
    | { type: "mail" }
    | { type: "share" }
    /** Events were lost: read everything on screen again. */
    | { type: "resync" }
    /** Something in the viewer's own library appeared, disappeared or moved. */
    | { type: "library"; origin?: string }
    /** The content of an item outside the Organization changed. */
    | { type: "item"; recordingId: string; origin?: string }
    /** The processing of the viewer's own item moved. */
    | { type: "processing"; recordingId: string }
    | { type: "screenshots"; recordingId: string };

/** Read the build named by the first frame of a stream. Null for any other frame. */
export function parseHello(data: string): { build?: string } | null {
    try {
        const value: unknown = JSON.parse(data);
        if (
            !value ||
            typeof value !== "object" ||
            !("type" in value) ||
            value.type !== "hello"
        )
            return null;
        return "build" in value && typeof value.build === "string"
            ? { build: value.build }
            : {};
    } catch {
        return null;
    }
}

/** The optional fields a frame of each type may carry, beside the id it must name. */
const FRAMES: Record<
    ClientEvent["type"],
    { named: boolean; optional?: readonly ("origin" | "screenshots")[] }
> = {
    tree: { named: false },
    resync: { named: false },
    mail: { named: false },
    share: { named: false },
    library: { named: false, optional: ["origin"] },
    recording: { named: true, optional: ["origin", "screenshots"] },
    item: { named: true, optional: ["origin"] },
    processing: { named: true },
    screenshots: { named: true },
};

const FIELDS = {
    recordingId: (value: unknown) =>
        typeof value === "string" && value.length > 0,
    origin: (value: unknown) => typeof value === "string",
    screenshots: (value: unknown) => value === true,
};

/** Accept only the public invalidation frame shapes, without any further field. */
export function readClientEvent(value: unknown): ClientEvent | null {
    if (!value || typeof value !== "object" || Array.isArray(value))
        return null;
    const { type, ...fields } = value as Record<string, unknown>;
    if (typeof type !== "string" || !Object.hasOwn(FRAMES, type)) return null;
    const frame = FRAMES[type as ClientEvent["type"]];
    const allowed: readonly string[] = [
        ...(frame.named ? ["recordingId"] : []),
        ...(frame.optional ?? []),
    ];
    if (frame.named && !("recordingId" in fields)) return null;
    for (const [name, field] of Object.entries(fields)) {
        if (
            !allowed.includes(name) ||
            !FIELDS[name as keyof typeof FIELDS](field)
        )
            return null;
    }
    return { type, ...fields } as ClientEvent;
}

/** Parse one frame of the stream. */
export function parseClientEvent(data: string): ClientEvent | null {
    try {
        return readClientEvent(JSON.parse(data));
    } catch {
        return null;
    }
}
