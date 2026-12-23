import { formatBufferedBytes, pendingRecordingBytes, pendingRecordingStatus, screenshotOutcomeText } from "../lib/pending-recordings.js";
import { serverUnavailable } from "../lib/server-connection.js";
import { supportsAgendas } from "../lib/agendas.js";
import {
    CAPTURE_REFUSALS_KEY,
    captureRefusalDetails,
    captureRefusalNotice,
    clearCaptureRefusals,
    readCaptureRefusals,
} from "../lib/capture-refusals.js";
import { captureAgendaTitleKey, captureHasGap, listPendingCaptures, serverSessionFor } from "../lib/capture-state.js";
import { mountConnectionNotice } from "../lib/connection-notice.js";
import { localizeDocument, t } from "../lib/i18n.js";
import { bindMeetingPromptSwitches } from "../lib/meeting-prompt-ui.js";
import {
    microphoneError,
    microphonePermission,
    requestMicrophone,
} from "../lib/microphone.js";
import {
    clearPairing,
    connectOrigin,
    grantHostAccess,
    originOf,
    storePairing,
    unregisterPairingScripts,
} from "../lib/pairing.js";
import { PENDING_PAIR_KEY, SETUP_FLOW_KEY } from "../lib/pairing-request.js";
import { PLATFORMS } from "../lib/platforms.js";
import {
    effectiveNoticeText,
    effectivePlatformModes,
    getSettings,
    saveSettings,
} from "../lib/settings.js";
import {
    findRecorderSetupTabs,
    normalizeSetupAddress,
    prepareOriginSetup,
    returnToSetupTab,
} from "../lib/setup.js";
import { SETUP_FLOW_TTL_MS } from "../lib/setup-flow.js";
import { canOverrideRecordingFolder, recordingFolderLabel, startRecordingFolder } from "../lib/upload-state.js";
import { createRecordingFolder } from "../generated/folders.js";
import {
    microphonePromptCopy,
    setupBrowserInfo,
    setupMicrophoneFailure,
} from "../lib/setup-microphone.js";

localizeDocument();
if (chrome.i18n.getUILanguage().toLowerCase().startsWith("cs")) {
    document.querySelector('a[data-i18n="privacyPolicy"]').href =
        "https://github.com/FgForrest/chatterbox/blob/dev/extensions/recorder/PRIVACY.cs.md";
}

const el = (id) => document.getElementById(id);
let dataUseConsentGranted = false;
let displayedPending = null;
let setupTarget = null;
let setupFlow = null;
let microphoneFailure = null;
let microphoneRetry = false;
let micPermission = "unknown";
let fallbackTimer;
let connecting = false;
const browserInfo = setupBrowserInfo();
const editedPlatforms = new Set();
const params = new URLSearchParams(location.search);

function requireDataUseConsent() {
    if (dataUseConsentGranted) return true;
    setStatus(el("data-use-status"), t("dataUseRequired"), false);
    el("setup-section").scrollIntoView({ behavior: "smooth" });
    return false;
}

function host(origin) {
    return origin ? new URL(origin).host : "";
}

async function loadSetupTarget() {
    const origin = originOf(params.get("origin") ?? "");
    const tabId = Number(params.get("tabId"));
    const surface = await chrome.tabs.getCurrent();
    const flow = (await chrome.storage.session.get(SETUP_FLOW_KEY))[
        SETUP_FLOW_KEY
    ];
    if (
        flow?.surfaceTabId === surface.id &&
        Date.now() - flow.createdAt >= 0 &&
        Date.now() - flow.createdAt < SETUP_FLOW_TTL_MS
    ) {
        setupFlow = flow;
    }
    if (
        origin &&
        params.has("tabId") &&
        Number.isInteger(tabId) &&
        tabId >= 0
    ) {
        setupTarget = { origin, tabId };
    } else if (setupFlow) {
        setupTarget = {
            origin: setupFlow.origin,
            tabId: setupFlow.tabId,
            typed: setupFlow.typed,
        };
    } else {
        const tabs = findRecorderSetupTabs(await chrome.tabs.query({}));
        setupTarget = tabs[0] ?? null;
        if (tabs.length > 1) {
            for (const tab of tabs) {
                const label = document.createElement("label");
                label.className = "pick";
                const radio = document.createElement("input");
                radio.type = "radio";
                radio.name = "setup-tab";
                radio.checked = tab === tabs[0];
                radio.addEventListener("change", () => {
                    setupTarget = tab;
                    renderTarget();
                });
                const name = document.createElement("span");
                name.textContent = host(tab.origin);
                const title = document.createElement("small");
                title.textContent = tab.title;
                label.append(radio, name, title);
                el("setup-tab-choices").append(label);
            }
        }
    }
    renderTarget();
}

