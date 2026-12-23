import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { cutAudioFile } from "@/lib/recordings/cut-audio";
import type { CutRange } from "@/lib/recordings/cut-range";

/** Cut audio held in memory, as the cut job cuts the stored file. */
export async function cutAudio(
    input: Buffer,
    range: CutRange,
    signal?: AbortSignal,
) {
    const directory = await mkdtemp(path.join(tmpdir(), "chatterbox-cut-"));
    try {
        const source = path.join(directory, "source");
        await writeFile(source, input);
        const result = await cutAudioFile(source, directory, range, signal);
        return { ...result, audio: await readFile(result.output) };
    } finally {
        await rm(directory, { recursive: true, force: true });
    }
}
