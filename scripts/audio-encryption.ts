import { setTimeout as sleep } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { sqlClient } from "@/db";
import { EncryptedObjectError } from "@/lib/encryption/segmented";
import { env } from "@/lib/env";
import {
    type AudioConversion,
    backupRunning,
    convertRecordingAudio,
    currentAudio,
    discardConversionCopy,
    filesBeingRenamed,
    newConversionKey,
    nextStoredAudio,
    type StoredAudio,
} from "@/lib/recordings/audio-encryption";
import { StorageObjectMissingError } from "@/lib/storage/errors";
import { createMediaStorage } from "@/lib/storage/factory";
import { mediaEncryptionNotice } from "@/lib/storage/media-encryption-notice";
import type { MediaStorage } from "@/lib/storage/media-storage";

const USAGE = `Usage: bun audio-encryption.js <command> [--user <id>]

  status   Count the stored recordings by form. Reads every object's header.
  encrypt  Encrypt the audio stored in plaintext. Not with AUDIO_ENCRYPTION=off.
  decrypt  Write encrypted audio back as plaintext. Only with AUDIO_ENCRYPTION=off.`;
const PAUSE_MS = 30_000;
const PROGRESS_EVERY = 25;

type Command = "status" | "encrypt" | "decrypt";
type Form = "encrypted" | "plaintext" | "missing" | "unreadable" | "failed";
type Counts<Kind extends string> = Partial<Record<Kind, number>>;

/** What a run did, and the forms found by reading every header after it. */
export interface AudioEncryptionReport {
    conversions: Counts<AudioConversion | "failed"> | null;
    forms: Counts<Form>;
    /** Every recording has a readable file, in the form the command was to bring about. */
    complete: boolean;
}

function readCommand(args: string[]): { command: Command; user?: string } {
    const { values, positionals } = parseArgs({
        args,
        options: { user: { type: "string" } },
        strict: true,
        allowPositionals: true,
    });
    const [command, ...rest] = positionals;
    if (
        rest.length > 0 ||
        (command !== "status" && command !== "encrypt" && command !== "decrypt")
    )
        throw new Error(USAGE);
    if (values.user !== undefined && !values.user.trim())
        throw new Error("--user must be a non-empty id");
    if (command === "encrypt" && env.AUDIO_ENCRYPTION === "off")
        throw new Error(
            "AUDIO_ENCRYPTION is off. Set it to new or all and recreate the container (docker compose up -d) first.",
        );
    // The running app would write encrypted audio again, and under all convert this back.
    if (command === "decrypt" && env.AUDIO_ENCRYPTION !== "off")
        throw new Error(
            "Set AUDIO_ENCRYPTION=off and recreate the container (docker compose up -d) first, or the app keeps encrypting.",
        );
    return { command, user: values.user };
}

/** Wait while a backup reads audio or the user's files change their names. */
async function waitForOthers(
    userId: string,
    signal: AbortSignal,
): Promise<void> {
    let said = "";
    for (;;) {
        let reason = "";
        if (await backupRunning()) reason = "a backup";
        else if (await filesBeingRenamed(userId))
            reason = "files being renamed";
        if (!reason) return;
        if (reason !== said) console.log(`Waiting for ${reason}`);
        said = reason;
        await sleep(PAUSE_MS, undefined, { signal });
    }
}

async function formOf(
    storage: MediaStorage,
    audio: StoredAudio,
    signal: AbortSignal,
): Promise<Form | null> {
    try {
        const { encrypted } = await storage.inspect(audio.storagePath, signal);
        return encrypted ? "encrypted" : "plaintext";
    } catch (error) {
        if (error instanceof EncryptedObjectError) return "unreadable";
        if (!(error instanceof StorageObjectMissingError)) throw error;
    }
    const current = await currentAudio(audio.id);
    if (!current) return null;
    // Renamed or cut since the row was read.
    if (current.storagePath !== audio.storagePath)
        return formOf(storage, current, signal);
    return "missing";
}

