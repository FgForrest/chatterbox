---
title: A recording of a meeting tab holds the agenda its panel shows past the Calendar end
date: 2026-12-04
updated: 2026-12-04 18:59
status: superseded
kind: fix
issues: []
prs: []
areas: [extensions/recorder/lib/agendas.js, extensions/recorder/lib/join-meeting.js, extensions/recorder/agenda/agenda.js, extensions/recorder/service-worker.js]
supersedes: [2026-11-10-recorder-meeting-companion, 2026-11-11-recorder-panel-recording-block]
superseded-by: [2026-12-04-recorder-agenda-choice-at-stop]
relates: []
---

# A recording of a meeting tab holds the agenda its panel shows past the Calendar end

From extension 0.10.1, while the recorder captures a meeting tab, its side panel keeps the agenda it shows until the
recording finishes finalizing, the tab leaves that meeting, or the user chooses another agenda or
No agenda. The Calendar end time, an empty room match and a different later match no longer take
the agenda away, whether or not the recording is linked to it. The change is client-side only and
works against released servers.

**Superseded in part:** [Agenda choice at Stop](2026-12-04-recorder-agenda-choice-at-stop.md)
lets the user clear an untouched linked agenda when stopping, so the live link alone no longer
determines completion attachment. The panel hold and remaining rules still apply.

## Why

A meeting that ran over its Calendar slot lost its agenda in the middle of the recording: the
panel switched to No agenda while the user still worked through the points. Agenda matching is
time-bound on both sides: the server's match drops an agenda once `at` passes its planned end
(`matchRecorderAgendas` in `src/lib/meetings/calendar.ts`), and the extension filters timed rows
the same way (`currentAgendas`). A Join binding also expires at the event end through its alarm.
Only an agenda linked to the recording (`recordingState.agendaId`) survived. A recording is not
linked when it starts from the meeting banner, the shortcut or auto mode without a shown agenda,
when the user can only view the agenda, or, in the panel, before a sealed capture has a session ID.

### Previous state

- The `meeting-tab-end:` alarm cleared the Join binding, the panel context and the toolbar route
  unless the recording on that tab was linked to an agenda.
- Each fifteen-second panel poll re-matched the room and replaced an automatic selection with
  the current result, including an empty one, unless the recording was linked and had a session ID.
- The worker dropped the tab's toolbar route when nothing matched, so the icon opened the popup
  instead of the panel, and the recording pill's agenda button replaced the panel with an empty chooser.

## Options considered

### Freeze the shown agenda while the tab records the same meeting (chosen)

A capture of the tab holds the single agenda its panel or route shows. Matching still fills an
empty panel, a user's explicit choice (another agenda, or No agenda for the panel or the
recording) still applies, and the hold ends when the recording finishes finalizing or the tab
moves to another meeting.

- **Pros:** works on every released server; covers Join, room and time matching, linked and
  unlinked recordings; leaves following automatic matches unchanged outside a recording.
- **Cons:** a back-to-back meeting in the same room does not take over the panel while the
  earlier recording continues; the user switches with Change agenda.

### Ignore only an empty match (declined)

- **Pros:** smaller change; a next meeting in the same room still replaces the agenda.
- **Rejected because:** a back-to-back meeting starts matching fifteen minutes before its slot,
  so an overrunning recording would swap to the next agenda or open the chooser mid-meeting,
  which is the failure being fixed. Revisit if the panel ever learns which meeting a recording
  belongs to from something other than its tab.

### Link the shown agenda to the recording at start (declined)

- **Pros:** reuses the existing precedence of `recordingState.agendaId`.
- **Rejected because:** the link decides which agenda the recording attaches to at completion,
  and linking requires edit permission, so it cannot hold a view-only agenda and would attach
  plans the user never chose for the recording.

### Extend the server's match window (declined)

- **Pros:** one change in `matchRecorderAgendas` serves every client.
- **Rejected because:** the extension updates before self-hosted servers do, so released servers
  would keep dropping the agenda; and a window longer than the slot cannot tell an overrun from
  the next meeting in the same room.

