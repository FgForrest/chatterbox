import type { RecordingView } from "@/lib/sharing/view";

/** The correction layer read for an authorized recording row. */
export function recordingCorrectionScope(
    view: RecordingView = "private",
    shared = false,
): RecordingView {
    return view === "private" && shared ? "org" : view;
}

/** Address the current audio bytes for playback and waveform decoding. */
export function recordingAudioUrl(
    id: string,
    cutAt?: string | null,
    audioMd5?: string,
): string {
    const params = new URLSearchParams();
    if (cutAt) params.set("v", cutAt);
    if (audioMd5) params.set("md5", audioMd5);
    const path = `/api/recordings/${encodeURIComponent(id)}/audio`;
    return params.size ? `${path}?${params}` : path;
}
