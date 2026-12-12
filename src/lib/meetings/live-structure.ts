import { AppError, ErrorCode } from "@/lib/errors";

/** Refuse structural edits using the agenda state read under the transaction lock. */
export function assertAgendaNotLive(agenda: { state: string }) {
    if (agenda.state === "live")
        throw new AppError(
            ErrorCode.AGENDA_MEETING_LIVE,
            "The meeting is in progress. You can mark points discussed, write notes, change task status, and add top-level points at the end. End the meeting to change the agenda structure.",
            409,
            { reason: "meeting_live" },
        );
}
