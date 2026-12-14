---
title: The recorder asks before stopping while others were heard in the last 15 seconds
date: 2026-12-14
updated: 2026-12-14 13:59
status: accepted
kind: feature
issues: []
prs: []
areas: [extensions/recorder/service-worker.js, extensions/recorder/lib/recording-stop.js, extensions/recorder/lib/stop-confirm.js, extensions/recorder/confirm, extensions/recorder/lib/constants.js]
supersedes: [2026-12-04-recorder-agenda-choice-at-stop]
superseded-by: []
relates: []
---

# The recorder asks before stopping while others were heard in the last 15 seconds

A user stop asks for confirmation when the selected audio source was louder than speech level
within the last 15 seconds. Stop in the pill, popup, side panel and recorder window opens a modal
dialog. The keyboard shortcut and the one-click Auto toolbar stop open the same question in a
small extension window centered over the focused browser window. **Keep recording** is the
default. Lifecycle stops still end the recording without asking.

## Why

A Stop pressed by mistake ends a recording of a meeting that is still running, and the rest of
the meeting is lost. The maintainer asked for a confirmation whenever the conference is still
going, from every stop the user triggers, including the shortcut and the Auto toolbar click.
The extension has no reliable view of whether a call is connected. It records Meet, Teams, Zoom
and other web platforms by tab, and desktop apps through Chrome's screen picker, where there is no
page to inspect at all.

### Previous state

Stop asked only about an untouched agenda, inline in the control that was pressed: the Stop
button was replaced by the agenda choices, and moving focus away kept recording. The shortcut,
the Auto toolbar click and lifecycle events used the ordinary stop path and ended the recording
at once.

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

## Decision

Ask on recent source sound, in a modal dialog on the control that was pressed, and in a centered
extension window for the shortcut and the Auto toolbar click. **Keep recording** has the default
focus. Escape, a click outside the dialog, leaving the window and closing the shortcut window all
keep recording, and no timeout ever stops it. A second shortcut press while the window is open
focuses it and never stops. An untouched agenda adds **Stop and attach agenda** and **Stop without
agenda** to the same dialog.

This replaces one rule of [the agenda choice at stop](2026-12-04-recorder-agenda-choice-at-stop.md):
a stop from the shortcut or the Auto toolbar click now asks while the meeting runs, and then also
offers the agenda choice. When the meeting is quiet, those stops still use the ordinary path.
Closing the recorded tab, leaving the meeting page, the quiet timer, automatic capture limits and
Chrome's **Stop sharing** stop at once.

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

## Verification

`stop-confirm-worker.test.js` passes 9 tests: the source-heard time, the popup and pill answers,
the quiet window, `askConfirm`, the centered shortcut window, focus on a repeated press, a window
Chrome no longer has, the immediate shortcut stop and an immediate stop on tab close.
`stop-confirm-page.test.js` passes 12 tests for the window: the forced question, default focus,
dismissal, confirmation, the agenda choices, closing when the capture ends and a failed stop.
`recording-controls.test.js` (61) and `meeting-banner.test.js` (67) cover the dialog on the shared
controls and the pill: default focus, the focus trap, each dismissal, both agenda choices and the
combined question. `agenda-stop-worker.test.js` passes its 42 tests unchanged. The recorder suite
passes 1,249 tests with 25 skipped. The popup, recorder window, confirmation window and pill were
rendered in headless Chromium with stubbed extension APIs, in English and Czech, light and dark:
the popup grows from 265 to 348 px so the three-button dialog fits without scrolling.

## Consequences & open follow-ups

The dialog will often appear on ordinary stops right after a goodbye; the window is one constant if
it proves too eager. Check the window placement on several monitors and the dialog focus in a real
Chrome meeting before the Store release.

Chrome's **Stop sharing** still ends a picker capture at once, microphone included. Keeping the
microphone recording and offering to share the source again is a separate follow-up.

## Related work

- [The recorder asks before stopping a recording linked to an untouched agenda](2026-12-04-recorder-agenda-choice-at-stop.md)
  is superseded for its rule that shortcut stops use the ordinary stop path, and for the inline
  presentation of its choices. The agenda check, its timeout and the folder rules still hold.

## Timeline

- **2026-12-14** The maintainer asked for a confirmation while the meeting runs, including for the
  shortcut and the Auto toolbar stop, and left the meeting signal to the implementation.
