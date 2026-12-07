import { AppError, ErrorCode } from "@/lib/errors";
import { userTimeZone } from "@/lib/i18n/user-time-zone";
import {
    getCalendarEvent,
    writeCalendarAgenda,
} from "@/lib/integrations/google/calendar-events";
import { GOOGLE_CALENDAR_EVENTS_WRITE_SCOPE } from "@/lib/integrations/google/config";
import { getGoogleConnectionStatus } from "@/lib/integrations/google/connection";
import { requireMeetingAccess } from "@/lib/meetings/access";
import { inviteeNames } from "@/lib/meetings/invitee-names";
import { getMeeting } from "@/lib/meetings/service";

type Detail = Exclude<
    Awaited<ReturnType<typeof getMeeting>>,
    { unchanged: true }
>;
const escapeMarkdown = (value: string) =>
    value
        .replace(/([\\`*_{}[\]<>#])/gu, "\\$1")
        .replace(/-{3,}/gu, (run) => run.replaceAll("-", "\\-"))
        .replace(/[\r\n]/gu, " ");

/** Render the visible agenda without notes. Calendar invitations omit item-less tasks and points derived from them. */
export function meetingMarkdown(
    detail: Detail,
    includeTasks = true,
    locale: "en" | "cs-CZ" = "en",
    calendar = false,
    timeZone = "UTC",
): string {
    const cs = locale === "cs-CZ";
    const dateTime = (date: Date) =>
        new Intl.DateTimeFormat(locale, {
            dateStyle: "medium",
            timeStyle: "short",
            timeZone,
        }).format(date);
    const lines = [
        `# ${escapeMarkdown(detail.title)}`,
        "",
        [
            detail.timeSet && detail.plannedStart
                ? dateTime(detail.plannedStart)
                : null,
            detail.plannedEnd ? dateTime(detail.plannedEnd) : null,
            detail.invitees.length
                ? `${cs ? "Pozvaní" : "Invitees"}: ${escapeMarkdown(inviteeNames(detail.invitees))}`
                : null,
        ]
            .filter(Boolean)
            .join(" · "),
        "",
    ];
    if (includeTasks) {
        lines.push(`## 1. ${cs ? "Kontrola úkolů" : "Task review"}`, "");
        for (const group of detail.taskGroups) {
            const tasks = calendar
                ? group.tasks.filter(
                      (task) =>
                          task.source !== "personal" &&
                          task.source !== "direct",
                  )
                : group.tasks;
            if (!tasks.length) continue;
            if (!calendar)
                lines.push(
                    `### ${escapeMarkdown(group.name ?? (cs ? "Bez řešitele" : "No assignee"))}${group.name && !group.invited ? (cs ? " (není mezi pozvanými)" : " (not invited)") : ""}`,
                );
            for (const task of tasks)
                lines.push(
                    `- [${task.status === "done" ? "x" : " "}] ${escapeMarkdown(task.text)}${task.dueDate ? ` (${cs ? "termín" : "due"} ${task.dueDate})` : ""}${task.status === "dropped" ? (cs ? " (zrušeno)" : " (dropped)") : ""}`,
                );
            lines.push("");
        }
    }
    lines.push(
        `## ${includeTasks ? "2. " : ""}${cs ? "Body k projednání" : "Discussion points"}`,
        "",
    );
    const points = calendar
        ? detail.points.filter((point) => !point.hasItemlessTaskSource)
        : detail.points;
    const pointIds = new Set(points.map((point) => point.id));
    function append(parentId: string | null, depth: number) {
        for (const point of points
            .filter((entry) => {
                const parent =
                    entry.parentId && pointIds.has(entry.parentId)
                        ? entry.parentId
                        : null;
                return parent === parentId;
            })
            .sort(
                (a, b) => a.position - b.position || a.id.localeCompare(b.id),
            )) {
            lines.push(`${"  ".repeat(depth)}- ${escapeMarkdown(point.text)}`);
            if (depth < 2) append(point.id, depth + 1);
        }
    }
    append(null, 0);
    return `${lines.join("\n").trim()}\n`;
}

/** Markdown and a safe, readable download name, authorized through the meeting. */
export async function exportMeetingMarkdown(
    userId: string,
    id: string,
    locale: "en" | "cs-CZ" = "en",
    includeTasks = true,
    timeZone?: string,
) {
    const detail = await getMeeting(userId, id);
    if (detail.unchanged)
        throw new AppError(ErrorCode.NOT_FOUND, "Meeting not found", 404);
    const date = (detail.plannedStart ?? detail.createdAt)
        .toISOString()
        .slice(0, 10);
    return {
        markdown: meetingMarkdown(
            detail,
            includeTasks,
            locale,
            false,
            timeZone ?? (await userTimeZone(userId)),
        ),
        filename: `${date} ${detail.title.replace(/[\\/:*?"<>|\r\n]/gu, " ").slice(0, 150)} - agenda.md`,
    };
}

/** Explicit organizer-only export; obtaining write consent never performs the export itself. */
export async function exportMeetingCalendar(
    userId: string,
    id: string,
    includeTasks = false,
    locale: "en" | "cs-CZ" = "en",
    timeZone?: string,
) {
    const access = await requireMeetingAccess(userId, id);
    if (!access.agenda.calendarEventId)
        throw new AppError(
            ErrorCode.INVALID_INPUT,
            "Meeting has no Calendar event",
            400,
        );
    const event = await getCalendarEvent(userId, access.agenda.calendarEventId);
    if (!event.organizer?.self)
        throw new AppError(
            ErrorCode.FORBIDDEN,
            "Only the event organizer may export the agenda",
            403,
        );
    const connection = await getGoogleConnectionStatus(userId);
    if (!connection?.scopes.includes(GOOGLE_CALENDAR_EVENTS_WRITE_SCOPE)) {
        const params = new URLSearchParams({
            purpose: "calendar-write",
            returnTo: `/dashboard?meeting=${encodeURIComponent(access.agenda.meetingItemId ?? id)}`,
        });
        return {
            needsConsent: true,
            connectUrl: `/api/integrations/google/connect?${params}`,
        };
    }
    const detail = await getMeeting(userId, id);
    if (detail.unchanged)
        throw new AppError(ErrorCode.NOT_FOUND, "Meeting not found", 404);
    return {
        needsConsent: false,
        ...(await writeCalendarAgenda(
            userId,
            event.id,
            meetingMarkdown(
                detail,
                includeTasks,
                locale,
                true,
                timeZone ?? (await userTimeZone(userId)),
            ),
            locale,
        )),
    };
}
