import type { agendaCandidates } from "@/lib/meetings/attachment";
import type {
    meetingCalendarEvents,
    nextMeeting,
} from "@/lib/meetings/calendar";
import type {
    getMeeting,
    listMeetings,
    olderTasks,
} from "@/lib/meetings/service";

type Json<T> = T extends Date
    ? string
    : T extends readonly (infer U)[]
      ? Json<U>[]
      : T extends object
        ? { [K in keyof T]: Json<T[K]> }
        : T;
type OptionalJob<T> = T extends { job: infer J }
    ? Omit<T, "job"> & { job?: J }
    : T;
type OptionalFields<T, K extends keyof T> = Omit<T, K> & Partial<Pick<T, K>>;
type Detail = Json<
    Exclude<Awaited<ReturnType<typeof getMeeting>>, { unchanged: true }>
>;
type SuggestedTask = NonNullable<Detail["suggestionTasks"]>[number];
export type MeetingDetail = Omit<
    Detail,
    | "cursor"
    | "aiSuggestions"
    | "suggestionTasks"
    | "folderRecordingIds"
    | "shared"
    | "receivedShare"
    | "receivedFolders"
    | "agendaTitle"
    | "textProtocol"
    | "recordingBy"
    | "points"
    | "tasks"
> & {
    textProtocol?: number;
    recordingBy?: Detail["recordingBy"];
    points: OptionalFields<
        Detail["points"][number],
        "updatedByUserId" | "groupKey" | "inHiddenBlock"
    >[];
    tasks: OptionalFields<
        Detail["tasks"][number],
        | "agendaVersion"
        | "agendaUpdatedAt"
        | "agendaUpdatedByUserId"
        | "statusChangedByUserId"
        | "blockPointId"
        | "blockPosition"
    >[];
    cursor?: string;
    agendaTitle?: string;
    shared?: Detail["shared"];
    receivedShare?: Detail["receivedShare"];
    receivedFolders?: Detail["receivedFolders"];
    suggestionTasks?: OptionalFields<
        SuggestedTask,
        "status" | "assignee" | "assigneeHint" | "dueDate"
    >[];
    folderRecordingIds?: string[];
    aiSuggestions: OptionalJob<Detail["aiSuggestions"]>;
};
export type MeetingPoint = MeetingDetail["points"][number];
export type MeetingTask = MeetingDetail["tasks"][number];
type MeetingRow = Json<Awaited<ReturnType<typeof listMeetings>>[number]>;
type OptionalMeetingRowField =
    | "received"
    | "recorded"
    | "own"
    | "calendarEventId"
    | "calendarSeriesId";
export type MeetingRowData = Omit<MeetingRow, OptionalMeetingRowField> &
    Partial<Pick<MeetingRow, OptionalMeetingRowField>>;
export type CalendarChoices = Json<
    Awaited<ReturnType<typeof meetingCalendarEvents>>
>;
export type AgendaCandidate = Json<
    Awaited<ReturnType<typeof agendaCandidates>>[number]
>;
export type NextMeeting = Json<Awaited<ReturnType<typeof nextMeeting>>>;
export type OlderTask = Json<Awaited<ReturnType<typeof olderTasks>>[number]>;
