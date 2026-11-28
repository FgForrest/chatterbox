---
title: Recorder agendas and live recorder names share a meeting room identity
date: 2026-11-28
updated: 2026-11-28 21:22
status: accepted
kind: feature
issues: [462]
prs: [464]
areas: [extensions/recorder, src/lib/meetings/room-key.ts, src/lib/integrations/google/calendar-room.ts, src/db/queries/recorder-rooms.ts, src/db/queries/recording-session-leases.ts, src/app/api/v1/recorder]
supersedes: [2026-11-08-recorder-live-agendas, 2026-11-11-recorder-panel-recording-block]
superseded-by: []
relates: []
---

# Recorder agendas and live recorder names share a meeting room identity

On a self-hosted server with an Organization, the recorder popup and side panel show the names
of colleagues currently recording the meeting tab. The notice appears in the idle recording controls.
Agenda discovery uses the same room identity on Meet, Zoom, Teams, Webex, Slack huddles,
Whereby and Jitsi. A room-bound agenda can follow the meeting tab without a Calendar event.

## Why

Colleagues deciding whether to record need to know who is capturing the meeting now. Ad hoc meetings
and non-Meet providers need the same indication as scheduled Meet calls.

### Previous state

The live-agenda API disclosed recorder names to agenda viewers. A meeting without a shared agenda
gave colleagues no indication through the recorder.

## Options considered

### Room identity from the tab address

An authenticated Organization member can look up any supported exact room. The extension looks up
the active tab and the response contains only display names. A guessed room identifier can also
match because the server relies on the caller-declared room.

### Agenda or Calendar visibility

The server can check the viewer's relationship to the agenda or event. This approach was declined
because it leaves ad hoc meetings without an indication and depends on Calendar linkage for meeting
providers where there is no such integration.

## Decision

Use the tab's validated room identity as the lookup key. Scope all reads and writes to self-hosted
Organization mode and authenticate them with the recorder credential. Project active colleagues'
display names once per person. Keep the reader's own account outside that projection.

Limit cross-account agenda discovery to active self-host Organization members. This covers
restricted-agenda indicators, room invitations, presence and session bindings from colleagues.
Other accounts match their own room bindings.

## Key technical details

- The server advertises `features.roomRecorders: 1` to enable the calls. The extension
  validates provider-specific URL shapes and sends the room identifier in the request body.
  The server stores a keyed room hash. Meet uses the same hash as agenda matching.
- The server advertises `features.agendaRoomIds: 1` alongside `features.agendaRooms: 1`.
  Recorder 0.9.11 checks the latter for equality with `1`. The separate flag lets 0.10.0
  send a canonical `room` for matching, presence and session creation. Meet keeps its
  existing hash. Canonical match responses include `matchedBy: "room"`. A worker with cached
  capability data discards responses without this field and refreshes configuration so the next
  match can use the legacy format after a rollback. Legacy `meetCode` requests and unversioned
  people lookups retain their original Calendar matching.
- Calendar uses the extension URL parser for video entries, the hangout link, location
  and description. A single distinct room is stored in the existing encrypted snapshot.
  Exact matches take precedence over timed matches without a known room. Ambiguous events
  can match by time after classification. Person-sharing invitations still require an authorized agenda owner,
  a Calendar room and the recipient's panel presence in that room.
- A host-confirmed tab capture refreshes its capture lease every 20 seconds while it has a server
  session. Leases expire after 60 seconds. Persisted revisions order renewals, moves, clears
  and terminal ends. Chrome's source picker does not establish a room identity.
- The lookup accepts one exact room per POST. It allows 48 requests per minute per account across
  recorder keys and 480 per IP. The response includes the earliest lease expiry and its remaining
  lifetime on the server clock. The worker counts elapsed lookup time against that lifetime, caps
  the cache at 30 seconds, and scopes results to the tab, room and current pairing. Stop uses a best-effort end call, and server completion and
  discard clear presence as part of the session transition.
- Agenda match and presence each allow 48 requests per minute per account and 480 per known
  client IP. Presence shares its limit across POST and DELETE.

## Verification

Nineteen positive URL fixtures match the extension canonicalizer and server validator, including
the existing Meet agenda key. Worker tests cover 20-second renewal throttling, revision order,
terminal refusal, Stop, stale lookups and backoff. Chrome for Testing 159 captured eight mock-server
views in the native popup and side panel with one and three names in both themes. PostgreSQL tests
cover lease ordering, terminal clearing and the name projection; the Keycloak recorder suite covers
withdrawn access on the lease and lookup routes.
Agenda tests cover canonical and legacy request shapes, a conflicting declaration, and the same
Meet hash used across released and upgraded clients. PostgreSQL tests cover non-Meet exact matches,
presence, session binding, chosen-by and invitations. Chrome for Testing 159 captured two native
side-panel views with a room-bound Zoom agenda in light and dark.

## Consequences & open follow-ups

Eligible Organization members who know or correctly guess an exact meeting room can learn a live
recorder's name. Rate limits bound lookup volume. In-flight leases expire after interruption and
viewer caches expire by the earliest lease deadline in the response. The legacy and hosted recorder paths
use their standard configuration capability checks. The server schema changes are additive.

Verify real Teams and Webex invite-to-in-call redirects before accepting alternate URL forms for
the same room.
The Calendar Join flow still constructs validated Meet URLs. Other providers would need
provider-specific join links and redirect-aware tab bindings.

## Related work

- [Recorder live agendas](2026-11-08-recorder-live-agendas.md) is superseded for the audience of live
  recorder names and the Meet-only exact Calendar match. Its agenda API governs access to the agenda
  and its recorder list.
- [Recorder panel recording block](2026-11-11-recorder-panel-recording-block.md) is superseded for
  live names discovered by room and the Meet-only room identity. Its agenda visibility and
  Calendar-based invitation rules govern the agenda section.

## Timeline

- **2026-11-28** The maintainer approved name-only visibility by room.
- **2026-11-28** The maintainer extended agenda room matching to all supported meeting platforms.
