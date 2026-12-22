import { beforeEach, describe, expect, it, vi } from "vitest";

const env = vi.hoisted(() => ({
    AUDIO_ENCRYPTION: "all",
    ENCRYPTION_KEY: "ab".repeat(32),
}));
vi.mock("@/lib/env", () => ({ env }));

import { encryptionKeyId } from "@/lib/encryption/segmented";
import { mediaEncryptionNotice } from "@/lib/storage/media-encryption-notice";

describe("the startup line on audio encryption", () => {
    beforeEach(() => {
        env.AUDIO_ENCRYPTION = "all";
    });

    it.each([
        "all",
        "new",
    ])("names the key ID, never the key, under %s", (mode) => {
        env.AUDIO_ENCRYPTION = mode;
        const notice = mediaEncryptionNotice();
        const keyId = encryptionKeyId(Buffer.from(env.ENCRYPTION_KEY, "hex"));
        expect(notice).toContain(keyId.toString("hex"));
        expect(notice).not.toContain(env.ENCRYPTION_KEY);
    });

    it("says that new audio is unencrypted when switched off", () => {
        env.AUDIO_ENCRYPTION = "off";
        expect(mediaEncryptionNotice()).toContain("unencrypted");
    });
});
