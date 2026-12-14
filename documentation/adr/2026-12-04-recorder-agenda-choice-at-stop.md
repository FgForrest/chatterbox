---
title: The recorder asks before stopping a recording linked to an untouched agenda
date: 2026-12-04
updated: 2026-12-14 13:50
status: superseded
kind: fix
issues: []
prs: []
areas: [extensions/recorder/service-worker.js, extensions/recorder/lib/recording-stop.js]
supersedes: [2026-10-27-meeting-agendas, 2026-12-04-recorder-capture-holds-agenda]
superseded-by: [2026-12-04-recorder-folder-choice-at-completion, 2026-12-14-recorder-confirms-stop-while-meeting-runs]
relates: [2026-11-08-recorder-live-agendas]
---

# The recorder asks before stopping a recording linked to an untouched agenda

When someone presses Stop and the linked agenda is editable and entirely unticked, the recorder
offers to stop with or without the agenda. Stopping without it leaves the agenda available for
the next recording. Dismissing the choice lets capture continue.

**Superseded in part.** [The recorder keeps the chosen folder at completion](2026-12-04-recorder-folder-choice-at-completion.md)
replaces the automatic retry into the start folder with an explicit destination choice. The agenda
prompt and the rule that clearing an agenda preserves the folder still hold.

**Superseded in part.** [The recorder asks before stopping while others were heard](2026-12-14-recorder-confirms-stop-while-meeting-runs.md)
replaces the rule that shortcut stops use the ordinary stop path: the shortcut and the Auto
toolbar click now ask while the meeting runs, and then also offer the agenda choice. The choices
appear in a modal dialog with **Keep recording** instead of inline. The agenda check and its
timeout still hold.

## Why

A recorder can match a meeting room up to fifteen minutes before its scheduled start. A nine-minute
preparation call in the same room took the main meeting's agenda. The agenda became read-only after
the preparation recording arrived, leaving no editable checklist for the main meeting.

### Previous state

Stop kept the recording's active agenda selection. Users could choose **No agenda** while recording
to prevent attachment. That action also replaced the displayed target folder with the saved default,
which could differ from the agenda's folder or from the current recording's target.

## Options considered

### Ask before stopping (chosen)

- **Pros:** The recording stays live while the user decides, and the decision can be saved before
  completion becomes eligible to run.
- **Cons:** A linked recording with zero ticks needs a second action when stopped with the button.

### Ask after stopping (declined)

- **Pros:** Capture ends at the first click.
- **Cons:** Completion needs to wait for an answer and recover that pending choice after interruption.
- **Rejected because:** The panel, popup or picker can close before answering. Completion would then
  need a default that could absorb the wrong agenda or omit the right one.

### Attach only by scheduled overlap (declined)

- **Pros:** An early preparation call outside the planned interval could finish with one click.
- **Cons:** Legitimate meetings can start early or run outside the slot. A preparation call can overlap it.
- **Rejected because:** An explicit choice resolves ambiguity that time overlap cannot.

### Keep the current behavior (declined)

- **Pros:** Stop remains a single action everywhere.
- **Cons:** Users have to change the selection separately before stopping a preparation recording.
- **Rejected because:** A premature attachment makes the checklist read-only for the meeting it was prepared for.

## Decision

Ask before stopping, while the originating control can still accept or dismiss the choice. Offer
the choice only after a fresh detail read confirms edit access and zero discussed points at every
level. The lookup has a 1.5-second request timeout. Any tick, a failed or unsupported check, and
stops from shortcuts, lifecycle events or automatic capture limits use the ordinary stop path.

**Stop without agenda** and **No agenda** during capture both keep the target folder shown in the
recording pill, including a target preselected from the agenda. The folder control remains the
way to change that target. If the server refuses the folder override at completion, the
recorder retries with the start folder and keeps the agenda choice.

## Key technical details

- The pill, recorder controls and picker share `lib/recording-stop.js`. The worker matches a
  confirmation to its capture and agenda before applying it.
- The worker saves **Stop without agenda** through the existing explicit **No agenda** metadata
  path before asking the capture host to stop. Both upload protocols complete with `agendaId: null`,
  including after deferred upload or retry. This also suppresses the server's fallback time match.
- Clearing the agenda patches only agenda metadata. Completion reads the persisted folder for sealed
  recordings or when the server supports a folder override. Legacy sessions with a fixed folder
  use the target sent at session creation.
- Edit access comes from the existing capability-gated agenda detail. Both deployment modes use
  the same completion contract and its attachment permissions.

## Verification

`agenda-stop-worker.test.js` passes 35 tests covering the four stop surfaces, nested ticks,
permissions, failed and timed-out requests, lifecycle stops, stale choices and deferred or retried
completion on both protocols. Both no-agenda actions keep the preselected or manually chosen folder.
The tests also cover refusal of a completion folder and servers with a fixed start folder.
`meeting-banner.test.js` and `recording-controls.test.js` pass 116
tests across the pill and shared recorder controls, including focus, cancellation and both choices.

## Consequences & open follow-ups

In both modes, failure to check a linked agenda can still cause the same early attachment as before.
Check the prompt and focus in a real Chrome meeting before the Store release.

On legacy servers without a folder override, choosing a different agenda mid-capture can show its
folder in the pill while the session retains its start folder. A sealed session can be accepted by
the server with filing deferred when its target becomes unavailable, even when the recorder sends
the selected folder.

## Related work

- [Meeting agendas](2026-10-27-meeting-agendas.md) is superseded for the arrival of a linked
  recorder capture after the user chooses **Stop without agenda**. Server-side attachment safety
  and absorption of attached agendas still apply.
- [A recording holds its agenda](2026-12-04-recorder-capture-holds-agenda.md) is superseded for the
  assumption that a recording's live agenda link determines which agenda attaches at completion.
  The hold and panel selection rules still apply.
- [Recorder live agendas](2026-11-08-recorder-live-agendas.md) defines the existing distinction
  between a live agenda link and an explicit completion choice.

## Timeline

- **2026-12-04** The maintainer chose to ask at Stop. Implementation followed in the extension.
- **2026-12-04 19:22** The follow-up implemented the maintainer's rule to preserve the folder
  for both no-agenda actions.
