import { beforeEach, describe, expect, it, vi } from "vitest";

const envMock = vi.hoisted(() => ({
    APP_URL: "https://app.example.test" as string | undefined,
    API_TOKEN_HASH_SECRET: undefined as string | undefined,
    BETTER_AUTH_SECRET: "auth-secret-at-least-32-characters-long",
}));
vi.mock("@/lib/env", () => ({ env: envMock }));

import {
    type AudioHandoffPurpose,
    type AudioHandoffSubject,
    audioHandoffMatches,
    audioHandoffUrl,
    issueAudioHandoffToken,
    verifyAudioHandoffToken,
} from "@/lib/recordings/audio-handoff";
import { redactAudioHandoffPaths } from "@/lib/recordings/audio-handoff-path";

const subject: AudioHandoffSubject = {
    recordingId: "rec-1",
    ownerUserId: "owner-1",
    fileMd5: "0123456789abcdef0123456789abcdef",
    cutAt: null,
};
const now = Date.parse("2026-12-15T08:00:00.000Z");
const expiresAt = now / 1000 + 3600;

function b64(text: string): string {
    return Buffer.from(text, "utf8").toString("base64url");
}

function token(audio = subject): string {
    return issueAudioHandoffToken("mynah", audio, expiresAt);
}

beforeEach(() => {
    envMock.APP_URL = "https://app.example.test";
    envMock.API_TOKEN_HASH_SECRET = undefined;
    envMock.BETTER_AUTH_SECRET = "auth-secret-at-least-32-characters-long";
});