function renderTarget() {
    const origin =
        setupTarget?.origin ?? normalizeSetupAddress(el("setup-address").value);
    el("setup-address-field").hidden = Boolean(setupTarget);
    el("setup-origin").textContent = setupTarget
        ? t("setupConnectIntro", host(origin))
        : t("setupTypeAddress");
    el("setup-connect").textContent = origin
        ? t("connectTo", host(origin))
        : t("connect");
    el("site-access-hint").textContent = setupFlow?.connected
        ? t("setupSiteGranted", host(origin))
        : t("setupSiteAccess", browserInfo.name);
    el("setup-fallback-text").textContent = t(
        setupFlow?.typed ? "setupFallbackTyped" : "setupFallback",
    );
}

function scheduleFallback() {
    clearTimeout(fallbackTimer);
    if (!setupFlow?.connected || setupFlow.completed) return;
    fallbackTimer = setTimeout(() => {
        el("setup-fallback").hidden = false;
        renderTarget();
    }, 5000);
}

el("setup-address").addEventListener("input", renderTarget);
el("setup-connect").addEventListener("click", async () => {
    if (!requireDataUseConsent() || connecting) return;
    const target = setupTarget ?? {
        origin: normalizeSetupAddress(el("setup-address").value),
        typed: true,
    };
    if (!target.origin) {
        setStatus(
            el("setup-connection-status"),
            t("invalidSetupAddress"),
            false,
        );
        return;
    }
    connecting = true;
    el("setup-connect").disabled = true;
    try {
        const prepared = prepareOriginSetup(target);
        setStatus(
            el("setup-connection-status"),
            t("setupConnecting", host(target.origin)),
            true,
        );
        setupTarget = await prepared;
        setupFlow = (await chrome.storage.session.get(SETUP_FLOW_KEY))[
            SETUP_FLOW_KEY
        ];
        setStatus(
            el("setup-connection-status"),
            t("setupWaiting", host(target.origin)),
            true,
        );
        renderTarget();
        scheduleFallback();
        await renderSetup();
    } catch (error) {
        setStatus(
            el("setup-connection-status"),
            error?.message ?? String(error),
            false,
        );
    } finally {
        connecting = false;
        el("setup-connect").disabled = false;
    }
});

async function focusSetupTab() {
    const target = setupFlow ?? setupTarget;
    if (!target) return;
    try {
        await returnToSetupTab(target.origin, target.tabId);
    } catch (error) {
        setStatus(el("setup-connection-status"), error.message, false);
    }
}
el("setup-return").addEventListener("click", focusSetupTab);
el("setup-focus").addEventListener("click", focusSetupTab);

el("accept-data-use").addEventListener("click", async () => {
    await saveSettings({ dataUseAcknowledgedAt: new Date().toISOString() });
    dataUseConsentGranted = true;
    await renderSetup();
    chrome.runtime.sendMessage({ type: "reevaluate-tabs" }).catch(() => {});
});

async function renderSetup() {
    const settings = await getSettings();
    dataUseConsentGranted = Boolean(settings.dataUseAcknowledgedAt);
    micPermission = await microphonePermission();
    if (setupFlow && Date.now() - setupFlow.createdAt >= SETUP_FLOW_TTL_MS) {
        setupFlow = null;
        clearTimeout(fallbackTimer);
        el("setup-fallback").hidden = true;
        setStatus(el("setup-connection-status"), t("setupExpired"), false);
    }
    const micAllowed = micPermission === "granted" && !microphoneFailure;
    const micDone = micAllowed || settings.microphoneSetupSkipped;
    const paired = Boolean(
        settings.serverUrl &&
            settings.hasApiKey &&
            (!setupTarget || settings.serverUrl === setupTarget.origin),
    );
    const step = !dataUseConsentGranted ? 1 : !micDone ? 2 : !paired ? 3 : 4;
    el("setup-section").hidden = step === 4;
    el("setup-ready").hidden = step !== 4;
    el("recorder-settings").hidden = step !== 4;
    el("setup-later").hidden = step === 4;
    el("manual-connection").hidden = step < 3;
    for (const [index, name] of [
        "consent",
        "microphone",
        "connect",
    ].entries()) {
        const number = index + 1;
        const done = number < step;
        const skipped = name === "microphone" && done && !micAllowed;
        el(`step-${name}`).className =
            `step ${skipped ? "skipped" : done ? "done" : number === step ? "active" : "future"}`;
        el(`step-${name}`).setAttribute?.(
            "aria-current",
            number === step ? "step" : "false",
        );
        el(`mark-${name}`).textContent = skipped
            ? "!"
            : done
              ? "✓"
              : String(number);
        el(`${name}-body`).hidden = number !== step;
        el(`${name}-summary`).hidden = !done;
    }
    el("consent-summary").textContent = t("dataUseSaved");
    el("microphone-summary").textContent = t(
        micAllowed ? "setupMicGranted" : "setupMicSkipped",
    );
    el("connect-summary").textContent = t("connected");
    el("paired-origin").textContent = t(
        "setupPaired",
        host(settings.serverUrl),
    );
    el("setup-ready-summary").textContent = t("setupReadySummary", [
        host(settings.serverUrl),
        t(micAllowed ? "setupMicGranted" : "setupMicSkipped"),
    ]);
    el("ready-grant-mic").hidden = micAllowed;
    el("setup-return").hidden = !setupFlow && !setupTarget;
    for (const radio of el("setup-tab-choices").querySelectorAll("input")) {
        radio.disabled = setupFlow?.connected === true && !setupFlow.completed;
    }
    el("setup-connect").hidden =
        setupFlow?.connected === true && !setupFlow.completed;
    if (step === 4) {
        clearTimeout(fallbackTimer);
        el("setup-fallback").hidden = true;
    }
    renderMicrophone();
}

