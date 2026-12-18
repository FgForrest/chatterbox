import { randomUUID } from "node:crypto";
import { env } from "@/lib/env";
import {
    commitMynahReservation,
    releaseMynahReservation,
    reserveMynah,
} from "@/lib/hosted/billing/enforcement";
import { requireHttpUrl } from "@/lib/net/http-url";
import { captureServerException } from "@/lib/posthog-server";
import {
    type AudioHandoffSubject,
    audioHandoffUrl,
} from "@/lib/recordings/audio-handoff";

/** Thrown when the user's Mynah second budget is exhausted for the cycle. */
export class MynahBudgetExhaustedError extends Error {
    constructor() {
        super("Mynah transcription budget exhausted for this cycle");
        this.name = "MynahBudgetExhaustedError";
    }
}

/**
 * True when Mynah is the fallback transcription provider for hosted users
 * who haven't configured their own key. Off on self-host and whenever the
 * base URL or service token is unset.
 */
export function isMynahConfigured(): boolean {
    return env.IS_HOSTED && !!env.MYNAH_BASE_URL && !!env.MYNAH_SERVICE_TOKEN;
}

export interface MynahTranscribeInput {
    userId: string;
    /** The recording whose audio Mynah fetches through a handoff link. */
    audio: AudioHandoffSubject;
    /** Recording duration in milliseconds; drives the reserved second count. */
    durationMs: number;
    language?: string;
    fetch?: typeof globalThis.fetch;
}

// Mirrors `PlaudClient`'s retry pattern (src/lib/plaud/client.ts) -- a
// transient gateway failure (Cloudflare 524 timeout, 502/503 during a
// deploy) shouldn't fail the whole transcription and burn the user's turn
// when a short retry would likely succeed.
const MAX_RETRIES = 2;
const INITIAL_RETRY_DELAY_MS = 1000;
const AUDIO_LINK_TTL_SECONDS = 3600;
const LOGGABLE_ERROR_FIELD = /^[A-Za-z0-9_-]{1,64}$/;

function isTransientStatus(status: number): boolean {
    return status === 502 || status === 503 || status === 504 || status === 524;
}

async function readJson(res: Response): Promise<unknown> {
    // A parse error quotes the body, which can echo the audio link.
    return res.json().catch(() => null);
}

function errorOf(body: unknown): unknown {
    return typeof body === "object" && body !== null && "error" in body
        ? body.error
        : null;
}

function loggableErrorFields(body: unknown): string {
    const error = errorOf(body);
    if (typeof error !== "object" || error === null) return "";
    const fields = Object.entries(error).filter(
        ([name, value]) =>
            (name === "type" || name === "code") &&
            typeof value === "string" &&
            LOGGABLE_ERROR_FIELD.test(value),
    );
    return fields.length
        ? ` (${fields.map(([name, value]) => `${name}=${value}`).join(", ")})`
        : "";
}

function reportFailure(input: {
    userId: string;
    status: number;
    body: unknown;
    problem: string;
    message: string;
}): Error {
    const { userId, status, body, problem, message } = input;
    // The body can echo the audio link, whose path is a bearer token.
    console.error(
        `[mynah] transcription ${problem} (${status}) for user ${userId}${loggableErrorFields(body)}`,
    );
    const error = new Error(message);
    captureServerException(error, {
        source: "mynah",
        distinctId: userId,
        status,
    });
    return error;
}

interface MynahTranscription {
    text: string;
    language: string | null;
}

function parseTranscription(body: unknown): MynahTranscription | null {
    if (typeof body !== "object" || body === null || errorOf(body) !== null)
        return null;
    if (!("text" in body) || typeof body.text !== "string") return null;
    const language = "language" in body ? body.language : null;
    return {
        text: body.text,
        language: typeof language === "string" ? language : null,
    };
}

