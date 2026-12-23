const encoder = new TextEncoder();

/** Encrypt a picture with the capture key and the wire-format metadata. */
export async function encryptScreenshot(key, clientRecordingId, shot, blob, nonce = crypto.getRandomValues(new Uint8Array(12))) {
    const aad = encoder.encode(JSON.stringify({
        d: "chatterbox-recorder-screenshot-v1", r: clientRecordingId, s: shot.id,
        o: shot.offsetMs, c: shot.capturedAt, m: shot.mime,
    }));
    const plaintext = await blob.arrayBuffer();
    try {
        const ciphertext = await crypto.subtle.encrypt(
            { name: "AES-GCM", iv: nonce, additionalData: aad, tagLength: 128 }, key, plaintext,
        );
        return new Blob([new Uint8Array([1]), nonce, ciphertext], { type: "application/octet-stream" });
    } finally {
        new Uint8Array(plaintext).fill(0);
    }
}