async function renderPendingPair() {
    const pending = (await chrome.storage.session.get(PENDING_PAIR_KEY))[
        PENDING_PAIR_KEY
    ];
    displayedPending = pending;
    const origin = pending ? originOf(pending.serverUrl) : null;
    const target = setupFlow ?? (params.has("origin") ? setupTarget : null);
    const foreign =
        pending &&
        target &&
        (origin !== target.origin || pending.senderTabId !== target.tabId);
    el("confirm-pair").disabled = Boolean(foreign);
    setStatus(
        el("pending-status"),
        foreign ? t("setupProposalMismatch") : "",
        false,
    );
    el("pending-pair").hidden = !origin || !pending.apiKey;
    if (origin) {
        el("pending-origin").textContent = origin;
        el("pending-pair").scrollIntoView({ behavior: "smooth" });
    }
}

el("confirm-pair").addEventListener("click", async () => {
    if (!requireDataUseConsent()) return;
    const proposal = displayedPending;
    const origin = proposal ? originOf(proposal.serverUrl) : null;
    if (!origin || !proposal.apiKey) {
        await renderPendingPair();
        return;
    }
    const target = setupFlow ?? (params.has("origin") ? setupTarget : null);
    if (
        target &&
        (origin !== target.origin || proposal.senderTabId !== target.tabId)
    ) {
        setStatus(el("pending-status"), t("setupProposalMismatch"), false);
        return;
    }
    try {
        const access = grantHostAccess(origin);
        const pending = (await chrome.storage.session.get(PENDING_PAIR_KEY))[
            PENDING_PAIR_KEY
        ];
        const granted = await access;
        if (
            pending?.serverUrl !== proposal.serverUrl ||
            pending?.apiKey !== proposal.apiKey ||
            pending?.senderTabId !== proposal.senderTabId
        ) {
            await renderPendingPair();
            return;
        }
        if (!granted) {
            setStatus(el("pending-status"), t("serverAccessDenied"), false);
            return;
        }
        await storePairing({
            serverUrl: origin,
            apiKey: proposal.apiKey,
            allowPendingRecovery: el("allow-pending-recovery").checked,
        });
        await connectOrigin(origin);
        setupTarget = Number.isInteger(proposal.senderTabId)
            ? { origin, tabId: proposal.senderTabId }
            : null;
        setupFlow = null;
        await chrome.storage.session.remove([PENDING_PAIR_KEY, SETUP_FLOW_KEY]);
        await unregisterPairingScripts();
        await renderPendingPair();
        await restore();
        await renderSetup();
        chrome.runtime.sendMessage({ type: "reevaluate-tabs" }).catch(() => {});
    } catch (error) {
        setStatus(el("pending-status"), error?.message ?? String(error), false);
    }
});

el("reject-pair").addEventListener("click", async () => {
    await chrome.storage.session.remove(PENDING_PAIR_KEY);
    await renderPendingPair();
});

chrome.storage.onChanged.addListener((changes, area) => {
    const recording = changes.recordingState;
    if (area === "session" && recording &&
        (recording.oldValue?.state !== recording.newValue?.state ||
            recording.oldValue?.bufferId !== recording.newValue?.bufferId)) {
        void renderPendingBuffers();
    }
    if ((area === "session" && (changes.recorderPendingRevision ||
        (recording?.newValue?.stopped && recording.newValue.uploaded?.length !== recording.oldValue?.uploaded?.length))) ||
        (area === "local" && changes.serverDefaults)) schedulePendingBuffers();
    if (area === "session" && changes[PENDING_PAIR_KEY])
        void renderPendingPair();
    if (area === "session" && changes[SETUP_FLOW_KEY] && setupFlow) {
        setupFlow = changes[SETUP_FLOW_KEY].newValue ?? null;
        void renderSetup();
    }
    if (area === "local" && changes.serverDefaults) {
        void renderAgendaSettings();
        void renderServerDefaults();
    }
    if (area === "local" && changes[CAPTURE_REFUSALS_KEY]) void renderCaptureRefusals();
    if (area === "local" && (changes.encryptedApiKey || changes.serverUrl)) {
        void restore();
    }
});

function setStatus(node, message, ok) {
    node.textContent = message;
    node.className = `status ${ok ? "ok" : "err"}`;
}