async function convert(
    storage: MediaStorage,
    { id, userId }: StoredAudio,
    signal: AbortSignal,
): Promise<AudioConversion> {
    for (;;) {
        await waitForOthers(userId, signal);
        const audio = await currentAudio(id);
        if (!audio) return "skipped";
        const copyKey = newConversionKey(audio);
        const outcome = await convertRecordingAudio(
            storage,
            audio,
            copyKey,
            signal,
        );
        if (outcome === "postponed" || outcome === "skipped")
            await discardConversionCopy(storage, copyKey);
        if (outcome !== "postponed") return outcome;
    }
}

/** Treat every stored recording in id order; one that fails does not stop the rest. */
async function forEachAudio<Kind extends string>(
    title: string,
    user: string | undefined,
    signal: AbortSignal,
    treat: (audio: StoredAudio) => Promise<Kind | null>,
): Promise<Counts<Kind | "failed">> {
    const counts: Counts<string> = {};
    let seen = 0;
    let after = "";
    try {
        for (;;) {
            signal.throwIfAborted();
            const audio = await nextStoredAudio(after, user);
            if (!audio) break;
            after = audio.id;
            let kind: string | null;
            try {
                kind = await treat(audio);
            } catch (error) {
                signal.throwIfAborted();
                kind = "failed";
                console.error(
                    `${audio.id}: ${error instanceof Error ? error.message : "unknown error"}`,
                );
            }
            if (kind) counts[kind] = (counts[kind] ?? 0) + 1;
            if (kind === "missing" || kind === "unreadable")
                console.log(`${audio.id}: ${kind}`);
            if (++seen % PROGRESS_EVERY === 0) console.log(`${seen} done`);
        }
    } finally {
        console.log(`${title}: ${JSON.stringify(counts)}`);
    }
    return counts as Counts<Kind | "failed">;
}

/**
 * Report or change the form of all stored recordings, going by the objects and not by
 * `recordings.audio_encryption`.
 */
export async function runAudioEncryption(
    args: string[],
    signal: AbortSignal = new AbortController().signal,
): Promise<AudioEncryptionReport> {
    const { command, user } = readCommand(args);
    console.log(mediaEncryptionNotice());
    if (user && !(await nextStoredAudio("", user)))
        throw new Error(`User ${user} has no stored recordings`);
    const storage = createMediaStorage();
    const converting = command !== "status";
    const conversions = converting
        ? await forEachAudio("Conversion", user, signal, (audio) =>
              convert(storage, audio, signal),
          )
        : null;
    // A rename that began before a conversion can put the old form back, so look again.
    const forms = await forEachAudio<Form>(
        "Stored recordings",
        user,
        signal,
        async (audio) => {
            if (converting) await waitForOthers(audio.userId, signal);
            return formOf(storage, audio, signal);
        },
    );
    let left = 0;
    if (command === "encrypt") left = forms.plaintext ?? 0;
    if (command === "decrypt") left = forms.encrypted ?? 0;
    if (left)
        console.log(`${left} not converted. Run the command again.`);
    return {
        conversions,
        forms,
        complete:
            !left && !forms.missing && !forms.unreadable && !forms.failed,
    };
}

if (
    process.argv[1] &&
    import.meta.url === pathToFileURL(process.argv[1]).href
) {
    const interrupted = new AbortController();
    for (const name of ["SIGINT", "SIGTERM"] as const)
        process.once(name, () =>
            interrupted.abort(
                new Error("Interrupted. Run the command again to go on."),
            ),
        );
    runAudioEncryption(process.argv.slice(2), interrupted.signal)
        .then(({ complete }) => {
            if (!complete) process.exitCode = 1;
        })
        .catch((error) => {
            console.error(error instanceof Error ? error.message : error);
            process.exitCode = 1;
        })
        .finally(async () => {
            await sqlClient?.end();
        });
}
