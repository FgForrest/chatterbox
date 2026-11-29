import { describe, expect, it, vi } from "vitest";
import { audioSearchVersion } from "@/db/queries/item-content-versions";

vi.mock("@/db", () => ({ db: {} }));

const riffado = {
    version: { transcriptionId: "riffado", revision: 3 },
    readText: "Opening words, corrected.",
};
const plaud = { version: { transcriptionId: "plaud", revision: 1 } };
const summaries = ["summary:2"];

describe("audioSearchVersion", () => {
    const base = audioSearchVersion([riffado, plaud], summaries);

    it("ignores the order of the variants", () => {
        expect(audioSearchVersion([plaud, riffado], summaries)).toBe(base);
    });

    it("changes when a confirmed correction changes the read text", () => {
        expect(
            audioSearchVersion(
                [
                    { ...riffado, readText: "Opening words, corrected again." },
                    plaud,
                ],
                summaries,
            ),
        ).not.toBe(base);
    });

    it("changes when the last correction is removed", () => {
        expect(
            audioSearchVersion(
                [{ version: riffado.version }, plaud],
                summaries,
            ),
        ).not.toBe(base);
    });

    it("changes with a new transcript revision", () => {
        expect(
            audioSearchVersion(
                [
                    {
                        ...riffado,
                        version: { transcriptionId: "riffado", revision: 4 },
                    },
                    plaud,
                ],
                summaries,
            ),
        ).not.toBe(base);
    });

    it("changes with a new summary revision", () => {
        expect(audioSearchVersion([riffado, plaud], ["summary:3"])).not.toBe(
            base,
        );
    });

    it("treats a recording without transcripts and summaries as one version", () => {
        expect(audioSearchVersion(undefined, undefined)).toBe(
            audioSearchVersion([], []),
        );
    });
});
