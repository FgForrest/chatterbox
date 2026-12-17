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

/** Parse only the public invalidation frame shapes. */
export function parseClientEvent(data: string): ClientEvent | null {
    try {
        const value: unknown = JSON.parse(data);
        if (!value || typeof value !== "object" || Array.isArray(value))
            return null;
        const keys = Object.keys(value);
        if ("type" in value) {
            if (
                keys.length === 1 &&
                (value.type === "tree" ||
                    value.type === "resync" ||
                    value.type === "mail" ||
                    value.type === "share")
            ) {
                return { type: value.type };
            }
            if (
                "recordingId" in value &&
                typeof value.recordingId === "string" &&
                value.recordingId.length > 0
            ) {
                if (keys.length === 2 && value.type === "screenshots")
                    return { type: value.type, recordingId: value.recordingId };
                const origin =
                    "origin" in value && typeof value.origin === "string"
                        ? value.origin
                        : undefined;
                const screenshots =
                    "screenshots" in value && value.screenshots === true
                        ? true
                        : undefined;
                if (
                    value.type !== "recording" ||
                    keys.length !==
                        2 +
                            Number(origin !== undefined) +
                            Number(screenshots !== undefined)
                )
                    return null;
                return {
                    type: "recording",
                    recordingId: value.recordingId,
                    ...(origin === undefined ? {} : { origin }),
                    ...(screenshots === undefined ? {} : { screenshots }),
                };
            }
        }
    } catch {}
    return null;
}