el("save-connection").addEventListener("click", async () => {
    if (!requireDataUseConsent()) return;
    const serverUrl = el("server-url").value.trim().replace(/\/+$/, "");
    const apiKey = el("api-key").value.trim();
    const origin = normalizeSetupAddress(serverUrl);
    if (!origin || !apiKey) {
        setStatus(el("connection-status"), t("invalidConnection"), false);
        return;
    }
    const granted = await grantHostAccess(origin);
    if (!granted) {
        setStatus(el("connection-status"), t("accessDenied"), false);
        return;
    }
    try {
        await storePairing({
            serverUrl: origin,
            apiKey,
            allowPendingRecovery: el("allow-pending-recovery").checked,
        });
        await connectOrigin(origin);
        if (setupTarget?.origin !== origin) setupTarget = null;
        setupFlow = null;
        await chrome.storage.session.remove(SETUP_FLOW_KEY);
    } catch (error) {
        setStatus(
            el("connection-status"),
            error?.message ?? String(error),
            false,
        );
        return;
    }
    el("api-key").value = "";
    setStatus(el("connection-status"), t("connected"), true);
    await restore();
    chrome.runtime.sendMessage({ type: "reevaluate-tabs" }).catch(() => {});
});

el("disconnect").addEventListener("click", async () => {
    try {
        await clearPairing();
        setupFlow = null;
        clearTimeout(fallbackTimer);
        el("setup-fallback").hidden = true;
        setStatus(el("setup-connection-status"), "", true);
        await restore();
    } catch (error) {
        setStatus(
            el("connection-status"),
            error?.message ?? String(error),
            false,
        );
    }
});

const pendingBufferRetries = new Set();
const pendingBufferMessages = new Map();
const pendingFolderControls = [];
let pendingBufferRender = 0;
let pendingBufferTimer;

function schedulePendingBuffers() {
    pendingBufferTimer ??= setTimeout(() => {
        pendingBufferTimer = null;
        void renderPendingBuffers().catch(() => {});
    }, 500);
}


