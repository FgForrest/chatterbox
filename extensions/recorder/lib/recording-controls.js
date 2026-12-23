import "./recording-levels.js";
import "./recording-stop.js";
import { createAgendaCard } from "../lib/agenda-card.js";
import { agendaFolder, supportsAgendas } from "../lib/agendas.js";
import { mountConnectionNotice } from "../lib/connection-notice.js";
import { STATE } from "../lib/constants.js";
import { localizeDocument, t } from "../lib/i18n.js";
import { bindMeetingPromptOffer } from "../lib/meeting-prompt-ui.js";
import { meetingRoom } from "../lib/meeting-room.js";
import { meetingTarget } from "../lib/meeting-target.js";
import { microphonePermission } from "../lib/microphone.js";
import { originOf } from "../lib/pairing.js";
import { detectMeetingPlatform } from "../lib/platforms.js";
import { roomPairingChanged, roomRecorderClock, supportsRoomRecorders } from "../lib/room-recorders.js";
import { recordingStartPath, sealedRecipient } from "../lib/sealed-recording.js";
import { formatBufferedBytes, screenshotHoldText, screenshotOutcomeText } from "../lib/pending-recordings.js";
import { canLeaveScreenshotsOut } from "../lib/screenshot-upload.js";
import { canOverrideRecordingFolder, isWaitingForUpload, recordingFolderLabel, startRecordingFolder } from "../lib/upload-state.js";
import {
    customNoticeText,
    effectivePlatformModes,
    getSettings,
    saveSettings,
} from "../lib/settings.js";

import {
    createFolderField,
    createRecordingFolder,
} from "../generated/folders.js";
import { createNextMeetingCard } from "../lib/next-meeting-card.js";

const { dbToWidth } = globalThis.recorderLevels;

