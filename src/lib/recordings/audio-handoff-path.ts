/** Path prefix of audio handoff links; the rest of the path is a bearer token. */
export const AUDIO_HANDOFF_PATH = "/api/audio/handoff/";

const HANDOFF_TOKEN = /(\/api\/audio\/handoff\/)[^?#\s"'<>]*/g;

/** `text` with the token of every audio handoff path in it replaced, so the path can be logged or reported. */
export function redactAudioHandoffPaths(text: string): string {
    return text.replace(HANDOFF_TOKEN, "$1[token]");
}
