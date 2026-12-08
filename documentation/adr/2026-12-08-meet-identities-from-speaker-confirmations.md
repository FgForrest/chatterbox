---
title: Repeated speaker confirmations link Meet accounts in the Almanac
date: 2026-12-08
updated: 2026-12-08 16:10
status: accepted
kind: feature
issues: [517]
prs: [522]
areas: [src/lib/integrations/google, src/lib/knowledge, src/db/queries/meet-identities.ts, src/db/schema.ts, src/lib/export]
supersedes: [2026-10-22-calendar-speaker-guesses-in-automatic-runs]
superseded-by: []
relates: [2026-09-14-speaker-identity-without-biometrics, 2026-12-07-learn-remembers-new-names, 2026-12-07-learn-speaker-candidates, 2026-12-07-curator-organization-backups]
---

# Repeated speaker confirmations link Meet accounts in the Almanac

A Google Meet participant can appear in the next meeting's speaker picker under their
Almanac name, even if they use a different display name in Google. A human speaker answer
contributes one source of evidence that can be corrected or withdrawn.

## Why

Calendar addresses and display names cover some meetings, but nicknames, diacritics and
duplicate names can defeat matching. The recording owner already reads Meet's signed-in
account resources using the existing grant.

### Previous state

The October 12 roster decision introduced fetch-and-drop. Its October 22 successor
retained transient roster handling while allowing guesses and in-memory email matches.

## Options considered

### Derive links from repeated confirmations (chosen)

Counting distinct conferences makes a retried review, another transcript or a duplicate
recording worth the same as the original confirmation. The evidence remains correctable
and link calculation observes changes on the next read. An attendee who consistently
co-occurs with one speaker can satisfy the rule, including a room device.

### Store the last observed account

A direct person-to-account field would make lookups cheap.
**Rejected because** a mistaken confirmation could displace a long history of correct
confirmations, and publication or source withdrawal cannot reconstruct that history.

### Ask whether the person joined on their own account

A separate answer could distinguish a personal account from a silent device.
**Rejected because** the maintainer chose to keep speaker confirmation as a single action
and accepted the risk of a wrong candidate. Calendar's attendee profile identifier has no
established correspondence to Meet's account resource for this feature.
[Meet participant resource](https://developers.google.com/workspace/meet/api/reference/rest/v2/conferenceRecords.participants)

## Decision

Use distinct eligible finished conferences within each scope's previous 180 days.
For person `p` and account `g`, let `S(p,g)` count conferences with both an eligible
confirmation for `p` and eligible membership for `g`. Let `N(p)` count eligible conferences
with a confirmation for `p`, and `M(g)` count eligible conferences where `g` was a member
and at least one non-recorder speaker was confirmed. Require `S(p,g) >= 3`,
`5 × S(p,g) >= 4 × N(p)`, `5 × S(p,g) >= 4 × M(g)` and a lead of two conferences over
every competing account for the person and every competing person for the account.
Inconsistent copies of a conference abstain. A person page can unlink the current pair or
undo a specific unlink. The link contributes the existing “Invited or attended” signal.
A person still confirms each ordinary speaker suggestion.

## Key technical details

- The owner resolves the Meet roster outside database transactions. A complete capture
  rechecks the recording and grant under lock. Capture excludes the connected account
  only when its subject exactly matches a Meet participant ID. Anonymous and phone
  participants supply no account resource.
- Migration 0168 stores encrypted conference and account resources with scope-keyed hashes.
  Confirmations on the current audio and transcript revision contribute evidence, with the
  recorder excluded from inference. A single statement starts with the requested account
  memberships or person evidence and reads current confirmations, publication and rival counts.
- Organization evidence follows open publication per recording. A source change or purge
  invalidates the affected votes. Erasure removes only accounts actively bound to the person
  from existing copies of affected rosters. Other accounts and other people's confirmations
  keep voting. A pruned roster forbids refilling that generation. A complete capture or
  source roster that contradicts its surviving members stops its votes. Withdrawing a pruned
  Organization copy leaves a marker with no members or evidence for that generation.
- A full account archive carries a portable sidecar. Restore trusts a caller's archive
  within its scope, fills empty sources only, and keeps imported recorder provenance in
  scoped evidence. A roster from a personal restore can reach the Organization after
  Google verifies the conference and the full membership. The server marks Google
  captures on the encrypted conference value and excludes the marker from archives.
  If a personal restore contains a pruned subset, it stays personal while Google
  reports additional members. Personal erasure prunes a shared copy only when the
  personal roster and link are supported by Google captures. Curator archives,
  ordinary exports and model inputs omit account resources.
- Both deployment modes receive the additive schema. The feature uses the existing
  self-hosted Google consent and requires no configuration change. Roster names and
  email addresses retain their transient treatment.

## Verification

The PostgreSQL tests in `src/tests/regressions/517-meet-identities.integration.test.ts`
exercise ten correct confirmations followed by a wrong one, reassignment, clear, unknown,
both competition margins, duplicate sources, expiry, unlink and undo. They also cover
both Finish modes, direct attribution, publication, erasure, concurrent writes, and personal and Organization
restore under different keys. The archive integration test checks the ZIP boundary.
Indexed inference is compared against the scope-wide query on randomized fixtures.
Google requests use fixtures.

## Consequences & open follow-ups

A personal account can qualify for its consistent speaker. A room account can qualify when one
person accounts for at least 80% of its eligible confirmed conferences and satisfies the other
conditions. Twenty confirmations against five in separate conferences qualify at the threshold.
Seven against five fail coverage. An off-roster speaker can also be linked to a silent attendee's
account that consistently accompanies them. A reused account can retain its suggestion until the
evidence changes, ages out or someone unlinks it. Coverage and precision have yet to be measured
with live Google conferences. Full archives include account identifiers for eligible attendees,
including people who did not speak. Roster data follows the recording's retention and stays in
full backups after it leaves the 180-day inference window. When erasure identifies a linked
account, it removes that account from affected historical rosters too.

Undo deletes the chosen unlink. Restoring an older archive again re-applies the unlinks it carries.
An unlink suppresses a suggestion, and the person can undo it again. A merge within one scope
preserves active unlinks. A personal unlink cannot veto an Organization link when a member
merges their personal duplicate into a shared person.

Erasure applies to roster copies that exist at the time. A recording withdrawn from the
Organization before erasure can bring its roster back when it is published again, as it brings
back its transcript. The erased person and their confirmations are gone, so the returned
recording supplies no link to them.

A same-generation recapture with a changed conference end time bypasses the pruned
membership check. The stale roster can keep voting until the next generation.

## Related work

- [Calendar speaker guesses](2026-10-22-calendar-speaker-guesses-in-automatic-runs.md)
  is superseded for storing scoped Meet account membership and confirmation evidence.
- [Non-biometric speaker identity](2026-09-14-speaker-identity-without-biometrics.md)
  defines the identity sources this change can use.
- [Learn speaker candidates](2026-12-07-learn-speaker-candidates.md)
  defines the picker signal, its exclusions and the recorder default.
- [Learn source memory](2026-12-07-learn-remembers-new-names.md)
  defines cleanup when the originating item goes away.
- [Curator Organization backups](2026-12-07-curator-organization-backups.md)
  defines the delegated archive boundary.

## Timeline

- **2026-12-08** The maintainer chose repeated speaker confirmations and a person-level unlink,
  added the account-side coverage condition, chose that erasure removes only the erased
  person's accounts from rosters, and chose to document rather than prevent the return of a
  roster withdrawn before erasure.
