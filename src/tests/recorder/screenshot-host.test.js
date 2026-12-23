import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { screenshotCapability } from "../../../extensions/recorder/lib/screenshot-capability.js";
import { encodeScreenshot } from "../../../extensions/recorder/lib/screenshot-encode.js";
import { createScreenshotHost } from "../../../extensions/recorder/lib/screenshot-host.js";

const { admitScreenshot, storeScreenshot } = vi.hoisted(() => ({
    admitScreenshot: vi.fn(),
    storeScreenshot: vi.fn(),
}));
vi.mock("../../../extensions/recorder/lib/screenshot-store.js", () => ({
    admitScreenshot,
    storeScreenshot,
}));

const jpeg = (width = 4, height = 3) => {
    const bytes = Buffer.from(
        "ffd8ffc0000b080000000001011100ffda0008010100003f0001ffd9",
        "hex",
    );
    bytes.writeUInt16BE(height, 7);
    bytes.writeUInt16BE(width, 9);
    return `data:image/jpeg;base64,${bytes.toString("base64")}`;
};
const limits = screenshotCapability(1);
const signal = () => new AbortController().signal;
const live = () => true;
let decode;
let encode;
let bitmap;
let canvas;
let draw;
let largeBudget;

beforeEach(() => {
    draw = vi.fn();
    bitmap = { width: 4000, height: 2000, close: vi.fn() };
    decode = vi.fn(async () => bitmap);
    encode = vi.fn(async ({ type }) => new Blob(["example"], { type }));
    largeBudget = false;
    vi.stubGlobal("createImageBitmap", decode);
    vi.stubGlobal(
        "OffscreenCanvas",
        class {
            constructor(width, height) {
                Object.assign(this, { width, height });
                canvas = this;
            }
            getContext() {
                return { drawImage: draw };
            }
            convertToBlob(options) {
                return encode(options, this.width, this.height);
            }
        },
    );
    vi.stubGlobal(
        "FileReader",
        class {
            readAsDataURL(blob) {
                this.result = `data:${blob.type};base64,${canvas.width}`;
                if (largeBudget && canvas.width === 1280)
                    this.result = this.result.padEnd(7 * 1024 * 1024, "a");
                this.onload();
            }
        },
    );
    admitScreenshot.mockReset().mockResolvedValue([]);
    storeScreenshot.mockReset().mockImplementation(async ({ shot }) => shot);
});

afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    vi.useRealTimers();
});

describe("screenshot encoder", () => {
    it("decodes once and makes the stored image and both WebP preview sizes", async () => {
        const shot = await encodeScreenshot(
            jpeg(4000, 2000),
            limits.max_screenshot_bytes,
            signal(),
            live,
        );
        expect(decode).toHaveBeenCalledOnce();
        expect(draw.mock.calls.map((args) => args.slice(3))).toEqual([
            [2560, 1280],
            [320, 160],
            [1280, 640],
        ]);
        expect(shot).toMatchObject({
            width: 2560,
            height: 1280,
            small: "data:image/webp;base64,320",
            large: "data:image/webp;base64,1280",
        });
        expect(shot.blob.type).toBe("image/webp");
        expect(bitmap.close).toHaveBeenCalledOnce();
        expect(canvas.width).toBe(0);
        expect(canvas.height).toBe(0);
    });

    it.each([
        "PNG",
        "NotSupportedError",
    ])("uses JPEG only if the browser refuses WebP (%s)", async (mode) => {
        if (mode === "PNG")
            encode.mockResolvedValueOnce(
                new Blob(["example"], { type: "image/png" }),
            );
        else
            encode.mockRejectedValueOnce(new DOMException("Unsupported", mode));
        const shot = await encodeScreenshot(
            jpeg(),
            limits.max_screenshot_bytes,
            signal(),
            live,
        );
        expect(shot.blob.type).toBe("image/jpeg");
        expect(encode.mock.calls.slice(0, 2).map(([{ type }]) => type)).toEqual(
            ["image/webp", "image/jpeg"],
        );
    });

    it("tries one smaller WebP without falling back to JPEG for excessive size", async () => {
        encode.mockResolvedValue(new Blob(["example"], { type: "image/webp" }));
        await expect(
            encodeScreenshot(jpeg(), 3, signal(), live),
        ).rejects.toThrow("screenshotImageLimit");
        expect(encode.mock.calls.map(([options]) => options)).toEqual([
            { type: "image/webp", quality: 0.85 },
            { type: "image/webp", quality: 0.68 },
        ]);
        expect(bitmap.close).toHaveBeenCalledOnce();
    });

    it.each([
        jpeg(65535, 65535),
        "data:image/jpeg;base64,ZXhhbXBsZQ==",
        "data:image/jpeg;base64,".padEnd(24 * 1024 * 1024 + 1, "a"),
    ])("rejects oversized or malformed compressed frames before decoding", async (frame) => {
        await expect(
            encodeScreenshot(
                frame,
                limits.max_screenshot_bytes,
                signal(),
                live,
            ),
        ).rejects.toThrow("screenshotImageLimit");
        expect(decode).not.toHaveBeenCalled();
    });

    it("closes a bitmap when Stop happens during decode", async () => {
        const controller = new AbortController();
        decode.mockImplementationOnce(async () => {
            controller.abort();
            return bitmap;
        });
        await expect(
            encodeScreenshot(
                jpeg(),
                limits.max_screenshot_bytes,
                controller.signal,
                live,
            ),
        ).rejects.toMatchObject({ name: "AbortError" });
        expect(bitmap.close).toHaveBeenCalledOnce();
        expect(draw).not.toHaveBeenCalled();
    });
});