describe("audio handoff token", () => {
    it("carries both ids in base64url and verifies until the second it expires", () => {
        const issued = token();
        const [version, recording, owner, expiry] = issued.split(".");
        expect([version, recording, owner, expiry]).toEqual([
            "ah1",
            b64("rec-1"),
            b64("owner-1"),
            String(expiresAt),
        ]);
        expect(
            verifyAudioHandoffToken(issued, "mynah", expiresAt * 1000 - 1),
        ).toMatchObject({
            purpose: "mynah",
            recordingId: "rec-1",
            ownerUserId: "owner-1",
            expiresAt,
        });
        expect(
            verifyAudioHandoffToken(issued, "mynah", expiresAt * 1000),
        ).toBeNull();
    });

    it("round-trips ids that hold dots and other separators", () => {
        const dotted = {
            ...subject,
            recordingId: "rec.2026.12.png.css",
            ownerUserId: "owner.with/slash?and#hash",
        };
        const issued = token(dotted);
        expect(issued.split(".")).toHaveLength(5);
        expect(verifyAudioHandoffToken(issued, "mynah", now)).toMatchObject({
            recordingId: dotted.recordingId,
            ownerUserId: dotted.ownerUserId,
        });
    });

    it("binds the owner, fileMd5 and cutAt of the audio", () => {
        const cut = { ...subject, cutAt: new Date("2026-12-14T10:00:00Z") };
        const handoff = verifyAudioHandoffToken(token(cut), "mynah", now);
        if (!handoff) throw new Error("the token did not verify");
        expect(audioHandoffMatches(handoff, cut)).toBe(true);
        expect(audioHandoffMatches(handoff, { ...cut, cutAt: null })).toBe(
            false,
        );
        expect(
            audioHandoffMatches(handoff, {
                ...cut,
                fileMd5: "fedcba9876543210fedcba9876543210",
            }),
        ).toBe(false);
        expect(
            audioHandoffMatches(
                { ...handoff, ownerUserId: "someone-else" },
                cut,
            ),
        ).toBe(false);
    });

    it("verifies only for the purpose it was issued for", () => {
        expect(
            verifyAudioHandoffToken(
                token(),
                "another-service" as AudioHandoffPurpose,
                now,
            ),
        ).toBeNull();
    });

    it("signs with API_TOKEN_HASH_SECRET over BETTER_AUTH_SECRET", () => {
        envMock.API_TOKEN_HASH_SECRET = "token-hash-secret-at-least-32-chars";
        const issued = token();
        envMock.BETTER_AUTH_SECRET = "rotated-auth-secret-at-least-32-chars";
        expect(verifyAudioHandoffToken(issued, "mynah", now)).not.toBeNull();
        envMock.API_TOKEN_HASH_SECRET = undefined;
        expect(verifyAudioHandoffToken(issued, "mynah", now)).toBeNull();
    });

    it("falls back to BETTER_AUTH_SECRET and follows its rotation", () => {
        const issued = token();
        expect(verifyAudioHandoffToken(issued, "mynah", now)).not.toBeNull();
        envMock.BETTER_AUTH_SECRET = "rotated-auth-secret-at-least-32-chars";
        expect(verifyAudioHandoffToken(issued, "mynah", now)).toBeNull();
    });

    it("refuses a token with a field moved or swapped", () => {
        const [version, recording, owner, expiry, signature] =
            token().split(".");
        for (const parts of [
            [version, b64("rec-2"), owner, expiry, signature],
            [version, recording, b64("owner-2"), expiry, signature],
            [version, owner, recording, expiry, signature],
            [version, recording, owner, String(expiresAt + 60), signature],
        ]) {
            expect(
                verifyAudioHandoffToken(parts.join("."), "mynah", now),
            ).toBeNull();
        }
    });

    it("refuses a malformed token", () => {
        const [version, recording, owner, expiry, signature] =
            token().split(".");
        for (const parts of [
            [version, recording, owner, `0${expiry}`, signature],
            [version, recording, owner, `+${expiry}`, signature],
            [version, recording, owner, "0", signature],
            [version, `${recording}=`, owner, expiry, signature],
            [version, "", owner, expiry, signature],
            [version, recording, owner, expiry, signature, "extra"],
            ["ah2", recording, owner, expiry, signature],
            [version, recording, expiry, signature],
        ]) {
            expect(
                verifyAudioHandoffToken(parts.join("."), "mynah", now),
            ).toBeNull();
        }
    });

    it.each([
        ["recording id", 1],
        ["owner id", 2],
        ["signature", 4],
    ])("refuses a %s that decodes the same but differs in its unused trailing bits", (_field, index) => {
        const parts = token().split(".");
        const alphabet =
            "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
        const segment = parts[index];
        const last = alphabet.indexOf(segment.at(-1) ?? "");
        const variant = `${segment.slice(0, -1)}${alphabet[last ^ 1]}`;
        expect(variant).not.toBe(segment);
        expect(Buffer.from(variant, "base64url")).toEqual(
            Buffer.from(segment, "base64url"),
        );
        parts[index] = variant;
        expect(
            verifyAudioHandoffToken(parts.join("."), "mynah", now),
        ).toBeNull();
    });
});

describe("audio handoff link", () => {
    it("is an absolute URL under APP_URL whose path is the token", () => {
        const link = new URL(audioHandoffUrl("mynah", subject, 3600, now));
        expect(link.origin).toBe("https://app.example.test");
        const issued = link.pathname.slice("/api/audio/handoff/".length);
        expect(issued).toBe(token());
    });

    it.each([
        ["unset", undefined],
        ["not HTTP", "ftp://app.example.test"],
        ["carrying credentials", "https://user:secret@app.example.test"],
        ["relative", "/chatterbox"],
    ])("is refused when APP_URL is %s", (_case, appUrl) => {
        envMock.APP_URL = appUrl;
        expect(() => audioHandoffUrl("mynah", subject, 3600, now)).toThrow(
            /APP_URL/,
        );
    });
});

describe("audio handoff path redaction", () => {
    it("replaces the token of every handoff path and keeps the rest", () => {
        const issued = token();
        expect(
            redactAudioHandoffPaths(
                `GET /api/audio/handoff/${issued}?retry=1 failed; again https://app.example.test/api/audio/handoff/${issued}`,
            ),
        ).toBe(
            "GET /api/audio/handoff/[token]?retry=1 failed; again https://app.example.test/api/audio/handoff/[token]",
        );
        expect(redactAudioHandoffPaths("/api/v1/recordings/rec-1/audio")).toBe(
            "/api/v1/recordings/rec-1/audio",
        );
    });
});
