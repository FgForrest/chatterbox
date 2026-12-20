(() => {
    const LRM = "\u200E";

    function createFolderCombobox({
        input,
        listbox,
        panel,
        status,
        hint,
        onPick,
        request,
        save,
        saveOnRefresh = save,
        t,
        saveImmediately = false,
        keepUnavailable = false,
    }) {
        let readOnly = false;
        const optionPrefix =
            listbox.id === "folder-listbox"
                ? "folder-option"
                : `${listbox.id}-option`;
        let remembered = null;
        let results = [];
        let options = [];
        let active = -1;
        let query = "";
        let open = false;
        let loading = false;
        let error = false;
        let timer;
        let version = 0;
        let selectionVersion = 0;
        let pending = null;
        let inFlight = false;
        let saving = Promise.resolve();

        function persist(refresh = false) {
            const settings = {
                folderId: remembered?.id ?? null,
                folderLabel: remembered?.label ?? null,
                folderScope: remembered?.scope ?? null,
            };
            const saver = refresh ? saveOnRefresh : save;
            saving = saveImmediately ? saver(settings) : saving.catch(() => {}).then(() => saver(settings));
            return saving;
        }

        function selectedLabel() {
            return remembered?.label || t("fileLater");
        }

        function showSelection() {
            input.value = `${selectedLabel()}${LRM}`;
            input.title = selectedLabel();
        }

        function render() {
            if (hint) hint.hidden = !readOnly && query.length >= 2;
            panel.hidden = !open;
            input.setAttribute("aria-expanded", String(open));
            input.setAttribute("aria-busy", String(loading));
            options = [
                { id: null, label: t("fileLater") },
                ...visibleChoices(),
            ];
            if (active >= options.length) active = -1;
            input.setAttribute(
                "aria-activedescendant",
                open && active >= 0 ? `${optionPrefix}-${active}` : "",
            );
            listbox.replaceChildren(
                ...options.map((option, index) => {
                    const node = document.createElement("div");
                    node.id = `${optionPrefix}-${index}`;
                    node.className = "folder-option";
                    node.setAttribute("role", "option");
                    node.setAttribute(
                        "aria-selected",
                        String(option.id === (remembered?.id ?? null)),
                    );
                    node.setAttribute("data-active", String(index === active));
                    if (option.restricted === true || option.sharedWithPeople) {
                        const icon = document.createElementNS("http://www.w3.org/2000/svg", "svg");
                        icon.setAttribute("viewBox", "0 0 24 24");
                        icon.setAttribute("width", "16");
                        icon.setAttribute("height", "16");
                        icon.setAttribute("fill", "none");
                        icon.setAttribute("stroke", "currentColor");
                        icon.setAttribute("stroke-width", "2");
                        icon.setAttribute("aria-hidden", "true");
                        icon.style.cssText = `color:${option.restricted === true ? "var(--restricted, #647119)" : "#9c5e8f"};vertical-align:middle;margin-right:6px`;
                        const path = document.createElementNS("http://www.w3.org/2000/svg", "path");
                        path.setAttribute("d", option.restricted === true
                            ? "M10 20H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h3.9a2 2 0 0 1 1.69.9l.81 1.2a2 2 0 0 0 1.67.9H20a2 2 0 0 1 2 2v2.5 M20 17v-2a2 2 0 1 0-4 0v2"
                            : "M2 9V5a1 1 0 0 1 1-1h5l2 2h11a1 1 0 0 1 1 1v12a1 1 0 0 1-1 1H3a1 1 0 0 1-1-1v-1 M2 13h10 M9 10l3 3-3 3");
                        if (option.restricted === true) {
                            icon.setAttribute("class", "lucide lucide-folder-lock");
                            icon.setAttribute("stroke-linecap", "round");
                            icon.setAttribute("stroke-linejoin", "round");
                            const lock = document.createElementNS(icon.namespaceURI, "rect");
                            for (const [key, value] of Object.entries({ width: "8", height: "5", x: "14", y: "17", rx: "1" })) lock.setAttribute(key, value);
                            icon.append(lock);
                        }
                        icon.append(path);
                        node.append(icon, document.createTextNode(option.label));
                    } else {
                        node.textContent = option.label;
                    }
                    node.title = option.label;
                    node.addEventListener("mousedown", (event) =>
                        event.preventDefault(),
                    );
                    node.addEventListener("click", (event) => pick(option, event.detail > 0));
                    return node;
                }),
            );
            listbox.children[active]?.scrollIntoView?.({ block: "nearest" });
            status.textContent = statusMessage();
        }

        function visibleChoices() {
            if (query.length >= 2) return results;
            return remembered ? [remembered] : [];
        }

        function statusMessage() {
            if (loading) return t("foldersLoading");
            if (error) return t("folderSearchFailed");
            if (query.length >= 2 && results.length === 0) {
                return t("noFoldersFound");
            }
            return "";
        }

        function cancelSearch() {
            clearTimeout(timer);
            pending = null;
            version += 1;
            loading = false;
            error = false;
        }

        function close() {
            cancelSearch();
            open = false;
            query = "";
            active = -1;
            showSelection();
            render();
        }

        function pick(option, byMouse = false) {
            remembered = option.id ? option : null;
            selectionVersion += 1;
            const saved = persist().then(() => onPick?.(byMouse));
            void saved.catch(() => {});
            close();
            return saved;
        }

        async function pump() {
            if (inFlight || !pending) return;
            const job = pending;
            pending = null;
            inFlight = true;
            try {
                const response = await request(job.params);
                if (job.selection !== undefined) {
                    if (job.selection !== selectionVersion) return;
                    if (response?.ok && response.folders?.[0]) {
                        remembered = response.folders[0];
                        await persist(true).catch(() => {});
                    } else if (response?.status === 404 && !keepUnavailable) {
                        remembered = null;
                        await persist(true).catch(() => {});
                    } else if (response?.ok === false) {
                        error = true;
                    }
                    if (!open) showSelection();
                } else if (job.version === version) {
                    results = response?.ok ? (response.folders ?? []) : [];
                    error = !response?.ok;
                    loading = false;
                }
            } catch {
                if (job.selection === undefined && job.version === version) {
                    error = true;
                    loading = false;
                }
            } finally {
                inFlight = false;
                render();
                void pump();
            }
        }

        input.addEventListener("focus", () => {
            if (readOnly) return;
            open = true;
            query = "";
            active = -1;
            input.value = selectedLabel();
            input.select();
            render();
        });
        input.addEventListener("click", () => {
            if (readOnly) return;
            if (!open) {
                open = true;
                input.select();
                render();
            }
        });
        input.addEventListener("blur", close);
        input.addEventListener("input", () => {
            if (readOnly) return;
            cancelSearch();
            open = true;
            query = input.value.replaceAll(LRM, "").trim();
            active = -1;
            results = [];
            if (query.length >= 2) {
                loading = true;
                const currentVersion = version;
                const q = query;
                timer = setTimeout(() => {
                    pending = { params: { q }, version: currentVersion };
                    void pump();
                }, 200);
            }
            render();
        });
        input.addEventListener("keydown", (event) => {
            if (readOnly) return;
            if (event.key === "Escape") {
                event.preventDefault();
                close();
            } else if (event.key === "ArrowDown" || event.key === "ArrowUp") {
                event.preventDefault();
                open = true;
                active =
                    event.key === "ArrowDown"
                        ? (active + 1) % options.length
                        : (active <= 0 ? options.length : active) - 1;
                render();
            } else if (event.key === "Enter" && open && active >= 0) {
                event.preventDefault();
                pick(options[active]);
            }
        });

        return {
            reset(settings, options = {}) {
                readOnly = options.readOnly === true;
                input.readOnly = readOnly;
                input.setAttribute("aria-readonly", String(readOnly));
                cancelSearch();
                selectionVersion += 1;
                remembered = settings.folderId
                    ? {
                          id: settings.folderId,
                          label: settings.folderLabel || t("savedFolder"),
                          scope: settings.folderScope ?? null,
                      }
                    : null;
                close();
                if (remembered && !readOnly && options.refresh !== false) {
                    pending = {
                        params: { id: remembered.id },
                        selection: selectionVersion,
                    };
                    void pump();
                }
            },
            clear: () => readOnly ? Promise.resolve() : pick({ id: null }),
            saved: () => saving,
            close() {
                if (open) close();
            },
        };
    }

    function createFolderField({
        container,
        prefix = "folder",
        onPick,
        request,
        save,
        saveOnRefresh = save,
        t,
        saveImmediately = false,
        keepUnavailable = false,
    }) {
        const node = (tag, suffix, className, attributes = {}) => {
            const element = document.createElement(tag);
            element.id = `${prefix}-${suffix}`;
            if (className) element.className = className;
            for (const [key, value] of Object.entries(attributes)) {
                element.setAttribute(key, value);
            }
            return element;
        };
        const results = node("div", "results", "folder-results", { hidden: "" });
        results.append(
            node("div", "listbox", "folder-listbox", { role: "listbox", "aria-labelledby": `${prefix}-label` }),
            node("p", "status", "folder-status hint", { role: "status", "aria-live": "polite" }),
        );
        container.replaceChildren(
            node("label", "label", "", { for: `${prefix}-picker` }),
            node("input", "picker", "folder-picker", {
                type: "text", role: "combobox", "aria-autocomplete": "list",
                "aria-expanded": "false", "aria-controls": `${prefix}-listbox`,
                "aria-activedescendant": "", "aria-describedby": `${prefix}-hint`, autocomplete: "off",
            }),
            node("span", "hint", "hint"),
            results,
            node("p", "error", "error hint", { role: "status", hidden: "" }),
        );
        const root = container.getRootNode?.() ?? document;
        const el = (suffix) => root.getElementById(`${prefix}-${suffix}`);
        el("label").textContent = t("folder");
        const combobox = createFolderCombobox({
            input: el("picker"),
            listbox: el("listbox"),
            panel: el("results"),
            status: el("status"),
            hint: el("hint"),
            onPick,
            request,
            save: (settings) => persistFolder(settings, save),
            saveOnRefresh: (settings) => persistFolder(settings, saveOnRefresh),
            t,
            saveImmediately,
            keepUnavailable,
        });
        async function persistFolder(settings, saver) {
            try {
                await saver(settings);
                el("error").hidden = true;
            } catch (error) {
                el("error").textContent =
                    error?.message || t("folderChangeFailed");
                el("error").hidden = false;
                throw error;
            }
        }
        return {
            reset(settings, options = {}) {
                el("hint").textContent = t(
                    options.readOnly
                        ? "folderFixedAtStart"
                        : "folderSearchHint",
                );
                combobox.reset(settings, options);
            },
            clear: combobox.clear,
            saved: combobox.saved,
            close: combobox.close,
        };
    }

    function createRecordingFolder({ container, prefix, request, send, t, onPick }) {
        let current = null;
        let signature = "";
        let field;
        async function saveFolder(folder, remember = true) {
            try {
                const response = await send({
                    type: "set-recording-folder",
                    sessionId: current.sessionId,
                    ...folder,
                    ...(!remember ? { remember: false } : {}),
                });
                if (!response?.ok)
                    throw new Error(response?.error || t("folderChangeFailed"));
            } catch (error) {
                field.reset(current, {
                    readOnly: current.recordingFolderOverride !== true,
                    refresh: false,
                });
                throw error;
            }
        }
        return {
            render(state, { refresh = true } = {}) {
                container.hidden = state.state !== "recording" || state.stopped;
                if (container.hidden) return;
                field ??= createFolderField({
                    container,
                    prefix,
                    onPick,
                    request,
                    t,
                    save: (folder) => saveFolder(folder),
                    saveOnRefresh: (folder) => saveFolder(folder, false),
                    saveImmediately: true,
                    keepUnavailable: true,
                });
                current = state;
                const next = JSON.stringify([
                    state.sessionId,
                    state.folderId,
                    state.folderLabel,
                    state.folderScope,
                    state.recordingFolderOverride,
                    refresh,
                ]);
                if (signature === next) return;
                signature = next;
                field.reset(state, {
                    readOnly: state.recordingFolderOverride !== true,
                    refresh,
                });
            },
            clear: () => field?.clear(),
            saved: () => field?.saved().catch(() => {}) ?? Promise.resolve(),
            close: () => field?.close(),
        };
    }

    Object.defineProperty(globalThis, "recorderFolders", {
        value: {
            createFolderCombobox,
            createFolderField,
            createRecordingFolder,
        },
        configurable: true,
    });
})();
