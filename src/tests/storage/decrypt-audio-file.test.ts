import {
    mkdtemp,
    readdir,
    readFile,
    rm,
    stat,
    writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// It must run on a copy of the storage, without a database or the app's settings.
vi.mock("@/db", () => {
    throw new Error("the database was loaded");
});
vi.mock("@/lib/env", () => {
    throw new Error("the app settings were loaded");
});

import { encryptSegmentedBuffer } from "@/lib/encryption/segmented";
import { decryptAudioFile } from "../../../scripts/decrypt-audio-file";

const KEY = "ab".repeat(32);
const audio = Buffer.alloc(200_000, 7);
let dir: string;
let input: string;
let output: string;

beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "decrypt-file-"));
    input = join(dir, "in.mp3");
    output = join(dir, "out.mp3");
    await writeFile(
        input,
        encryptSegmentedBuffer(audio, Buffer.from(KEY, "hex")),
    );
});
afterEach(() => rm(dir, { recursive: true, force: true }));

describe("decrypt-audio-file", () => {
    it("decrypts with the key alone, for its owner only", async () => {
        await decryptAudioFile(input, output, KEY);
        expect((await readFile(output)).equals(audio)).toBe(true);
        expect((await stat(output)).mode & 0o777).toBe(0o600);
    });

    it("decrypts an empty recording", async () => {
        await writeFile(
            input,
            encryptSegmentedBuffer(Buffer.alloc(0), Buffer.from(KEY, "hex")),
        );
        await decryptAudioFile(input, output, KEY);
        expect(await readFile(output)).toHaveLength(0);
    });

    it.each([
        ["another key", async () => "cd".repeat(32), "uses key"],
        ["no key", async () => undefined, "64 hex"],
        [
            "a shortened file",
            async () => {
                const whole = await readFile(input);
                await writeFile(input, whole.subarray(0, 100_000));
                return KEY;
            },
            "failed authentication",
        ],
        [
            "a changed file",
            async () => {
                const whole = await readFile(input);
                whole[150_000] ^= 1;
                await writeFile(input, whole);
                return KEY;
            },
            "failed authentication",
        ],
        [
            "a damaged start",
            async () => {
                const whole = await readFile(input);
                whole[0] ^= 1;
                await writeFile(input, whole);
                return KEY;
            },
            "its start is damaged",
        ],
        [
            "plaintext",
            async () => {
                await writeFile(input, audio);
                return KEY;
            },
            "not encrypted",
        ],
    ])("refuses %s and leaves no output", async (_name, prepare, message) => {
        const key = await prepare();
        await expect(decryptAudioFile(input, output, key)).rejects.toThrow(
            message,
        );
        expect(await readdir(dir)).toEqual(["in.mp3"]);
    });

    it("leaves no output when interrupted", async () => {
        await expect(
            decryptAudioFile(input, output, KEY, AbortSignal.abort()),
        ).rejects.toThrow("abort");
        expect(await readdir(dir)).toEqual(["in.mp3"]);
    });

    it("never overwrites a file, the input included", async () => {
        await writeFile(output, "mine");
        await expect(decryptAudioFile(input, output, KEY)).rejects.toThrow(
            "EEXIST",
        );
        await expect(decryptAudioFile(input, input, KEY)).rejects.toThrow(
            "EEXIST",
        );
        expect(await readFile(output, "utf8")).toBe("mine");
        expect(await readFile(input)).not.toHaveLength(0);
    });
});
