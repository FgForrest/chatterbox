(() => {
    if (typeof globalThis.recorderMeetingBanner?.refresh === "function") {
        globalThis.recorderMeetingBanner.refresh();
        return;
    }
    const t = (key, substitutions) =>
        chrome.i18n.getMessage(key, substitutions) || key;
    const send = (message) => {
        if (!chrome.runtime?.id) {
            hide();
            return Promise.resolve({ ok: false });
        }
        return chrome.runtime.sendMessage(message);
    };
    const host = document.createElement("div");
    host.id = "recorder-meeting-banner";
    host.style.cssText =
        "all:initial!important;position:fixed!important;inset:16px 16px auto!important;z-index:2147483647!important;display:flex!important;justify-content:center!important;pointer-events:none!important;";
    const root = host.attachShadow({ mode: "closed" });
    const style = document.createElement("style");
    style.textContent = `
        :host { color-scheme:light dark; --background:#faf9f5; --foreground:#243348; --surface:#fff; --muted:#f1eee8; --muted-foreground:#626b73; --border:#dad9d4; --primary:#c63b50; --primary-foreground:#fff; --error:#b42332; --meeting:#23766e; --organization:#356cac; --restricted:#647119; --prompt-emphasis:#243348; --toolbar-tile:#f1eee8; --toolbar-menu:#faf9f5; }
        @media(prefers-color-scheme:dark) { :host { --background:#3b3a38; --foreground:#d4d0c9; --surface:#444340; --muted:#302f2d; --muted-foreground:#c3bdb3; --border:#62605b; --primary:#f35f6d; --primary-foreground:#14263c; --error:#ff8b94; --meeting:#7bd4c8; --organization:#8ebaf1; --restricted:#b7c86b; --prompt-emphasis:#f7f3ec; --toolbar-tile:#35363a; --toolbar-menu:#2b2c2f; } }
        * { box-sizing:border-box; }
        [hidden] { display:none!important; }
        .surface { pointer-events:auto; position:relative; max-width:600px; width:100%; background:var(--surface); color:var(--foreground); border:1px solid var(--border); border-radius:12px; box-shadow:0 12px 32px -12px rgb(20 30 45 / .35),0 2px 6px rgb(20 30 45 / .12); font:14px/1.5 system-ui,-apple-system,"Segoe UI",Roboto,sans-serif; text-align:left; overflow-wrap:anywhere; }
        .prompt { display:flex; flex-direction:column; gap:12px; max-width:540px; max-height:calc(100dvh - var(--banner-top,16px) - 16px); overflow:auto; padding:16px 14px 16px 16px; border-color:var(--primary); box-shadow:0 16px 40px -14px rgb(20 30 45 / .5); }
        .prompt.unpinned { max-width:560px; }
        .prompt-header { display:flex; align-items:center; gap:10px; }
        .logo { display:block; flex:none; width:24px; height:24px; border-radius:6px; }
        .prompt-header h2 { flex:1; }
        .prompt-header button { flex:none; background:none; }
        .prompt-main { display:grid; gap:12px; }
        .prompt-main.pinned { display:flex; align-items:center; gap:14px; }
        .prompt-instructions { display:grid; gap:4px; min-width:0; }
        #how { font-size:17px; font-weight:650; line-height:1.35; color:var(--prompt-emphasis); }
        .prompt-detail { color:var(--muted-foreground); font-size:13px; line-height:1.45; }
        .toolbar-icon { position:relative; flex:none; width:44px; height:44px; border-radius:10px; background:var(--toolbar-tile); display:grid; place-items:center; }
        .toolbar-icon .logo { width:26px; height:26px; }
        .toolbar-badge { position:absolute; right:-10px; bottom:-2px; background:#d33; color:white; font-size:10px; font-weight:700; line-height:13px; padding:0 4px; border-radius:3px; }
        .toolbar-steps { margin:0; padding-left:22px; line-height:1.45; }
        .toolbar-steps li + li { margin-top:8px; }
        .toolbar-menu-row { display:flex; align-items:center; gap:10px; width:min(300px,100%); margin-top:8px; padding:8px 10px; border:1px solid var(--border); border-radius:8px; background:var(--toolbar-menu); font-size:13px; }
        .toolbar-menu-row .logo { width:18px; height:18px; }
        .toolbar-menu-row span { flex:1; }
        h2,p { margin:0; }
        h2 { font-size:15px; font-weight:650; }
        .notice { border-left:2px solid var(--border); padding-left:8px; color:var(--muted-foreground); font-size:12.5px; }
        .prompt > .error:empty,.prompt-extra:empty { display:none; }
        .prompt-extra { display:grid; gap:12px; }
        .prompt .connection-notice { flex:none; max-width:100%; }
        button,input { font:inherit; color:inherit; }
        button { cursor:pointer; border:1px solid var(--border); border-radius:999px; background:var(--surface); padding:6px 12px; }
        button:hover { border-color:var(--primary); }
        button:disabled { cursor:wait; opacity:.65; }
        button:focus-visible,input:focus-visible { outline:2px solid var(--primary); outline-offset:2px; }
        button.close { border:0; padding:0; border-radius:6px; width:26px; height:26px; font-size:20px; color:var(--muted-foreground); }
        kbd { font:500 12px/1.5 ui-monospace,monospace; border:1px solid var(--border); border-bottom-width:2px; border-radius:5px; background:var(--muted); padding:1px 6px; white-space:nowrap; }
        .pill { display:flex; align-items:center; justify-content:center; flex-wrap:nowrap; gap:8px; border-radius:24px; padding:6px; width:fit-content; max-width:100%; min-width:0; font-size:13px; }
        :host { --local: #805315; }
        @media (prefers-color-scheme: dark) { :host { --local: #e5b567; } }
        .local-badge { color:var(--local); border:1px solid currentColor; border-radius:999px; padding:1px 6px; white-space:nowrap; font-size:11px; }
        .pill-row { display:flex; align-items:center; gap:8px; min-width:0; max-width:100%; }
        .dot { display:inline-block; width:9px; height:9px; border-radius:50%; background:var(--primary); animation:pulse 1.8s ease-in-out infinite; }
        @keyframes pulse { 50% { opacity:.4; } }
        @media(prefers-reduced-motion:reduce) { .dot { animation:none; } }
        .dot-button { display:grid; place-items:center; width:28px; height:28px; padding:0; border:0; }
        .elapsed { font-variant-numeric:tabular-nums; font-weight:650; }
        .dot-button,.elapsed,#pill-agenda,.stop { flex:none; white-space:nowrap; }
        .pill .logo { width:18px; height:18px; margin-left:4px; border-radius:5px; }
        .pill.collapsed .logo { display:none; }
        .pill-row { gap:6px; }
        .pill-icon,.pill-row .stop { display:grid; place-items:center; width:30px; height:30px; padding:0; }
        .pill-icon svg,.screenshot-camera svg { width:16px; height:16px; }
        .pill-row .stop span { width:10px; height:10px; border-radius:2px; background:currentColor; }
        .screenshot-segment { display:inline-flex; flex:none; height:30px; border:1px solid var(--border); border-radius:999px; }
        .screenshot-segment button { background:transparent; border:0; border-radius:999px; padding:0 8px; }
        .screenshot-segment button:hover { background:var(--muted); }
        .screenshot-segment .screenshot-camera { display:grid; place-items:center; width:28px; padding:0; }
        .screenshot-segment:has(#screenshot-count:not([hidden])) .screenshot-camera { border-radius:999px 0 0 999px; }
        .screenshot-segment #screenshot-count { border-radius:0 999px 999px 0; border-left:1px solid var(--border); font-variant-numeric:tabular-nums; font-weight:650; }
        .pill #screenshot-feedback { flex:0 0 100%; contain:inline-size; text-align:center; font-size:12px; }
        .pill #screenshot-feedback:empty,.pill.collapsed #screenshot-feedback { display:none; }
        .pill:has(#screenshot-feedback:not(:empty)) { flex-wrap:wrap; }
        #screenshot-feedback button { color:var(--primary); background:none; padding:0; border:0; text-decoration:underline; }
        .pill-sr-only { position:absolute; width:1px; height:1px; padding:0; margin:-1px; overflow:hidden; clip-path:inset(50%); }
        @media(max-width:600px) {
            .pill .levels,.pill .logo { display:none; }
            .pill .folder-target { max-width:110px; }
            .pill-row:has(.screenshot-segment:not([hidden])) .stop { margin-inline-start:12px; }
        }
        .levels { display:flex; flex:none; align-items:center; gap:4px; color:var(--muted-foreground); }
        .level { display:flex; align-items:center; gap:2px; }
        .level svg { width:12px; height:12px; flex:none; }
        .level-bars { display:flex; align-items:flex-end; gap:2px; height:14px; }
        /* Whole-pixel bars without rounded corners: a 2.5px width or a radius blurs them at 100% and fractional zoom. */
        .level-fill { width:2px; height:2px; background:var(--meeting); }
        @media(prefers-reduced-motion:no-preference) { .level-fill { transition:height 100ms linear; } }
        .pill > .error:empty { display:none; }
        .pill.has-connection-notice,.pill:not(.collapsed):has(> .error:not(:empty)) { flex-wrap:wrap; }
        .pill:not(.collapsed) > .error { order:2; flex:0 0 100%; contain:inline-size; padding:0 12px 2px; text-align:center; font-size:12px; line-height:1.4; }
        .connection-notice { flex:0 0 100%; width:100%; max-width:480px; padding:8px; font-size:12px; }
        .connection-notice p { margin-bottom:4px; }
        .pill .connection-notice { order:3; flex:0 0 calc(100% + 12px); contain:inline-size; display:flex; align-items:center; gap:8px; width:auto; max-width:none; margin:0 -6px -6px; padding:6px 7px 6px 16px; border-top:1px solid var(--border); border-radius:0 0 23px 23px; background:var(--muted); color:var(--foreground); line-height:1.4; }
        .pill.offline .connection-notice { border-top-color:color-mix(in oklab,var(--local) 35%,transparent); background:color-mix(in oklab,var(--local) 10%,var(--surface)); }
        .pill .connection-notice svg { flex:none; width:15px; height:15px; color:var(--local); }
        .pill .connection-notice [role="status"] { flex:1; min-width:0; }
        .pill .connection-notice strong { font-weight:450; }
        .pill .connection-notice p { margin:0; color:var(--muted-foreground); }
        .pill .connection-notice button { flex:none; padding:3px 12px; background:transparent; }
        .pill.offline .connection-notice button { border-color:color-mix(in oklab,var(--local) 45%,var(--border)); }
        .pill.offline .connection-notice button:hover { border-color:var(--local); }
        .pill.collapsed .connection-notice { display:none; }
        .pill.collapsed.offline .dot-button { box-shadow:inset 0 0 0 1.5px var(--local); }
        .folder-target { display:inline-flex; flex:0 1 auto; min-width:0; max-width:180px; height:28px; align-items:center; border:1px solid var(--border); border-radius:calc(infinity * 1px); overflow:hidden; font-size:12px; line-height:16px; }
        .folder-chip { min-width:69px; --folder-color:var(--primary); border-color:color-mix(in oklab,var(--folder-color) 20%,transparent); background:color-mix(in oklab,var(--folder-color) 5%,transparent); }
        .folder-chip.organization { --folder-color:var(--organization); }
        .folder-chip.restricted { --folder-color:var(--restricted); }
        .folder-target button { display:inline-flex; align-items:center; height:100%; border:0; border-radius:0; background:transparent; font-size:inherit; line-height:inherit; padding:0; }
        /* The chip clips its content, so a ring outside the buttons would leave only a stray line between them. */
        .folder-target button:focus-visible { outline-offset:-2px; }
        .folder-target .folder-button.picked-by-pointer { outline:none; }
        .folder-target .folder-button { gap:6px; padding:0 10px; min-width:0; color:var(--foreground); border-start-start-radius:999px; border-end-start-radius:999px; }
        .folder-name { min-width:0; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
        .folder-target svg { width:14px; height:14px; flex:none; }
        .folder-chip .folder-button svg { color:var(--folder-color); }
        .folder-chip .folder-button:hover:not(:disabled) { background:color-mix(in oklab,var(--folder-color) 10%,transparent); }
        .folder-target .folder-remove { flex:none; padding:0 6px; color:var(--muted-foreground); border-start-end-radius:999px; border-end-end-radius:999px; border-left:1px solid color-mix(in oklab,var(--folder-color) 15%,transparent); }
        .folder-target .folder-remove:hover { background:color-mix(in oklab,var(--error) 10%,transparent); color:var(--error); }
        .folder-add { border-style:dashed; }
        .folder-add .folder-button { gap:4px; color:var(--muted-foreground); border-radius:999px; }
        .folder-add .folder-button:hover { color:var(--foreground); }
        .folder-target button:disabled { cursor:default; opacity:1; }
        .folder-readonly { flex-wrap:wrap; }
        .folder-fixed { flex:0 0 100%; order:1; max-width:100%; contain:inline-size; padding:0 8px 4px; text-align:center; font-size:11px; }
        .stop { background:var(--primary); border-color:var(--primary); color:var(--primary-foreground); font-weight:600; }
        .stop-dialog { position:fixed; inset:0; display:grid; place-items:center; padding:16px; background:rgb(20 30 45 / .4); pointer-events:auto; }
        @media(prefers-reduced-motion:no-preference) { .stop-dialog { animation:stop-dialog-in 120ms ease-out; } }
        @keyframes stop-dialog-in { from { opacity:0; } }
        .stop-dialog-card { display:grid; gap:10px; width:min(380px,100%); max-height:calc(100dvh - 32px); overflow:auto; padding:16px; background:var(--surface); color:var(--foreground); border:1px solid var(--primary); border-radius:12px; box-shadow:0 16px 40px -14px rgb(20 30 45 / .5),0 2px 6px rgb(20 30 45 / .12); white-space:normal; }
        .stop-dialog-header { display:flex; align-items:center; gap:10px; }
        .stop-dialog-logo { display:block; flex:none; width:24px; height:24px; border-radius:6px; }
        .stop-dialog-body { line-height:1.45; }
        .stop-dialog-actions { display:grid; grid-template-columns:repeat(2,minmax(0,1fr)); gap:8px; margin-top:4px; }
        .stop-dialog-actions.stacked { grid-template-columns:minmax(0,1fr); }
        .stop-dialog-actions button { white-space:normal; }
        .field { position:absolute; top:calc(100% + 8px); right:0; width:min(360px,calc(100vw - 32px)); background:var(--surface); border:1px solid var(--border); border-radius:10px; padding:12px; box-shadow:0 8px 24px rgb(20 30 45 / .2); display:grid; gap:6px; }
        .field label,.hint { font-size:12px; }
        .hint { color:var(--muted-foreground); }
        .error { color:var(--error); }
        .folder-picker { width:100%; border:1px solid var(--border); border-radius:7px; padding:7px 8px; background:var(--surface); }
        .folder-picker,.folder-option { min-width:0; overflow:hidden; text-overflow:ellipsis; direction:rtl; text-align:left; }
        .folder-picker:focus { direction:ltr; }
        .folder-option::after { content:"\u200E"; }
        .folder-results { border:1px solid var(--border); border-radius:7px; overflow:hidden; }
        .folder-listbox { max-height:min(150px,40vh); overflow-y:auto; }
        .folder-option { padding:7px 8px; cursor:pointer; white-space:nowrap; }
        .folder-option:hover,.folder-option[data-active="true"] { background:var(--muted); outline:1px solid var(--primary); outline-offset:-1px; }
        .folder-status { padding:7px 8px; }
        .folder-status:empty { display:none; }
        .agenda-line { display:flex; flex-wrap:wrap; align-items:center; gap:8px; border-top:1px solid var(--border); padding-top:8px; color:var(--meeting); }
        .confirmation { padding:10px 16px; width:fit-content; }
        @media(max-width:440px) { .prompt { gap:10px; padding:12px; } .pill,.pill-row { gap:4px; } .folder-target { max-width:130px; } }
    `;
    const surface = document.createElement("section");
    surface.setAttribute("role", "dialog");
    surface.setAttribute("aria-label", t("meetingPromptTitle", t("appName")));
    surface.lang = chrome.i18n.getUILanguage();
    root.append(style, surface);
    let currentView = "hidden";
    let renderVersion = 0;
    let currentState = null;
    let promptBlinkUntil = null;
    let blinkCopyTimer;
    let timer;
    let hideTimer;
    let stoppedCapture = null;
    let collapsed = false;
    let folderOpen = false;
    let recordingFolder;
    let recordingStop;
    let screenshotVisibility;
    let screenshotControls;
    let screenshotFeedbackTimer;
    let levelPort;
    let levelTimer;
    let levelRetryTimer;
    let levelRetryDelay = 1000;
    const folderMetadata = new Map();
    const el = (id) => root.getElementById(id);

    function suppressScreenshot(lease) {
        if (lease.deadline <= Date.now()) return;
        if (!screenshotVisibility) screenshotVisibility = {
            value: host.style.getPropertyValue("visibility"),
            priority: host.style.getPropertyPriority("visibility"),
            // Only a keyboard user gets the focus back: after a mouse click Space belongs to the meeting.
            focused: root.activeElement?.matches(":focus-visible") ? root.activeElement : null,
        };
        host.style.setProperty("visibility", "hidden", "important");
    }

    function releaseScreenshot() {
        if (!screenshotVisibility) return;
        const { value, priority, focused } = screenshotVisibility;
        host.style.setProperty("visibility", value, priority);
        screenshotVisibility = null;
        if ([document.body, host].includes(document.activeElement)) focused?.focus({ preventScroll: true });
    }

    function screenshotStatus(pill, captureId) {
        return {
            hidden: pill === host && host.style.getPropertyValue("visibility") === "hidden" &&
                (currentView !== "recording" || currentState?.captureId === captureId),
            stopPending: Boolean(recordingStop?.pending()),
        };
    }

    function text(id, message) {
        el(id).textContent = message;
    }

    function cancelBlinkCopyTimer() {
        clearTimeout(blinkCopyTimer);
        promptBlinkUntil = null;
    }

    function clearBlinkCopy(blinkUntil) {
        if (promptBlinkUntil === null || (blinkUntil != null && blinkUntil !== promptBlinkUntil)) return;
        cancelBlinkCopyTimer();
        text("how", t("meetingPromptHowPinnedBadge", [t("appNameGenitive", t("appName")), t("recordTabWithConsent")]));
    }

    function hide() {
        clearInterval(timer);
        clearTimeout(hideTimer);
        clearTimeout(screenshotFeedbackTimer);
        cancelBlinkCopyTimer();
        closeLevels();
        recordingStop?.destroy();
        host.remove();
        currentView = "hidden";
    }

    function showError(error) {
        const status = el("action-error");
        if (status) status.textContent = error?.message || t("somethingWrong");
    }

    async function dismiss() {
        try {
            const response = await send({ type: "meeting-banner-dismiss" });
            if (!response?.ok)
                throw new Error(response?.error || t("somethingWrong"));
            hide();
        } catch (error) {
            showError(error);
        }
    }

    function node(tag, attributes = {}, children = []) {
        const element = document.createElement(tag);
        for (const [key, value] of Object.entries(attributes)) {
            element.setAttribute(key, value);
        }
        element.append(...children);
        return element;
    }

    function svgNode(tag, attributes, children = []) {
        const element = document.createElementNS("http://www.w3.org/2000/svg", tag);
        for (const [key, value] of Object.entries(attributes)) element.setAttribute(key, value);
        element.append(...children);
        return element;
    }

    function button(id, className, children = [], attributes = {}) {
        return node("button", { id, class: className, type: "button", ...attributes }, children);
    }

    function controlIcon(kind) {
        const paths = {
            folder: ["M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z"],
            users: ["M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2", "M16 3.128a4 4 0 0 1 0 7.744", "M22 21v-2a4 4 0 0 0-3-3.87"],
            "folder-lock": ["M10 20H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h3.9a2 2 0 0 1 1.69.9l.81 1.2a2 2 0 0 0 1.67.9H20a2 2 0 0 1 2 2v2.5", "M20 17v-2a2 2 0 1 0-4 0v2"],
            plus: ["M12 10v6", "M9 13h6", "M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z"],
            camera: ["M14 4H10L7 7H4a2 2 0 0 0-2 2v9a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2V9a2 2 0 0 0-2-2h-3Z", "M16 13a4 4 0 1 1-8 0 4 4 0 0 1 8 0Z"],
            checklist: ["m3 6 2 2 4-4M13 6h8M3 13l2 2 4-4m4 2h8M3 20l2 2 4-4m4 2h8"],
            x: ["M18 6 6 18", "m6 6 12 12"],
        };
        const icon = document.createElementNS("http://www.w3.org/2000/svg", "svg");
        for (const [key, value] of Object.entries({ viewBox: "0 0 24 24", width: "14", height: "14", fill: "none", stroke: "currentColor", "stroke-width": "2", "stroke-linecap": "round", "stroke-linejoin": "round", "aria-hidden": "true", class: `lucide lucide-${kind === "plus" ? "folder-plus" : kind}` })) icon.setAttribute(key, value);
        for (const d of paths[kind]) {
            const path = document.createElementNS(icon.namespaceURI, "path");
            path.setAttribute("d", d);
            icon.append(path);
        }
        if (kind === "users") {
            const circle = document.createElementNS(icon.namespaceURI, "circle");
            for (const [key, value] of Object.entries({ cx: "9", cy: "7", r: "4" })) circle.setAttribute(key, value);
            icon.append(circle);
        } else if (kind === "folder-lock") {
            const lock = document.createElementNS(icon.namespaceURI, "rect");
            for (const [key, value] of Object.entries({ width: "8", height: "5", x: "14", y: "17", rx: "1" })) lock.setAttribute(key, value);
            icon.append(lock);
        }
        return icon;
    }

    function renderFolderTarget(state) {
        const selected = Boolean(state.folderId);
        const path = state.folderLabel || t("savedFolder");
        const name = path.split(/ › | \/ /).at(-1);
        const readOnly = state.recordingFolderOverride !== true;
        const organization = state.folderScope === "org";
        const restricted = folderMetadata.get(state.folderId)?.restricted === true;
        surface.classList.toggle("folder-readonly", readOnly);
        el("folder-target").className = `folder-target ${selected ? `folder-chip${restricted ? " restricted" : organization ? " organization" : ""}` : "folder-add"}`;
        const icon = controlIcon(selected ? restricted ? "folder-lock" : organization ? "users" : "folder" : "plus");
        if (selected) icon.classList.add(restricted ? "text-restricted" : organization ? "text-organization" : "text-primary");
        el("folder-toggle").replaceChildren(icon, node("span", { class: "folder-name" }, [selected ? name : t("folderAdd")]));
        el("folder-toggle").title = selected ? path : t("folderAdd");
        el("folder-toggle").setAttribute("aria-label", el("folder-toggle").title);
        el("folder-toggle").disabled = readOnly;
        el("folder-remove").hidden = readOnly || !selected;
        el("folder-remove").title = t("folderRemove", name);
        el("folder-remove").setAttribute("aria-label", el("folder-remove").title);
        el("folder-fixed").textContent = t("folderFixedAtStart");
        el("folder-fixed").hidden = !readOnly || collapsed;
        if (readOnly) folderOpen = false;
    }

    const LOGO_SRC = "data:image/png;base64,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";

    function logo() {
        return node("img", { class: "logo", src: LOGO_SRC, alt: "" });
    }

    function promptHowKey({ pinned, agendaPanel, policyRequired, blinking }) {
        if (agendaPanel) return pinned ? "agendaPanelIcon" : "agendaPanelIconUnpinned";
        if (policyRequired) return pinned ? "meetingPromptPolicyPinned" : "meetingPromptPolicyUnpinned";
        if (!pinned) return "meetingPromptHowUnpinned";
        return blinking ? "meetingPromptHowPinned" : "meetingPromptHowPinnedBadge";
    }

    function renderPromptMain({ pinned, agendaPanel, policyRequired, shortcut, blinkUntil }) {
        const app = t("appName");
        const direct = !agendaPanel && !policyRequired;
        const remaining = blinkUntil - Date.now();
        const blinking = pinned && direct && remaining > 0;
        if (blinking) {
            promptBlinkUntil = blinkUntil;
            blinkCopyTimer = setTimeout(() => clearBlinkCopy(blinkUntil), remaining);
        }
        const appName = pinned ? t("appNameGenitive", app) : app;
        const record = t("recordTabWithConsent");
        const how = node("p", { id: "how" }, [
            t(promptHowKey({ pinned, agendaPanel, policyRequired, blinking }), [appName, record]),
        ]);
        const shortcutHint = direct && shortcut
            ? [t("meetingPromptShortcut"), " ", node("kbd", {}, [shortcut]), "."]
            : [];
        if (pinned) {
            let detail = [];
            if (direct) detail = shortcutHint;
            else if (agendaPanel) detail = [t("meetingPromptPanelStep", record), " ", t("agendaPanelCloseHint")];
            return node("div", { class: "prompt-main pinned" }, [
                node("div", { class: "toolbar-icon", "aria-hidden": "true" }, [
                    logo(), node("span", { class: "toolbar-badge" }, ["REC?"]),
                ]),
                node("div", { class: "prompt-instructions" }, [
                    how, ...(detail.length ? [node("p", { class: "prompt-detail" }, detail)] : []),
                ]),
            ]);
        }
        const pin = svgNode("svg", {
            width: 16, height: 16, viewBox: "0 0 24 24", fill: "none", stroke: "currentColor",
            "stroke-width": 1.8, "stroke-linecap": "round", "stroke-linejoin": "round",
        }, [svgNode("path", { d: "M12 17v5M8 3h8l-1 6 3 4H6l3-4z" })]);
        const menuRow = node("div", { class: "toolbar-menu-row", "aria-hidden": "true" }, [
            logo(), node("span", {}, [app]), pin,
        ]);
        return node("div", { class: "prompt-main" }, [
            how,
            node("ol", { class: "toolbar-steps" }, [
                node("li", {}, [t("meetingPromptPuzzleStep")]),
                node("li", {}, [t("meetingPromptMenuClickStep", app), menuRow]),
                ...(direct || agendaPanel ? [node("li", {}, [t(direct ? "meetingPromptPopupStep" : "meetingPromptPanelStep", record)])] : []),
            ]),
            node("p", { class: "prompt-detail" }, [
                t("meetingPromptPinTip", app),
                ...(shortcutHint.length ? [node("br"), ...shortcutHint] : []),
            ]),
        ]);
    }

    function viewLabel({ view, state }) {
        switch (view) {
            case "prompt":
                return t("meetingPromptTitle", t("appName"));
            case "recording":
                return t("meetingPromptRecording", t("appName"));
            case "error":
                return state?.sessionId ? t("uploadFailedTitle") : t("meetingPromptErrorTitle", t("appName"));
            case "waiting":
                return state?.connecting ? t("connectionConnecting", t("appNameInstrumental", t("appName"))) : t("startingCapture");
            default:
                return t("recordingStopped");
        }
    }

    function cloudOffIcon() {
        return svgNode("svg", {
            viewBox: "0 0 24 24", fill: "none", stroke: "currentColor", "stroke-width": 2,
            "stroke-linecap": "round", "stroke-linejoin": "round", "aria-hidden": "true", class: "lucide lucide-cloud-off",
        }, [
            svgNode("path", { d: "m2 2 20 20" }),
            svgNode("path", { d: "M5.782 5.782A7 7 0 0 0 9 19h8.5a4.5 4.5 0 0 0 1.307-.193" }),
            svgNode("path", { d: "M21.532 16.5A4.5 4.5 0 0 0 17.5 10h-1.79A7.008 7.008 0 0 0 10 5.07" }),
        ]);
    }

    function renderConnection(copy, parent, isPrompt) {
        surface.classList.toggle("has-connection-notice", Boolean(copy));
        const existing = el("meeting-connection");
        if (!copy) {
            existing?.remove();
            return;
        }
        const offline = surface.classList.contains("offline");
        const key = JSON.stringify({ copy, offline });
        if (existing?.dataset.copy === key) return;
        existing?.remove();
        const box = node("div", { id: "meeting-connection", class: "connection-notice" }, [
            ...(offline ? [cloudOffIcon()] : []),
            node("div", { role: "status" }, [
                node("strong", {}, [copy.message]),
                ...(copy.detail ? [node("p", {}, [copy.detail])] : []),
                ...(copy.context ? [node("p", {}, [copy.context])] : []),
            ]),
        ]);
        if (!isPrompt) {
            const retry = button("connection-retry", "", [t("connectionRetry")]);
            retry.addEventListener("click", async () => {
                retry.disabled = true;
                try {
                    const response = await send({ type: "recorder-connection-retry" });
                    if (response?.error && !el("meeting-connection")) showError(new Error(response.error));
                }
                catch (error) { showError(error); }
                finally { retry.disabled = false; }
            });
            box.append(retry);
        }
        box.dataset.copy = key;
        parent.append(box);
    }

    function renderPrompt(message) {
        const app = t("appName");
        surface.className = `surface prompt${message.pinned ? "" : " unpinned"}`;
        surface.replaceChildren(
            node("header", { class: "prompt-header" }, [
                logo(), node("h2", { id: "title" }, [t("meetingPromptTitle", app)]),
                button("close", "close", ["×"], { "aria-label": t("meetingPromptClose") }),
            ]),
            ...(!message.disconnected ? [renderPromptMain(message)] : []),
            node("p", { class: "notice" }, [
                node("span", { id: "notice-label" }, [t("meetingPromptNoticeLabel")]), " ",
                node("span", { id: "notice" }, [message.notice ?? ""]),
            ]),
            node("div", { id: "prompt-extra", class: "prompt-extra" }),
            node("p", { id: "action-error", class: "error", role: "status" }),
        );
        if (message.agendas?.length) {
            el("prompt-extra").append(node("p", { class: "agenda-line" }, [
                t("agendaTitle"), ": ", message.agendas.length === 1
                    ? message.agendas[0].title
                    : t("agendaMultiple", String(message.agendas.length)),
            ]));
        }
        el("close").addEventListener("click", dismiss);
    }

    function levelMeter(id, name, path) {
        return node("span", { id, class: "level", role: "img", "aria-label": name, title: name }, [
            svgNode("svg", {
                viewBox: "0 0 24 24", fill: "none", stroke: "currentColor",
                "stroke-width": 2, "stroke-linecap": "round", "stroke-linejoin": "round", "aria-hidden": "true",
            }, [svgNode("path", { d: path })]),
            node("span", { id: `${id}-bars`, class: "level-bars", "aria-hidden": "true" },
                Array.from({ length: 4 }, () => node("span", { class: "level-fill" }))),
        ]);
    }

    function paintLevel(id, db, bands) {
        const { dbToFraction } = globalThis.recorderLevels;
        const bars = el(id).children;
        for (let index = 0; index < bars.length; index++) {
            bars[index].style.height = `${Math.round(2 + 12 * dbToFraction(bands?.[index] ?? db))}px`;
        }
    }

    function paintLevels({ micDb, systemDb, micBands, systemBands }) {
        paintLevel("mic-level-bars", micDb, micBands);
        paintLevel("system-level-bars", systemDb, systemBands);
    }

    function clearLevels() {
        clearTimeout(levelTimer);
        if (el("mic-level")) paintLevels({ micDb: -100, systemDb: -100 });
    }

    function closeLevels() {
        clearTimeout(levelRetryTimer);
        levelRetryTimer = undefined;
        levelRetryDelay = 1000;
        const port = levelPort;
        levelPort = null;
        port?.disconnect();
        clearLevels();
    }

    function canSubscribeToLevels() {
        return currentView === "recording" && host.isConnected && !collapsed && !document.hidden &&
            !currentState.captureStopping && Boolean(chrome.runtime?.id);
    }

    function retryLevels() {
        if (!canSubscribeToLevels()) return;
        levelRetryTimer = setTimeout(() => {
            levelRetryTimer = undefined;
            updateLevels();
        }, levelRetryDelay);
        levelRetryDelay = Math.min(levelRetryDelay * 2, 5000);
    }

    function updateLevels() {
        if (!canSubscribeToLevels()) {
            if (levelPort || levelRetryTimer != null) closeLevels();
            return;
        }
        if (levelPort || levelRetryTimer != null || !chrome.runtime.connect) return;
        let port;
        try {
            port = chrome.runtime.connect({ name: "meeting-levels" });
        } catch {
            retryLevels();
            return;
        }
        levelPort = port;
        port.onDisconnect.addListener(() => {
            if (levelPort !== port) return;
            levelPort = null;
            clearLevels();
            retryLevels();
        });
        port.onMessage.addListener((levels) => {
            if (levelPort !== port) return;
            if (!host.isConnected) {
                closeLevels();
                return;
            }
            levelRetryDelay = 1000;
            paintLevels(levels);
            clearTimeout(levelTimer);
            levelTimer = setTimeout(clearLevels, 500);
        });
    }

    function updateCollapsed() {
        surface.classList.toggle("collapsed", collapsed);
        el("pill-details").hidden = collapsed;
        el("folder-fixed").hidden = collapsed || currentState.recordingFolderOverride === true;
        el("start-folder-notice").hidden = collapsed || !currentState.startFolderNotice;
        el("dot-toggle").setAttribute(
            "aria-label",
            t(collapsed ? "meetingPromptExpand" : "meetingPromptCollapse"),
        );
        el("dot-toggle").title = el("dot-toggle").getAttribute("aria-label");
        el("dot-toggle").setAttribute("aria-expanded", String(!collapsed));
        el("pill-folder").hidden = collapsed || !folderOpen;
        el("folder-toggle").setAttribute("aria-expanded", String(!collapsed && folderOpen));
        updateLevels();
    }

    function showScreenshotFeedback(reply) {
        const feedback = el("screenshot-feedback");
        clearTimeout(screenshotFeedbackTimer);
        screenshotFeedbackTimer = setTimeout(() => feedback.replaceChildren(), reply.ok ? 4000 : 8000);
        feedback.classList.toggle("error", !reply.ok);
        if (!reply.ok) {
            feedback.textContent = reply.error || t("screenshotTryAgain");
            text("screenshot-announcement", feedback.textContent);
            if (reply.code === "screenshotNeedsInvoke" &&
                (!screenshotControls?.shortcut || reply.error === t("screenshotNeedsShortcut"))) {
                const change = button("pill-shortcuts", "", [t("shortcutsChange")]);
                change.addEventListener("click", screenshotClick("open-screenshot-shortcuts"));
                feedback.append(" ", change);
            }
            return;
        }
        const seconds = Math.floor(reply.offsetMs / 1000);
        const time = `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
        const show = button("screenshot-show", "", [t("screenshotShow")]);
        show.addEventListener("click", screenshotClick("open-screenshots"));
        feedback.replaceChildren(t("screenshotSaved", time), " · ", show);
        text("screenshot-announcement", t("screenshotTaken", time));
    }

    function screenshotClick(type) {
        return async (event) => {
            if (!event.isTrusted || !currentState?.screenshotEligible) return;
            const { captureId } = currentState;
            const reply = await send({ type, captureId, gesture: true }).catch(() => null);
            if (currentView !== "recording" || currentState.captureId !== captureId || !currentState.screenshotEligible) return;
            if (reply?.ok && type === "take-screenshot") {
                updateScreenshotCount(reply.count);
                showScreenshotFeedback(reply);
            } else if (!reply?.ok) showScreenshotFeedback(reply ?? {});
        };
    }

    function updateScreenshotCount(count) {
        const button = el("screenshot-count");
        button.hidden = !count;
        button.textContent = String(count);
        button.title = t("screenshotsShowCount", String(count));
        button.setAttribute("aria-label", button.title);
    }

    function renderRecording(state, connection) {
        if (currentView !== "recording") {
            folderMetadata.clear();
            collapsed = false;
            folderOpen = false;
            surface.className = "surface pill";
            surface.replaceChildren(
                node("div", { class: "pill-row" }, [
                    node("img", { class: "logo", src: LOGO_SRC, alt: "", "aria-label": t("meetingPromptRecording", t("appName")), title: t("meetingPromptRecording", t("appName")), role: "img" }),
                    button("dot-toggle", "dot-button", [node("span", { class: "dot", "aria-hidden": "true" })]),
                    node("span", { id: "pill-details", style: "display:contents" }, [
                        node("span", { id: "elapsed", class: "elapsed" }),
                        node("span", { id: "offline-badge", class: "local-badge", hidden: "" }, [t("offlineBadge")]),
                        node("span", { id: "folder-target", class: "folder-target" }, [
                            button("folder-toggle", "folder-button", [], { "aria-controls": "pill-folder", "aria-expanded": "false", "aria-haspopup": "listbox" }),
                            button("folder-remove", "folder-remove", [controlIcon("x")]),
                        ]),
                        button("pill-agenda", "pill-icon", [controlIcon("checklist")], { hidden: "", "aria-label": t("agendaTitle"), title: t("agendaTitle") }),
                        node("span", { id: "screenshot-segment", class: "screenshot-segment", hidden: "" }, [
                            button("screenshot-camera", "screenshot-camera", [controlIcon("camera")], { "aria-label": t("screenshotTake") }),
                            button("screenshot-count", ""),
                        ]),
                        node("span", { class: "levels" }, [
                            levelMeter("mic-level", t("meetingMicLevel"), "M9 6a3 3 0 0 1 6 0v6a3 3 0 0 1-6 0ZM5 10v2a7 7 0 0 0 14 0v-2M12 19v3"),
                            levelMeter("system-level", t("meetingAudioLevel"), "M11 5 6 9H3v6h3l5 4ZM15 9a4 4 0 0 1 0 6m3-9a8 8 0 0 1 0 12"),
                        ]),
                        button("stop", "stop", [node("span", { "aria-hidden": "true" })], { "aria-label": t("stopSave"), title: t("stopSave") }),
                    ]),
                ]),
                node("p", { id: "screenshot-feedback" }),
                node("p", { id: "screenshot-announcement", class: "pill-sr-only", "aria-live": "polite" }),
                node("span", { id: "folder-fixed", class: "hint folder-fixed", hidden: "" }),
                node("div", { id: "pill-folder", class: "field", hidden: "" }),
                node("p", { id: "start-folder-notice", class: "error", role: "status", hidden: "" }),
                node("p", { id: "action-error", class: "error", role: "status" }),
            );
            el("screenshot-camera").addEventListener("click", screenshotClick("take-screenshot"));
            el("screenshot-count").addEventListener("click", screenshotClick("open-screenshots"));
            let pickingByPointer = false;
            recordingFolder = globalThis.recorderFolders.createRecordingFolder({
                container: el("pill-folder"),
                prefix: "meeting-folder",
                t,
                request: async (params) => {
                    const response = await send({ type: "get-folders", ...params });
                    if (response?.ok) {
                        for (const folder of response.folders ?? []) folderMetadata.set(folder.id, folder);
                        if (currentView === "recording") renderFolderTarget(currentState);
                    }
                    return response;
                },
                send,
                onPick: () => {
                    if (currentView !== "recording") return;
                    // Read before the focus moves: leaving the picker resets it.
                    const pickedByPointer = pickingByPointer;
                    folderOpen = false;
                    updateCollapsed();
                    el("folder-toggle").focus();
                    // Chrome shows a ring on every focus that comes from a text field, also when the folder was picked with the mouse.
                    el("folder-toggle").classList.toggle("picked-by-pointer", pickedByPointer);
                },
            });
            el("pill-folder").addEventListener("pointerdown", () => { pickingByPointer = true; });
            for (const type of ["focusout", "keydown"]) el("pill-folder").addEventListener(type, () => { pickingByPointer = false; });
            for (const type of ["blur", "keydown"]) el("folder-toggle").addEventListener(type, () => el("folder-toggle").classList.remove("picked-by-pointer"));
            el("dot-toggle").addEventListener("click", () => {
                collapsed = !collapsed;
                updateCollapsed();
            });
            el("folder-remove").addEventListener("click", async () => {
                if (currentState.recordingFolderOverride !== true) return;
                folderOpen = false;
                updateCollapsed();
                el("folder-toggle").focus();
                try {
                    await recordingFolder.clear();
                } catch (error) {
                    showError(error);
                }
            });
            el("folder-toggle").addEventListener("click", () => {
                if (currentState.recordingFolderOverride !== true) return;
                folderOpen = !folderOpen;
                updateCollapsed();
                if (folderOpen) el("meeting-folder-picker").focus();
            });
            el("pill-agenda").addEventListener("click", () => {
                void send({ type: "open-agenda" }).catch(showError);
            });
            recordingStop = globalThis.recorderRecordingStop.bindRecordingStop(el("stop"), {
                t, send, onError: showError, primaryClass: "stop", logoSrc: LOGO_SRC,
            });
        }
        recordingStop.update(state, true);
        el("screenshot-segment").hidden = !state.screenshotEligible || state.captureMode !== "tab";
        el("screenshot-camera").title = screenshotControls?.shortcut
            ? t("screenshotTakeWithShortcut", screenshotControls.shortcut) : t("screenshotTake");
        updateScreenshotCount(state.screenshotCount ?? 0);
        if (!state.screenshotEligible) el("screenshot-feedback").replaceChildren();
        el("pill-agenda").hidden = !state.agendas?.length;
        el("offline-badge").hidden = !state.offline;
        surface.classList.toggle("offline", Boolean(state.offline));
        renderFolderTarget(state);
        recordingFolder.render({ ...state, state: "recording" }, { refresh: !connection });
        const folderNotice = el("start-folder-notice");
        const notice = state.startFolderNotice ?? "";
        if (folderNotice.textContent !== notice) folderNotice.textContent = notice;
        const notices = [state.sourceEnded ? t("sourceEndedNotice") : "", state.uploadNotice || state.error || ""];
        text("action-error", notices.filter(Boolean).join(" "));
        updateCollapsed();
        const tick = () => {
            if (!chrome.runtime?.id) {
                hide();
                return;
            }
            const seconds =
                Math.max(
                    0,
                    Math.floor(
                        (Date.now() - Date.parse(state.startedAt)) / 1000,
                    ),
                ) || 0;
            const hours = Math.floor(seconds / 3600);
            const minutes = String(Math.floor(seconds / 60) % 60).padStart(2, "0");
            const remainder = String(seconds % 60).padStart(2, "0");
            text("elapsed", `${hours ? `${hours}:` : ""}${minutes}:${remainder}`);
        };
        tick();
        clearInterval(timer);
        timer = setInterval(tick, 1000);
    }

    function render(message) {
        renderVersion += 1;
        if (message.view === "hidden") {
            hide();
            return;
        }
        if (
            message.view === "stopped" &&
            !message.connection && !message.state?.uploadNotice && stoppedCapture === (message.state?.captureId ?? message.state?.sessionId)
        )
            return;
        clearTimeout(hideTimer);
        cancelBlinkCopyTimer();
        const top = `${message.topOffset ?? 16}px`;
        host.style.setProperty("top", top, "important");
        surface.style.setProperty("--banner-top", top);
        const label = viewLabel(message);
        surface.setAttribute("aria-label", label);
        if (currentState?.captureId !== message.state?.captureId) {
            clearTimeout(screenshotFeedbackTimer);
            el("screenshot-feedback")?.replaceChildren();
            el("screenshot-announcement")?.replaceChildren();
        }
        currentState = message.state ?? null;
        screenshotControls = message.screenshotControls;
        if (message.view !== "recording") {
            clearInterval(timer);
            clearTimeout(screenshotFeedbackTimer);
            closeLevels();
            recordingStop?.destroy();
        }
        if (message.view === "prompt") renderPrompt(message);
        else if (message.view === "recording") renderRecording(message.state, message.connection);
        else {
            surface.className = "surface confirmation";
            surface.replaceChildren();
            const status = document.createElement("p");
            status.setAttribute("role", "status");
            const isError = message.view === "error";
            if (isError) {
                status.textContent = message.state.error || (message.connection ? "" : t("somethingWrong"));
                status.className = "error";
                surface.append(node("h2", {}, [label]));
            } else {
                status.textContent = t(
                    "meetingPromptStopped",
                );
                if (message.view === "waiting") status.textContent = label;
                if (message.view === "stopped" && message.connection) status.textContent = t("uploadingRecording");
                if (message.view === "stopped" && message.state?.uploadNotice) {
                    const stage = message.state.state === "finalizing" ? "processingRecording" : "uploadingRecording";
                    status.textContent = `${t(stage)} ${message.state.uploadNotice}`;
                }
            }
            surface.append(status);
            if (isError) {
                const close = document.createElement("button");
                close.type = "button";
                close.textContent = t("dismiss");
                close.addEventListener("click", dismiss);
                surface.append(close);
            }
            if (message.view === "stopped" && !message.connection && !message.state?.uploadNotice) {
                stoppedCapture = message.state?.captureId ?? message.state?.sessionId;
                hideTimer = setTimeout(hide, 3500);
            }
        }
        const isPrompt = message.view === "prompt";
        const connection = isPrompt && message.disconnected
            ? { ...message.connection, context: t("meetingPromptReachable", t("appName")) }
            : message.connection;
        renderConnection(connection, isPrompt ? el("prompt-extra") : surface, isPrompt);
        currentView = message.view;
        if (globalThis.recorderScreenshotLease) suppressScreenshot(globalThis.recorderScreenshotLease);
        if (!host.isConnected) {
            document.getElementById("recorder-meeting-banner")?.remove();
            document.documentElement.append(host);
        }
        updateLevels();

    }

    for (const type of ["keyup", "keypress", "beforeinput", "input"]) {
        surface.addEventListener(type, (event) => event.stopPropagation());
    }
    surface.addEventListener("keydown", (event) => {
        event.stopPropagation();
        if (event.key !== "Escape") return;
        if (currentView === "prompt") void dismiss();
        else if (currentView === "recording") {
            folderOpen = false;
            collapsed = true;
            updateCollapsed();
            el("dot-toggle").focus();
        } else if (currentView === "error") void dismiss();
        else hide();
    });

    chrome.runtime.onMessage.addListener((message, sender, respond) => {
        if (sender.id !== chrome.runtime.id || sender.tab) return false;
        if (message?.type === "meeting-banner-blink-stopped") {
            clearBlinkCopy(message.blinkUntil);
            return false;
        }
        if (message?.type === "meeting-screenshot-saved" && currentView === "recording" &&
            currentState?.screenshotEligible && currentState.captureId === message.captureId) {
            updateScreenshotCount(message.count);
            showScreenshotFeedback({ ok: true, offsetMs: message.offsetMs });
        }
        if (message?.type !== "meeting-banner") return false;
        render(message);
        const visible = host.isConnected && currentView === "prompt";
        respond({ visible, consentShown: visible && root.querySelector(".prompt-main kbd") !== null });
        return false;
    });
    function refresh() {
        if (!chrome.runtime?.id) {
            hide();
            return;
        }
        const version = renderVersion;
        const hideIfCurrent = () => { if (version === renderVersion) hide(); };
        void send({ type: "meeting-banner-ready" })
            .then((response) => { if (!response?.ok) hideIfCurrent(); })
            .catch(hideIfCurrent);
    }
    globalThis.recorderMeetingBanner = { refresh, suppressScreenshot, releaseScreenshot, screenshotStatus };
    window.addEventListener("pagehide", closeLevels);
    window.addEventListener("pageshow", (event) => {
        if (event.isTrusted === false) return;
        refresh();
    });
    document.addEventListener("visibilitychange", updateLevels);
    window.addEventListener("online", () => {
        if (host.isConnected && el("meeting-connection")) void send({ type: "recorder-connection-retry" }).catch(() => {});
    });
    refresh();
})();