## Decision

**Chosen: freeze while capturing.** The requirement is that the agenda stays as long as the user
records the meeting, however long it runs, and the extension must deliver that against servers it
cannot change. The panel's own display and the worker's route are the two places that forget the
agenda; both now ask the same question, `holdsTabAgenda(state, tabId, url)`.

Precedence on a recorded meeting tab is now: an explicit Join or panel choice, the recording's
linked agenda, the agenda the capture holds, then automatic matching.

## Key technical details

- `extensions/recorder/lib/agendas.js`: `recordsTab` is true when the tab is the capture's tab
  and the state is `recording` (including stopped while uploading) or `finalizing`.
  `holdsTabAgenda` adds that the tab is in the capture's `meetingTarget` (a state without a target
  counts as the same meeting, as elsewhere in the worker) and that the recording is not explicitly
  set to No agenda.
- `clearJoinedMeetingNow` (`lib/join-meeting.js`) still removes the expired Join binding and its
  alarm, but keeps the panel context and route while `recordsTab` holds, also after a room change:
  the panel clears a Join selection for another room itself and keeps the tab of a linked recording.
- `refreshRoom` (`agenda/agenda.js`) keeps the displayed agenda, or the stored single agenda of a
  freshly opened panel, instead of applying the room result. An open chooser is not held.
- `heldAgendaRoute` (`service-worker.js`) keeps a single-agenda toolbar route in `routeAgendaTab`
  and supplies it to `resolvePanelAgenda` when the pill or popup opens the panel without naming an
  agenda. A held route keeps its original `agendaSource`, so presence rules do not change.
- A capture that fell back to Chrome's picker after a refused tab capture keeps the meeting tab's
  `tabId` and `meetingTarget` (`openDesktopRecorder`), so it holds the agenda like a direct one.
- No server, schema, permission or stored-data change. Without a recording, an overrun meeting
  still drops a timed agenda at its Calendar end, as before. The user guide
  (`content/docs/guides/meeting-recorder*.mdx`) describes the hold.

## Verification

New cases, each failing before the change: `src/tests/recorder/agenda-panel.test.js` ("a recording
keeps its agenda past the Calendar end": open and reopened panels across an empty and then a
next-meeting match, hold through finalizing, release at idle, on a room change, for another tab's
recording and after No agenda for the recording); `agenda-worker.test.js` (route kept after the
match empties and dropped once idle or after No agenda, kept for a capture that fell back to the
picker, Join context and route kept at the end alarm, pill reopening the held agenda); `join-meeting.test.js` (unlinked recordings keep the
context at the alarm, on worker wake and after leaving the Join room; the former case asserting
the opposite was removed). The four panel, worker, Join and link files pass 250 tests;
`vitest related` over the changed extension files passes 960 tests in 33 files.

## Consequences & open follow-ups

A held agenda can outlive its relevance in one case: the user stays in the same room for an
unrelated meeting while still recording. Change agenda or stopping the recording resolves it.
Real-click checks in Chrome (Join, toolbar, pill) remain release checks for the next Store upload.

## Related work

- [Recorder meeting companion](2026-11-10-recorder-meeting-companion.md) is superseded only for
  its rule that the event-end alarm and leaving the room clear the tab context: while the tab
  records, the context and route stay, and the panel drops a Join selection for another room
  itself. The binding still expires, and closing the tab still clears everything.
- [Recorder panel recording block](2026-11-11-recorder-panel-recording-block.md) is superseded
  only for automatic room matching during a recording of the tab: the held agenda now ranks after
  explicit Join and the linked agenda and before automatic matching. Following automatic matches
  outside a recording, chooser reconciliation and presence remain as recorded.

## Timeline

- **2026-12-04**: an agenda disappeared during a recorded meeting that ran past its Calendar slot;
  fixed in the extension the same day.
