import {
    AUDIO_BITS_PER_SECOND,
    CHUNK_INTERVAL_MS,
    MAX_SESSION_BYTES,
    RECORDER_MIME_TYPE,
    SAMPLE_RATE,
} from "./constants.js";
import { readLocalMeta, writeCaptureSealing, writeCaptureStop, writeChunk } from "./chunk-store.js";
import { CHUNK_ENVELOPE_OVERHEAD, encryptChunk, importCaptureKey } from "./chunk-crypto.js";
import { exceedsCaptureLimits, rememberCapturePersistence } from "./capture-storage.js";
import { sealCapture } from "./sealed-recording.js";
import { createScreenshotHost } from "./screenshot-host.js";

const MAX_PENDING_WRITES = 3;

/** Consume a desktop stream ID in the same extension frame that requested it. */
export async function openSystemAudio(streamId) {
    // Chrome only yields desktop audio when a video track is also requested;
    // we stop the video track immediately and keep the audio.
    const stream = await navigator.mediaDevices.getUserMedia({
        audio: {
            mandatory: {
                chromeMediaSource: "desktop",
                chromeMediaSourceId: streamId,
            },
        },
        video: {
            mandatory: {
                chromeMediaSource: "desktop",
                chromeMediaSourceId: streamId,
            },
        },
    });
    for (const track of stream.getVideoTracks()) track.stop();
    return stream;
}

async function openTabAudio(streamId) {
    // Audio of one specific tab. Some Chrome versions reject an audio-only
    // tab capture, so request a video track too and discard it immediately,
    // mirroring the desktop path.
    const stream = await navigator.mediaDevices.getUserMedia({
        audio: {
            mandatory: {
                chromeMediaSource: "tab",
                chromeMediaSourceId: streamId,
            },
        },
        video: {
            mandatory: {
                chromeMediaSource: "tab",
                chromeMediaSourceId: streamId,
            },
        },
    });
    for (const track of stream.getVideoTracks()) track.stop();
    return stream;
}

async function openMicrophone(deviceId) {
    return navigator.mediaDevices.getUserMedia({
        audio: {
            deviceId: deviceId ? { exact: deviceId } : undefined,
            sampleRate: SAMPLE_RATE,
            // Raw mic: browser voice processing (AGC, denoise, AEC) muffles a
            // good microphone. Leave it off so the recording is the real signal.
            echoCancellation: false,
            noiseSuppression: false,
            autoGainControl: false,
        },
    });
}

async function openAvailableMicrophone(deviceId) {
    try {
        return await openMicrophone(deviceId);
    } catch (error) {
        if (
            deviceId &&
            ["OverconstrainedError", "NotFoundError"].includes(error?.name)
        )
            return openMicrophone();
        throw error;
    }
}

function rmsToDb(analyser, buffer) {
    analyser.getFloatTimeDomainData(buffer);
    let sum = 0;
    for (const sample of buffer) sum += sample * sample;
    const rms = Math.sqrt(sum / buffer.length);
    if (rms <= 0) return -100;
    return Math.max(-100, 20 * Math.log10(rms));
}

const FREQUENCY_BAND_EDGES_HZ = [100, 300, 1_000, 3_000, 8_000];

function createBandMeter(analyser, sampleRate) {
    analyser.smoothingTimeConstant = 0.25;
    const spectrum = new Float32Array(analyser.frequencyBinCount);
    const binHz = sampleRate / analyser.fftSize;
    const edges = FREQUENCY_BAND_EDGES_HZ.map((hz) => Math.min(spectrum.length, Math.ceil(hz / binHz)));
    const starts = edges.slice(0, -1);

    return () => {
        analyser.getFloatFrequencyData(spectrum);
        return starts.map((start, band) => {
            let peak = -100;
            for (let bin = start; bin < edges[band + 1]; bin++) {
                peak = Math.max(peak, spectrum[bin]);
            }
            return peak;
        });
    };
}

