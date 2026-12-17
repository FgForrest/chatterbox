import { createHmac, hkdfSync } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { env } from "@/lib/env";

/** Derive the public mark of a build. Without the secret it cannot be matched to a release. */
export function fingerprintOf(buildId: string, secret: string): string {
    const key = Buffer.from(
        hkdfSync("sha256", secret, "", "chatterbox:build-fingerprint:v1", 32),
    );
    return createHmac("sha256", key)
        .update(buildId)
        .digest("base64url")
        .slice(0, 22);
}

let current: string | null | undefined;

/**
 * Tell open pages which build this process runs, so that they notice a new one. The same for every
 * process of one build and after a plain restart. Null where there is no build, as in development.
 */
export function buildFingerprint(): string | null {
    if (current !== undefined) return current;
    current = null;
    const secret = env.BETTER_AUTH_SECRET;
    if (process.env.NODE_ENV === "production" && secret) {
        try {
            const buildId = readFileSync(
                path.join(process.cwd(), ".next", "BUILD_ID"),
                "utf8",
            ).trim();
            if (buildId) current = fingerprintOf(buildId, secret);
        } catch (error) {
            console.error(
                "[events] no build id, pages cannot notice a new build:",
                error,
            );
        }
    }
    return current;
}
