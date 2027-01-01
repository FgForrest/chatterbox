---
title: Meetings and agendas
description: Prepare an agenda, review tasks from the last meeting, collect discussion points and run the meeting.
---

An **agenda** is what you prepare in Chatterbox for a meeting, usually tied to its Google Calendar event. Start one with **Prepare an agenda** in a folder's icon row (see [Folders](recordings.md#folders)). **Agenda settings**, deleting an agenda and filing it in folders are described in [Settings](settings.md#the-other-sections).

An agenda has **Discussion points** and **Tasks by person**. Colleagues who can edit the agenda work on it at the same time, and their changes appear without reloading.

![An agenda with its task review and discussion points](images/meeting-agenda.png)

<span id="task-review" />

## Tasks by person

This view lists all agenda tasks by assignee, including tasks that appear in a block. Invitees come first, followed by people marked **Not invited**, then tasks with **No assignee**. When tasks are placed in blocks, the discussion points come first and **Tasks by person** starts collapsed with a task count. The agenda remembers whether you expand it in this browser.

The footer shows the source of the automatic task review. For a recurring event it is the last recording of the series before the meeting. Otherwise it is the newest earlier recording with tasks in the agenda's folders. Use the pencil to pick another recording or choose **No source** to turn off that automatic selection. Tasks placed in blocks stay on the agenda.

Own and direct tasks filed in the agenda’s folders can appear in the task review, older-task picker and draft. Each viewer sees only the tasks they can access. When you share an agenda, Chatterbox reports how many tasks the invitees cannot see.

- **Add older tasks…**, the icon in the section header, adds open tasks from earlier meetings.
- To change the order, drag a task by its handle, use its arrows, or press **Alt+↑** / **Alt+↓** on a focused task.
- The **×** at a task's top right removes it from this agenda only. The task itself does not change. Removed tasks are listed below the review with **Restore**.
- The trash icon among a task's actions is different: **Drop** marks the task as dropped everywhere it appears.
- **Follow** appears at the far right of a task when you point at it; a followed task always shows **Following**. See [Notes and follows](summaries-and-tasks.md#notes-and-follows).

Ticking a task marks it done everywhere it appears. During the meeting, **Meeting note** adds a note that belongs to this agenda.

## Discussion points

Points form an outline up to three levels deep. Type in **Add a point…** at the end of the list and press **Enter** to add the next point. Web links in points, tasks and meeting notes are clickable.

![Discussion points with a sub-point](images/meeting-points.png)

### Draft an agenda

Click **Draft agenda** above the outline. Chatterbox uses accessible summaries and tasks from the agenda's folders, starting from the previous meeting in the series when available, or from the last 30 days. The **Agenda draft** preview above the outline shows the date range and a reference to the previous meeting when you can see it. It shows when drafting is queued or running and offers a retry if drafting fails.

Each proposed topic is a numbered block. **Delivered** contains completed work and done tasks. **Missing** lists open tasks and any proposed task that has since been dropped. **To discuss** contains points for the meeting. All lines start checked. Clear any you want to leave out, then use **Add block** on one block or **Add all** to add the entire selection. A new block with no lines checked adds just its title. **Dismiss** discards one proposed block. The agenda changes only when you add a proposal.

Points already on the agenda are part of the draft too. A point that is itself a topic becomes a block and only gets new lines. Other points can be placed under a proposed block, with their sub-points. They are marked **Your point** or **Already on the agenda**. With **Arrange existing points too** checked, **Add all** puts them in the proposed order; points the draft does not place stay at the top, in their order. Uncheck it to leave every existing point where it is and add the new blocks below. **Add block** adds one block without changing the order of the rest. The text, notes and discussed state of your points never change. Points of other people are offered only if you can manage the agenda.

Accepted tasks appear inside their blocks with their assignee, due date and completion checkbox. Marking a task done moves it from **Missing** to **Delivered**. Dropped tasks remain under **Missing**, marked **Dropped**. In the editable agenda, use **Restore** to reopen one. Use **Remove from block** in its menu to leave it on the agenda under **Tasks by person**. Pressing **Enter** on a grouped point adds the next point in the same group. Moving a point under a different parent clears its previous group.

Points left open last time can still appear under **Not covered last time**. Set the drafting provider in [Agenda settings](settings.md#agenda) or pin one in the processing profile.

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

**Start meeting** opens the meeting view with a timer and a progress bar labeled **Discussed X of Y** for the main points. Each point has a discussed checkbox and a note. Each task has a done checkbox and a **Meeting note**. **Add a point…** appends a main point marked **Added during the meeting**.

Click **End meeting** to restore editing. You can then rename, move, indent or remove points and reorder or remove tasks.

![The meeting view with its timer and one point discussed](images/meeting-live.png)

In a browser meeting, the [Meeting Recorder](../guides/meeting-recorder.mdx#agendas) shows the same agenda in a side panel next to the meeting, so you can tick points off while you record.

When a recording attaches to the agenda, the agenda moves to that recording and is read-only there. You can also use **Attach recording…** to attach an existing recording. If the recorder offers **Stop without agenda**, choosing it keeps the agenda editable and available for the next recording. An agenda that ends without a recording stays as **Agenda without recording**. Discussed points and notes remain, and task changes already apply.

Next: [The Almanac](almanac.md)