/** Capture audio in a persistent extension document and buffer encrypted chunks. */
export function createCaptureHost({ onLevels, onStopped } = {}) {
/** @type {{recorder: MediaRecorder, context: AudioContext, streams: MediaStream[], sessionId: string, nextIndex: number, meterTimer: number|undefined, analysers: {mic: AnalyserNode, system: AnalyserNode}}|null} */
let active = null;
let pendingCapture = null;

function send(message) {
    if (message.type === "levels") onLevels?.(message);
    if (message.type === "recording-stopped") onStopped?.(message);
    chrome.runtime.sendMessage(message).catch(() => {});
}

async function start(input) {
    if (active || pendingCapture) {
        throw new Error("A recording is already in progress");
    }
    const owner = input.captureId ? { captureId: input.captureId } : { sessionId: input.sessionId };
    const pending = {
        captureId: input.captureId ?? input.sessionId,
        owner,
        streams: input.systemStream ? [input.systemStream] : [],
        context: null,
        stopRequested: false,
    };
    pendingCapture = pending;
    try {
        await startCapture(input, pending);
    } catch (error) {
        if (active) {
            stop();
        } else {
            releasePendingStreams(pending);
            await pending.context?.close().catch(() => {});
        }
        if (pending.stopRequested) return false;
        throw error;
    } finally {
        pendingCapture = null;
    }
    return true;
}

async function startCapture({
    captureId,
    clientRecordingId,
    captureKey,
    recipient,
    maxSessionBytes = MAX_SESSION_BYTES,
    screenshotLimits,
    captureMode,
    channelMode,
    streamId,
    systemStream: providedSystemStream,
    microphoneId,
    withoutMicrophone = false,
}, pending) {
    const { owner } = pending;
    if (captureMode !== "tab" && !providedSystemStream) {
        throw new Error("Desktop audio must be opened in the picker window");
    }
    if (captureId && !recipient) {
        const meta = await readLocalMeta(captureId);
        if (!meta || meta.stopRequestedAt || meta.stoppedAt) throw new Error("Capture stopped before start");
    }
    let key = recipient ? null : await importCaptureKey(captureKey);
    if (pending.stopRequested) throw new Error("Capture stopped before start");

    const isTab = captureMode === "tab";
    const isSplit = channelMode === "split";

    let systemStream = providedSystemStream;
    try {
        if (!systemStream) {
            systemStream = await openTabAudio(streamId);
            pending.streams.push(systemStream);
        }
    } catch (error) {
        throw new Error(
            `Could not capture the meeting audio (${captureMode}): ${error?.name ?? ""} ${error?.message ?? error}`,
        );
    }
    if (pending.stopRequested) throw new Error("Capture stopped before start");
    if (systemStream.getAudioTracks().every((track) => track.readyState === "ended")) {
        throw new Error("The selected audio source has stopped");
    }

    void rememberCapturePersistence().catch(() => {});
    if (recipient) {
        const meta = await readLocalMeta(captureId);
        if (pending.stopRequested || meta?.protocol !== 2 || meta.sealing || meta.stopRequestedAt || meta.stoppedAt) {
            throw new Error("Capture stopped before sealing");
        }
        const sealed = await sealCapture(recipient, clientRecordingId);
        await writeCaptureSealing(captureId, sealed.sealing);
        key = sealed.key;
    }

    let micStream = null;
    let micErrorName = null;
    if (!withoutMicrophone) {
        try {
            micStream = await openAvailableMicrophone(microphoneId);
            pending.streams.push(micStream);
        } catch (error) {
            micErrorName = error?.name || "UnknownError";
        }
    }

    if (pending.stopRequested) throw new Error("Capture stopped before start");
    const context = new AudioContext({ sampleRate: SAMPLE_RATE });
    pending.context = context;
    const systemSource = context.createMediaStreamSource(systemStream);
    const micSource = micStream
        ? context.createMediaStreamSource(micStream)
        : null;

    const micAnalyser = context.createAnalyser();
    micAnalyser.fftSize = 1024;
    micSource?.connect(micAnalyser);
    const systemAnalyser = context.createAnalyser();
    systemAnalyser.fftSize = 1024;

    const destination = context.createMediaStreamDestination();

    let mix;
    let systemChannel = 0;
    if (isSplit && micSource) {
        // Microphone -> left channel, system -> right channel.
        mix = context.createChannelMerger(2);
        micSource.connect(mix, 0, 0);
        systemChannel = 1;
    } else {
        // Natural centered mix (also the mic-less path). Sum through a limiter
        // so a loud moment on both at once cannot clip the combined signal.
        mix = context.createDynamicsCompressor();
        mix.threshold.value = -3;
        mix.knee.value = 0;
        mix.ratio.value = 20;
        mix.attack.value = 0.003;
        mix.release.value = 0.25;
        micSource?.connect(mix);
    }
    mix.connect(destination);

    const connectSystem = (source) => {
        source.connect(systemAnalyser);
        source.connect(mix, 0, systemChannel);
        // Capturing a tab's audio silences it for the user; route the tab audio
        // to the speakers so the meeting stays audible while recording. Desktop
        // capture already plays through the system, so routing it back would
        // double it and echo -- only do this in tab mode.
        if (isTab) source.connect(context.destination);
    };
    connectSystem(systemSource);

    const recorder = new MediaRecorder(destination.stream, {
        mimeType: RECORDER_MIME_TYPE,
        audioBitsPerSecond: AUDIO_BITS_PER_SECOND,
    });

    // Do not await before recorder.start(), so stop() cannot see active with an unstarted recorder.
    active = {
        recorder,
        context,
        streams: [systemStream, micStream].filter(Boolean),
        system: { stream: systemStream, source: systemSource, connect: connectSystem },
        owner,
        captureId: pending.captureId,
        clientRecordingId,
        key,
        nextIndex: 0,
        meterTimer: undefined,
        analysers: { mic: micAnalyser, system: systemAnalyser },
        pendingWrites: 0,
        writer: Promise.resolve(),
        emittedBytes: 0,
        committedCount: 0,
        committedBytes: 0,
        limitReached: false,
        writeFailed: false,
    };
    if (recipient && isTab && screenshotLimits) {
        const current = active;
        current.screenshots = createScreenshotHost(current, screenshotLimits,
            () => active === current && !current.stoppedAt && recorder.state === "recording");
        recorder.addEventListener("start", () => current.screenshots.confirmStart(), { once: true });
    }

    recorder.ondataavailable = (event) => {
        if (!active || event.data.size === 0 || active.writeFailed || active.limitReached || active.writerOverflow) return;
        const current = active;
        const bytes = event.data.size + CHUNK_ENVELOPE_OVERHEAD;
        if (exceedsCaptureLimits(current.nextIndex, current.emittedBytes + bytes, maxSessionBytes)) {
            current.limitReached = true;
            stop();
            return;
        }
        if (current.pendingWrites >= MAX_PENDING_WRITES) {
            send({ type: "capture-error", ...owner, message: "Encrypted buffer could not keep up with capture" });
            stop();
            current.writerOverflow = true;
            return;
        }
        const index = current.nextIndex++;
        current.emittedBytes += bytes;
        current.pendingWrites++;
        current.writer = current.writer.then(async () => {
            if (current.writeFailed) return;
            const encrypted = await encryptChunk(key, clientRecordingId, index, event.data);
            await writeChunk(pending.captureId, index, encrypted);
            current.committedCount++;
            current.committedBytes += encrypted.size;
            send({ type: "chunk-ready", ...owner, index, ...(captureId ? { bytes: current.committedBytes } : {}) });
        }).catch((error) => {
            current.writeFailed = true;
            send({ type: "capture-error", ...owner, message: `Could not buffer chunk ${index}: ${error?.message ?? error}` });
            stop();
        }).finally(() => { current.pendingWrites--; });
    };

    recorder.onstop = async () => {
        const current = active;
        if (current?.recorder !== recorder) return;
        current.screenshots?.stop();
        const stoppedAt = current.stoppedAt ?? new Date().toISOString();
        await current.writer;
        if (active !== current) return;
        const chunkCount = current.committedCount;
        const limited = current.limitReached && !current.writeFailed;
        const interrupted = current.writerOverflow || (chunkCount < current.nextIndex && !limited);
        if (captureId) {
            const stopRecord = { stoppedAt, chunkCount };
            if (recipient) stopRecord.bufferedBytes = current.committedBytes;
            if (limited) stopRecord.limitReached = true;
            if (interrupted) stopRecord.interrupted = true;
            await writeCaptureStop(captureId, stopRecord).catch((error) =>
                send({ type: "capture-error", ...owner, message: error.message }));
        }
        cleanup(current);
        active = null;
        send({
            type: "recording-stopped", ...owner, chunkCount,
            ...(limited ? { limitReached: true } : {}),
            ...(interrupted ? { interrupted: true } : {}),
            ...(captureId ? { stoppedAt } : {}),
        });
    };

    recorder.onerror = (event) => {
        send({
            type: "capture-error",
            ...owner,
            message: `Recorder error: ${event?.error?.message ?? "unknown"}`,
        });
    };

    watchSystemStream(active, systemStream);
    micStream?.getAudioTracks()[0]?.addEventListener("ended", () => {
        if (active?.captureId === pending.captureId) {
            send({ type: "mic-unavailable", ...owner, errorName: "TrackEnded" });
        }
    });

    // Live meters, reported a few times a second.
    const micBuffer = new Float32Array(micAnalyser.fftSize);
    const systemBuffer = new Float32Array(systemAnalyser.fftSize);
    const measureMicBands = createBandMeter(micAnalyser, context.sampleRate);
    const measureSystemBands = createBandMeter(systemAnalyser, context.sampleRate);
    try {
        active.screenshots?.beforeStart();
        recorder.start(CHUNK_INTERVAL_MS);
        active.screenshots?.afterStart();
    } catch (error) {
        active = null;
        throw error;
    }
    active.meterTimer = setInterval(() => {
        send({
            type: "levels",
            ...owner,
            micDb: rmsToDb(micAnalyser, micBuffer),
            systemDb: rmsToDb(systemAnalyser, systemBuffer),
            micBands: measureMicBands(),
            systemBands: measureSystemBands(),
        });
    }, 200);

    send({ type: "recording-started", ...owner });
    if (micErrorName)
        send({ type: "mic-unavailable", ...owner, errorName: micErrorName });
}

// The user pressing Chrome's own "Stop sharing" ends the system track; the
// microphone and the recorder keep running until the worker decides to stop.
function watchSystemStream(session, stream) {
    stream.getAudioTracks()[0]?.addEventListener("ended", () => {
        if (active === session && session.system.stream === stream) {
            send({ type: "stream-ended", ...session.owner });
        }
    });
}

/** Feed a newly shared source into the running recording in place of the ended one. */
function replaceSystemSource(stream) {
    const session = active;
    if (session?.recorder.state !== "recording") return false;
    if (!stream.getAudioTracks().some((track) => track.readyState === "live")) return false;
    const previous = session.system;
    const source = session.context.createMediaStreamSource(stream);
    previous.connect(source);
    previous.source.disconnect();
    for (const track of previous.stream.getTracks()) track.stop();
    session.system = { ...previous, stream, source };
    session.streams = [stream, ...session.streams.filter((item) => item !== previous.stream)];
    watchSystemStream(session, stream);
    send({ type: "source-resumed", ...session.owner });
    return true;
}

/** Tear down capture resources. Called from onstop, after the final flush. */
function cleanup(session) {
    if (session.meterTimer) {
        clearInterval(session.meterTimer);
        session.meterTimer = undefined;
    }
    for (const stream of session.streams) {
        for (const track of stream.getTracks()) track.stop();
    }
    session.context.close().catch(() => {});
}

function releasePendingStreams(pending) {
    for (const stream of pending.streams.splice(0)) {
        for (const track of stream.getTracks()) track.stop();
    }
}

function stop(captureId) {
    if (captureId && captureId !== (active ?? pendingCapture)?.captureId) return false;
    if (!active) {
        if (pendingCapture && !pendingCapture.stopRequested) {
            pendingCapture.stopRequested = true;
            releasePendingStreams(pendingCapture);
            send({
                type: "recording-stopped", ...pendingCapture.owner, chunkCount: 0,
                ...(pendingCapture.owner.captureId ? { stoppedAt: new Date().toISOString() } : {}),
            });
        }
        return Boolean(pendingCapture);
    }
    // An inactive recorder can still be flushing its final chunk in onstop.
    if (active.meterTimer) {
        clearInterval(active.meterTimer);
        active.meterTimer = undefined;
    }
    if (active.recorder.state !== "inactive") {
        active.stoppedAt = new Date().toISOString();
        active.screenshots?.stop();
        active.recorder.stop();
    }
    return true;
}

return {
    start,
    stop,
    replaceSystemSource,
    isRecording: () => Boolean(active),
    isCapturing: () => active?.recorder.state === "recording",
    screenshots: (id) => active?.captureId === id && active.recorder.state === "recording" ? active.screenshots : null,
    captureId: () => active?.captureId ?? (pendingCapture?.stopRequested ? null : pendingCapture?.captureId ?? null),
};
}
