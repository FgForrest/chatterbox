"use client";

import { useEffect } from "react";

/** Input types that hold no text a person composes. A date is saved when it is picked. */
const NOT_TEXT = new Set([
    "button",
    "checkbox",
    "color",
    "date",
    "datetime-local",
    "file",
    "hidden",
    "image",
    "month",
    "radio",
    "range",
    "reset",
    "search",
    "submit",
    "time",
    "week",
]);
/** A visible page is left alone for this long after a key or a click. */
const PAUSE_MS = 10_000;
/** And for this long while the cursor is in a text field. */
const WRITING_PAUSE_MS = 60_000;

let running = 0;
let lastInput = Number.NEGATIVE_INFINITY;
const typedInto = new Set<HTMLElement>();
const savingThemselves = new WeakSet<EventTarget>();

/** Mark work that a page reload would break off. Call the result when it is done. */
export function startWork(): () => void {
    let active = true;
    running++;
    return () => {
        if (active) running--;
        active = false;
    };
}

/** Mark work for as long as `active` holds. */
export function useWorkInProgress(active: boolean): void {
    useEffect(() => (active ? startWork() : undefined), [active]);
}

/** Leave a field out that saves while it stays filled and marks its unsaved text with `startWork`. */
export function fieldSavesItself(field: HTMLElement): void {
    savingThemselves.add(field);
    typedInto.delete(field);
}

function isTextField(target: EventTarget | null): target is HTMLElement {
    return (
        target instanceof HTMLTextAreaElement ||
        (target instanceof HTMLInputElement && !NOT_TEXT.has(target.type)) ||
        (target instanceof HTMLElement && target.isContentEditable)
    );
}

/** Remember when a person uses the page and which text fields they type into. */
export function watchPerson(): () => void {
    const onUse = () => {
        lastInput = Date.now();
    };
    const onInput = ({ target }: Event) => {
        onUse();
        if (isTextField(target) && !savingThemselves.has(target))
            typedInto.add(target);
    };
    document.addEventListener("keydown", onUse, true);
    document.addEventListener("pointerdown", onUse, true);
    document.addEventListener("input", onInput, true);
    return () => {
        document.removeEventListener("keydown", onUse, true);
        document.removeEventListener("pointerdown", onUse, true);
        document.removeEventListener("input", onInput, true);
    };
}

/** A field counts until it is emptied or leaves the page. Asking once too often is safe. */
function hasTypedText(): boolean {
    for (const field of typedInto) {
        if (!field.isConnected) {
            typedInto.delete(field);
            continue;
        }
        const text = "value" in field ? field.value : field.textContent;
        if (typeof text === "string" && text.trim()) return true;
    }
    return false;
}

/** Work that a page reload would lose: typed text, uploads, writes on their way. */
export function unsavedWork(): boolean {
    return running > 0 || hasTypedText();
}

/** Whether a person would notice a reload: work, an open dialog, playback, or their hands on it. */
export function workInProgress(): boolean {
    if (
        unsavedWork() ||
        document.querySelector(
            '[role="dialog"][data-state="open"], [role="alertdialog"][data-state="open"]',
        ) ||
        [...document.querySelectorAll<HTMLMediaElement>("audio, video")].some(
            (media) => !media.paused,
        )
    )
        return true;
    if (document.visibilityState === "hidden") return false;
    const pause = isTextField(document.activeElement)
        ? WRITING_PAUSE_MS
        : PAUSE_MS;
    return Date.now() - lastInput < pause;
}