function audioHost() {
    const context = { currentTime: 40, state: "running" };
    const session = {
        context,
        captureId: "example-capture",
        clientRecordingId: "example-recording",
        key: {},
        pendingWrites: 0,
    };
    const host = createScreenshotHost(session, limits, live);
    host.beforeStart();
    context.currentTime = 40.004;
    host.afterStart();
    return { host, session, context };
}

describe("screenshot host clock and previews", () => {
    it("waits for actual recording start and samples the audio graph across suspension", async () => {
        const { host, context, session } = audioHost();
        const controller = new AbortController();
        await host.begin(controller);
        context.currentTime = 40.03;
        expect(() => host.mark(controller.signal)).toThrow(
            "screenshotTryAgain",
        );
        host.confirmStart();
        expect(host.mark(controller.signal).offsetMs).toBe(28);
        context.state = "suspended";
        expect(() => host.mark(controller.signal)).toThrow(
            "screenshotTryAgain",
        );
        context.state = "running";
        context.currentTime = 41.002;
        session.pendingWrites = 2;
        expect(() => host.mark(controller.signal)).toThrow(
            "screenshotUnavailable",
        );
        session.pendingWrites = 0;
        const mark = host.mark(controller.signal);
        expect(mark.offsetMs).toBe(1000);
        await expect(
            host.save(
                jpeg(),
                mark,
                new Date(mark.at + 251).toISOString(),
                controller.signal,
            ),
        ).rejects.toThrow("screenshotTryAgain");
        expect(decode).not.toHaveBeenCalled();
        expect(storeScreenshot).not.toHaveBeenCalled();
    });

    it("evicts old enlarged previews under the byte cap and clears all previews on Stop", async () => {
        const { host } = audioHost();
        host.confirmStart();
        largeBudget = true;
        const first = new AbortController();
        const second = new AbortController();
        await host.begin(first);
        let mark = host.mark(first.signal);
        const firstShot = await host.save(
            jpeg(),
            mark,
            new Date(mark.at).toISOString(),
            first.signal,
        );
        first.abort();
        admitScreenshot.mockResolvedValueOnce([firstShot]);
        await host.begin(second);
        mark = host.mark(second.signal);
        const secondShot = await host.save(
            jpeg(),
            mark,
            new Date(mark.at).toISOString(),
            second.signal,
        );
        expect(host.preview([firstShot.id], true)[0].dataUrl).toBe(
            "data:image/webp;base64,320",
        );
        expect(host.preview([secondShot.id], true)[0].dataUrl.length).toBe(
            7 * 1024 * 1024,
        );
        host.stop();
        expect(second.signal.aborted).toBe(true);
        expect(
            host
                .preview([firstShot.id, secondShot.id], false)
                .map((p) => p.dataUrl),
        ).toEqual([null, null]);
        expect(decode).toHaveBeenCalledTimes(2);
    });

    it("keeps a deleted picture's preview through Undo and expires it without another frame", async () => {
        vi.useFakeTimers();
        const { host } = audioHost();
        host.confirmStart();
        const controller = new AbortController();
        await host.begin(controller);
        const mark = host.mark(controller.signal);
        const shot = await host.save(
            jpeg(),
            mark,
            new Date(mark.at).toISOString(),
            controller.signal,
        );
        host.sync([{ ...shot, deleted: { undoUntil: Date.now() + 8000 } }]);
        await vi.advanceTimersByTimeAsync(7999);
        expect(host.preview([shot.id], false)[0].dataUrl).toContain(
            "data:image/webp;",
        );
        await vi.advanceTimersByTimeAsync(1);
        expect(host.preview([shot.id], false)[0].dataUrl).toBeNull();
        expect(decode).toHaveBeenCalledOnce();
    });

    it("keeps the previews of a picture retaken before the Undo of the first one ends", async () => {
        vi.useFakeTimers();
        const { host } = audioHost();
        host.confirmStart();
        const take = async () => {
            const controller = new AbortController();
            await host.begin(controller);
            const mark = host.mark(controller.signal);
            const at = new Date(mark.at).toISOString();
            const shot = await host.save(jpeg(), mark, at, controller.signal);
            controller.abort();
            return shot;
        };
        const shown = (shot, large = false) =>
            host.preview([shot.id], large)[0].dataUrl !== null;
        const first = await take();
        const deleted = {
            ...first,
            deleted: { undoUntil: Date.now() + 8000 },
        };
        admitScreenshot.mockResolvedValueOnce([deleted]);
        const second = await take();
        // The worker read this list before the second picture was stored.
        host.sync([deleted]);
        await vi.advanceTimersByTimeAsync(8000);
        expect(shown(first)).toBe(false);
        expect(shown(second)).toBe(true);
        expect(shown(second, true)).toBe(true);
        host.sync([second]);
        expect(shown(second)).toBe(true);
        host.sync([]);
        expect(shown(second)).toBe(false);
    });
});
