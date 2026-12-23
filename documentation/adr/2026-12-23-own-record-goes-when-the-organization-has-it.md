---
title: Merge a member's own record into the Organization's by itself when they are the same
date: 2026-12-23
updated: 2026-12-23 09:00
status: accepted
kind: feature
issues: []
prs: [605]
areas: [src/lib/knowledge/organization-twin-sweep.ts, src/lib/knowledge/organization-twins.ts, src/lib/knowledge/entities.ts, src/lib/knowledge/people.ts, src/components/almanac/organization-twins.tsx]
supersedes: []
superseded-by: []
relates: [2026-12-22-known-facts-leave-the-review, 2026-10-22-organization-almanac-grows-on-share]
---

# Merge a member's own record into the Organization's by itself when they are the same

Once the Organization has the same person or thing, a member's own record of it is folded into the
Organization's in the background. Records that are only alike by name are offered to their owner under
**Almanac → Review**.

## Why

A member's own record and the Organization's of the same thing are two objects, so Learn kept offering the
member facts the Organization already held. Sharing folds only the record of whoever shares. Everyone else
who had met the thing earlier in a private recording kept a second one for good, and nobody told them.

Private records are shown to nobody but their owner, so the curators' Care cannot list such pairs.

## Options considered

### Option A: merge the same ones by themselves, ask about similar names (chosen)

- **Pros:** the maintainer's rule: the private record ends when the Organization's replaces it. Sharing
  already merges on exactly these terms, so there is one rule and not two.
- **Cons:** it cannot be undone. Two different things of one type and name (a private and a company
  project) become one. Accepted as rare.

### Option B: offer every pair to its owner

- **Pros:** nothing irreversible happens unasked.
- **Cons:** every member decides the same pair again.
- **Rejected because:** the answer for the same name and type, or the same e-mail address, is all but
  always yes, and each unanswered offer keeps the repeated facts coming.

### Option C: merge similar names by themselves too

- **Rejected because:** inflected forms, nicknames and typos also meet between different people and
  things, and a wrong merge cannot be undone.

### Option D: merge at each place a record is written, instead of a sweep

- **Rejected because:** a pair arises on creation, renaming, retyping, import, sharing and type adoption,
  on either side. A missed place would leave pairs, and those from before the change would need a sweep
  anyway.

## Key technical details

- **The same** is decided by `planPersonPromotionInTx` and `planEntityPromotionInTx`, again under the
  Organization-people lock. The sweep must never call `promotePersonInTx` or `promoteEntityInTx`: without
  a counterpart those give the private record to the Organization.
- Each pair has its own transaction. Several processes may sweep at once.
- The name the private record had becomes its owner's nickname for the Organization's record, in manual
  merges too. Without it the next recording with that form would create the record again.
- **Not the same** is kept in the member's own scope of `almanac_duplicate_dismissals`, so it needed no
  migration. The sweep honours it.

## Consequences & open follow-ups

- Nobody can keep a private record with the name and type, or the e-mail address, of an Organization
  record. One created by hand is merged within five minutes.
- The first sweep after the upgrade merges all pairs that exist.
- A person with an e-mail address is never offered by name: merging into a record without that address
  would lose it.
- A person named by one word is not offered, and neither are things of two types, which cannot be merged.
- The similar pairs are not counted in the Almanac badge: finding them is too much work for a request every
  page makes.
- No importer restores "Not the same" from a personal archive yet.

## Verification

- `organization-twins.integration.test.ts`: exact pairs of several members, adopted types, privacy of
  aliases and notes, two sweeps at once, inflected and misspelled names, nicknames, what is not offered.
- Finding similar names among 352 own and 2,000 Organization records that all share a word took 0.5 s,
  with a cold cache and yielding to other requests; the general name index took 1.3 s with a warm one.
