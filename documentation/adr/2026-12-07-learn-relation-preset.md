---
title: Learn proposes facts from a relation preset and curated Organization vocabulary
date: 2026-12-07
updated: 2026-12-07 19:46
status: accepted
kind: feature
issues: []
prs: []
areas: [src/lib/learn, src/lib/knowledge/vocabulary.ts, src/components/learn]
supersedes: [2026-09-30-learn, 2026-10-20-learn-review-one-column]
superseded-by: []
relates: []
---

# Learn proposes facts from a relation preset and curated Organization vocabulary

Learn uses a fixed preset of eight core relations and active relations defined by an Organization
curator that are visible to the run. Reviewers confirm facts using those relations. Existing
Almanac facts keep their vocabulary and remain accessible through Almanac and MCP.

## Why

Learn needs knowledge that helps identify speakers for task attribution or correct misheard words
in transcripts. Measurements showed that product usage and links between products did little for
either purpose. Choosing a label, cardinality and scope for a new relation added review work that
reviewers often found difficult to answer.

### Previous state

Both model paths could propose a relation phrase for a fact the available vocabulary could not
express. The review offered to create a relation from the phrase or to suggest it to the
Organization.

## Options considered

### Fixed preset with curated extensions (chosen)

A shared set of work relations gives reviewers concrete facts to confirm, and the Organization
curator can define vocabulary specific to the team's work. Facts outside the proposal rules can
still be maintained in the Almanac.

### Open-ended relation suggestions (declined)

Keeping phrase suggestions would let reviewers add vocabulary as it arose. This required
reviewers to make a vocabulary decision while reviewing a transcript or mail, and the extra
relations measured did little for speaker identification or transcript correction.

## Decision

The preset consists of `has_role`, `works_for`, `member_of`, `works_on`, `leads`,
`contact_for`, `reports_to` and `means`. A proposed relation between two records requires a
person on at least one side, with an exception for `means`. The relation must also fit its
declared subject and object domains. Organization relations copied through sharing become
eligible when a curator keeps or names them in the Almanac.

## Key technical details

- The Learn job uses the same scoped relation filter for the bridge prompt, fallback prompts for
  transcripts and mail, and validation. Validation drops unsupported keys and endpoint
  combinations before creating review items.
- Existing phrase rows stay stored. The review omits them, and Finish ignores them before
  checking visible item versions or applying decisions. A previously open tab may still send
  the legacy row's version.
- The stored vocabulary and fact-reading and editing paths are independent of Learn's filter.

## Verification

`learn-runs.integration.test.ts` checks the eight-key bridge prompt and tests that the fallback
prompt and validation accept a curated relation while excluding a private and a non-preset core
relation. `validate.test.ts` covers the endpoint rule and term definitions.
`review-finish.integration.test.ts` seeds legacy phrase rows with three saved decisions and
verifies that Finish leaves those rows, the vocabulary and facts intact.

## Consequences & open follow-ups

The application upgrade requires no migration, backfill, or operator action. The existing
deployment availability of Learn still applies. Users can maintain other relations directly in
the Almanac, and curators can handle previously submitted vocabulary suggestions there.

## Related work

- [Learn](2026-09-30-learn/README.md) is superseded for phrase proposals, their review decisions
  and the vocabulary available for proposed facts.
- [The one-column Learn review](2026-10-20-learn-review-one-column.md) is superseded for the
  relation-phrase rows and their source-language text.

## Timeline

- **2026-12-07** The maintainer chose the preset and curated Organization extensions.
