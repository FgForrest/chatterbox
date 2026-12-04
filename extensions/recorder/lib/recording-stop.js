(() => {
    function bindRecordingStop(stop, { t, send, onRequest, onStopped, onError, primaryClass }) {
        let target;
        let stopping = false;
        let request;
        let choice;
        let removeDismissListeners;
        let wasHidden;

        function closeChoice(restoreFocus = false) {
            if (!choice) return;
            removeDismissListeners();
            choice.remove();
            choice = null;
            stop.hidden = wasHidden;
            if (restoreFocus) stop.focus();
        }

        function cancel(event) {
            if (request?.phase !== "choice") return;
            request = null;
            stop.disabled = false;
            closeChoice(event.type === "keydown");
        }

        function inside(event) {
            if (!event.composedPath().includes(choice)) cancel(event);
        }

        function showChoice(agendaId) {
            const doc = stop.ownerDocument;
            const view = doc.defaultView;
            const root = stop.getRootNode();
            const shadow = root.host ? root : null;
            const outside = (event) => {
                if (event.target !== shadow?.host) inside(event);
            };
            choice = doc.createElement("div");
            choice.className = "stop-agenda-choice";
            choice.setAttribute("role", "group");
            const hint = doc.createElement("p");
            hint.id = `${stop.id}-agenda-hint`;
            hint.className = "hint";
            hint.textContent = t("stopAgendaUntouched");
            choice.setAttribute("aria-labelledby", hint.id);
            const attach = doc.createElement("button");
            const none = doc.createElement("button");
            attach.className = primaryClass;
            for (const [button, value, label] of [
                [attach, "attach", "stopAttachAgenda"],
                [none, "none", "stopWithoutAgenda"],
            ]) {
                button.type = "button";
                button.textContent = t(label);
                button.setAttribute("aria-describedby", hint.id);
                button.addEventListener("click", () => {
                    if (request?.phase !== "choice") return;
                    request.phase = "stopping";
                    attach.disabled = none.disabled = true;
                    void submit(request, { agenda: value, expectedAgendaId: agendaId });
                });
            }
            choice.append(hint, attach, none);
            choice.addEventListener("focusout", (event) => {
                if (!choice?.contains(event.relatedTarget)) cancel(event);
            });
            choice.addEventListener("keydown", (event) => {
                if (event.key !== "Escape" || request?.phase !== "choice") return;
                event.preventDefault();
                event.stopPropagation();
                cancel(event);
            });
            view.addEventListener("click", outside, true);
            view.addEventListener("blur", cancel);
            shadow?.addEventListener("click", inside, true);
            removeDismissListeners = () => {
                view.removeEventListener("click", outside, true);
                view.removeEventListener("blur", cancel);
                shadow?.removeEventListener("click", inside, true);
            };
            wasHidden = stop.hidden;
            stop.hidden = true;
            stop.after(choice);
            attach.focus();
        }

        async function submit(attempt, fields) {
            try {
                const response = await send({ type: "stop-recording", reason: "user", ...attempt.identity, ...fields });
                if (request !== attempt) return;
                if (!response?.ok) throw new Error(response?.error ?? t("somethingWrong"));
                if (!stopping && attempt.phase === "checking" && response.agendaChoice && response.agendaId) {
                    attempt.phase = "choice";
                    showChoice(response.agendaId);
                } else {
                    request = null;
                    closeChoice();
                    onStopped?.();
                }
            } catch (error) {
                if (request !== attempt) return;
                request = null;
                stop.disabled = stopping;
                closeChoice(true);
                onError?.(error);
            }
        }

        function click() {
            if (!target || stopping || request) return;
            request = { identity: target, phase: "checking" };
            stop.disabled = true;
            onRequest?.();
            void submit(request, { askAgenda: true });
        }
        stop.addEventListener("click", click);

        function update(state, active) {
            const captureId = state?.captureId ?? state?.bufferId;
            const sessionId = state?.sessionId;
            const next = active && !state?.stopped
                ? (captureId ? { captureId } : sessionId ? { sessionId } : null)
                : null;
            stopping = state?.captureStopping === true;
            if (next?.captureId !== target?.captureId || next?.sessionId !== target?.sessionId ||
                (stopping && request?.phase === "choice")) {
                request = null;
                closeChoice();
            }
            if (stopping) closeChoice();
            target = next;
            stop.disabled = !target || stopping || Boolean(request);
        }

        return {
            update,
            destroy() {
                update(null, false);
                stop.removeEventListener("click", click);
            },
        };
    }

    globalThis.recorderRecordingStop = { bindRecordingStop };
})();
