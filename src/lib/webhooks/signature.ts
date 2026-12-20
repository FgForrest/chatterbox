import { createHmac } from "node:crypto";

export function createWebhookSignature(
    secret: string,
    timestamp: number,
    body: string,
): string {
    const payload = `${timestamp}.${body}`;
    return createHmac("sha256", secret).update(payload).digest("hex");
}

export function formatWebhookSignatureHeader(
    secret: string,
    timestamp: number,
    body: string,
): string {
    return `t=${timestamp},v1=${createWebhookSignature(secret, timestamp, body)}`;
}
