import { describe, expect, it } from "vitest";
import { screenshotFilePath } from "@/lib/recordings/screenshot-metadata";

describe("screenshotFilePath", () => {
    it.each([
        [3, 724_900, "image/jpeg", "screenshots/03-12m04s.jpg"],
        [1, 0, "image/webp", "screenshots/01-00m00s.webp"],
        [128, 6_300_000, "image/jpeg", "screenshots/128-105m00s.jpg"],
    ] as const)("names screenshot %i at %i ms (%s) %s", (ordinal, offsetMs, mimeType, file) => {
        expect(screenshotFilePath({ ordinal, offsetMs, mimeType })).toBe(file);
    });
});
