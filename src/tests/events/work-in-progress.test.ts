// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
    queueScreenshotDelete,
    SCREENSHOT_UNDO_MS,
} from "@/components/dashboard/screenshot-deletions";
import { ItemOperationQueue } from "@/components/items/item-operation-queue";
import { startBrowserTranscription } from "@/components/recordings/browser-transcriptions";
import {
    fieldSavesItself,
    startWork,
    unsavedWork,
    watchPerson,
    workInProgress,
} from "@/lib/work-in-progress";

describe("work in progress", () => {
    let stop: () => void;
    let clock = Date.now();
    beforeEach(() => {
        vi.useFakeTimers();
        // Each test starts long after the last key or click of the one before.
        clock += 3_600_000;
        vi.setSystemTime(clock);
        stop = watchPerson();
    });
    afterEach(() => {
        stop();
        document.body.innerHTML = "";
        vi.restoreAllMocks();
        vi.useRealTimers();
    });
    const type = (html: string, value: string) => {
        document.body.innerHTML = html;
        const field = document.body.firstElementChild as HTMLInputElement;
        if ("value" in field) field.value = value;
        field.dispatchEvent(new Event("input", { bubbles: true }));
        return field;
    };

    it.each([
        "<textarea></textarea>",
        '<input type="text">',
        "<input>",
    ])("counts text typed into %s until it is emptied or gone", (html) => {
        const field = type(html, "A draft");
        expect(unsavedWork()).toBe(true);
        field.value = "  ";
        expect(unsavedWork()).toBe(false);
        field.value = "A draft";
        expect(unsavedWork()).toBe(true);
        field.remove();
        expect(unsavedWork()).toBe(false);
    });

    it.each([
        '<input type="search">',
        '<input type="checkbox">',
        '<input type="date">',
    ])("ignores %s", (html) => {
        type(html, "on");
        expect(unsavedWork()).toBe(false);
    });

    it("leaves a field out that saves itself", () => {
        const field = type("<textarea></textarea>", "Saved as I type");
        expect(unsavedWork()).toBe(true);
        fieldSavesItself(field);
        field.dispatchEvent(new Event("input", { bubbles: true }));
        expect(unsavedWork()).toBe(false);
    });

    it.each([
        ["after a click", false, 10_000],
        ["with the cursor in a text field", true, 60_000],
    ])("leaves a visible page alone for a while %s", (_, focused, pause) => {
        document.body.innerHTML = "<textarea></textarea><button></button>";
        document
            .querySelector<HTMLElement>(focused ? "textarea" : "button")
            ?.focus();
        document.body.dispatchEvent(
            new Event("pointerdown", { bubbles: true }),
        );
        vi.advanceTimersByTime(pause - 1);
        expect(workInProgress()).toBe(true);
        expect(unsavedWork()).toBe(false);
        const visibility = vi.spyOn(document, "visibilityState", "get");
        visibility.mockReturnValue("hidden");
        expect(workInProgress()).toBe(false);
        visibility.mockReturnValue("visible");
        vi.advanceTimersByTime(1);
        expect(workInProgress()).toBe(false);
    });

    it("ignores text nobody typed", () => {
        document.body.innerHTML = "<textarea>Saved text</textarea>";
        expect(unsavedWork()).toBe(false);
    });

    it("counts marked work until all of it ends", () => {
        const first = startWork();
        const second = startWork();
        first();
        first();
        expect(unsavedWork()).toBe(true);
        second();
        expect(unsavedWork()).toBe(false);
    });

    it("counts a transcription in the browser and a deletion that can still be undone", () => {
        const endTranscription = startBrowserTranscription("recording");
        expect(unsavedWork()).toBe(true);
        endTranscription?.();
        expect(unsavedWork()).toBe(false);
        const undo = queueScreenshotDelete("recording", "image", {
            onDeadline: () => {},
            onDeleted: () => {},
            onFailure: () => {},
        });
        expect(unsavedWork()).toBe(true);
        undo?.();
        expect(unsavedWork()).toBe(false);
    });

    it("counts a deletion past its undo time until the server answered", async () => {
        const answer = Promise.withResolvers<Response>();
        vi.stubGlobal("fetch", () => answer.promise);
        queueScreenshotDelete("recording", "answered", {
            onDeadline: () => {},
            onDeleted: () => {},
            onFailure: () => {},
        });
        await vi.advanceTimersByTimeAsync(SCREENSHOT_UNDO_MS);
        expect(unsavedWork()).toBe(true);
        answer.resolve(new Response(null, { status: 204 }));
        await vi.advanceTimersByTimeAsync(0);
        expect(unsavedWork()).toBe(false);
        vi.unstubAllGlobals();
    });

    it("counts filing that waits for its turn until the last of it settled", async () => {
        const answers = [
            Promise.withResolvers<{ processing: null }>(),
            Promise.withResolvers<{ processing: null }>(),
        ];
        const queue = new ItemOperationQueue("item");
        const runs = answers.map(({ promise }) =>
            queue.enqueueOperation({ write: () => promise }),
        );
        expect(unsavedWork()).toBe(true);
        answers[0].resolve({ processing: null });
        await runs[0];
        expect(unsavedWork()).toBe(true);
        answers[1].resolve({ processing: null });
        await runs[1];
        expect(unsavedWork()).toBe(false);

        void queue.enqueueOperation({ write: () => new Promise(() => {}) });
        expect(unsavedWork()).toBe(true);
        queue.dispose();
        expect(unsavedWork()).toBe(false);
    });

    it("counts an open dialog and playback as interrupted, not as lost", () => {
        document.body.innerHTML =
            '<div role="dialog" data-state="open"></div><audio></audio>';
        expect(workInProgress()).toBe(true);
        expect(unsavedWork()).toBe(false);
        document.querySelector("[role=dialog]")?.remove();
        expect(workInProgress()).toBe(false);
        const audio = document.querySelector("audio");
        Object.defineProperty(audio, "paused", { value: false });
        expect(workInProgress()).toBe(true);
    });
});
