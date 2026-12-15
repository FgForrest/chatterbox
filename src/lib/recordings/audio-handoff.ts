/**
 * Short-lived links through which a service outside Chatterbox fetches one
 * recording's audio (`/api/audio/handoff/<token>`); today only Mynah. The
 * token is `ah1.<recordingId>.<ownerUserId>.<exp>.<signature>`: both ids in
 * base64url, `exp` in Unix seconds. The signature holds two HMACs under a
 * key derived from the server secret for this token alone: a binding over
 * the purpose, the recording, its owner, `fileMd5` and `cutAt`, then a MAC
 * over the purpose, both ids, `exp` and the binding. The MAC and the expiry
 * are checked without the database, the binding against the recording row.
 * Every field must be in its one canonical encoding.
 */

import { createHmac, hkdfSync, timingSafeEqual } from "node:crypto";
import { env } from "@/lib/env";
import { requireHttpUrl } from "@/lib/net/http-url";
import { AUDIO_HANDOFF_PATH } from "@/lib/recordings/audio-handoff-path";

const VERSION = "ah1";
const DOMAIN = "chatterbox:audio-handoff-token";
const DIGEST_BYTES = 32;
const ID = /^[A-Za-z0-9_-]{1,340}$/;
const EXPIRY = /^[1-9]\d{0,11}$/;
const SIGNATURE = /^[A-Za-z0-9_-]{86}$/;

/** Who a link is issued for; a link verifies only for its own purpose. */
export type AudioHandoffPurpose = "mynah";

/** The audio a link is for: the recording, its owner and the version of its audio. */
export interface AudioHandoffSubject {
    recordingId: string;
    ownerUserId: string;
    fileMd5: string;
    cutAt: Date | null;
}

/** A token this server issued and that has not expired. */
export interface VerifiedAudioHandoff {
    purpose: AudioHandoffPurpose;
    recordingId: string;
    ownerUserId: string;
    expiresAt: number;
    binding: Buffer;
}

let derived: { secret: string; key: Buffer } | null = null;

function key(): Buffer {
    const secret = env.API_TOKEN_HASH_SECRET ?? env.BETTER_AUTH_SECRET;
    if (!secret) throw new Error("The server secret is not configured");
    if (derived?.secret === secret) return derived.key;
    const fresh = Buffer.from(hkdfSync("sha256", secret, "", DOMAIN, 32));
    derived = { secret, key: fresh };
    return fresh;
}

function bindingOf(
    purpose: AudioHandoffPurpose,
    subject: AudioHandoffSubject,
): Buffer {
    return createHmac("sha256", key())
        .update(
            JSON.stringify([
                "binding",
                purpose,
                subject.recordingId,
                subject.ownerUserId,
                subject.fileMd5,
                subject.cutAt?.toISOString() ?? null,
            ]),
        )
        .digest();
}

function macOf(
    purpose: AudioHandoffPurpose,
    recordingId: string,
    ownerUserId: string,
    expiresAt: number,
    binding: Buffer,
): Buffer {
    return createHmac("sha256", key())
        .update(
            JSON.stringify([
                "mac",
                purpose,
                recordingId,
                ownerUserId,
                expiresAt,
                binding.toString("base64url"),
            ]),
        )
        .digest();
}

function encodeId(id: string): string {
    return Buffer.from(id, "utf8").toString("base64url");
}

function decodeId(segment: string): string | null {
    if (!ID.test(segment)) return null;
    const id = Buffer.from(segment, "base64url").toString("utf8");
    return id && encodeId(id) === segment ? id : null;
}

/** A token for `purpose` to fetch the subject's audio until `expiresAt` (Unix seconds). */
export function issueAudioHandoffToken(
    purpose: AudioHandoffPurpose,
    subject: AudioHandoffSubject,
    expiresAt: number,
): string {
    const binding = bindingOf(purpose, subject);
    const mac = macOf(
        purpose,
        subject.recordingId,
        subject.ownerUserId,
        expiresAt,
        binding,
    );
    return [
        VERSION,
        encodeId(subject.recordingId),
        encodeId(subject.ownerUserId),
        String(expiresAt),
        Buffer.concat([binding, mac]).toString("base64url"),
    ].join(".");
}

/**
 * The link's recording and owner when this server issued the token for
 * `purpose`, in its canonical encoding, and it has not expired; otherwise
 * null. Reads no database.
 */
export function verifyAudioHandoffToken(
    token: string,
    purpose: AudioHandoffPurpose,
    now = Date.now(),
): VerifiedAudioHandoff | null {
    const parts = token.split(".");
    if (parts.length !== 5 || parts[0] !== VERSION) return null;
    const [, recordingSegment, ownerSegment, expiry, signature] = parts;
    const recordingId = decodeId(recordingSegment);
    const ownerUserId = decodeId(ownerSegment);
    if (
        !recordingId ||
        !ownerUserId ||
        !EXPIRY.test(expiry) ||
        !SIGNATURE.test(signature)
    ) {
        return null;
    }
    const expiresAt = Number(expiry);
    if (expiresAt * 1000 <= now) return null;
    const decoded = Buffer.from(signature, "base64url");
    if (
        decoded.length !== DIGEST_BYTES * 2 ||
        decoded.toString("base64url") !== signature
    ) {
        return null;
    }
    const binding = decoded.subarray(0, DIGEST_BYTES);
    const mac = decoded.subarray(DIGEST_BYTES);
    const expected = macOf(
        purpose,
        recordingId,
        ownerUserId,
        expiresAt,
        binding,
    );
    if (!timingSafeEqual(mac, expected)) return null;
    return { purpose, recordingId, ownerUserId, expiresAt, binding };
}

/** Whether the owner's recording row still holds the audio the link was issued for. */
export function audioHandoffMatches(
    handoff: VerifiedAudioHandoff,
    current: { fileMd5: string; cutAt: Date | null },
): boolean {
    return timingSafeEqual(
        handoff.binding,
        bindingOf(handoff.purpose, {
            recordingId: handoff.recordingId,
            ownerUserId: handoff.ownerUserId,
            fileMd5: current.fileMd5,
            cutAt: current.cutAt,
        }),
    );
}

function appUrl(): URL {
    try {
        return requireHttpUrl(env.APP_URL, {
            field: "APP_URL",
            allowCredentials: false,
        });
    } catch {
        throw new Error(
            "APP_URL is not an absolute HTTP(S) URL without credentials, so no audio link can be issued",
        );
    }
}

/** An absolute link under `APP_URL` through which `purpose` may fetch the subject's audio for `ttlSeconds`. */
export function audioHandoffUrl(
    purpose: AudioHandoffPurpose,
    subject: AudioHandoffSubject,
    ttlSeconds: number,
    now = Date.now(),
): string {
    const base = appUrl();
    const token = issueAudioHandoffToken(
        purpose,
        subject,
        Math.floor(now / 1000) + ttlSeconds,
    );
    return new URL(`${AUDIO_HANDOFF_PATH}${token}`, base).toString();
}
