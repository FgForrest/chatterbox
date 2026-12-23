---
title: While others were heard in the last 15 seconds, the recorder asks before stopping and keeps the microphone after Stop sharing
date: 2026-12-14
updated: 2026-12-20 22:12
status: accepted
kind: feature
issues: []
prs: [546]
areas: [extensions/recorder/service-worker.js, extensions/recorder/lib/recording-stop.js, extensions/recorder/lib/stop-confirm.js, extensions/recorder/confirm, extensions/recorder/lib/constants.js, extensions/recorder/lib/capture-host.js, extensions/recorder/picker]
supersedes: [2026-12-04-recorder-agenda-choice-at-stop]
superseded-by: []
relates: [2026-12-20-meeting-screenshots-on-click, 2026-12-20-recorder-panel-strip-while-scrolled]
---

# While others were heard in the last 15 seconds, the recorder asks before stopping and keeps the microphone after Stop sharing

A user stop asks for confirmation when the selected audio source was louder than speech level
within the last 15 seconds. Stop in the pill, popup, side panel and recorder window opens a modal
dialog. The keyboard shortcut and the one-click Auto toolbar stop open the same question in a
small extension window centered over the focused browser window. **Keep recording** is the
default. Under the same test, Chrome's **Stop sharing** no longer ends a picker recording: the
microphone keeps recording, the recorder window offers to share a source again, and the recording
stops by itself after 5 minutes without one. Other lifecycle stops still end the recording
without asking.

## Why

A Stop pressed by mistake ends a recording of a meeting that is still running, and the rest of
the meeting is lost. The maintainer asked for a confirmation whenever the conference is still
going, from every stop the user triggers, including the shortcut and the Auto toolbar click.
Chrome's own **Stop sharing** cannot be intercepted, so for it the maintainer asked that the
microphone keep recording.
The extension has no reliable view of whether a call is connected. It records Meet, Teams, Zoom
and other web platforms by tab, and desktop apps through Chrome's screen picker, where there is no
page to inspect at all.

### Previous state

Stop asked only about an untouched agenda, inline in the control that was pressed: the Stop
button was replaced by the agenda choices, and moving focus away kept recording. The shortcut,
the Auto toolbar click and lifecycle events used the ordinary stop path and ended the recording
at once. **Stop sharing** ended the system track, and the worker stopped the whole capture on the
host's `stream-ended`, microphone included.

## Options considered

### Recent sound from the selected source (chosen)

The worker already receives source levels about five times a second for the meters. It records
when the level last exceeded -50 dB and treats a stop within 15 seconds of that as a stop while
the meeting runs.

- **Pros:** Works the same for every web platform and for desktop apps captured through the
  picker. Needs no page access, no platform knowledge and no new permission.
- **Cons:** A stop right after the last goodbye asks once more. A long monologue by the user,
  with everyone else silent for more than 15 seconds, does not ask. Any sound on the source counts,
  including a video in the recorded tab or other system audio in picker captures.

### Read the meeting page or its URL (declined)

- **Pros:** Could tell a connected call from a lobby or an end screen without relying on sound.
- **Cons:** Needs platform-specific selectors that break with each redesign, and the optional
  meeting-site access that only users of the in-meeting prompt grant.
- **Rejected because:** It cannot cover desktop apps captured through the picker, and the
  addresses of supported platforms do not reliably show whether the user is still connected.
  Revisit if a platform offers a stable in-call signal to extensions.

### Always ask (declined)

- **Pros:** No heuristic, so no missed case.
- **Cons:** Every stop takes two actions, including the common stop after the meeting ended.
- **Rejected because:** A dialog that appears on every stop is clicked through by reflex and stops
  protecting against the mistaken stop it exists for.

### For the shortcut, a dialog drawn in the current page (declined)

- **Pros:** The question appears inside the tab the user is looking at.
- **Cons:** Needs the `activeTab` permission, cannot draw on browser pages or the Web Store, and
  the page can observe the dialog and its keystrokes.
- **Rejected because:** It adds a manifest permission and fails exactly when the focused tab is
  not an ordinary web page. The extension window works on every tab.

### For the shortcut, a system notification with buttons (declined)

- **Pros:** No window to manage.
- **Cons:** Unstyled, without a safe keyboard default.
- **Rejected because:** Operating system focus modes hide notifications, so the shortcut would
  appear to do nothing.

### Keep the inline choices instead of a dialog (declined)