/** Mount one recording widget body in the popup or agenda panel. */
export async function mountRecordingControls(
    root,
    {
        variant = "popup",
        tabId,
        agendaChoice = () => ({}),
        onState = () => {},
        onTab = () => {},
        onRoomRecorders = () => {},
        idleNotice,
        beforeAction = async () => {},
        onConnection = () => {},
    } = {},
) {
    if (!root.querySelector("#view-idle")) {
        const response = await fetch(chrome.runtime.getURL("popup/popup.html"));
        const parsed = new DOMParser().parseFromString(
            await response.text(),
            "text/html",
        );
        for (const script of parsed.querySelectorAll("script")) script.remove();
        root.replaceChildren(
            ...Array.from(parsed.body.childNodes).map((node) =>
                document.importNode(node, true),
            ),
        );
    }
    if (variant === "panel") root.querySelector("header").hidden = true;
    const views = {
        connect: root.querySelector("#" + "view-connect"),
        unpaired: root.querySelector("#" + "view-unpaired"),
        idle: root.querySelector("#" + "view-idle"),
        recording: root.querySelector("#" + "view-recording"),
        finalizing: root.querySelector("#" + "view-finalizing"),
        completed: root.querySelector("#" + "view-completed"),
        error: root.querySelector("#" + "view-error"),
    };

    if (idleNotice) views.idle.querySelector("#idle-hint").before(idleNotice);

    localizeDocument();

    const el = (id) => root.querySelector("#" + id);

    let elapsedTimer;
    let finalizationTimer;
    let renderVersion = 0;
    let tabVersion = 0;
    let currentSessionId = null;
    let currentCaptureId = null;
    let currentRecoverablePrefix = null;
    let currentTab = null;
    let currentPlatform = null;
    let currentState = { state: STATE.idle };
    let meetingCard;
    let unavailable = false;
    let canRecordOffline = false;
    let roomWatchVersion = 0;
    let roomContext;
    let roomPoll;
    let namesExpire;
    let visibleRoomNames = "[]";
    const notice = mountConnectionNotice(views.connect, {
        onConnection(connection) {
            const previous = unavailable;
            unavailable = Boolean(connection && connection.state !== "ok");
            onConnection(unavailable);
            if (previous !== unavailable) void render(currentState);
        },
    });
    function labelIcon(button, label, title = label) {
        button.setAttribute("aria-label", label);
        button.title = title;
    }

    const stop = el("stop");
    labelIcon(stop, t("stopSave"));
    let stopError;
    const recordingStop = globalThis.recorderRecordingStop.bindRecordingStop(stop, {
        t, send: sendMessage, primaryClass: "danger", logoSrc: "../icons/icon-48.png",
        onRequest() {
            if (stopError) stopError.hidden = true;
            if (!unavailable) void beforeAction().catch(() => {});
        },
        onStopped() {
            if (recordingStrip) root.scrollIntoView({ block: "nearest" });
        },
        onError(error) {
            if (!stopError) {
                stopError = document.createElement("p");
                stopError.className = "error stop-error";
                stopError.setAttribute("role", "status");
                stop.after(stopError);
            }
            stopError.textContent = error.message;
            stopError.hidden = false;
            if (recordingStrip) stop.parentElement.scrollIntoView({ block: "nearest" });
        },
    });

    const screenshots = el("screenshots");
    const camera = el("take-screenshot");
    const strip = el("screenshot-strip");
    const undos = el("screenshot-undos");
    const preview = el("screenshot-preview");
    const previewImage = el("screenshot-preview-image");
    let screenshotView;
    let undoTimer;
    let screenshotErrorTimer;
    let openPreviewId;
    let previewRequest = 0;
    let screenshotViewClosed = false;
    let scrollCapture;
    let commands = [];
    let shortcutControls;
    const screenshotStopStatus = el("screenshot-stop-status");
    const retryPictures = el("retry-screenshots");
    const saveWithout = el("save-without-screenshots");
    const discardPictures = el("discard-screenshots");

    strip.setAttribute("aria-label", t("screenshotsTitle"));
    labelIcon(el("close-screenshot-preview"), t("screenshotClosePreview"));

    function assignedScreenshotShortcut() {
        return shortcutControls?.shortcut ?? commands.find(command => command.name === "take-screenshot")?.shortcut ?? "";
    }

    function renderShortcuts(settings) {
        const supported = settings.serverDefaults?.screenshots === 1;
        const showShortcuts = variant === "panel" || currentState.state === STATE.idle;
        el("recording-shortcuts").hidden = !showShortcuts;
        if (showShortcuts) {
            const toggle = commands.find(command => command.name === "toggle-recording")?.shortcut || t("notSet");
            el("recording-shortcut-text").textContent = supported
                ? t("recordingShortcuts", [toggle, assignedScreenshotShortcut() || t("notSet")])
                : t("recordingShortcut", toggle);
        }
        const shortcut = assignedScreenshotShortcut();
        labelIcon(camera, t("screenshotTake"), shortcut ? t("screenshotTakeWithShortcut", shortcut) : t("screenshotTake"));
        recordingStrip?.label();
    }

    function openShortcuts() {
        void chrome.tabs.create({ url: shortcutControls?.shortcutsUrl ?? "chrome://extensions/shortcuts" });
    }
    el("change-recording-shortcuts").addEventListener("click", openShortcuts);
    el("screenshot-error-shortcuts").addEventListener("click", openShortcuts);
    el("screenshot-show-tab").addEventListener("click", async () => {
        try {
            const tab = await chrome.tabs.update(currentState.tabId, { active: true });
            if (tab?.windowId != null) await chrome.windows.update(tab.windowId, { focused: true });
            showScreenshotError();
        } catch {
            showScreenshotError({ error: t("screenshotWrongTab"), code: "screenshotWrongTab" });
        }
    });

    function showScreenshotError(reply) {
        clearTimeout(screenshotErrorTimer);
        const error = reply?.error ?? "";
        el("screenshot-error").hidden = !reply;
        el("screenshot-error-text").textContent = error;
        if (error) el("screenshot-announcement").textContent = error;
        el("screenshot-error-shortcuts").hidden = reply?.code !== "screenshotNeedsInvoke" ||
            (Boolean(assignedScreenshotShortcut()) && reply.error !== t("screenshotNeedsShortcut"));
        el("screenshot-show-tab").hidden = reply?.code !== "screenshotWrongTab";
        // An error with a button stays, so there is time to use it.
        if (error && el("screenshot-error-shortcuts").hidden && el("screenshot-show-tab").hidden) {
            screenshotErrorTimer = setTimeout(showScreenshotError, 8000);
        }
    }

    async function screenshotCommand(captureId, type, fields = {}) {
        const reply = await sendMessage({ type, captureId, ...fields }).catch(() => null);
        return reply ?? { ok: false, error: t(type === "take-screenshot" ? "screenshotTryAgain" : "screenshotActionFailed") };
    }

    async function takeScreenshot(event, fromStrip = false) {
        const view = screenshotView;
        if (!event.isTrusted || !view || camera.disabled) return;
        const request = screenshotCommand(view.captureId, "take-screenshot", {
            gesture: true, ...(variant === "popup" ? { tabId: currentTab?.id } : {}),
        });
        showScreenshotError();
        const reply = await request;
        if (screenshotView !== view || reply.ok) return;
        showScreenshotError(reply);
        if (fromStrip) screenshots.scrollIntoView({ block: "nearest" });
    }
    camera.addEventListener("click", (event) => takeScreenshot(event));

    const recordingStrip = variant === "panel" ? createRecordingStrip() : null;

    function createRecordingStrip() {
        const node = (tag, className) => {
            const element = document.createElement(tag);
            element.className = className;
            return element;
        };
        const strip = node("div", "recording-strip");
        strip.setAttribute("role", "group");
        strip.setAttribute("aria-label", t("recording"));
        strip.setAttribute("inert", "");
        const status = node("div", "status");
        const dot = node("span", "dot");
        dot.setAttribute("aria-hidden", "true");
        const time = node("span", "recording-strip-time");
        status.append(dot, time);
        const shot = node("button", "recording-strip-camera");
        shot.type = "button";
        const count = node("span", "recording-strip-count");
        count.id = "recording-strip-count";
        shot.setAttribute("aria-describedby", count.id);
        shot.append(camera.querySelector("svg").cloneNode(true), count);
        shot.addEventListener("click", (event) => takeScreenshot(event, true));
        // The levels stand between the camera and Stop, as in the pill.
        const levels = node("div", "recording-strip-levels");
        levels.setAttribute("aria-hidden", "true");
        const bars = ["you", "others"].map((key) => {
            const level = node("span", "recording-strip-level");
            const bar = node("span", "bar");
            const fill = node("span", "recording-strip-fill");
            bar.append(fill);
            const name = node("span", "");
            name.textContent = t(key);
            level.append(name, bar);
            levels.append(level);
            return fill;
        });
        // Between the levels and Stop: when it appears only the levels shrink, the camera and Stop stay in place.
        const warning = node("button", "recording-icon recording-strip-warning");
        warning.type = "button";
        warning.hidden = true;
        warning.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m21.73 18-8-14a2 2 0 0 0-3.48 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3"/><path d="M12 9v4"/><path d="M12 17h.01"/></svg>';
        let warningTarget;
        // The text of the warning takes the focus: Stop is the wrong place for a second press of Enter or Space.
        function focusWarning() {
            warningTarget.tabIndex = -1;
            warningTarget.focus({ preventScroll: true });
        }
        warning.addEventListener("click", () => {
            focusWarning();
            warningTarget.scrollIntoView({ block: "nearest" });
        });
        const halt = node("button", "recording-icon recording-strip-stop");
        halt.type = "button";
        const square = node("span", "");
        square.setAttribute("aria-hidden", "true");
        halt.append(square);
        labelIcon(halt, t("stopSave"));
        halt.addEventListener("click", () => recordingStop.request({}, halt));
        recordingStop.link(halt);
        strip.append(status, shot, levels, warning, halt);
        root.before(strip);

        const row = stop.parentElement;
        const page = document.documentElement;
        const observer = typeof IntersectionObserver === "function" ? new IntersectionObserver(update) : null;
        observer?.observe(row);
        function update() {
            // Measured here, not taken from the observer: it reports no crossing when the view appears already scrolled away.
            const box = row.getBoundingClientRect();
            const on = !views.recording.hidden && box.height > 0 && box.bottom <= 0;
            if (on) {
                page.style.setProperty("--recording-strip-height", `${strip.offsetHeight}px`);
            } else if (strip.contains(document.activeElement)) {
                if (document.activeElement === warning) focusWarning();
                else (document.activeElement === shot ? camera : stop).focus({ preventScroll: true });
            }
            page.classList.toggle("recording-strip-on", on);
            strip.toggleAttribute("inert", !on);
        }
        return {
            update,
            destroy() {
                observer?.disconnect();
                strip.remove();
                page.classList.remove("recording-strip-on");
                page.style.removeProperty("--recording-strip-height");
            },
            label() {
                labelIcon(shot, camera.getAttribute("aria-label") ?? "", camera.title);
            },
            time(value) {
                time.textContent = value;
            },
            levels(widths) {
                for (const [index, width] of widths.entries()) bars[index].style.width = width;
            },
            warnings(shown) {
                warning.hidden = !shown.length;
                if (!shown.length) return;
                warningTarget = shown[0].element;
                labelIcon(warning, t("recordingStripWarning", shown.map(({ text }) => text).join(" ")));
            },
            screenshots(kept, hidden) {
                count.textContent = kept;
                shot.hidden = hidden;
            },
        };
    }

    function screenshotTime(tile) {
        const seconds = Math.floor(tile.offsetMs / 1000);
        return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
    }

    function closeScreenshotPreview() {
        previewRequest++;
        openPreviewId = undefined;
        if (preview.open) preview.close();
        previewImage.replaceChildren();
    }
    preview.addEventListener("click", closeScreenshotPreview);
    preview.addEventListener("cancel", (event) => {
        event.preventDefault();
        closeScreenshotPreview();
    });

    async function openScreenshotPreview(view, tile) {
        const request = ++previewRequest;
        openPreviewId = tile.id;
        el("screenshot-preview-title").textContent = t("screenshotAt", screenshotTime(tile));
        previewImage.textContent = t("screenshotPreviewLoading");
        if (!preview.open) preview.showModal();
        let dataUrl = view.large?.dataUrl;
        if (view.large?.id !== tile.id) {
            const reply = await screenshotCommand(view.captureId, "get-screenshot-preview", { id: tile.id });
            if (screenshotView !== view || previewRequest !== request) return;
            dataUrl = reply.previews?.find(image => image.id === tile.id)?.dataUrl;
            if (dataUrl) view.large = { id: tile.id, dataUrl };
            else previewImage.textContent = reply.error ?? t("screenshotPreviewUnavailable");
        }
        if (dataUrl) {
            const image = document.createElement("img");
            image.alt = el("screenshot-preview-title").textContent;
            image.src = dataUrl;
            previewImage.replaceChildren(image);
        }
    }

    async function editScreenshot(view, tile, restore) {
        showScreenshotError();
        const reply = await screenshotCommand(view.captureId, restore ? "restore-screenshot" : "delete-screenshot", {
            id: tile.id, ...(restore ? { generation: tile.generation } : {}),
        });
        if (screenshotView === view && !reply.ok) showScreenshotError(reply);
    }

    function makeTile(view, tile) {
        const item = document.createElement("div");
        item.className = "screenshot-tile";
        item.dataset.id = tile.id;
        item.setAttribute("role", "listitem");
        const open = document.createElement("button");
        open.type = "button";
        open.className = "screenshot-open";
        open.addEventListener("click", () => void openScreenshotPreview(view, tile));
        const stamp = document.createElement("span");
        stamp.className = "screenshot-time";
        stamp.textContent = screenshotTime(tile);
        open.append(stamp);
        const remove = document.createElement("button");
        remove.type = "button";
        remove.className = "recording-icon screenshot-delete";
        remove.textContent = "×";
        labelIcon(remove, t("screenshotDeleteAt", stamp.textContent));
        remove.addEventListener("click", () => void editScreenshot(view, tile, false));
        item.addEventListener("keydown", (event) => {
            if (event.key === "Delete") {
                event.preventDefault();
                if (!event.repeat) void editScreenshot(view, tile, false);
            } else if (event.key === "ArrowLeft" || event.key === "ArrowRight") {
                event.preventDefault();
                const next = event.key === "ArrowLeft" ? item.previousElementSibling : item.nextElementSibling;
                next?.querySelector(".screenshot-open").focus();
            }
        });
        item.append(open, remove);
        return item;
    }

    function paintTile(item, dataUrl) {
        const button = item.firstElementChild;
        const stamp = button.lastElementChild.textContent;
        const image = button.querySelector("img");
        const label = t("screenshotAt", stamp);
        labelIcon(button, label, dataUrl ? label : t("screenshotPreviewUnavailable"));
        if (dataUrl && !image) {
            const thumbnail = document.createElement("img");
            thumbnail.alt = "";
            thumbnail.src = dataUrl;
            button.prepend(thumbnail);
        }
    }

    async function requestPreviews(view, tiles) {
        if (view.loading) return;
        const rows = tiles.filter(tile => !tile.generation || tile.undoUntil > Date.now());
        let offset = rows.findIndex(tile => !view.small.has(tile.id));
        if (offset < 0) return;
        view.loading = true;
        let next;
        try {
            do {
                const reply = await screenshotCommand(view.captureId, "get-screenshot-previews", { offset });
                if (screenshotView !== view || !reply.ok) return;
                for (const { id, dataUrl } of reply.previews) {
                    if (!view.tiles.some(tile => tile.id === id && (!tile.generation || tile.undoUntil > Date.now()))) continue;
                    view.small.set(id, dataUrl);
                    const item = view.items.get(id);
                    if (item) paintTile(item, dataUrl);
                }
                next = reply.nextOffset;
                if (!(next > offset)) break;
                offset = rows.findIndex((tile, index) => index >= next && !view.small.has(tile.id));
            } while (offset >= 0);
        } finally {
            view.loading = false;
            if (screenshotView === view && view.tiles !== tiles) void requestPreviews(view, view.tiles);
        }
    }

    function renderUndos(view) {
        clearTimeout(undoTimer);
        const now = Date.now();
        const deleted = view.tiles.filter(tile => tile.undoUntil > now);
        for (const row of [...undos.children]) {
            if (!deleted.some(tile => tile.generation === row.dataset.generation)) {
                if (row.contains(document.activeElement)) (strip.querySelector(".screenshot-open") ?? camera).focus();
                row.remove();
            }
        }
        for (const tile of deleted) {
            if ([...undos.children].some(row => row.dataset.generation === tile.generation)) continue;
            const row = document.createElement("p");
            row.className = "screenshot-undo";
            row.dataset.generation = tile.generation;
            const restore = document.createElement("button");
            restore.type = "button";
            restore.className = "link";
            restore.textContent = t("undo");
            restore.addEventListener("click", () => void editScreenshot(view, tile, true));
            row.append(t("screenshotDeleted", screenshotTime(tile)), " · ", restore);
            undos.append(row);
        }
        if (deleted.length) undoTimer = setTimeout(() => renderUndos(view), Math.min(...deleted.map(tile => tile.undoUntil)) - now);
    }

    function clearScreenshotView() {
        if (!screenshotView) return;
        screenshotView.small.clear();
        screenshotView.items.clear();
        screenshotView.large = null;
        screenshotView = undefined;
        clearTimeout(undoTimer);
        closeScreenshotPreview();
        strip.replaceChildren();
        undos.replaceChildren();
        showScreenshotError();
        el("screenshot-announcement").textContent = "";
    }

    function renderScreenshots(state) {
        const eligible = !screenshotViewClosed && state.screenshotEligible === true && state.captureMode === "tab" &&
            !state.stopped && !state.captureStopping && Boolean(state.captureId);
        screenshots.hidden = !eligible;
        recordingStrip?.screenshots(String(state.screenshots?.kept ?? 0), !eligible);
        if (!eligible || screenshotView?.captureId !== state.captureId) clearScreenshotView();
        if (!eligible) return;
        const tiles = state.screenshots?.tiles ?? [];
        screenshotView ??= { captureId: state.captureId, tiles, small: new Map(), items: new Map() };
        const view = screenshotView;
        const before = view.tiles;
        view.tiles = tiles;
        const kept = tiles.filter(tile => !tile.generation);
        const active = document.activeElement?.closest(".screenshot-tile");
        const activeUndo = document.activeElement?.closest(".screenshot-undo");
        const focusedIndex = [...strip.children].indexOf(active);
        const restored = activeUndo && before.find(tile => tile.generation === activeUndo.dataset.generation);
        if (openPreviewId && !kept.some(tile => tile.id === openPreviewId)) closeScreenshotPreview();
        for (const [id, item] of view.items) {
            if (!kept.some(tile => tile.id === id)) {
                item.remove();
                view.items.delete(id);
            }
        }
        for (const id of view.small.keys()) {
            if (!tiles.some(tile => tile.id === id)) view.small.delete(id);
        }
        if (view.large && !tiles.some(tile => tile.id === view.large.id)) view.large = null;
        kept.forEach((tile, index) => {
            let item = view.items.get(tile.id);
            if (!item) {
                item = makeTile(view, tile);
                view.items.set(tile.id, item);
                paintTile(item, view.small.get(tile.id));
            }
            if (strip.children[index] !== item) strip.insertBefore(item, strip.children[index] ?? null);
        });
        el("screenshots-count").textContent = String(state.screenshots?.kept ?? 0);
        strip.hidden = !kept.length;
        el("screenshots-empty").hidden = Boolean(kept.length);
        if (focusedIndex >= 0 && !active.isConnected) {
            (strip.children[Math.min(focusedIndex, kept.length - 1)]?.firstElementChild ?? camera).focus();
        }
        if (restored && view.items.has(restored.id)) view.items.get(restored.id).firstElementChild.focus();
        const deleted = tiles.find(tile => tile.generation && before.some(previous => previous.id === tile.id && !previous.generation));
        const added = kept.find(tile => !before.some(previous => previous.id === tile.id));
        if (added) showScreenshotError();
        if (deleted || added) {
            el("screenshot-announcement").textContent = deleted
                ? t("screenshotDeleted", screenshotTime(deleted)) : t("screenshotTaken", screenshotTime(added));
        }
        renderUndos(view);
        void requestPreviews(view, tiles);
    }

    function scrollToScreenshots() {
        if (scrollCapture && scrollCapture === currentState.captureId &&
            !screenshots.hidden && !views.recording.hidden) {
            scrollCapture = undefined;
            screenshots.scrollIntoView({ block: "nearest" });
            camera.focus({ preventScroll: true });
        }
    }

    function renderScreenshotStop(state, view) {
        const shots = state.screenshots;
        const outcome = view === "completed" ? shots?.outcome : null;
        const hold = view === "finalizing" ? shots?.waiting : null;
        const waiting = Boolean(hold && (hold.count || hold.reasons.length));
        const details = outcome ? screenshotOutcomeText(outcome) : "";
        const local = Boolean(outcome?.unverified || Object.keys(outcome?.omitted ?? {}).length);
        screenshotStopStatus.hidden = !waiting && !details;
        const next = { finalizing: el("record-next"), completed: el("open-recording-with-screenshots") }[view];
        // Moving the block takes the focus from its buttons, so it moves only once.
        if (next && next.previousElementSibling !== screenshotStopStatus) next.before(screenshotStopStatus);
        let text = details;
        if (waiting) text = screenshotHoldText(hold);
        if (el("screenshot-stop-text").textContent !== text) el("screenshot-stop-text").textContent = text;
        retryPictures.hidden = !waiting || !hold.reasons.length;
        saveWithout.hidden = !waiting || !canLeaveScreenshotsOut(hold);
        discardPictures.hidden = !local;
        el("record-after-screenshots").hidden = !details;
        const saved = el("open-recording-with-screenshots");
        saved.hidden = !details || !state.recordingUrl || state.folderFilingDeferred;
        if (!saved.hidden) saved.href = state.recordingUrl;
        if (screenshotStopStatus.hidden) el("screenshot-stop-error").hidden = true;
    }

    for (const [button, type] of [[retryPictures, "retry-screenshots"], [saveWithout, "complete-without-screenshots"], [discardPictures, "discard-local-screenshots"]]) {
        button.addEventListener("click", async () => {
            const { captureId, screenshots } = currentState;
            const skipping = button === saveWithout;
            // The state can change before the button is hidden: then nothing waits any more.
            if (skipping && !screenshots?.waiting) return;
            button.disabled = true;
            el("screenshot-stop-error").hidden = true;
            const reply = await screenshotCommand(captureId, type, skipping ? { ids: screenshots.waiting.ids } : {});
            if (currentState.captureId === captureId && !reply.ok) {
                el("screenshot-stop-error").textContent = reply.error;
                el("screenshot-stop-error").hidden = false;
            }
            button.disabled = false;
        });
    }

    async function renderMicrophoneWarning(state) {
        const settings = await getSettings();
        if (!settings.dataUseAcknowledgedAt) {
            el("mic-warning").hidden = true;
            return;
        }
        const permission = await microphonePermission();
        const reminder =
            settings.dataUseAcknowledgedAt &&
            !settings.micReminderDismissed &&
            permission !== "granted";
        el("mic-warning").hidden =
            !settings.dataUseAcknowledgedAt || state.stopped || !(state.micWarning || reminder);
        el("mic-warning-text").textContent =
            state.micWarning || t("micWarning");
        el("dismiss-mic").hidden =
            !reminder || !state.withoutMicrophone || Boolean(state.micWarning);
    }

    function renderStripWarnings() {
        if (!recordingStrip) return;
        const warnings = [];
        if (!el("mic-warning").hidden) {
            const element = el("mic-warning-text");
            warnings.push({ element, text: element.textContent });
        }
        for (const id of ["offline-badge", "local-storage-warning", "source-ended-notice"]) {
            const element = el(id);
            if (!element.hidden) warnings.push({ element, text: element.textContent });
        }
        const uploadError = currentState.state === STATE.error ? currentState.error : currentState.uploadNotice;
        if (uploadError) warnings.push({ element: el("upload-status"), text: uploadError });
        recordingStrip.warnings(warnings);
    }

    function show(name) {
        for (const [key, node] of Object.entries(views)) {
            node.hidden = key !== name;
        }
        renderScreenshotStop(currentState, name);
        if (name === "connect" || name === "unpaired") el("recording-shortcuts").hidden = true;
        if (name !== "idle") folderCombobox.close();
        if (name !== "recording" && (name !== "error" || !currentState.completionFolderRefused)) recordingFolder.close();
        if (name !== "recording" && stopError) stopError.hidden = true;
        renderStripWarnings();
        recordingStrip?.update();
    }

    function sendMessage(message) {
        return chrome.runtime.sendMessage(message);
    }

    function captureMessage(type, fields = {}) {
        return sendMessage({ type, ...fields, ...(currentCaptureId ? { captureId: currentCaptureId } : {}) });
    }

    async function activeTab() {
        const id = typeof tabId === "function" ? tabId() : tabId;
        if (id != null) return chrome.tabs.get(id).catch(() => null);
        const [tab] = await chrome.tabs.query({
            active: true,
            currentWindow: true,
        });
        return tab ?? null;
    }

    function showRoomRecorders(names) {
        const visible = names.slice(0, 3);
        const list = visible.map(name => name || t("roomRecorderColleague")).join(", ");
        const overflow = names.length > visible.length ? ` +${names.length - visible.length}` : "";
        const label = names.length ? t(names.length === 1 ? "roomRecorderOne" : "roomRecorderSeveral", list + overflow) : "";
        if (label !== el("room-recorder-names").textContent) el("room-recorder-names").textContent = label;
        el("room-recorder-notice").hidden = !label;
        const named = visible.filter(Boolean);
        const signature = JSON.stringify(named);
        if (signature !== visibleRoomNames) {
            visibleRoomNames = signature;
            onRoomRecorders(named);
        }
    }

    function clearRoomRecorders() {
        roomWatchVersion++;
        if (!roomContext) return;
        roomContext = null;
        clearInterval(roomPoll);
        clearTimeout(namesExpire);
        showRoomRecorders([]);
    }

    async function refreshRoomRecorders(recheck = true) {
        const target = roomContext;
        if (!target || target.pending) return;
        target.pending = true;
        const result = await sendMessage({ type: "room-recorders", tabId: target.tabId }).catch(() => null);
        target.pending = false;
        if (roomContext !== target) return;
        clearTimeout(namesExpire);
        const remaining = (result?.expiresAt ?? 0) - roomRecorderClock();
        const names = remaining > 0 && Array.isArray(result?.names)
            ? result.names.map(name => name.trim())
            : [];
        showRoomRecorders(names);
        if (recheck && remaining <= 0 && result?.names?.length && Number.isFinite(result.expiresAt)) {
            void refreshRoomRecorders(false);
        } else if (names.length) namesExpire = setTimeout(() => {
            showRoomRecorders([]);
            void refreshRoomRecorders();
        }, remaining);
    }

    async function watchRoomRecorders() {
        const version = ++roomWatchVersion;
        const tab = currentTab;
        const room = tab?.id != null && tab.active === true ? meetingRoom(tab.url) : null;
        if (!room) {
            clearRoomRecorders();
            return;
        }
        const settings = await getSettings();
        if (version !== roomWatchVersion) return;
        if (!supportsRoomRecorders(settings)) {
            clearRoomRecorders();
            return;
        }
        if (roomContext?.tabId === tab.id && roomContext.room === room) return;
        clearRoomRecorders();
        roomContext = { tabId: tab.id, room };
        void refreshRoomRecorders();
        if (variant === "popup") roomPoll = setInterval(refreshRoomRecorders, 15_000);
    }

    function paintLevels(micDb, systemDb) {
        const widths = [dbToWidth(micDb), dbToWidth(systemDb)];
        el("mic-bar").style.width = widths[0];
        el("sys-bar").style.width = widths[1];
        recordingStrip?.levels(widths);
    }

    function formatElapsed(startedAt) {
        if (!startedAt) return "0:00";
        const seconds = Math.max(
            0,
            Math.floor((Date.now() - new Date(startedAt).getTime()) / 1000),
        );
        const m = Math.floor(seconds / 60);
        const s = String(seconds % 60).padStart(2, "0");
        return `${m}:${s}`;
    }

    let popupFolderChoice;
    let agendaFolderChoice;
    const folderCombobox = createFolderField({
        container: el("folder-row"),
        request: (params) => sendMessage({ type: "get-folders", ...params }),
        save: (folder) => {
            popupFolderChoice = folder;
            return saveSettings(folder);
        },
        saveOnRefresh: saveSettings,
        t,
    });
    const recordingFolder = createRecordingFolder({
        container: el("recording-folder-row"),
        prefix: "recording-folder",
        request: (params) => sendMessage({ type: "get-folders", ...params }),
        send: sendMessage,
        t,
    });
    const folderRow = el("recording-folder-row");
    const folderRecovery = el("folder-recovery");
    const startFolderButton = el("save-start-folder");

    let agendaCard;
    async function renderAgendaCard(settings, state) {
        const container = el("agenda-card");
        if (variant === "panel") {
            container.hidden = true;
            return;
        }
        if (!container) return;
        if (!supportsAgendas(settings)) {
            container.hidden = true;
            return;
        }
        agendaCard ??= createAgendaCard(container, {
            tab: () => currentTab,
            onFolder: (agenda) => {
                if (currentState.state === STATE.idle && !popupFolderChoice)
                    folderCombobox.reset(agendaFolder(agenda), {
                        refresh: false,
                    });
            },
        });
        await agendaCard(settings, state, unavailable);
    }

    // ---- Unpaired: connect to the current site ------------------------------

    async function renderUnpaired() {
        const origin = currentTab?.url ? originOf(currentTab.url) : null;
        const isMeeting = currentTab?.url
            ? Boolean(detectMeetingPlatform(currentTab.url))
            : false;
        if (origin && !isMeeting) {
            el("connect-origin").textContent = t("connectTo", origin);
            el("connect-status").textContent = "";
            show("connect");
        } else {
            show("unpaired");
        }
    }

    el("connect-origin").addEventListener("click", async () => {
        const origin = currentTab?.url ? originOf(currentTab.url) : null;
        if (!origin || !currentTab) return;
        await chrome.tabs.create({
            url: chrome.runtime.getURL(
                `options/options.html?origin=${encodeURIComponent(origin)}&tabId=${currentTab.id}`,
            ),
        });
        window.close();
    });

    el("connect-options").addEventListener("click", () => {
        chrome.runtime.openOptionsPage();
    });

    // ---- Idle / manual start ------------------------------------------------

    async function renderIdle(version = renderVersion) {
        const settings = await getSettings();
        if (version !== renderVersion) return;
        canRecordOffline = Boolean(sealedRecipient(settings));
        notice.update({ sealed: canRecordOffline });
        const hint = el("idle-hint");
        hint.hidden = false;
        el("start").hidden = false;
        const autoHint = el("auto-hint");
        autoHint.hidden = true;
        el("start").textContent = t("recordTabWithConsent");
        el("notice-text").textContent = customNoticeText(settings);
        el("notice-text").hidden = !el("notice-text").textContent;
        el("picker-hint").hidden = false;
        folderCombobox.reset(popupFolderChoice ?? agendaFolderChoice ?? settings, unavailable ? { refresh: false } : undefined);

        if (currentPlatform) {
            hint.textContent = t("recordThis", currentPlatform.name);
            const mode =
                effectivePlatformModes(settings)[currentPlatform.id]?.mode;
            if (mode === "off") {
                autoHint.hidden = false;
                autoHint.textContent = t("autoTip", currentPlatform.name);
            }
        } else {
            hint.textContent = t("noMeeting");
        }
        show("idle");
        void renderAgendaCard(settings, currentState);
    }

    async function startRecording(forceDesktop = false) {
        const settings = getSettings();
        const tabId = currentTab?.id;
        const target = meetingTarget(currentTab?.url);
        const platformHint = currentPlatform?.id;
        const noticeAcknowledgedAt = new Date().toISOString();
        const choice =
            variant === "panel" ? agendaChoice() : (agendaCard?.choice() ?? {});
        const button = el(forceDesktop ? "start-desktop" : "start");
        el("start").disabled = true;
        el("start-desktop").disabled = true;
        button.textContent = t(
            unavailable && !canRecordOffline ? "connectionConnecting" : forceDesktop ? "openingPicker" : "startingCapture",
            t("appNameInstrumental", t("appName")),
        );
        try {
            const startPath = recordingStartPath(await settings);
            if (!startPath.recipient) {
                await beforeAction();
                await folderCombobox.saved();
            }
            const response = await sendMessage({
                type: "start-recording",
                payload: {
                    forceDesktop,
                    tabId,
                    ...(target ? { meetingTarget: target } : {}),
                    platformHint,
                    noticeAcknowledgedAt,
                    startPath,
                    ...choice,
                    ...(popupFolderChoice ?? {}),
                },
            });
            if (response?.ok !== true) {
                if (response?.connection) return;
                throw new Error(response?.error ?? t("couldNotStart"));
            }
            if (variant === "popup") window.close();
        } catch (error) {
            el("error-text").textContent = error?.message ?? String(error);
            show("error");
        } finally {
            el("start").disabled = false;
            el("start-desktop").disabled = false;
            button.textContent = t(
                forceDesktop ? "recordAnotherSource" : "recordTabWithConsent",
            );
        }
    }
    el("start").addEventListener("click", () => startRecording());
    el("start-desktop").addEventListener("click", () => startRecording(true));

    // ---- Recording / finalizing / error --------------------------------------

    function renderUploadStatus(state, elementId = "upload-status") {
        const node = el(elementId);
        if (!node) return;
        const uploaded = state.uploaded?.length ?? 0;
        const total = state.storedParts ?? 0;
        if (!state.stopped && state.protocol === 2 && unavailable) {
            node.classList.add("local-audio");
            node.textContent = t("offlineSavedBytes", formatBufferedBytes(state.bufferedBytes ?? 0));
            return;
        }
        node.classList.remove("local-audio");
        if (!state.stopped && state.protocol === 2 && state.bufferedOffline && uploaded < total && !state.uploadNotice) {
            node.textContent = t("offlineSendingLive", [String(uploaded), String(total)]);
            return;
        }
        const progress = state.stopped
            ? t("uploadedOf", [String(uploaded), String(state.chunkCount)])
            : t("segmentsUploaded", String(uploaded));
        node.textContent = state.uploadNotice
            ? `${progress} ${state.uploadNotice}`
            : progress;
    }

    function renderFinalizing(state) {
        const total = Math.max(0, state.chunkCount ?? 0);
        const uploaded = Math.min(total, state.uploaded?.length ?? 0);
        const percent = total > 0 ? Math.round((uploaded / total) * 100) : 0;
        const processing = state.state === STATE.finalizing;
        const local = state.protocol === 2 && unavailable && !processing;
        const audioSent = !processing && Boolean(state.screenshots?.waiting) && total > 0 && uploaded === total;
        const nextRecording = el("record-next");
        if (nextRecording) nextRecording.hidden = state.protocol !== 2;
        el("finalizing-stage").hidden = local;
        let stage = processing ? "processingRecording" : "uploadingRecording";
        if (audioSent) stage = "audioSent";
        el("finalizing-stage").textContent = t(stage);
        el("finalizing-upload").hidden = processing || local || (audioSent && !state.uploadNotice);
        el("finalizing-processing").hidden = !processing;
        el("finalizing-progress").setAttribute(
            "aria-valuenow",
            String(percent),
        );
        el("finalizing-progress").setAttribute(
            "aria-label",
            t("uploadProgress"),
        );
        el("finalizing-progress-fill").style.width = `${percent}%`;
        renderUploadStatus(state, "finalizing-status");
        if (processing) {
            const uploadedStatus = t("uploadComplete", String(total));
            el("processing-status").textContent = state.uploadNotice
                ? `${uploadedStatus} ${state.uploadNotice}`
                : uploadedStatus;
            const startedAt = state.finalizingAt ?? new Date().toISOString();
            const tick = () => {
                el("processing-elapsed").textContent = t(
                    "processingElapsed",
                    formatElapsed(startedAt),
                );
            };
            tick();
            elapsedTimer = setInterval(tick, 1000);
        }
        show("finalizing");
    }

    async function render(state) {
        const version = ++renderVersion;
        if (currentState.captureId !== state.captureId) {
            shortcutControls = undefined;
            el("screenshot-stop-error").hidden = true;
        }
        currentState = state;
        renderScreenshots(state);
        const live = !state.stopped && (state.state === STATE.recording ||
            ((state.captureId || state.sessionId) && state.captureMode && state.state === STATE.error));
        recordingStop.update(state, live);
        notice.update({
            recording: live, starting: state.startConnectionError || state.connecting,
            sealed: state.protocol === 2 || (state.state === STATE.idle && canRecordOffline), stopped: state.stopped && state.state !== STATE.completed,
        });
        const badge = el("offline-badge");
        if (badge) badge.hidden = !live || !unavailable;
        const storageWarning = el("local-storage-warning");
        if (storageWarning) storageWarning.hidden = !live || !state.localStorageWarning;
        const sourceEnded = el("source-ended-notice");
        if (sourceEnded) sourceEnded.hidden = !live || !state.sourceEndedAt;
        onState(state);
        void meetingCard?.render();
        if (state.state !== STATE.idle)
            void getSettings().then((settings) =>
                renderAgendaCard(settings, state),
            );
        await renderMicrophoneWarning(state);
        if (version !== renderVersion) return;
        currentSessionId = state.sessionId;
        currentCaptureId = state.captureId ?? state.bufferId;
        currentRecoverablePrefix = state.recoverablePrefix;
        if (elapsedTimer) {
            clearInterval(elapsedTimer);
            elapsedTimer = undefined;
        }

        const settings = await getSettings();
        const paired = Boolean(settings.serverUrl && settings.hasApiKey);
        if (version !== renderVersion) return;
        void renderMeetingPromptOffer(paired).catch(() => {});
        if (!paired) {
            await renderUnpaired();
            return;
        }

        renderShortcuts(settings);
        const waitingForUpload = isWaitingForUpload(state);
        if (waitingForUpload && !finalizationTimer) {
            finalizationTimer = setInterval(() => {
                void captureMessage("check-finalization").catch(
                    () => {},
                );
            }, 5000);
        } else if (!waitingForUpload && finalizationTimer) {
            clearInterval(finalizationTimer);
            finalizationTimer = undefined;
        }

        if (live && state.state === STATE.error) state = { ...state, state: STATE.recording, uploadNotice: state.error };
        if (state.state !== STATE.error || !state.completionFolderRefused) {
            folderRecovery.hidden = true;
            if (folderRow.parentNode === folderRecovery) el("start-folder-notice").before(folderRow);
        }
        switch (state.state) {
            case STATE.recording: {
                if (state.stopped) {
                    renderFinalizing(state);
                    break;
                }
                show("recording");
                scrollToScreenshots();
                if (state.recordingFolderOverride === true && state.protocol !== 2) {
                    const settings = await getSettings();
                    if (version !== renderVersion) return;
                    if (!canOverrideRecordingFolder(state, settings)) state = { ...state, recordingFolderOverride: false };
                }
                recordingFolder.render(state, unavailable || (state.protocol === 2 && !state.sessionId) ? { refresh: false } : undefined);
                const folderNotice = el("start-folder-notice");
                const notice = state.startFolderNotice ?? "";
                if (folderNotice.textContent !== notice) folderNotice.textContent = notice;
                folderNotice.hidden = !notice;
                paintLevels(state.levels?.micDb ?? -100, state.levels?.systemDb ?? -100);
                const tick = () => {
                    const elapsed = formatElapsed(state.startedAt);
                    el("elapsed").textContent = elapsed;
                    recordingStrip?.time(elapsed);
                };
                tick();
                elapsedTimer = setInterval(tick, 1000);
                renderUploadStatus(state);
                break;
            }
            case STATE.finalizing:
                renderFinalizing(state);
                break;
            case STATE.completed:
                el("completion-check").hidden = Boolean(state.partial);
                el("completion-message").textContent = t(
                    state.partial ? "partialRecordingSent" : "recordingStored",
                );
                el("completion-agenda-notice").textContent =
                    state.agendaUnavailable ? t("agendaUnavailable") : "";
                el("completion-folder-notice").hidden = !state.folderFilingDeferred;
                el("completion-folder-notice").textContent = state.folderFilingDeferred
                    ? t("folderFilingDeferred", recordingFolderLabel(state)) : "";
                const fileRecording = el("open-unfiled-recording");
                fileRecording.hidden = !state.folderFilingDeferred;
                if (state.folderFilingDeferred) fileRecording.href = state.recordingUrl;
                show("completed");
                break;
            case STATE.awaitingPicker:
                show("idle");
                el("idle-hint").textContent = state.connecting
                    ? t("connectionConnecting", t("appNameInstrumental", t("appName")))
                    : t("waitingPicker");
                break;
            case STATE.error:
                if (state.startConnectionError) {
                    await renderIdle(version);
                    break;
                }
                show("error");
                el("retry").hidden = state.completionFolderRefused || !(state.sessionId || (state.protocol === 2 && state.captureId));
                el("discard").textContent = t(state.sessionId || state.captureId ? "discard" : "dismiss");
                el("error-text").textContent =
                    state.error ?? t("somethingWrong");
                if (state.completionFolderRefused) {
                    const settings = await getSettings();
                    if (version !== renderVersion) return;
                    folderRecovery.hidden = false;
                    startFolderButton.before(folderRow);
                    startFolderButton.hidden = state.startFolderId === undefined;
                    startFolderButton.textContent = t("saveStartFolder", recordingFolderLabel(startRecordingFolder(state)));
                    recordingFolder.render({
                        ...state, recordingFolderOverride: canOverrideRecordingFolder(state, settings),
                    }, { refresh: !unavailable });
                }
                el("partial-recovery").hidden = state.completionFolderRefused || !(state.recoverablePrefix > 0);
                if (state.recoverablePrefix > 0) {
                    el("partial-recovery-detail").textContent = t(
                        "partialRecoveryDetail",
                        [
                            String(state.recoverablePrefix),
                            String(state.chunkCount),
                        ],
                    );
                    el("partial-recovery-check").checked = false;
                    el("save-prefix").disabled = true;
                }
                break;
            default:
                await renderIdle(version);
                break;
        }
    }

    el("retry").addEventListener("click", async () => {
        const result = await captureMessage("retry-upload");
        if (result?.ok === false) {
            el("error-text").textContent =
                result.error ?? t("recoveryUnavailable");
        }
    });

    startFolderButton.addEventListener("click", async () => {
        startFolderButton.disabled = true;
        try {
            const result = await captureMessage("retry-completion-folder", { useStartFolder: true });
            if (!result?.ok) throw new Error(result?.error ?? t("folderChangeFailed"));
        } catch (error) {
            el("error-text").textContent = error.message;
        } finally {
            startFolderButton.disabled = false;
        }
    });

    el("partial-recovery-check").addEventListener("change", (event) => {
        el("save-prefix").disabled = !event.target.checked;
    });

    el("save-prefix").addEventListener("click", async () => {
        if (!el("partial-recovery-check").checked || !currentRecoverablePrefix)
            return;
        const response = await captureMessage("save-prefix", {
            chunkCount: currentRecoverablePrefix,
        });
        if (response?.ok === false)
            el("error-text").textContent = response.error;
    });

    for (const id of ["record-next", "record-after-screenshots"]) {
        el(id).addEventListener("click", () => void captureMessage("dismiss-pending-capture"));
    }
    el("discard").addEventListener("click", async () => {
        if (currentCaptureId && !currentSessionId && !window.confirm(t("discardOfflineConfirm"))) return;
        const result = await captureMessage("discard-session", {
            sessionId: currentSessionId,
        });
        if (result?.ok === false) el("error-text").textContent = result.error;
    });

    for (const id of ["open-options", "go-options"]) {
        el(id).addEventListener("click", () => {
            chrome.runtime.openOptionsPage();
        });
    }

    el("allow-mic").addEventListener("click", async () => {
        await chrome.tabs.create({
            url: chrome.runtime.getURL("options/options.html?microphone=1"),
        });
        window.close();
    });

    el("dismiss-mic").addEventListener("click", async () => {
        await saveSettings({ micReminderDismissed: true });
        await renderMicrophoneWarning(currentState);
        renderStripWarnings();
        await sendMessage({ type: "reevaluate-tabs" });
    });

    const renderMeetingPromptOffer = bindMeetingPromptOffer({
        offer: el("meeting-prompt-offer"),
        enable: el("enable-meeting-prompt"),
        dismiss: el("dismiss-meeting-prompt"),
        status: el("meeting-prompt-offer-status"),
    });

    // ---- Live updates --------------------------------------------------------

    const listener = (message) => {
        if (variant === "panel" && message?.type === "scroll-to-screenshots" &&
            message.tabId === currentTab?.id) {
            scrollCapture = message.captureId;
            scrollToScreenshots();
        } else if (message?.type === "state") {
            void render(message.state);
        } else if (message?.type === "levels" &&
            (!message.captureId || message.captureId === currentState.captureId)) {
            paintLevels(message.micDb, message.systemDb);
        }
    };
    chrome.runtime.onMessage.addListener(listener);

    // Initial paint.
    await notice.ready;
    await (async () => {
        void sendMessage({ type: "reevaluate-tabs" }).catch(() => {});
        currentTab = await activeTab();
        currentPlatform = currentTab?.url
            ? detectMeetingPlatform(currentTab.url)
            : null;
        onTab(currentTab);
        void watchRoomRecorders();
        const version = renderVersion;
        const [response, shortcuts] = await Promise.all([
            sendMessage({ type: "get-state", ...(variant === "panel" ? { screenshotScroll: true } : {}) }),
            chrome.commands?.getAll().catch(() => []) ?? [],
        ]);
        commands = shortcuts;
        scrollCapture = response?.screenshotScroll?.captureId ?? scrollCapture;
        const initial = version !== renderVersion ? currentState : response?.state ?? { state: STATE.idle };
        const rendered = render(initial);
        if (response?.state?.captureId === initial.captureId) shortcutControls = response?.screenshotControls;
        await rendered;
    })();

    meetingCard = createNextMeetingCard(
        el("next-meeting-card"),
        () => currentTab,
        { popup: variant === "popup", state: () => currentState },
    );
    if (variant === "panel") el("view-idle").prepend(el("next-meeting-card"));
    const tabUpdated = (id, change, tab) => {
        if (id !== currentTab?.id) return;
        if (change.status === "loading") clearRoomRecorders();
        if (!change.url && change.status !== "complete") return;
        tabVersion++;
        if (change.url) clearRoomRecorders();
        currentTab = tab;
        currentPlatform = detectMeetingPlatform(tab.url);
        if (change.url) onTab(currentTab);
        void watchRoomRecorders();
        if (currentState.state === STATE.idle) void render(currentState);
        void meetingCard.render();
    };
    chrome.tabs.onUpdated?.addListener(tabUpdated);
    const tabActivated = async (info) => {
        if (info && info.windowId === currentTab?.windowId && info.tabId !== currentTab?.id) clearRoomRecorders();
        const version = ++tabVersion;
        const tab = await activeTab();
        if (version !== tabVersion) return;
        if (currentTab?.id !== tab?.id || currentTab?.url !== tab?.url || currentTab?.active !== tab?.active) {
            clearRoomRecorders();
        }
        currentTab = tab;
        currentPlatform = detectMeetingPlatform(currentTab?.url);
        onTab(currentTab);
        void watchRoomRecorders();
        if (currentState.state === STATE.idle) await render(currentState);
        else if (screenshotView) void requestPreviews(screenshotView, screenshotView.tiles);
        void meetingCard.render();
    };
    chrome.tabs.onActivated?.addListener(tabActivated);
    const tabRemoved = (id) => {
        if (id === currentTab?.id) {
            clearRoomRecorders();
            void tabActivated();
        }
    };
    chrome.tabs.onRemoved?.addListener(tabRemoved);
    const settingsChanged = (changes, area) => {
        if (area === "local" && roomPairingChanged(changes)) {
            clearRoomRecorders();
            void watchRoomRecorders();
        }
        if (
            area !== "local" ||
            !(
                changes.serverUrl ||
                changes.encryptedApiKey ||
                changes.dataUseAcknowledgedAt || changes.serverDefaults || changes.noticeText
            )
        )
            return;
        popupFolderChoice = undefined;
        folderCombobox.reset({}, { clear: true, refresh: false });
        void render(currentState);
    };
    chrome.storage.onChanged.addListener(settingsChanged);
    const refreshShortcuts = async () => {
        const [available, settings] = await Promise.all([chrome.commands?.getAll().catch(() => []) ?? [], getSettings()]);
        commands = available;
        shortcutControls = undefined;
        if (settings.hasApiKey && settings.serverUrl) renderShortcuts(settings);
    };
    window.addEventListener("focus", refreshShortcuts);
    const closeScreenshots = () => {
        screenshotViewClosed = true;
        clearScreenshotView();
    };
    window.addEventListener("pagehide", closeScreenshots, { once: true });
    return {
        render,
        refreshTab: tabActivated,
        refreshMeeting: () => meetingCard.render(),
        refreshRoomRecorders,
        folder: (folder) => {
            agendaFolderChoice = folder;
            if (!popupFolderChoice)
                folderCombobox.reset(folder, { refresh: false });
        },
        destroy: () => {
            clearScreenshotView();
            window.removeEventListener("focus", refreshShortcuts);
            window.removeEventListener("pagehide", closeScreenshots);
            clearInterval(elapsedTimer);
            clearInterval(finalizationTimer);
            clearRoomRecorders();
            tabVersion++;
            chrome.runtime.onMessage.removeListener?.(listener);
            chrome.tabs.onUpdated?.removeListener(tabUpdated);
            chrome.tabs.onActivated?.removeListener(tabActivated);
            chrome.tabs.onRemoved?.removeListener(tabRemoved);
            chrome.storage.onChanged.removeListener?.(settingsChanged);
            notice.destroy();
            meetingCard.destroy();
            recordingStop.destroy();
            recordingStrip?.destroy();
            folderCombobox.destroy();
            recordingFolder.destroy();
        },
    };
}
