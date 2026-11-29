/**
 * Browser-based transcription using Transformers.js.
 * Runs Whisper models in the browser via WebAssembly.
 */

import { decodeAudioToMono16k } from "@/lib/transcription/decode-audio";
import type {
    TranscriptionModel,
    TranscriptionResult,
} from "@/types/transcription";

export type { TranscriptionModel, TranscriptionResult };

const MODEL_MAP: Record<TranscriptionModel, string> = {
    "whisper-tiny": "Xenova/whisper-tiny",
    "whisper-base": "Xenova/whisper-base",
    "whisper-small": "Xenova/whisper-small",
};

const MAX_BROWSER_TRANSCRIPTION_BYTES = 150 * 1024 * 1024;

function formatMiB(bytes: number): string {
    return `${(bytes / (1024 * 1024)).toFixed(0)} MiB`;
}

function waitForWorker<T>(
    lifetime: AbortSignal,
    run: (
        resolve: (value: T) => void,
        reject: (error: unknown) => void,
        signal: AbortSignal,
    ) => void | Promise<void>,
): Promise<T> {
    const operation = new AbortController();
    const signal = AbortSignal.any([lifetime, operation.signal]);
    return new Promise<T>((resolve, reject) => {
        lifetime.throwIfAborted();
        lifetime.addEventListener("abort", () => reject(lifetime.reason), {
            once: true,
            signal: operation.signal,
        });
        void Promise.resolve(run(resolve, reject, signal)).catch(reject);
    }).finally(() => operation.abort());
}

export class BrowserTranscriber {
    private worker: {
        instance: Worker;
        lifetime: AbortController;
        ready: Promise<void>;
    } | null = null;
    private isReady = false;

    /** Initialize the transcription worker. */
    async initialize(): Promise<void> {
        if (this.worker) return this.worker.ready;
        const instance = new Worker(new URL("./worker.ts", import.meta.url), {
            type: "module",
        });
        const lifetime = new AbortController();
        const ready = waitForWorker<void>(
            lifetime.signal,
            (resolve, _, signal) => {
                instance.addEventListener(
                    "message",
                    (event) => {
                        if (event.data?.type === "ready") {
                            this.isReady = true;
                            resolve();
                        }
                    },
                    { signal },
                );
            },
        );
        this.worker = { instance, lifetime, ready };
        instance.addEventListener(
            "error",
            (event) => {
                const failure = this.isReady
                    ? event.message
                        ? new Error(event.message)
                        : event
                    : new Error(
                          `Worker initialization failed: ${event.message}`,
                      );
                lifetime.abort(failure);
                this.terminate();
            },
            { signal: lifetime.signal },
        );
        return ready;
    }

    /**
     * Transcribe an audio file using the browser-based model.
     *
     * Transformers.js ASR expects raw mono PCM samples at the model's
     * sampling rate, not encoded MP3/Opus bytes. Decode and resample the
     * file before transferring the `Float32Array` to the worker.
     */
    async transcribe(
        audioFile: File,
        model: TranscriptionModel = "whisper-base",
        onProgress?: (status: string) => void,
    ): Promise<TranscriptionResult> {
        if (!this.worker || !this.isReady) {
            throw new Error(
                "Transcriber not initialized. Call initialize() first.",
            );
        }

        if (audioFile.size > MAX_BROWSER_TRANSCRIPTION_BYTES) {
            throw new Error(
                `This recording is too large for browser transcription (${formatMiB(audioFile.size)}). Use a server-side provider for recordings over ${formatMiB(MAX_BROWSER_TRANSCRIPTION_BYTES)}.`,
            );
        }

        const { instance, lifetime } = this.worker;
        return waitForWorker<TranscriptionResult>(
            lifetime.signal,
            async (resolve, reject, signal) => {
                onProgress?.("decoding-audio");
                let samples: Float32Array;
                try {
                    samples = await decodeAudioToMono16k(audioFile);
                } catch (error) {
                    throw new Error(
                        error instanceof Error
                            ? `Failed to decode audio in the browser: ${error.message}`
                            : "Failed to decode audio in the browser",
                    );
                }
                signal.throwIfAborted();
                instance.addEventListener(
                    "message",
                    (event) => {
                        const { type, text, detectedLanguage, error, status } =
                            event.data ?? {};
                        if (type === "progress") onProgress?.(status);
                        else if (type === "complete")
                            resolve({ text, detectedLanguage });
                        else if (type === "error") reject(new Error(error));
                    },
                    { signal },
                );
                instance.postMessage(
                    {
                        type: "transcribe",
                        samples,
                        model: MODEL_MAP[model],
                    },
                    [samples.buffer],
                );
            },
        );
    }

    /** Clean up the worker. */
    terminate(): void {
        if (this.worker) {
            const { instance, lifetime } = this.worker;
            this.worker = null;
            this.isReady = false;
            lifetime.abort();
            instance.terminate();
        }
    }
}

/** Convenience function to transcribe audio in the browser. */
export async function transcribeInBrowser(
    audioFile: File,
    model: TranscriptionModel = "whisper-base",
    onProgress?: (status: string) => void,
): Promise<TranscriptionResult> {
    const transcriber = new BrowserTranscriber();
    try {
        await transcriber.initialize();
        return await transcriber.transcribe(audioFile, model, onProgress);
    } finally {
        transcriber.terminate();
    }
}