- **Pros:** No overlay over the meeting page.
- **Cons:** The narrow pill has no room for a title and an explanation, and the choices offered no
  explicit way to keep recording.
- **Rejected because:** The meeting-still-running question needs a sentence of explanation and one
  presentation across the pill, popup, panel, recorder window and the shortcut window.

### After Stop sharing, keep the microphone in the same recording for a limited time (chosen)

The capture host no longer treats the ended system track as the end of the recording: the
recorder keeps encoding the mix, in which the ended source is silent. The worker decides whether
to keep it, and the recorder window can feed a newly chosen source into the same audio graph.

- **Pros:** One recording keeps the whole meeting, with only the other side missing for the gap.
  Nothing changes on the server.
- **Cons:** The gap is silent on the source channel, and a user who stopped sharing on purpose
  while others talked gets 5 more minutes of microphone unless they press Stop. The host sees
  only that the shared track ended, so closing a shared window, or a shared tab other than the
  recorded meeting tab, keeps the microphone the same way.

### Start a new recording when a source is shared again (declined)

- **Pros:** The capture host would not need to swap a source while recording.
- **Cons:** The meeting ends up in two recordings with separate transcripts and summaries.
- **Rejected because:** It splits one meeting across two recordings, which the user then has to
  connect by hand, and the microphone gap before the new start would still need a recording.

### Keep the microphone without a limit (declined)

- **Pros:** No meeting audio is ever lost to a missed card.
- **Cons:** The user pressed a control that stops sharing, Chrome's sharing bar is gone, and the
  microphone would keep recording until someone notices the recorder window.
- **Rejected because:** A recording that outlives its visible controls indefinitely is a privacy
  risk that a missed card does not justify. The limit is one constant if 5 minutes proves short.

### Keep the microphone after every Stop sharing (declined)

- **Pros:** No heuristic.
- **Cons:** **Stop sharing** after the meeting ended is an ordinary way to end a picker recording.
- **Rejected because:** It would turn that ordinary end into 5 minutes of extra microphone audio.
  The same 15-second test that guards Stop decides here too.

## Decision

Ask on recent source sound, in a modal dialog on the control that was pressed, and in a centered
extension window for the shortcut and the Auto toolbar click. **Keep recording** has the default
focus. Escape, a click outside the dialog, leaving the window and closing the shortcut window all
keep recording, and no timeout closes the question. A second shortcut press while the window is
open focuses it and never stops. An untouched agenda adds **Stop and attach agenda** and **Stop without
agenda** to the same dialog.

This replaces one rule of [the agenda choice at stop](2026-12-04-recorder-agenda-choice-at-stop.md):
a stop from the shortcut or the Auto toolbar click now asks while the meeting runs, and then also
offers the agenda choice. When the meeting is quiet, those stops still use the ordinary path.
Closing the recorded tab, leaving the meeting page, the quiet timer and automatic capture limits
stop at once.

Chrome's **Stop sharing** during a picker recording keeps the microphone when the same 15-second
test holds and the microphone works. The worker brings the recorder window forward, shows a
notification, and the popup and pill say that only the microphone records. **Share again** opens
Chrome's dialog and adds the chosen source to the running recording. Without one, the recording
stops after 5 minutes with the stop reason `stream-ended`, and at once if the microphone fails
during that stretch. While the source is ended, Stop does
not ask about the running meeting. A tab recording, a recording without a working microphone, or
a quiet source still ends at once.

## Key technical details

- `SOURCE_SPEECH_DB` and `MEETING_ACTIVE_WINDOW_MS` in `lib/constants.js` are the whole heuristic;
  the picker's silent-source hint uses the same threshold.
- The worker stores `sourceHeardAt` in the recording state from `levels` messages of the live
  capture and resets it at each start. `stopFromControl` answers `meetingActive: true` instead of
  stopping, alongside `agendaChoice` when both apply. The dialog's confirmation is a plain
  `stop-recording` without `askAgenda`, which stops without checking again.
- `stopFromInvocation` serves the shortcut and the Auto toolbar click. `lib/stop-confirm.js` keeps
  the open window in `chrome.storage.session` under `recorderStopConfirm`. An open window for the
  capture counts as a reason to ask, so the second press only focuses it even after the room fell
  quiet. Window removal clears the key.
- The confirmation page (`confirm/`) reuses `lib/recording-stop.js` and requests with
  `askConfirm: true`, so it asks even when the source went quiet while the window opened. It
  closes itself when the capture is no longer live.
