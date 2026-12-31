---
title: Learn's last store pass reads the Almanac again under its locks
date: 2026-12-31
updated: 2026-12-31 12:10
status: accepted
kind: fix
issues: [518]
prs: [630]
areas: [src/lib/learn/learn-job-handler.ts, src/lib/knowledge/knowledge-loader.ts, src/db/queries/learn-seen-names.ts]
supersedes: [2026-12-07-learn-speaker-candidates]
superseded-by: []
relates: [2026-12-07-learn-remembers-new-names, 2026-12-23-learn-corrects-known-things-itself]
---

# Learn's last store pass reads the Almanac again under its locks

When the Almanac changed before each of a run's three store passes, the last one stored proposals
validated against knowledge that was already gone. It now reads the Almanac again inside the store
transaction and validates the same model output once more, so a late change gives the same review as an
early one.

## Why

A deleted person kept suppressing proposals, a replacement named a fact that was no longer current, and
a proposal could name someone who no longer existed. Finish refused those items, so nothing wrong was
written, but good proposals were lost.

## Options considered

### Option A: validate again under the locks, only when the Almanac moved (chosen)

- **Pros:** one validation path for every pass; no further model call; the run always completes.
- **Cons:** the transaction reads and decrypts whole scopes while it holds their generations, so changes
  to those scopes wait for it. Only a run overtaken three times pays this.

### Option B: more passes (declined)

- **Rejected because:** a busy Organization can overtake any fixed number, and an unlimited one may never
  finish.

### Option C: remove stale parts from the stored items (declined)

- **Rejected because:** it can drop an item but cannot bring back one that a deleted person suppressed.

## Key technical details

- `holdFrameInTx` locks the remembered name sightings before the scope generations. Erasures take them in
  that order; the reverse deadlocks.
- Everything the frame needs is read through the transaction (`readKnowledgeInTx`), not the shared
  knowledge store. The store uses other connections of the pool, and those may all be held by writers
  waiting for this transaction.
- The last pass still writes no correction by itself and pre-ticks only the recorder and
  the language.
- A mail's participants and a meeting's attendees are matched to people again in every pass.
- The mail path locks the names of all its participants, also of known ones: a sender whose record is
  deleted becomes a new name only when the frame is read again.

## Verification

`src/tests/regressions/518-learn-final-pass-frame.integration.test.ts` runs the same model output with a
change before the run and at the last pass, and compares the two reviews: two conflicting names, a
suppressed new person, a merged and an erased current fact, a deleted person, a mail's sender, and an
attendee whose person was deleted or merged. All of them fail on the previous code. Two more, for a
recording and a mail, fail when the lock order is reversed.

## Related work

- [Learn speaker candidates](2026-12-07-learn-speaker-candidates.md): superseded for keeping an unticked
  recorder proposal whose person was deleted during the final store.
- [Learn remembers new names](2026-12-07-learn-remembers-new-names.md): the sightings the lock covers.
- [Learn corrects known things itself](2026-12-23-learn-corrects-known-things-itself.md): its rule that
  nothing is written unasked when knowledge kept moving is unchanged.
