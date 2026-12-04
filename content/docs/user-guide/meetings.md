---
title: Meetings and agendas
description: Prepare an agenda, review tasks from the last meeting, collect discussion points and run the meeting.
---

An **agenda** is what you prepare in Chatterbox for a meeting, usually tied to its Google Calendar event. Start one with **Prepare an agenda** in a folder's icon row (see [Folders](recordings.md#folders)). **Agenda settings**, deleting an agenda and filing it in folders are described in [Settings](settings.md#the-other-sections).

An agenda has two parts: **1 · Task review** and **2 · Discussion points**. Colleagues who can edit the agenda work on it at the same time, and their changes appear without reloading.

![An agenda with its task review and discussion points](images/meeting-agenda.png)

## Task review

The task review lists the tasks from the previous meeting, grouped by assignee: invitees first, then people marked **Not invited**, then tasks with **No assignee**. The footer names where the tasks come from. For an event of a recurring series it is the last recording of that series before the meeting; otherwise the newest earlier recording with tasks in the agenda's folders. Its pencil picks another recording, or **No source** for an agenda without tasks from other meetings.

- **Add older tasks…**, the icon in the section header, adds open tasks from earlier meetings.
- To change the order, drag a task by its handle, use its arrows, or press **Alt+↑** / **Alt+↓** on a focused task.
- The **×** at a task's top right removes it from this agenda only. The task itself does not change. Removed tasks are listed below the review with **Restore**.
- The trash icon among a task's actions is different: **Drop** marks the task as dropped everywhere it appears.
- **Follow** appears at the far right of a task when you point at it; a followed task always shows **Following**. See [Notes and follows](summaries-and-tasks.md#notes-and-follows).

Ticking a task marks it done everywhere it appears. During the meeting, **Meeting note** adds a note that belongs to this agenda.

## Discussion points

Points form an outline up to three levels deep. Type in **Add a point…** at the end of the list and press **Enter** to add the next point.

![Discussion points with a sub-point](images/meeting-points.png)

**Suggest points**, the wand icon in the section header, proposes points from activity in the agenda's folders since the last meeting. It uses the summary provider of your default processing profile. Proposals appear below the agenda under **Suggestions from activity since the last meeting**, each with **Add** and **Dismiss**. Points left open last time appear under **Not covered last time**.

### Keyboard shortcuts

| Key | Action |
| --- | --- |
| **Enter** | Add a point below |
| **↑** / **↓** | Go to the previous or next point (from the first or last line of a point) |
| **Tab** / **Shift+Tab** | Indent or outdent the point |
| **Alt+↑** / **Alt+↓** | Move the point with its sub-points |
| **Backspace** in an empty point | Delete the point; its sub-points move up a level |
| **Escape**, then **Tab** | Leave the editor |

## During the meeting

**Start meeting** in the header switches the agenda to the meeting view: a timer, a checkbox to mark each point as discussed, and a count of points discussed and tasks changed. **End meeting** finishes it.

![The meeting view with its timer and one point discussed](images/meeting-live.png)

In a browser meeting, the [Meeting Recorder](../guides/meeting-recorder.mdx#agendas) shows the same agenda in a side panel next to the meeting, so you can tick points off while you record.

When a recording attaches to the agenda, the agenda moves to that recording and is read-only there. You can also use **Attach recording…** to attach an existing recording. If the recorder offers **Stop without agenda**, choosing it keeps the agenda editable and available for the next recording. An agenda that ends without a recording stays as **Agenda without recording**. Discussed points and notes remain, and task changes already apply.

Next: [The Almanac](almanac.md)
