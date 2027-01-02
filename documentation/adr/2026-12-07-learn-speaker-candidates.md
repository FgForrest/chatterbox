---
title: Preselect the recorder in Learn and rank likely speaker names
date: 2026-12-07
updated: 2026-12-31 12:10
status: superseded
kind: feature
issues: [518, 519]
prs: [520, 531]
areas: [src/lib/learn, src/components/learn, src/components/people, src/lib/export]
supersedes: [2026-09-30-learn, 2026-11-02-quick-finish-of-reviews]
superseded-by: [2026-12-31-learn-final-pass-reads-again]
relates: [2026-11-08-optional-speaker-review-and-speech-samples, 2026-12-07-learn-remembers-new-names, 2026-12-08-meet-identities-from-speaker-confirmations]
---

# Preselect the recorder in Learn and rank likely speaker names

**Superseded in part** by [Learn's last store pass reads the Almanac again](2026-12-31-learn-final-pass-reads-again.md):
a recorder proposal whose person is deleted before the final store is dropped, no longer kept unticked,
and the store no longer filters candidates against live people itself. The rest still holds.

## Why

Recorders were correctly identified in 45 of 48 confirmed recorder proposals. Direct-evidence proposals
were correct in 9 of 12 cases and guesses in 25 of 31. People often need to name speakers for whom Learn
could make no proposal.

## Options considered

- **Default to the validated recorder proposal.** Its measured precision supports a reversible default on
  both finish paths. Conflicting recorder proposals are still dropped.
- **Also default to high-confidence guesses.** This would require fewer ticks. The available precision
  does not support applying broader guesses by default. A recorder at the top of the shortlist is also
  insufficient evidence because the same person can lead the ranking for several labels.
- **Restrict the picker to the likely group.** This would reduce scanning but the correct name was absent
  for 23% of held-out labels. Keep everyone reachable by search and retain people who already answer
  another label within the likely ranking when they have a positive signal. Removing them entirely
  lost the correct name in 10% to 23% of evaluated labels.
- **Hold Organization publication stable until the review commits.** A shared tree lock kept
  publication stable through the insert. It also made Organization folder writes wait for work on
  one recording. Adding a short lock timeout kept waits short and could replay paid model calls
  indefinitely when contention persisted. Use publication as of the history query instead.

## Decision

Preselect only a validated recorder proposal. Finish checks all confirmed people under the
transcript lock, including answers whose legacy labels trim to the same spelling. Validation
and ranking also keep all confirmed people when comparing those labels. Explicit speaker choices
apply before untouched defaults so the same submission can take precedence over a recorder
default. **Speakers and summary only**
also confirms an untouched, preselected recorder under those same checks. Both personal and
Organization archives carry the original preselection, any explicit decision, and the outcome.

Rank up to eight likely existing people by the recorder, accepted invitations or meeting attendance,
distinct recordings in the owner's prior 30 days, and names heard here. Organization reviews
count only recordings with a published Organization placement as of the history query in the
review write transaction. A history reason may stay if its source is subsequently withdrawn.
The stored shortlist carries no source recording. Apply exclusions, select the highest-scoring
eight, then move members of those eight who already answer another label to the end. Keep the
Czech direct-address and consistent first-person grammar exclusions enabled. Excluded and
dismissed people remain in the general searchable list.

## Key technical details

- Validation prepares signals before the store opens. Under the shared people lock, the store
  limits prepared candidates and history counts to live people in scope before scoring, including
  on the final validation fallback. It also resolves the uniqueness of possible name matches
  against those live people. If the person of a validated recorder proposal is deleted between
  preparation and the final store, the proposal stays in the review, unticked, and the shortlist
  omits that person. Quick Finish defers the untouched proposal, and regular Finish skips it if
  explicitly accepted.
  Optional rows remain available for eligible unanswered labels when other findings require
  review. Unattributed provider placeholders are excluded from optional coverage.
  Review and archive readers filter the encrypted shortlist against current readable people.
  The picker uses its existing list
  of visible people and the viewer's locale to order tied scores and shows one reason per candidate.
  The run's review locale decides shortlist membership at a tied cutoff. Organization runs use the
  Organization account's review locale. The picker reorders those stored people.
- Existing reviews pick up the ranking only on a new run. Self-host needs no migration or configuration
  change. Hosted keeps its existing Learn availability.
- `preTicked` records the default. Either finish path records an applied outcome and an empty
  explicit decision for a recorder confirmed by default. Quick finish defers other untouched speakers.

## Verification

The 164-label offline replay included 35 held-out labels. On those labels the top three improved
from 31% to 57% and the top eight from 60% to 77%. Top one stayed at 29%. On the held-out
labels Learn left unnamed, top-three hits rose from 3 of 15 to 6 of 15 and top-eight hits from
8 of 15 to 9 of 15. The ranking, PostgreSQL Learn and archive, and picker tests cover scoring,
Finish outcomes, portable measurements, and search and keyboard order. PostgreSQL cases cover
four final-pass deletion and merge combinations, both archive scopes, legacy label spellings
in both Finish modes, recorder deletion during the final store pass in both Finish modes, and
an accepted replacement after a person merge preserves the current fact ID. First-pass
validation and ranking tests cover padded and canonical answers for the same legacy label.

## Consequences & open follow-ups

`pnpm --silent learn:measure-speakers` (`scripts/measure-speaker-candidates.ts`) computes recorder
precision, shortlist rank and Czech exclusion counts from a personal and an Organization archive.

Measure recorder precision again from the two archive scopes after one month. The address and
gender exclusions removed no correct names where they fired in replay (8 and 40 labels) and
changed none of the top-rank metrics. The maintainer kept both switches on in expectation of
improved results with more evidence. A short or inconsistent transcript may provide too little
evidence for either exclusion.

Other stale proposals from final-pass changes were resolved later (#518).

## Related work

- [Learn](2026-09-30-learn/README.md) is superseded for the default that all speaker suggestions
  start unticked.
- [Quick finish of reviews](2026-11-02-quick-finish-of-reviews.md) is superseded for the rule
  requiring an explicit choice to confirm the preselected recorder.
- [Optional speaker review and speech samples](2026-11-08-optional-speaker-review-and-speech-samples.md)
  defines which rows require review and how to hear their clips.
- [Learn proposes new names on evidence](2026-12-07-learn-remembers-new-names.md) defines when a
  name becomes a new-record proposal. Ranking uses existing person records.

## Timeline

- **2026-12-07** The maintainer chose the recorder default and likely candidates.
- **2026-12-08** The maintainer chose publication as of the history query, confirmed the recorder
  default for quick finish, and kept the gender and address exclusions enabled.
- **2026-12-12** #531 added the measurement tool for the one-month follow-up.
