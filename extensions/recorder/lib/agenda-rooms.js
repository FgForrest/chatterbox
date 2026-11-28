import { agendaRoom, supportsAgendaRoomIds, supportsAgendaRooms } from "./agendas.js";

/** A recording declares only a validated identity in the paired server's format. */
export function sessionRoom(settings, tab) {
    const room = supportsAgendaRooms(settings) ? agendaRoom(settings, tab?.url) : null;
    if (!room) return {};
    return supportsAgendaRoomIds(settings) ? { room } : { meetCode: room };
}

/** Keep presence tied to the panel document, with retry timing supplied by the server. */
export function panelRoomHeartbeat(send) {
    let timer;
    let current;
    let signature;
    let stopped = false;
    let running = false;
    let pending = false;
    async function beat() {
        clearTimeout(timer);
        if (stopped || !current) return;
        if (running) { pending = true; return; }
        const sent = current;
        running = true;
        let delay = 60000;
        try {
            const response = await send({ type: "room-presence", ...sent });
            if (response?.retryAfterMs > 0) delay = Math.max(1000, response.retryAfterMs);
        } catch {}
        finally {
            running = false;
            if (stopped || !current) return;
            if (pending) { pending = false; void beat(); }
            else timer = setTimeout(beat, delay);
        }
    }
    return {
        update(settings, tab, agendaId, agendaSource) {
            const code = supportsAgendaRooms(settings) ? agendaRoom(settings, tab?.url) : null;
            const next = code ? {
                tabId: tab.id, roomCode: code, agendaId: agendaId ?? null,
                ...(agendaId && agendaSource === "join" ? { agendaSource } : {}),
            } : null;
            const key = code ? JSON.stringify([settings.serverUrl, settings.connectionId, code, next]) : null;
            if (key === signature) return;
            signature = key;
            current = next;
            clearTimeout(timer);
            if (current) void beat();
        },
        stop() { stopped = true; current = null; clearTimeout(timer); },
    };
}
