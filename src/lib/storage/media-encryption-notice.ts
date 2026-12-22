import { getEncryptionKey } from "@/lib/encryption";
import { encryptionKeyId } from "@/lib/encryption/segmented";
import { env } from "@/lib/env";

/** One startup line on how recording media is written and under which key. */
export function mediaEncryptionNotice(): string {
    if (env.AUDIO_ENCRYPTION === "off")
        return "[storage] New recording audio is stored unencrypted (AUDIO_ENCRYPTION=off). Audio already encrypted stays readable.";
    const keyId = encryptionKeyId(getEncryptionKey()).toString("hex");
    return `[storage] New recording audio is stored encrypted under ENCRYPTION_KEY (key ID ${keyId}). Keep a copy of the key apart from the data: without it the audio cannot be recovered.`;
}