- `lib/capture-host.js` reports `stream-ended` only for the current system stream and never stops
  on it. `replaceSystemSource` connects the new stream to the system analyser and the same mix
  input (the limiter, or the merger's right channel in split mode), then disconnects and stops the
  old one and reports `source-resumed`. It refuses once the recorder is no longer recording, and
  the picker then releases the late stream.
- In the worker, `keepsMicrophoneAfterSourceEnded` is the whole gate. `sourceEndedAt` in the
  recording state drives the recorder window's card and the popup notice; the pill payload gets
  only the boolean `sourceEnded`. `ALARMS.sourceEnded` and `SOURCE_ENDED_STOP_MS` bound the
  microphone-only stretch. The stop request and the stopped capture both clear the alarm and the
  notification, and `noteSourceEnded` clears them again if a stop overtook it, so the
  `requireInteraction` notice never outlives the recording. `source-resumed` passes the same
  picker sender checks as the other capture events.
- During **Share again** the recorder window grows to the picker size and holds
  `html.choosing-source` (`min-height: 100vh`), so `fitWindowToContent` does not shrink it under
  Chrome's dialog; the width change back lets the fitter shrink it.

## Verification

`stop-confirm-worker.test.js` passes 19 tests: the source-heard time, the popup and pill answers,
the quiet window, `askConfirm`, the centered shortcut window, focus on a repeated press, a window
Chrome no longer has, the immediate shortcut stop and an immediate stop on tab close; for Stop
sharing, the kept microphone with its alarm, notification, window focus and pill flag, the resume,
a resume from a foreign sender, the 5-minute stop, the immediate stop in a tab recording, after a
quiet stretch and without a working microphone, a microphone failing during the stretch, and the
meeting tab closing together with **Stop sharing** in either order without a notice left behind.
Switching the keep branch off fails four of them, and dropping the extra notice clears fails both
orderings. `capture-host.test.js` passes 11 tests, three of them for the kept microphone and the
swap in the mixed and split graphs, and `source-recovery-picker.test.js` passes 4 for **Share
again**: the swap and window restore, a late stream, a source without audio and a dismissed
dialog.
`stop-confirm-page.test.js` passes 12 tests for the window: the forced question, default focus,
dismissal, confirmation, the agenda choices, closing when the capture ends and a failed stop.
`recording-controls.test.js` (62) and `meeting-banner.test.js` (68) cover the dialog on the shared
controls and the pill: default focus, the focus trap, each dismissal, both agenda choices and the
combined question, and the microphone-only notice. `agenda-stop-worker.test.js` passes its 42
tests unchanged. The recorder suite passes 1,269 tests with 25 skipped. The popup,
recorder window, confirmation window and pill were rendered in headless Chromium with stubbed
extension APIs, in English and Czech, light and dark: the popup grows from 265 to 348 px so the
three-button dialog fits without scrolling.

## Consequences & open follow-ups

The dialog will often appear on ordinary stops right after a goodbye; the window is one constant if
it proves too eager. A recording that survived **Stop sharing** has a stretch with only the
microphone, and its source channel is silent there.

None of this ran in a real Chrome: the window placement on several monitors, the dialog focus in a
meeting, the track `ended` event after **Stop sharing**, a second `chooseDesktopMedia` from the
recorder window and the swap of the source node. The maintainer chose to release to the Store
without rehearsing it and to fix what breaks in a following patch.

## Related work

- [The recorder asks before stopping a recording linked to an untouched agenda](2026-12-04-recorder-agenda-choice-at-stop.md)
  is superseded for its rule that shortcut stops use the ordinary stop path, and for the inline
  presentation of its choices. The agenda check, its timeout and the folder rules still hold.
- [Meeting screenshots on a click](2026-12-20-meeting-screenshots-on-click.md) need the `activeTab` permission that this
  record declined for its dialog. The dialog keeps its own window, and no picture is taken while it is open.
- [The side panel's strip](2026-12-20-recorder-panel-strip-while-scrolled.md) adds a second Stop in the panel.
  It goes through `lib/recording-stop.js` with `request(fields, from)` and `link()`, so it asks the same
  question and shares the disabled state with the block's Stop.

## Timeline

- **2026-12-14** The maintainer asked for a confirmation while the meeting runs, including for the
  shortcut and the Auto toolbar stop, and left the meeting signal to the implementation.
- **2026-12-14** The maintainer asked that the microphone keep recording after **Stop sharing**, in
  the same pull request, and accepted a Store release without a rehearsal in a real Chrome.
