import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const secret = "a-secret-of-this-deployment-only";
const env = vi.hoisted(() => ({ BETTER_AUTH_SECRET: "" }));
vi.mock("@/lib/env", () => ({ env }));

describe("the mark of a build", () => {
    let directory: string;
    beforeEach(() => {
        vi.resetModules();
        env.BETTER_AUTH_SECRET = secret;
        directory = mkdtempSync(path.join(tmpdir(), "build-"));
        vi.spyOn(process, "cwd").mockReturnValue(directory);
    });
    afterEach(() => {
        rmSync(directory, { recursive: true });
        vi.restoreAllMocks();
        vi.unstubAllEnvs();
    });
    const load = () => import("@/lib/events/build-fingerprint");
    const built = (id: string) => {
        mkdirSync(path.join(directory, ".next"));
        writeFileSync(path.join(directory, ".next", "BUILD_ID"), `${id}\n`);
    };

    it("is the same for every process of one build and tells builds and deployments apart", async () => {
        const { fingerprintOf } = await load();
        const mark = fingerprintOf("build-1", secret);
        expect(fingerprintOf("build-1", secret)).toBe(mark);
        expect(fingerprintOf("build-2", secret)).not.toBe(mark);
        expect(fingerprintOf("build-1", "another secret")).not.toBe(mark);
        expect(mark).toMatch(/^[\w-]{22}$/);
        expect(mark).not.toContain("build");
    });

    it("comes from the build that runs", async () => {
        vi.stubEnv("NODE_ENV", "production");
        built("build-1");
        const { buildFingerprint, fingerprintOf } = await load();
        expect(buildFingerprint()).toBe(fingerprintOf("build-1", secret));
    });

    it.each([
        ["an empty build id", "", secret],
        ["no secret", "build-1", ""],
    ])("is missing with %s", async (_, id, key) => {
        vi.stubEnv("NODE_ENV", "production");
        env.BETTER_AUTH_SECRET = key;
        built(id);
        expect((await load()).buildFingerprint()).toBeNull();
    });

    it("is missing in development, and without a build id it says so once", async () => {
        built("build-1");
        expect((await load()).buildFingerprint()).toBeNull();
        vi.resetModules();
        rmSync(path.join(directory, ".next"), { recursive: true });
        vi.stubEnv("NODE_ENV", "production");
        const error = vi.spyOn(console, "error").mockImplementation(() => {});
        const { buildFingerprint } = await load();
        expect(buildFingerprint()).toBeNull();
        expect(buildFingerprint()).toBeNull();
        expect(error).toHaveBeenCalledOnce();
    });
});
