import { request as httpsRequest } from "node:https";
import { decryptText } from "@/lib/encryption/fields";
import { env } from "@/lib/env";
import { AppError, ErrorCode } from "@/lib/errors";
import { createPinnedLookup } from "@/lib/net/public-target";
import {
    type PublicWebhookTarget,
    resolveWebhookUrl,
    webhookTargetsRequirePublic,
} from "@/lib/webhooks/url";

const BARK_TIMEOUT_MS = 3000;
const BARK_CONTENT_TYPE = "application/json; charset=utf-8";

interface BarkNotificationOptions {
    title?: string;
    subtitle?: string;
    body: string;
    badge?: number;
    sound?: string;
    icon?: string;
    group?: string;
    url?: string;
    level?: "critical" | "active" | "timeSensitive" | "passive";
    volume?: number;
    copy?: string;
    autoCopy?: boolean;
    call?: boolean;
    isArchive?: boolean;
    id?: string;
    delete?: boolean;
}

async function withBarkTimeout<T>(
    timeoutMs: number,
    run: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
    const controller = new AbortController();
    const error = new DOMException("Bark request timed out", "TimeoutError");
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
        const timeout = new Promise<never>((_, reject) => {
            timer = setTimeout(() => {
                reject(error);
                controller.abort(error);
            }, timeoutMs);
        });
        return await Promise.race([timeout, run(controller.signal)]);
    } finally {
        clearTimeout(timer);
    }
}

/** Validate a Bark URL against the deployment's webhook target policy. */
export async function validateBarkPushUrl(value: unknown): Promise<string> {
    try {
        const { url } = await withBarkTimeout(BARK_TIMEOUT_MS, () =>
            resolveWebhookUrl(typeof value === "string" ? value : ""),
        );
        return url.href;
    } catch {
        throw new AppError(
            ErrorCode.INVALID_INPUT,
            webhookTargetsRequirePublic()
                ? "Enter an HTTPS Bark push URL with a public destination and no embedded credentials."
                : "Enter an HTTP or HTTPS Bark push URL without embedded credentials.",
            400,
            { field: "barkPushUrl" },
        );
    }
}

async function postBarkRequest(
    { url, addresses }: PublicWebhookTarget,
    body: string,
    signal: AbortSignal,
): Promise<number> {
    if (!addresses) {
        const response = await fetch(url.href, {
            method: "POST",
            headers: { "Content-Type": BARK_CONTENT_TYPE },
            body,
            signal,
            redirect: "manual",
        });
        void response.body?.cancel().catch(() => undefined);
        return response.status;
    }

    return new Promise((resolve, reject) => {
        const request = httpsRequest(
            url,
            {
                method: "POST",
                headers: {
                    "Content-Type": BARK_CONTENT_TYPE,
                    "Content-Length": Buffer.byteLength(body),
                },
                lookup: createPinnedLookup(addresses),
                agent: false,
                signal,
            },
            (response) => {
                resolve(response.statusCode ?? 0);
                response.destroy();
            },
        );
        request.on("error", reject);
        request.end(body);
    });
}

/** Send a notification to a stored Bark URL within the given deadline. */
export async function sendBarkNotification(
    storedPushUrl: string,
    options: BarkNotificationOptions,
    timeoutMs: number = BARK_TIMEOUT_MS,
): Promise<boolean> {
    const payload: Record<string, unknown> = {
        body: options.body,
    };

    if (options.title) payload.title = options.title;
    if (options.subtitle) payload.subtitle = options.subtitle;
    if (options.badge !== undefined) payload.badge = options.badge;
    if (options.sound) payload.sound = options.sound;
    if (options.icon) payload.icon = options.icon;
    if (options.group) payload.group = options.group;
    if (options.url) payload.url = options.url;
    if (options.level) payload.level = options.level;
    if (options.volume !== undefined) payload.volume = options.volume;
    if (options.copy) payload.copy = options.copy;
    if (options.autoCopy) payload.autoCopy = "1";
    if (options.call) payload.call = "1";
    if (options.isArchive !== undefined)
        payload.isArchive = options.isArchive ? 1 : 0;
    if (options.id) payload.id = options.id;
    if (options.delete) payload.delete = "1";

    try {
        return await withBarkTimeout(timeoutMs, async (signal) => {
            let target: PublicWebhookTarget;
            try {
                target = await resolveWebhookUrl(decryptText(storedPushUrl));
            } catch {
                signal.throwIfAborted();
                console.warn(
                    "Bark notification skipped: stored URL is invalid, blocked, or could not be resolved",
                );
                return false;
            }
            signal.throwIfAborted();

            const status = await postBarkRequest(
                target,
                JSON.stringify(payload),
                signal,
            );
            if (status >= 200 && status < 300) return true;

            console.warn("Bark notification failed with HTTP status", status);
            return false;
        });
    } catch (error) {
        if (error instanceof DOMException && error.name === "TimeoutError") {
            console.warn("Bark notification timed out");
        } else {
            console.warn("Failed to send Bark notification");
        }
        return false;
    }
}

/**
 * Send a notification for new recordings synced with timeout
 */
export async function sendNewRecordingBarkNotification(
    storedPushUrl: string,
    count: number,
    recordingNames?: string[],
    timeoutMs: number = BARK_TIMEOUT_MS,
): Promise<boolean> {
    const baseUrl = env.APP_URL;
    const dashboardUrl = `${baseUrl}/dashboard`;

    const title =
        count === 1 ? "New recording synced" : `${count} new recordings synced`;

    const body =
        count === 1
            ? "A new recording has been synced from your Plaud device"
            : `${count} new recordings have been synced from your Plaud device`;

    const subtitle =
        recordingNames && recordingNames.length > 0
            ? recordingNames.slice(0, 3).join(", ") +
              (recordingNames.length > 3 ? "..." : "")
            : undefined;

    return sendBarkNotification(
        storedPushUrl,
        {
            title,
            subtitle,
            body,
            url: dashboardUrl,
            group: "riffado-recordings",
            sound: "minuet",
            badge: count,
        },
        timeoutMs,
    );
}
