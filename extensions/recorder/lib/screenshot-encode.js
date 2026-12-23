import { MAX_SCREENSHOT_EDGE, MAX_SCREENSHOT_FRAME } from "./screenshot-capability.js";

const JPEG_PREFIX = "data:image/jpeg;base64,";
const MAX_PIXELS = 33_554_432;

function jpegDimensions(bytes) {
    if (bytes[0] !== 255 || bytes[1] !== 216) return null;
    for (let offset = 2; offset + 4 < bytes.length;) {
        if (bytes[offset++] !== 255) return null;
        while (bytes[offset] === 255) offset++;
        const marker = bytes[offset++];
        if (marker === 0xda || marker === 0xd9) return null;
        const length = bytes[offset] * 256 + bytes[offset + 1];
        if (length < 2 || offset + length > bytes.length) return null;
        if ([0xc0, 0xc1, 0xc2].includes(marker) && length >= 8) {
            return [bytes[offset + 5] * 256 + bytes[offset + 6], bytes[offset + 3] * 256 + bytes[offset + 4]];
        }
        offset += length;
    }
    return null;
}

function scaledSize(width, height, edge) {
    const scale = Math.min(1, edge / Math.max(width, height));
    return [Math.max(1, Math.round(width * scale)), Math.max(1, Math.round(height * scale))];
}

function dataUrl(blob) {
    return new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(reader.result);
        reader.onerror = () => reject(reader.error);
        reader.readAsDataURL(blob);
    });
}

/** Decode the single Chrome frame once, producing storage and bounded preview encodings. */
export async function encodeScreenshot(frame, maxBytes, signal, isLive) {
    if (typeof frame !== "string" || frame.length > MAX_SCREENSHOT_FRAME || !frame.startsWith(JPEG_PREFIX)) {
        throw new Error("screenshotImageLimit");
    }
    const bytes = Uint8Array.from(atob(frame.slice(JPEG_PREFIX.length)), (char) => char.charCodeAt(0));
    frame = null;
    const [sourceWidth, sourceHeight] = jpegDimensions(bytes) ?? [];
    if (!sourceWidth || !sourceHeight || sourceWidth * sourceHeight > MAX_PIXELS) {
        bytes.fill(0);
        throw new Error("screenshotImageLimit");
    }
    const source = new Blob([bytes], { type: "image/jpeg" });
    bytes.fill(0);
    const bitmap = await createImageBitmap(source);
    const [width, height] = scaledSize(bitmap.width, bitmap.height, MAX_SCREENSHOT_EDGE);
    const canvas = new OffscreenCanvas(width, height);
    const check = () => {
        signal.throwIfAborted();
        if (!isLive()) throw new Error("screenshotTryAgain");
    };
    try {
        check();
        if (bitmap.width * bitmap.height > MAX_PIXELS) throw new Error("screenshotImageLimit");
        canvas.getContext("2d", { alpha: false }).drawImage(bitmap, 0, 0, width, height);
        let blob = await canvas.convertToBlob({ type: "image/webp", quality: 0.85 }).catch(error => {
            if (error?.name !== "NotSupportedError") throw error;
            return null;
        });
        if (blob?.type !== "image/webp") {
            blob = await canvas.convertToBlob({ type: "image/jpeg", quality: 0.85 });
        } else if (blob.size > maxBytes) {
            blob = await canvas.convertToBlob({ type: "image/webp", quality: 0.68 });
        }
        if (!["image/jpeg", "image/webp"].includes(blob.type) || !blob.size || blob.size > maxBytes) {
            throw new Error("screenshotImageLimit");
        }
        async function preview(edge) {
            check();
            [canvas.width, canvas.height] = scaledSize(bitmap.width, bitmap.height, edge);
            canvas.getContext("2d", { alpha: false }).drawImage(bitmap, 0, 0, canvas.width, canvas.height);
            try {
                const previewBlob = await canvas.convertToBlob({ type: "image/webp", quality: 0.75 });
                return previewBlob.type === "image/webp" ? await dataUrl(previewBlob) : null;
            } catch {
                return null;
            }
        }
        const small = await preview(320);
        const large = await preview(1280);
        check();
        return { blob, width, height, small, large };
    } finally {
        bitmap.close();
        canvas.width = canvas.height = 0;
    }
}
