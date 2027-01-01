type CurrentPoint = {
    /** Top-level points only, as is `canMove`. */
    id?: string;
    text: string;
    canMove?: boolean;
    children: CurrentPoint[];
};
type PreviousPoint = {
    text: string;
    outcome: "covered" | "not_covered" | "discussed" | "open";
    children: PreviousPoint[];
};

export type AgendaDraftInput = {
    meeting: {
        title: string;
        plannedStart: string | null;
        folder: string;
        recurring: boolean;
    };
    window: {
        since: string;
        until: string;
        basis: "previous_meeting" | "fixed_30_days";
    };
    previousMeeting: {
        itemIds: string[];
        title: string;
        date: string;
        summary: string | null;
        agenda: PreviousPoint[];
    } | null;
    folderItems: {
        itemId: string;
        title: string;
        date: string;
        kind: "audio" | "mail";
        durationMinutes: number;
        summary: string;
    }[];
    tasks: {
        id: string;
        text: string;
        assignee: string | null;
        status: "open" | "done";
        statusSince: string;
        created: string;
        due: string | null;
        overdue: boolean;
        sourceItemId: string | null;
        sourceDate: string | null;
    }[];
    currentPoints: CurrentPoint[];
    dismissed: string[];
};

export const AGENDA_DRAFT_MAX_CHARS = 120_000;

/** Fit the serialized input by removing the oldest folder items and lowest-ranked tasks first. */
export function clipAgendaDraftInput(
    draft: AgendaDraftInput,
    omitted: { folderItems: number; tasks: number },
) {
    let length = JSON.stringify(draft).length;
    function trimArray<T>(rows: T[]) {
        const original = rows.length;
        while (length > AGENDA_DRAFT_MAX_CHARS && rows.length) {
            length -= JSON.stringify(rows[rows.length - 1]).length;
            rows.pop();
            if (rows.length) length -= 1;
        }
        return original - rows.length;
    }
    omitted.folderItems += trimArray(draft.folderItems);
    omitted.tasks += trimArray(draft.tasks);
    const previous = draft.previousMeeting;
    if (
        previous &&
        length > AGENDA_DRAFT_MAX_CHARS &&
        previous.summary !== null
    ) {
        length -= JSON.stringify(previous.summary).length - 4;
        previous.summary = null;
    }
    if (previous) trimArray(previous.agenda);
    trimArray(draft.dismissed);
    trimArray(draft.currentPoints);
    if (previous) trimArray(previous.itemIds);
    if (length > AGENDA_DRAFT_MAX_CHARS) {
        draft.meeting.title = draft.meeting.title.slice(0, 2000);
        draft.meeting.folder = draft.meeting.folder.slice(0, 2000);
        if (previous) previous.title = previous.title.slice(0, 2000);
    }
    return { prompt: JSON.stringify(draft), omitted };
}
