---
title: Learn proposes new names on evidence and remembers sightings across items
date: 2026-12-07
updated: 2026-12-08 09:39
status: accepted
kind: feature
issues: []
prs: []
areas: [src/lib/learn, src/db/queries/learn-seen-names.ts, src/db/schema.ts, src/lib/export, src/app/api/knowledge/learn-seen-names, src/lib/knowledge/person-name-check.ts, src/lib/knowledge/person-name-write.ts, src/app/api/people/route.ts, src/app/api/people/[id]/route.ts, src/app/api/recordings/[id]/speakers/route.ts, src/app/api/knowledge/import/route.ts]
supersedes: [2026-10-01-almanac-and-new-records]
superseded-by: []
relates: [2026-12-07-learn-speaker-candidates, 2026-12-08-meet-identities-from-speaker-confirmations, 2026-12-31-learn-final-pass-reads-again]
---

# Learn proposes new names on evidence and remembers sightings across items

Learn keeps reviews shorter by showing new records that help identify people or correct names.
Credible names that first fall below the review threshold can qualify after another item.

## Why

Of 647 new-record proposals in 97 runs, 609 could be evaluated for recurrence. Of those,
304 never appeared again. Reviewing every plausible unfamiliar name put one-off mentions beside
the names people would later need to recognize or correct.

## Options considered

### Proposal rules with scoped sighting memory (chosen)

The measured rule kept 45 of 55 names that were later misheard and 132 of 165 recurring names.
It adds storage, source cleanup and portable backup data. Only a distinct source item can supply
the previous sighting.

### Proposal rules using the current item alone (declined)

Current-item evidence keeps validation simple and can be reapplied without stored history. It kept
26 of the 55 names later misheard and 59 of the 165 recurring names. Those losses made it a poorer
fit for an Almanac that should improve recognition over time.

## Decision

Show a new person or thing with a grounded `correct` correction that survives dismissals,
competing anchors and the review's correction limit, a human name
with at least two name words, one of the three most-mentioned things named at least three times,
or an unusual name seen in a previous, different item in the same scope. Rank things by mention
count before considering the other grounds. A person with a single name needs the correction
ground. A short name resolves to a known person only when it exactly matches a normalized
first-name or surname token or a known alias, and identifies one person. Hyphenated name parts
count as one word. Known thing names, aliases and word forms resolve before classification of
new names. Thing comparisons and counts preserve single-letter and numeric components.
A small versioned English and Czech lexicon excludes clear roles, including common modifiers,
bots and everyday words where applicable, with role head nouns also filtering some occupational
surnames from new person proposals. Identifiable teams, organizations and products use
the corresponding thing type. Affiliation text in a trailing parenthetical is removed from
person names.

Manual Almanac entry uses Learn's lexicon to warn about hand-typed names, so a false positive
can be overridden with one click.

Unticked records can return on later items. Explicit scope-wide dismissals of either spelling
before or after name cleanup retain precedence.
Candidates remain unticked, and the general review item limit still applies.

## Key technical details

- Both model paths return grounded candidates for validation. A valid candidate can seed memory
  even when it produces no review item. Mail headers use the same person-name checks.
- Word forms of one thing share a single frequency place when the item's language has a
  stemmer, and each form stays its own proposal. Merging them into one candidate was tried and
  dropped: it moved facts between distinct things that look like inflections (`Coda`, `Cody`)
  and made a correction depend on the order of the model's refs.
- Migration `0166_careful_human_torch.sql` adds `learn_seen_names`. The table stores encrypted
  display names, separately keyed exact and word-form lookups, and one provenance entry per
  item and view. Count tracks distinct items. The worker commits memory and review items
  together, and concurrent upserts take identity keys in a consistent order.
- Organization withdrawal removes the Organization sighting. A content purge or recording cut
  removes the item's sightings. A row disappears when its last source does. Account deletion
  cascades its own rows and removes its items from Organization memory. The worker locks prior
  sightings used as the sole ground for a proposal until commit and retries validation if they
  have already been removed.
- The personal and Organization archives carry their own names and eligible sources in
  `knowledge/learn-seen-names.json`. Held-back names cannot be recovered from Learn reviews, so
  the sidecar includes them explicitly. On self-hosted instances, restore checks the mapped item
  in the destination scope and recomputes hashes and encryption there. Learn and the Almanac use
  the same name length limit. Restore skips and counts entries that exceed it.

## Verification

`new-record-grounds.test.ts` covers the proposal rules and name checks.
`new-record-prompts.test.ts` covers the bridge, transcript fallback and mail fallback.
`learn-runs.integration.test.ts` covers repeat runs, distinct-item promotion, withdrawal, purge and
the race between recurrence and erasure. `327-recording-cut.integration.test.ts` covers removal
from both the sidecar and recurrence. `archive-scope.integration.test.ts` covers archive scope,
item remapping, retryable restore, overlong names and hosted availability.

## Consequences & open follow-ups

The migration is additive in both deployment modes. Memory starts empty and builds from new
Learn runs. The lexical checks are intentionally limited to recognizable categories and will
miss unfamiliar roles or aliases. Concurrent runs can both see a name as new if neither has
committed its sighting. Once committed, both sources count for later runs.

## Related work

[Almanac and new records](2026-10-01-almanac-and-new-records.md) is superseded for which new
records enter review. Its other review, editing and Almanac rules still hold.

[Learn speaker candidates](2026-12-07-learn-speaker-candidates.md) ranks existing people in the speaker picker.
