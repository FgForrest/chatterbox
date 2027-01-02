import { open, rm } from "node:fs/promises";
import { pipeline } from "node:stream/promises";
import { pathToFileURL } from "node:url";
// Only modules that need neither the database nor the app's settings: this runs on a bare copy.
import {
    decryptSegmented,
    isDamagedSegmentedHeader,
    isSegmentedObject,
    openSegmentedHeader,
    SEGMENTED_HEADER_LENGTH,
} from "@/lib/encryption/segmented";

/**
 * Decrypt one audio file copied from the storage. Leaves no output file behind when it is
 * interrupted or the input is damaged or belongs to another key, and never overwrites one.
 */
export async function decryptAudioFile(
    input: string,
    output: string,
    keyHex: string | undefined,
    signal?: AbortSignal,
): Promise<void> {
    if (!keyHex || !/^[0-9a-f]{64}$/i.test(keyHex))
        throw new Error("ENCRYPTION_KEY must be 64 hex characters");
    const masterKey = Buffer.from(keyHex, "hex");
    const source = await open(input, "r");
    try {
        const { size } = await source.stat();
        const header = Buffer.alloc(Math.min(size, SEGMENTED_HEADER_LENGTH));
        await source.read(header, 0, header.length, 0);
        if (isDamagedSegmentedHeader(header, () => masterKey))
            throw new Error("The file is encrypted but its start is damaged.");
        if (!isSegmentedObject(header))
            throw new Error("The file is not encrypted. Use it as it is.");
        const key = openSegmentedHeader(header, masterKey);
        const target = await open(output, "wx", 0o600);
        try {
            await pipeline(
                decryptSegmented(
                    source.createReadStream({
                        start: SEGMENTED_HEADER_LENGTH,
                        autoClose: false,
                    }),
                    key,
                    { physicalSize: size },
                ),
                target.createWriteStream(),
                { signal },
            );
        } catch (error) {
            await rm(output, { force: true });
            throw error;
        }
    } finally {
        await source.close();
    }
}

if (
    process.argv[1] &&
    import.meta.url === pathToFileURL(process.argv[1]).href
) {
    const [input, output, ...rest] = process.argv.slice(2);
    if (!input || !output || rest.length > 0) {
        console.error(
            "Usage: ENCRYPTION_KEY=<key> bun decrypt-audio-file.js <input> <output>",
        );
        process.exitCode = 1;
    } else {
        const interrupted = new AbortController();
        for (const name of ["SIGINT", "SIGTERM"] as const)
            process.once(name, () => interrupted.abort());
        decryptAudioFile(
            input,
            output,
            process.env.ENCRYPTION_KEY,
            interrupted.signal,
        )
            .then(() => console.log(`Decrypted to ${output}`))
            .catch((error) => {
                console.error(error instanceof Error ? error.message : error);
                process.exitCode = 1;
            });
    }
}
