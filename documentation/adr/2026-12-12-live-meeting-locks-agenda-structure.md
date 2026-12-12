---
title: Live meetings lock agenda structure and allow top-level points to be appended
date: 2026-12-12
updated: 2026-12-12 09:44
status: accepted
kind: feature
issues: [528]
prs: [533]
areas: [src/lib/meetings, src/components/meetings, src/lib/mcp/tools/meetings.ts, src/app/api/v1/recorder/agendas]
supersedes: [2026-10-27-meeting-agendas, 2026-11-08-recorder-live-agendas]
superseded-by: []
relates: [2026-11-10-recorder-meeting-companion]
---

# Live meetings lock agenda structure and allow top-level points to be appended

The web agenda uses a checklist during a live meeting. Editors can mark points discussed, write
meeting notes, toggle task completion and append new top-level points. Ending the meeting restores
structural edits under the usual permissions.

## Why

Attendees follow the same agenda as they work through a meeting. Renaming, moving or removing
entries while they follow along can change what they see and where they find it.

### Previous state

The web editor kept its full planning controls after Start meeting. The recorder panel focused on
the checklist and showed progress across the main points.

## Options considered

### Append top-level points (chosen)

Things come up during a meeting. Appending lets editors capture them without moving any existing
point. Every new point receives the existing **Added during the meeting** tag. Corrections and
removal wait until the meeting ends.

### Disable adding points (declined)

This would keep the checklist fixed. **Rejected because** attendees need to capture new topics,
recorder keys are documented to add live points, and extensions through 0.9.6 use a quick add that
posts `{ text }` to `/api/v1/recorder/agendas/:id/points`.

### Allow nesting or insertion anywhere (declined)

This would let editors put a new topic alongside related points immediately. **Rejected because**
inserting between existing points or below a parent changes the positions attendees are following.

## Decision

Keep the append capability and enforce structural refusals in the shared meeting and collaborative
text services. Use the agenda state read under the transaction's agenda lock so writes and state
transitions are ordered across processes. Keep `requireMeetingAccess` focused on access. Its edit
permission also enables the recorder and web checkboxes, notes and recorder task-status writes.
The server also refuses to delete a live agenda. The same lock protects against a
deletion confirmed from a stale dialog after someone starts the meeting.

## Key technical details

- `service.ts` and `text-documents.ts` share `assertAgendaNotLive`. A refusal returns
  `AGENDA_MEETING_LIVE` with HTTP 409. MCP reports a conflict with the number of completed operations.
- Append uses `appendPointPosition` (`src/lib/meetings/point-order.ts`) on the server and in the
  optimistic web update, and forces the `live` origin. Existing positions stay stable.
- The server still accepts title, time and state changes while live, so MCP clients can correct a
  title. The web hides agenda settings and the task source picker during the meeting to keep the
  view to the checklist; **End meeting** stays in the header.
- Recorder detail uses the existing `canEditText` field to show plain text in releases before 0.9.7.
  Their quick add, point ticks, notes and real task status changes use the existing routes.

## Verification

The seven cases in `live-structure.integration.test.ts` cover PostgreSQL writes, recorder responses,
task-backed draft cursors, and editing and deletion after the meeting ends.
`mcp.integration.test.ts` covers an append followed by a structural refusal
with one completed operation. `agenda-body.test.tsx` checks the live controls, end transition and
accessible progress at 1 of 2 points (50%). `text-sync.test.ts` checks that a refused rename sends
one POST and stays refused through resync until a new keystroke or focus.

## Consequences & open follow-ups

Co-editors need the author or a curator to end a meeting left live. Housekeeping can also mark it
held if it has a scheduled time. `holdOverdueMeetings` in `src/db/queries/meetings.ts` only applies
to agendas with `time_set`, 12 hours after their scheduled or inferred end. A point added live
cannot be corrected or removed until the meeting is held. Self-host and hosted use the same rule
and require no migration.

## Related work

- [Meeting agendas](2026-10-27-meeting-agendas.md) is superseded for structural editing during a
  live meeting. Author and curator rules still govern structural editing before and after it.
- [Recorder live agendas](2026-11-08-recorder-live-agendas.md) is superseded for collaborative
  point-title writes during a live meeting. Collaborative notes remain available.
- [Recorder meeting companion](2026-11-10-recorder-meeting-companion.md) established the live checklist
  and progress display that the web view now follows.

## Timeline

- **2026-12-12**. Accepted append-only points and implemented the live-state rule.
