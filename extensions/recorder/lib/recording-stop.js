(() => {
    /**
     * Bind a recorder Stop button. The first click asks the worker; when the
     * meeting still runs or an untouched agenda needs a choice, a modal dialog
     * asks before anything stops. `persistent` keeps that dialog open when the
     * window loses focus or the backdrop is clicked; `request(fields, from)` starts
     * the same check without a click, and a dismissed dialog gives the focus back
     * to `from`, or to `stop` once `from` is inert. `link(button)` gives another
     * button the same disabled state.
     */
    function bindRecordingStop(stop, { t, send, onRequest, onStopped, onError, onCancel, primaryClass, logoSrc, persistent = false }) {
        let target;
        let stopping = false;
        let request;
        let dialog;
        let removeDismissListeners;
        let pendingPort;
        let reportStop;
        const linked = new Set([stop]);

        function disable(value) {
            for (const button of linked) button.disabled = value;
        }

        function clearPendingPort() {
            const port = pendingPort;
            pendingPort = null;
            port?.disconnect();
        }

        function connectPendingPort(attempt, reconnect = true) {
            if (!reportStop || !attempt.identity.captureId || !globalThis.chrome?.runtime?.connect) return;
            try {
                const port = chrome.runtime.connect({ name: `recorder-inline-stop:${attempt.identity.captureId}` });
                pendingPort = port;
                port.onDisconnect.addListener(() => {
                    if (pendingPort !== port) return;
                    pendingPort = null;
                    if (reconnect && request === attempt && chrome.runtime?.id) connectPendingPort(attempt, false);
                });
            } catch {}
        }

        function closeDialog(restoreFocus = false, from = stop) {
            if (!dialog) return;
            removeDismissListeners();
            dialog.remove();
            dialog = null;
            if (restoreFocus && !from.hidden) (from.closest("[inert]") ? stop : from).focus();
        }

        function cancel() {
            if (request?.phase !== "choice") return;
            const { from } = request;
            request = null;
            clearPendingPort();
            disable(false);
            closeDialog(true, from);
            onCancel?.();
        }

        function trapFocus(event) {
            const buttons = [...dialog.querySelectorAll("button:not(:disabled)")];
            if (!buttons.length) return;
            const count = buttons.length;
            const index = buttons.indexOf(stop.getRootNode().activeElement);
            let next = event.shiftKey ? count - 1 : 0;
            if (index !== -1) next = (index + (event.shiftKey ? count - 1 : 1)) % count;
            event.preventDefault();
            buttons[next].focus();
        }

        function showDialog({ meetingActive, agendaId }) {
            const doc = stop.ownerDocument;
            const view = doc.defaultView;
            const id = stop.id || "stop";
            const node = (tag, className, text) => {
                const element = doc.createElement(tag);
                if (className) element.className = className;
                if (text !== undefined) element.textContent = text;
                return element;
            };
            dialog = node("div", "stop-dialog");
            const card = node("section", "stop-dialog-card");
            card.setAttribute("role", "alertdialog");
            card.setAttribute("aria-modal", "true");
            const title = node("h2", "", t(meetingActive ? "stopMeetingActiveTitle" : "stopConfirmTitle"));
            title.id = `${id}-dialog-title`;
            card.setAttribute("aria-labelledby", title.id);
            const header = node("div", "stop-dialog-header");
            if (logoSrc) {
                const logo = node("img", "stop-dialog-logo");
                logo.src = logoSrc;
                logo.alt = "";
                header.append(logo);
            }
            header.append(title);
            card.append(header);
            const described = [];
            if (meetingActive) {
                const body = node("p", "stop-dialog-body", t("stopMeetingActiveBody"));
                body.id = `${id}-dialog-body`;
                described.push(body.id);
                card.append(body);
            }
            if (agendaId) {
                const hint = node("p", "hint", t("stopAgendaUntouched"));
                hint.id = `${id}-agenda-hint`;
                described.push(hint.id);
                card.append(hint);
            }
            if (described.length) card.setAttribute("aria-describedby", described.join(" "));
            const choices = agendaId
                ? [
                    { label: "stopAttachAgenda", className: primaryClass, fields: { agenda: "attach", expectedAgendaId: agendaId } },
                    { label: "stopWithoutAgenda", className: "", fields: { agenda: "none", expectedAgendaId: agendaId } },
                ]
                : [{ label: "stopSave", className: primaryClass, fields: {} }];
            const keep = node("button", "stop-dialog-keep", t("keepRecording"));
            keep.addEventListener("click", cancel);
            const choiceButtons = choices.map(({ label, className, fields }) => {
                const button = node("button", className, t(label));
                button.addEventListener("click", () => choose(fields));
                return button;
            });
            const buttons = [keep, ...choiceButtons];
            for (const button of buttons) button.type = "button";
            function choose(fields) {
                if (request?.phase !== "choice") return;
                request.phase = "stopping";
                for (const button of buttons) button.disabled = true;
                void submit(request, fields);
            }
            const actions = node("div", agendaId ? "stop-dialog-actions stacked" : "stop-dialog-actions");
            actions.append(...(agendaId ? [...choiceButtons, keep] : [keep, ...choiceButtons]));
            card.append(actions);
            dialog.append(card);
            dialog.addEventListener("keydown", (event) => {
                if (event.key === "Tab") {
                    trapFocus(event);
                    return;
                }
                if (event.key !== "Escape" || request?.phase !== "choice") return;
                event.preventDefault();
                event.stopPropagation();
                cancel();
            });
            dialog.addEventListener("click", (event) => {
                if (!persistent && event.target === dialog) cancel();
            });
            if (!persistent) view.addEventListener("blur", cancel);
            removeDismissListeners = () => view.removeEventListener("blur", cancel);
            stop.after(dialog);
            (meetingActive ? keep : choiceButtons[0]).focus();
        }

        async function submit(attempt, fields) {
            try {
                const response = await send({ type: "stop-recording", reason: "user", ...attempt.identity, ...fields });
                if (request !== attempt) return;
                if (!response?.ok) throw new Error(response?.error ?? t("somethingWrong"));
                const agendaId = response.agendaChoice && response.agendaId ? response.agendaId : null;
                const meetingActive = response.meetingActive === true;
                if (!stopping && attempt.phase === "checking" && (meetingActive || agendaId)) {
                    attempt.phase = "choice";
                    showDialog({ meetingActive, agendaId });
                } else {
                    request = null;
                    clearPendingPort();
                    closeDialog();
                    onStopped?.();
                }
            } catch (error) {
                if (request !== attempt) return;
                request = null;
                clearPendingPort();
                disable(stopping);
                closeDialog(true, attempt.from);
                onError?.(error);
            }
        }

        function begin(fields = {}, from = stop) {
            if (!target || stopping || request) return false;
            request = { identity: target, phase: "checking", from };
            connectPendingPort(request);
            disable(true);
            onRequest?.();
            void submit(request, { askAgenda: true, ...fields });
            return true;
        }

        function click() {
            begin();
        }
        stop.addEventListener("click", click);

        function update(state, active) {
            const captureId = state?.captureId ?? state?.bufferId;
            const sessionId = state?.sessionId;
            const next = active && !state?.stopped
                ? (captureId ? { captureId } : sessionId ? { sessionId } : null)
                : null;
            stopping = state?.captureStopping === true;
            const wasReporting = reportStop;
            reportStop = Boolean(state?.screenshots?.limits || state?.screenshotEligible);
            if (next?.captureId !== target?.captureId || next?.sessionId !== target?.sessionId ||
                (stopping && request?.phase === "choice")) {
                request = null;
                clearPendingPort();
                closeDialog();
            }
            if (reportStop && !wasReporting && request && !pendingPort) connectPendingPort(request);
            if (stopping) closeDialog();
            target = next;
            disable(!target || stopping || Boolean(request));
        }

        return {
            update,
            request: begin,
            pending: () => request?.phase ?? null,
            link(button) {
                linked.add(button);
                button.disabled = stop.disabled;
            },
            destroy() {
                update(null, false);
                stop.removeEventListener("click", click);
            },
        };
    }

    globalThis.recorderRecordingStop = { bindRecordingStop };
})();