function sleep(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

interface PostTranscriptionRequestInput {
    mynahBaseUrl: string;
    mynahServiceToken: string;
    userId: string;
    url: string;
    language?: string;
    fetch?: typeof globalThis.fetch;
}

/**
 * POST the transcription request to Mynah, retrying transient gateway
 * failures (502/503/504/524) with exponential backoff before giving up.
 * Non-transient failures (4xx, or 5xx after retries are exhausted) throw
 * a status-only `Error`, and the log gets only the status and the body's
 * OpenAI-style error `type` and `code`: the rest of the body can carry
 * internal Mynah diagnostics or echo the audio link. A 200 without a
 * transcription throws too and is not retried.
 *
 * A 502/503/504/524 is ambiguous: the gateway timing out doesn't tell us
 * whether Mynah ever started (or finished) the work, so a naive retry can
 * duplicate billed transcription work server-side while we only keep one
 * local result/reservation. Every attempt for one logical request
 * (initial + retries) carries the same `idempotency-key` header so Mynah
 * can de-duplicate on its side; this is a client-side mitigation only --
 * it's a no-op unless Mynah's API honors the header, which this repo
 * can't verify (Mynah runs as a separate service, see AGENTS.md).
 */
async function postTranscriptionRequest(
    input: PostTranscriptionRequestInput,
): Promise<MynahTranscription> {
    const { mynahBaseUrl, mynahServiceToken, userId, url, language } = input;
    const idempotencyKey = randomUUID();
    let attempt = 0;
    for (;;) {
        const res = await (input.fetch ?? globalThis.fetch)(
            `${mynahBaseUrl}/v1/audio/transcriptions`,
            {
                method: "POST",
                headers: {
                    authorization: `Bearer ${mynahServiceToken}`,
                    "content-type": "application/json",
                    "x-riffado-user-id": userId,
                    "idempotency-key": idempotencyKey,
                },
                body: JSON.stringify({
                    url,
                    response_format: "verbose_json",
                    ...(language ? { language } : {}),
                }),
            },
        );

        if (res.ok) {
            const body = await readJson(res);
            const transcription = parseTranscription(body);
            if (transcription) return transcription;
            throw reportFailure({
                userId,
                status: res.status,
                body,
                problem: "response was invalid",
                message: "Mynah returned an invalid transcription response",
            });
        }

        if (isTransientStatus(res.status) && attempt < MAX_RETRIES) {
            await res.text().catch(() => "");
            const delay = INITIAL_RETRY_DELAY_MS * 2 ** attempt;
            attempt += 1;
            console.warn(
                `[mynah] transcription request failed (${res.status}) for user ${userId}, retrying in ${delay}ms (attempt ${attempt}/${MAX_RETRIES})`,
            );
            await sleep(delay);
            continue;
        }

        throw reportFailure({
            userId,
            status: res.status,
            body: await readJson(res),
            problem: "request failed",
            message: `Mynah transcription failed (${res.status})`,
        });
    }
}

/**
 * Transcribe a recording through the Mynah proxy. Reserves the recording's
 * duration against the user's Mynah counter, hands Mynah an hour-long
 * handoff link to the recording's audio under `APP_URL`, and parses the
 * OpenAI-shaped response.
 *
 * Reservation is committed on success and refunded on any failure, so a
 * crashed or rejected call never silently burns the user's budget.
 */
export async function transcribeViaMynah(
    input: MynahTranscribeInput,
): Promise<{ text: string; detectedLanguage: string | null }> {
    if (!isMynahConfigured()) {
        throw new Error("Mynah transcription is not configured");
    }

    const mynahBaseUrl = env.MYNAH_BASE_URL;
    const mynahServiceToken = env.MYNAH_SERVICE_TOKEN;
    if (!mynahBaseUrl || !mynahServiceToken) {
        throw new Error("Mynah transcription is not configured");
    }
    requireHttpUrl(mynahBaseUrl, { field: "baseUrl", allowCredentials: true });

    const seconds = Math.max(1, Math.ceil(input.durationMs / 1000));
    const reservation = await reserveMynah({ userId: input.userId, seconds });
    if (!reservation.reserved) {
        throw new MynahBudgetExhaustedError();
    }

    try {
        const url = audioHandoffUrl(
            "mynah",
            input.audio,
            AUDIO_LINK_TTL_SECONDS,
        );

        const transcription = await postTranscriptionRequest({
            mynahBaseUrl,
            mynahServiceToken,
            userId: input.userId,
            url,
            language: input.language,
            fetch: input.fetch,
        });

        commitMynahReservation(reservation);
        return {
            text: transcription.text,
            detectedLanguage: transcription.language,
        };
    } catch (error) {
        await releaseMynahReservation(reservation);
        throw error;
    }
}
