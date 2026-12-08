---
title: Curators share backups of published Organization content
date: 2026-12-07
updated: 2026-12-08 09:39
status: proposed
kind: fix
issues: [509]
prs: []
areas: [src/app/api/backup, src/lib/export, src/db/queries/export-jobs.ts]
supersedes: [2026-10-07-backup-scope]
superseded-by: []
relates: [2026-12-08-meet-identities-from-speaker-confirmations]
---

# Curators share backups of published Organization content

A verified curator can request a backup from the Organization view. The
Organization account owns the job, and the job records the requester. Current
curators can list, poll and download these jobs.

## Why

On installations with identity-provider authorization, the Organization account
has no interactive sign-in. Account-selected backup scope left the shared
library without a backup entry point for curators.

## Options considered

### One published archive shared by curators (chosen)

The archive uses the intersection of what can be published to all Organization
members. It includes open placements and the Almanac. The same bytes can be
served to any current curator.

- **Pros:** Keeps one queue and one publication rule for the Organization.
- **Cons:** A curator cannot back up restricted material through this path,
  even when they are on the audience list.

### Filter a backup for the individual requester (declined)

- **Pros:** An archive can include more material for a requester with audience access.
- **Cons:** Each artifact needs separate access rules for later download.
- **Rejected because:** The job is shared with current curators whose audiences can
  differ and can change over its lifetime. Serving artifacts based on the requester's
  rights would require preserving and checking all content-level grants on every read.

## Decision

Use the Organization account's queue and publish only content with an open,
nonwithheld Organization placement. The archive also carries the Organization
Almanac and records its limitations in the manifest. Full account backups retain
their owner-only access, including those created by the scheduler.

## Key technical details

- Migration 0167 adds nullable requester attribution. The historical ID must
  survive requester deletion because it also selects the delegated build policy.
- All manual requests use the account's existing active-job guard and hosted
  cooldown. A request that collides with a job of the other scope returns 409.
  Delegated requests check both the verified session and the holder's current
  `use` and `org.curate` grants. The worker rechecks the holder before building.
- Delegated downloads require a current curator and a claim token produced
  by a worker using the current publication projection.
- The archive includes accepted shared tasks and non-deleted Organization profiles
  with current and referenced revisions. It omits in-progress restrictions,
  raw mail, attachment files, private Almanac notes, task proposals and review
  history, Learn review history and remembered names, the account AI usage ledger, and provider
  rates. Full Organization account backups include complete profile revision
  history. Learned facts require support from an archived item. A separate
  open placement still publishes an otherwise withheld item.
- All structured archive text uses the shared-mail address masking policy before
  JSON encoding. Quoted-mail targets and agenda origins must be in the archive.
  An agenda block link must resolve within its own agenda.
- Curator archives take one read-only, repeatable-read database snapshot.
  Published metadata, referenced profiles and Almanac data come from that
  snapshot. Audio streams afterward and respects recorded erasure. Reaped
  recording content, rejected speaker identifications and review receipts are
  omitted. Processing and calendar links use the same visibility as the
  Organization view. Vocabulary proposals show anonymous vote counts.
- The ready email takes the requester to Export/Backup in the Organization
  view via the usual sign-in flow.

## Verification

`src/tests/authz/curator.keycloak.integration.test.ts` exercises the worker,
current-curator access after revocation, and the ZIP publication boundary.
`src/tests/regressions/509-org-backup-curators.test.ts` covers the route guard
and hosted cooldown. The PostgreSQL archive test covers local authorization.
The focused run passed 290 tests across 26 files, including the shared
folder predicate guard.

## Consequences & open follow-ups

- Both deployment modes receive the nullable column. Existing installations
  require no setup beyond the ordinary database migration.
- Curator archives represent content at the metadata snapshot. Each audio stream
  requires a fresh publication and stored object metadata check. A signed URL
  issued to a current curator expires after five minutes. The recheck narrows the
  window in which sync can rewrite the same audio object before the read, in which
  case the archive contains newer bytes of a recording published at the recheck.
- A delegated backup holds one read-only snapshot and one pool connection during
  metadata collection and upload. A slow destination prolongs that phase within
  the worker's existing limits, and metadata loads in bulk for the library as it
  does in a full backup.
- An active delegated job delays the scheduler through the shared queue guard.
  The cadence window still tracks full account backups.
- Curator backups retain attachment metadata. An export of the files needs
  an Organization-view projection with the same access boundary.

## Related work

- [Backup scope](2026-10-07-backup-scope.md) still defines the separate personal
  and Organization content scopes and full-account ownership. This record adds
  a curator entry point and a shared download rule for delegated output.

## Timeline

- **2026-12-07** Implemented for issue #509 and pending review.