async function renderPendingBuffers() {
    const version = ++pendingBufferRender;
    const [all, settings, unavailable, stored] = await Promise.all([
        listPendingCaptures(), getSettings(), serverUnavailable(), chrome.storage.session.get("recordingState"),
    ]);
    const active = stored.recordingState;
    const pending = all.filter(({ id, meta }) => !meta?.cleanupPending && !(active?.captureId === id && !active.stopped) &&
        (!meta?.audioPublished || meta.screenshotOutcome?.unverified || Object.keys(meta.screenshotOutcome?.omitted ?? {}).length));
    const [captures, titles] = await Promise.all([
        Promise.all(pending.map(async (entry) => ({
            ...entry,
            bytes: await pendingRecordingBytes(entry.id, entry.meta ?? {}).catch(() => 0),
        }))),
        chrome.storage.session.get(pending.map(({ id }) => captureAgendaTitleKey(id))),
    ]);
    if (version !== pendingBufferRender) return;
    const list = el("pending-buffer-list");
    for (const control of pendingFolderControls.splice(0)) control.destroy();
    list.replaceChildren();
    el("pending-buffers").hidden = captures.length === 0;
    el("manual-recovery-label").hidden = captures.length === 0;
    el("pending-buffer-space").textContent = t("offlineBrowserSpace",
        formatBufferedBytes(captures.reduce((total, { bytes }) => total + bytes, 0)));
    for (const { id, meta, bytes } of captures) {
        const item = document.createElement("li");
        const model = pendingRecordingStatus(meta ?? {}, settings, unavailable);
        const folderRefused = meta?.refusal?.field === "folderId";
        const gap = captureHasGap(meta ?? {});
        const title = titles[captureAgendaTitleKey(id)];
        const agendaTitle = !model.other && title?.agendaId === meta?.agendaId ? title?.title : null;
        const localOnly = meta?.protocol === 2 && !serverSessionFor(meta, id);
        const started = Date.parse(meta?.startedAt);
        const ended = Date.parse(meta?.stoppedAt);
        const timestamp = Number.isFinite(started) ? new Date(started).toLocaleString() : t("unknown");
        const seconds = Number.isFinite(ended - started) ? Math.max(0, Math.floor((ended - started) / 1000)) : null;
        const duration = seconds === null ? t("unknown") :
            `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
        const label = document.createElement("strong");
        label.textContent = agendaTitle || timestamp;
        const info = document.createElement("p");
        info.className = "hint pending-buffer-info";
        info.textContent = [agendaTitle ? timestamp : null, duration, formatBufferedBytes(bytes),
            meta?.folderLabel ?? t("pendingDefaultFolder")].filter(Boolean).join(" · ");
        const summary = document.createElement("p");
        summary.className = model.local ? "pending-local" : "";
        summary.textContent = [gap ? t("recordingBufferGap") : model.title, model.reason, model.days && t("offlineWaitingDays", String(model.days))]
            .filter(Boolean).join(" ");
        if (meta?.audioPublished) {
            summary.textContent = [model.title, screenshotOutcomeText(meta.screenshotOutcome)].filter(Boolean).join(" ");
            const discard = document.createElement("button");
            discard.type = "button";
            discard.textContent = t("screenshotsDiscard");
            const status = document.createElement("p");
            status.setAttribute("role", "status");
            discard.addEventListener("click", async () => {
                if (pendingBufferRetries.has(id)) return;
                pendingBufferRetries.add(id);
                discard.disabled = true;
                try {
                    const reply = await chrome.runtime.sendMessage({ type: "discard-local-screenshots", captureId: id });
                    if (!reply?.ok) throw new Error(reply?.error ?? t("screenshotActionFailed"));
                    pendingBufferMessages.delete(id);
                } catch (error) {
                    pendingBufferMessages.set(id, { text: error.message, error: true });
                } finally {
                    pendingBufferRetries.delete(id);
                    await renderPendingBuffers();
                }
            });
            discard.disabled = pendingBufferRetries.has(id);
            setStatus(status, pendingBufferMessages.get(id)?.text ?? "", false);
            item.append(label, info, summary, discard, status);
            list.append(item);
            continue;
        }
        const check = document.createElement("input");
        check.type = "checkbox";
        check.setAttribute("aria-label", t("discard"));
        const retry = document.createElement("button");
        retry.type = "button";
        retry.textContent = t("retryUpload");
        const save = document.createElement("button");
        save.type = "button";
        save.textContent = t("savePlayablePrefix");
        const status = document.createElement("p");
        status.setAttribute("aria-live", "polite");
        status.setAttribute("role", "status");
        const busy = pendingBufferRetries.has(id);
        retry.disabled = busy;
        retry.hidden = model.other || folderRefused;
        save.disabled = busy;
        check.disabled = busy;
        check.hidden = localOnly;
        const message = pendingBufferMessages.get(id);
        setStatus(status, busy ? t("retryBufferRunning") : message?.text ?? "", busy || !message?.error);
        const button = document.createElement("button");
        button.type = "button";
        button.textContent = t("discard");
        button.disabled = busy || !localOnly;
        check.addEventListener("change", () => {
            button.disabled = pendingBufferRetries.has(id) || !check.checked;
        });
        async function resume(type, fields = {}) {
            if (pendingBufferRetries.has(id)) return;
            pendingBufferRetries.add(id);
            retry.disabled = true;
            save.disabled = true;
            button.disabled = true;
            check.disabled = true;
            setStatus(status, t("retryBufferRunning"), true);
            try {
                const result = await chrome.runtime.sendMessage({ type, bufferId: id, ...fields });
                pendingBufferMessages.set(id, {
                    text: result?.ok ? t("retryBufferResumed") : result?.error ?? t("somethingWrong"),
                    error: !result?.ok,
                    connection: result?.connection,
                });
            } catch (error) {
                pendingBufferMessages.set(id, { text: error?.message ?? t("somethingWrong"), error: true });
            } finally {
                pendingBufferRetries.delete(id);
                await renderPendingBuffers();
            }
        }
        retry.addEventListener("click", () => model.hold ? resume("retry-screenshots", { captureId: id }) : resume("retry-buffer"));
        save.addEventListener("click", () => {
            if (window.confirm(t("savePlayablePrefixConfirm"))) return resume("save-buffer-prefix");
        });
        button.addEventListener("click", async () => {
            if (localOnly && !window.confirm(t("discardOfflineConfirm"))) return;
            const discardStatus = el("pending-discard-status");
            setStatus(discardStatus, "", true);
            try {
                const result = await chrome.runtime.sendMessage({ type: "discard-buffer", bufferId: id });
                if (result?.ok) await renderPendingBuffers();
                else setStatus(discardStatus, result?.error ?? t("somethingWrong"), false);
            } catch (error) {
                setStatus(discardStatus, error?.message ?? t("somethingWrong"), false);
            }
        });
        const actions = document.createElement("div");
        actions.className = "row";
        actions.append(retry, check, button);
        if (model.leaveOut) {
            const without = document.createElement("button");
            without.type = "button";
            without.textContent = t("screenshotsSaveWithout");
            without.disabled = busy;
            without.addEventListener("click", () => resume("complete-without-screenshots", { captureId: id, ids: model.hold.ids }));
            retry.after(without);
        }
        if (gap && !model.other && !folderRefused && meta.verifiedPrefix >= 0) actions.append(save);
        item.append(label, info, summary);
        list.append(item);
        if (folderRefused && !model.other) {
            const container = document.createElement("div");
            item.append(container);
            const control = createRecordingFolder({
                container, prefix: `pending-folder-${id}`, t,
                request: (params) => chrome.runtime.sendMessage({ type: "get-folders", ...params }),
                send: (message) => chrome.runtime.sendMessage(message),
            });
            pendingFolderControls.push(control);
            control.render({
                ...meta, captureId: id, completionFolderRefused: true,
                recordingFolderOverride: !busy && canOverrideRecordingFolder(meta, settings),
            }, { refresh: !unavailable });
            if (meta.startFolderId !== undefined) {
                const start = document.createElement("button");
                start.type = "button";
                start.disabled = busy;
                start.textContent = t("saveStartFolder", recordingFolderLabel(startRecordingFolder(meta)));
                start.addEventListener("click", () => resume("retry-completion-folder", { captureId: id, useStartFolder: true }));
                actions.prepend(start);
            }
        }
        item.append(actions, status);
    }
}

async function renderCaptureRefusals() {
    const entries = await readCaptureRefusals();
    el("capture-refusals").hidden = entries.length === 0;
    el("capture-refusal-list").replaceChildren(...entries.toReversed().map((entry) => {
        const item = document.createElement("li");
        const time = document.createElement("strong");
        const at = Date.parse(entry.at);
        time.textContent = Number.isFinite(at) ? new Date(at).toLocaleString() : t("unknown");
        const notice = document.createElement("p");
        notice.textContent = captureRefusalNotice(entry);
        const details = document.createElement("p");
        details.className = "hint";
        details.textContent = captureRefusalDetails(entry).join(" · ");
        item.append(time, notice, details);
        return item;
    }));
}

el("copy-capture-refusals").addEventListener("click", async () => {
    try {
        await navigator.clipboard.writeText(JSON.stringify(await readCaptureRefusals(), null, 2));
        setStatus(el("capture-refusals-status"), t("captureRefusalsCopied"), true);
    } catch (error) {
        setStatus(el("capture-refusals-status"), error?.message ?? t("somethingWrong"), false);
    }
});

el("clear-capture-refusals").addEventListener("click", async () => {
    await clearCaptureRefusals();
    setStatus(el("capture-refusals-status"), "", true);
    await renderCaptureRefusals();
});

el("refresh-config").addEventListener("click", async () => {
    if (!requireDataUseConsent()) return;
    const response = await chrome.runtime
        .sendMessage({ type: "refresh-config" })
        .catch((error) => ({ ok: false, error: String(error) }));
    if (response?.ok) {
        setStatus(el("connection-status"), t("defaultsRefreshed"), true);
        await renderServerDefaults();
        await renderPlatformTable();
    } else {
        setStatus(
            el("connection-status"),
            response?.error ?? t("defaultsFailed"),
            false,
        );
    }
});

async function renderAgendaSettings() {
    if (!el("agenda-settings")) return;
    const settings = await getSettings();
    const supported = supportsAgendas(settings);
    el("agenda-section").hidden = !supported;
    const next = settings.serverDefaults?.nextMeeting === true;
    el("meeting-notifications-section").hidden = !supported && !next;
    el("meeting-notifications").checked = settings.meetingNotifications;
    el("meeting-lead").value = String(settings.meetingLeadMinutes);
    el("agenda-banner").checked = settings.agendaBanner;
}
el("agenda-banner").addEventListener("change", async (event) => {
    if (requireDataUseConsent()) await saveSettings({ agendaBanner: event.target.checked });
});

el("meeting-notifications").addEventListener("change", async (event) => { if (requireDataUseConsent()) await saveSettings({ meetingNotifications: event.target.checked }); });
el("meeting-lead").addEventListener("change", async (event) => { if (requireDataUseConsent()) await saveSettings({ meetingLeadMinutes: Number(event.target.value) }); });

async function renderServerDefaults() {
    const settings = await getSettings();
    const node = el("server-defaults");
    const server = settings.serverDefaults;
    el("notice-text").placeholder = effectiveNoticeText(settings);
    for (const key of ["dataUseCapture", "dataUseProcessing", "dataUseDisclosure"]) {
        document.querySelector(`[data-i18n="${key}"]`).textContent = t(server?.screenshots === 1 ? `${key}Screenshots` : key);
    }
    void renderShortcut();
    if (!server) {
        node.textContent = settings.serverUrl ? t("noDefaults") : "";
        return;
    }
    const names = server.autoRecordPlatforms
        .map((id) => PLATFORMS.find((p) => p.id === id)?.name ?? id)
        .join(", ");
    node.textContent = t("defaultsSummary", [
        new Date(server.fetchedAt).toLocaleString(),
        names ? t("autoOn", names) : t("autoOff"),
        String(server.autoStopQuietSeconds),
        server.lockDefaults ? t("lockedSuffix") : t("period"),
    ]);
}

function sourceLabel(source) {
    switch (source) {
        case "locked":
            return t("sourceLocked");
        case "server":
            return t("sourceServer");
        case "user":
            return t("sourceUser");
        default:
            return t("sourceDefault");
    }
}

async function renderPlatformTable() {
    const settings = await getSettings();
    const effective = effectivePlatformModes(settings);
    const tbody = el("platform-table").querySelector("tbody");
    tbody.innerHTML = "";
    for (const platform of PLATFORMS) {
        const entry = effective[platform.id];
        const row = document.createElement("tr");

        const name = document.createElement("td");
        name.textContent = platform.name;

        const modeCell = document.createElement("td");
        const select = document.createElement("select");
        select.dataset.platform = platform.id;
        for (const [value, label] of [
            ["off", t("off")],
            ["prompt", t("prompt")],
            ["auto", t("auto")],
        ]) {
            const option = document.createElement("option");
            option.value = value;
            option.textContent = label;
            select.append(option);
        }
        select.value = entry.mode;
        select.disabled = entry.source === "locked";
        select.addEventListener("change", () => {
            editedPlatforms.add(platform.id);
            void updateAckVisibility();
        });
        modeCell.append(select);

        const source = document.createElement("td");
        source.className = "hint";
        source.textContent = sourceLabel(entry.source);

        row.append(name, modeCell, source);
        tbody.append(row);
    }
    await updateAckVisibility();
}

function selectedModes() {
    const modes = {};
    for (const select of el("platform-table").querySelectorAll("select")) {
        modes[select.dataset.platform] = select.value;
    }
    return modes;
}

async function updateAckVisibility() {
    const settings = await getSettings();
    const anyAuto = Object.values(selectedModes()).includes("auto");
    const needsAck = anyAuto && !settings.autoModeAcknowledgedAt;
    el("ack-section").hidden = !needsAck;
    if (needsAck) {
        el("ack-text").textContent = effectiveNoticeText(settings);
    }
}

async function renderShortcut() {
    const [commands, settings] = await Promise.all([chrome.commands.getAll().catch(() => []), getSettings()]);
    const supportsScreenshots = settings.serverDefaults?.screenshots === 1;
    const toggle = commands.find(command => command.name === "toggle-recording")?.shortcut || t("notSet");
    const screenshot = commands.find(command => command.name === "take-screenshot")?.shortcut || t("notSet");
    el("shortcut").textContent = supportsScreenshots
        ? t("recordingShortcuts", [toggle, screenshot])
        : t("recordingShortcut", toggle);
}
window.addEventListener("focus", () => void renderShortcut());

el("open-shortcuts").addEventListener("click", () => {
    chrome.tabs.create({ url: "chrome://extensions/shortcuts" });
});

async function loadMicList() {
    const select = el("mic-device");
    let devices;
    try {
        devices = await navigator.mediaDevices.enumerateDevices();
    } catch {
        return;
    }
    const settings = await getSettings();
    select.replaceChildren();
    const defaultOption = document.createElement("option");
    defaultOption.value = "";
    defaultOption.textContent = t("defaultRecommended");
    select.append(defaultOption);
    for (const device of devices.filter((d) => d.kind === "audioinput")) {
        const option = document.createElement("option");
        option.value = device.deviceId;
        option.textContent =
            device.label || t("micLabel", String(select.length));
        select.append(option);
    }
    select.value = settings.microphoneId || "";
}

function renderMicrophone() {
    const copy = microphonePromptCopy(browserInfo);
    const granted = micPermission === "granted" && !microphoneFailure;
    const denied = micPermission === "denied";
    el("setup-mic-intro").textContent = denied
        ? t("setupMicBlocked", browserInfo.name)
        : copy.intro;
    el("mic-permanent").textContent = copy.permanent;
    el("mic-once").textContent = copy.temporary;
    el("mic-never").textContent = copy.deny;
    el("setup-mic-hint").textContent = copy.hint;
    el("mic-dialog-example").hidden = denied || Boolean(microphoneFailure);
    el("setup-mic-hint").hidden = denied || Boolean(microphoneFailure);
    el("setup-grant-mic").hidden = denied && !microphoneRetry;
    el("grant-mic").hidden = granted;
    el("grant-mic").textContent = t(
        denied ? "openMicSettings" : "setupGrantMic",
    );
    el("open-mic-settings").hidden = !denied;
    el("mic-managed-hint").hidden = !denied;
    el("mic-managed-hint").textContent = t("micManagedHint", browserInfo.name);
    const message =
        microphoneFailure ||
        t(
            granted ? "micGranted" : denied ? "setupMicBlocked" : "micWarning",
            browserInfo.name,
        );
    setStatus(
        el("setup-mic-status"),
        microphoneFailure || (denied ? message : ""),
        false,
    );
    setStatus(el("mic-status"), message, granted);
}

async function askMicrophone() {
    if (!requireDataUseConsent()) return;
    try {
        await requestMicrophone();
        microphoneFailure = null;
        microphoneRetry = false;
        await saveSettings({ microphoneSetupSkipped: false });
        await loadMicList();
    } catch (error) {
        const specific = setupMicrophoneFailure(error, browserInfo);
        microphoneRetry =
            Boolean(specific) &&
            /permission denied by system/i.test(error?.message ?? "");
        microphoneFailure =
            specific ||
            (["NotAllowedError", "SecurityError"].includes(error?.name)
                ? null
                : microphoneError(error?.name));
    }
    await renderSetup();
    await chrome.runtime
        .sendMessage({ type: "reevaluate-tabs" })
        .catch(() => {});
}

el("setup-grant-mic").addEventListener("click", askMicrophone);
el("grant-mic").addEventListener("click", async () => {
    micPermission = await microphonePermission();
    if (micPermission === "denied" && !microphoneFailure) {
        chrome.tabs.create({ url: "chrome://settings/content/microphone" });
        return;
    }
    await askMicrophone();
});
el("ready-grant-mic").addEventListener("click", async () => {
    await saveSettings({ microphoneSetupSkipped: false });
    await renderSetup();
    el("setup-section").scrollIntoView({ behavior: "smooth" });
});
el("skip-mic").addEventListener("click", async () => {
    await saveSettings({ microphoneSetupSkipped: true });
    await renderSetup();
});
el("open-mic-settings").addEventListener("click", () => {
    chrome.tabs.create({ url: "chrome://settings/content/microphone" });
});
window.addEventListener("focus", async () => {
    const state = await microphonePermission();
    if (state !== micPermission) microphoneFailure = null;
    await renderSetup();
});

el("save-all").addEventListener("click", async () => {
    if (!requireDataUseConsent()) return;
    const settings = await getSettings();
    const modes = selectedModes();
    const anyAuto = Object.values(modes).includes("auto");

    let autoModeAcknowledgedAt = settings.autoModeAcknowledgedAt;
    if (anyAuto && !autoModeAcknowledgedAt) {
        if (!el("ack-check").checked) {
            setStatus(el("save-status"), t("confirmPolicy"), false);
            el("ack-section").scrollIntoView({ behavior: "smooth" });
            return;
        }
        autoModeAcknowledgedAt = new Date().toISOString();
    }

    const effective = effectivePlatformModes({
        ...settings,
        platformModes: {},
    });
    const platformModes = {};
    for (const [id, mode] of Object.entries(modes)) {
        if (effective[id]?.source === "locked") continue;
        if (
            mode !== effective[id]?.mode ||
            settings.platformModes[id] ||
            editedPlatforms.has(id)
        )
            platformModes[id] = mode;
    }

    const quietRaw = el("quiet-seconds").value.trim();
    const quiet = quietRaw ? Number.parseInt(quietRaw, 10) : null;

    await saveSettings({
        microphoneId: el("mic-device").value,
        micReminderDismissed: !el("mic-reminder").checked,
        channelMode: el("channel-mode").value === "split" ? "split" : "mixed",
        noticeText: el("notice-text").value.trim() || null,
        platformModes,
        nudgeEnabled: el("nudge").checked,
        autoStopQuietSeconds:
            quiet != null && Number.isFinite(quiet) && quiet >= 30
                ? Math.min(3600, quiet)
                : null,
        autoModeAcknowledgedAt,
    });
    editedPlatforms.clear();
    setStatus(el("save-status"), t("saved"), true);
    await renderPlatformTable();
    chrome.runtime.sendMessage({ type: "reevaluate-tabs" }).catch(() => {});
});

async function restore() {
    const settings = await getSettings();
    dataUseConsentGranted = Boolean(settings.dataUseAcknowledgedAt);
    const params = new URLSearchParams(location.search);
    el("server-url").value =
        settings.serverUrl || originOf(params.get("origin") ?? "") || "";
    el("api-key").value = "";
    el("channel-mode").value = settings.channelMode;
    el("notice-text").value = settings.noticeText ?? "";
    el("notice-text").placeholder = effectiveNoticeText(settings);
    el("nudge").checked = settings.nudgeEnabled;
    el("mic-reminder").checked = !settings.micReminderDismissed;
    el("quiet-seconds").value = settings.autoStopQuietSeconds ?? "";
    el("quiet-seconds").placeholder = String(
        settings.serverDefaults?.autoStopQuietSeconds ?? 180,
    );
    if (settings.serverUrl && settings.hasApiKey) {
        setStatus(el("connection-status"), t("connected"), true);
    }
    await Promise.all([
        renderPendingBuffers(),
        renderCaptureRefusals(),
        renderPendingPair(),
        renderServerDefaults(),
        renderAgendaSettings(),
        renderPlatformTable(),
    ]);
    await renderSetup();
    if (params.has("microphone") && micPermission !== "granted") {
        el("grant-mic").scrollIntoView();
    }
    if (settings.dataUseAcknowledgedAt) await loadMicList();
    if (location.hash === "#meeting-prompt" && !el("recorder-settings").hidden) {
        el("meeting-prompt").scrollIntoView();
        el("meeting-prompt-switch").focus();
    }
}

void bindMeetingPromptSwitches([el("meeting-prompt-switch"), el("setup-meeting-prompt")], el("meeting-prompt-status"))
    .catch(() => { el("meeting-prompt-status").textContent = t("meetingPromptAccessDenied"); });

let wasUnavailable = false;
const connectionNotice = mountConnectionNotice(el("pending-buffers"), {
    onConnection(connection) {
        if (connection?.state === "ok" && wasUnavailable) {
            for (const [id, message] of pendingBufferMessages) {
                if (message.connection) pendingBufferMessages.delete(id);
            }
            void renderPendingBuffers();
        }
        wasUnavailable = Boolean(connection && connection.state !== "ok");
    },
});
window.addEventListener("pagehide", connectionNotice.destroy, { once: true });

await loadSetupTarget();
scheduleFallback();
await restore();
