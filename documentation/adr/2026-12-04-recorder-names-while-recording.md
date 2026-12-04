---
title: Show recorder names in every recording state
date: 2026-12-04
updated: 2026-12-04 15:33
status: accepted
kind: feature
issues: []
prs: []
areas: [extensions/recorder]
supersedes: [2026-11-28-recorder-room-names]
superseded-by: []
relates: []
---

# Show recorder names in every recording state

Recorder 0.10.1 shows the names of colleagues recording the active meeting tab
in the popup and agenda side panel, including while the viewer is recording.

## Why

Colleagues expect the same notice when they open the recorder for the same meeting.
Someone already recording also needs to know when another colleague is capturing
the meeting, so they can decide whether to keep both recordings.

### Previous state

The worker answered room lookups only while idle, and both surfaces placed the
notice in the idle controls. It helped colleagues decide whether to start a
recording, then disappeared once they started.

## Options considered

### Show the notice in every recording state (chosen)

- Colleagues in the meeting have the same view of who else is recording.
- Open recorder surfaces can generate lookups for the duration of a recording.

### Keep the notice in the idle controls (declined)

- The notice appears when someone is deciding whether to start, with fewer lookups.
- The notice disappears when a duplicate recording is already underway.
- **Rejected because** a colleague who has started recording still needs to know
  when someone else is capturing the meeting. Revisit this only if the product
  limits the notice to the decision to start.

## Decision

Keep the notice visible independently of local capture state. Its eligibility
depends on server support and the active meeting tab. The server continues to
exclude the viewer's own account.

## Key technical details

- Both surfaces use the shared markup in `extensions/recorder/popup/popup.html`
  and the room watcher in `extensions/recorder/lib/recording-controls.js`.
- `extensions/recorder/lib/room-recorders.js` keeps the same endpoint, active-tab,
  room and pairing checks, and 429 backoff. Names stay in memory, with a
  30-second cache cap and expiry bounded by the server's shortest remaining lease.
- Chrome source picker captures still do not announce themselves in the room.

## Verification

The recorder suite passes 1,122 tests, with 25 database cases skipped.
`recording-controls.test.js` and `room-recorders-worker.test.js` cover both
recording views, missing capability, empty rooms, active-tab changes, state
transitions, cache expiry, room and pairing changes, and backoff.

## Consequences & open follow-ups

Each open popup still polls every 15 seconds. The shared cache can satisfy
polls from both surfaces, and the server limit remains 48 lookups per minute
per account. Lookups can now continue during recording and finalization when
a surface is open. Servers that lack the capability continue to omit the notice.

## Related work

- [Recorder room names](2026-11-28-recorder-room-names.md) defined who can
  look up names and how capture presence is announced. Only the idle restriction
  on viewing the notice is superseded.

## Timeline

- **2026-12-04** The maintainer approved showing the notice in all recording states.
