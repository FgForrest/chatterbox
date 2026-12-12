---
title: MCP exposes transcript chapters and reads them using dashboard paragraphs
date: 2026-12-12
updated: 2026-12-12 09:20
status: accepted
kind: feature
issues: [529]
prs: [532]
areas: [src/lib/mcp, src/lib/learn/render.ts, src/lib/topics/timeline.ts, src/components/dashboard/transcript-view.tsx, content/docs/self-hosting/mcp.mdx]
supersedes: []
superseded-by: []
relates: [2026-10-07-external-mcp-server, 2026-10-05-timed-turns-topics-and-paragraphs]
---

# MCP exposes transcript chapters and reads them using dashboard paragraphs

Agents can read the primary transcript's outline, fetch one chapter, or use a search hit to find
the chapter and paragraph where a matching phrase occurs.

## Why

Finding one discussion in a long recording can require several transcript pages. Recordings with
detected topics already have an encrypted outline with audio positions. MCP can use that outline
to help an agent choose which part to read.

### Previous state

MCP returned whole turns, so an uninterrupted lecture could fill several pages and every hit in
it gave the time when the lecturer began speaking. The dashboard already displays paragraphs under
headings on that same stored transcript.

## Options considered

### Chapter outlines with `summaries:read` (access B, chosen)

Generated chapter titles are digests like key points and disclose less than the summary. Their
positions contain no spoken content. A consumer with summary access can use the outline to cite
where something was discussed. The recording still has to resolve under the existing row access
rules.

### Chapter outlines with `transcripts:read` as well (access A, declined)

The issue's original criterion and the cross-area precedent for fact evidence both favored this
gate. **Rejected because** fact evidence contains verbatim quotes, while a chapter outline
contains generated titles and positions. The additional role would deny the outline to consumers
who already receive the more detailed summary.

### Opt-in outlines in `get_summary` (chosen)

`chapters: true` requests an outline, with an empty list when there are no chapters. An agent has to
ask for it, so the tool description explains when to do so.

### Always include outlines in `get_summary` (declined)

An always-present outline is immediately discoverable. **Rejected because** a two-hour recording
can have 20 to 40 chapters, adding roughly 2 to 3 thousand characters to every summary in bulk
reads, including those that need only the summary.

### Display paragraphs from stored turns (chosen)

The stored sentence boundaries and the dashboard's paragraph cuts determine positions.
Confirmed corrections are applied across those cuts. Search still matches across the full
corrected turn, then reports the paragraph of the first matching word. This preserves recall for
queries with words in different paragraphs of one turn.

### Keep whole turns for reads and hit positions (declined)

Whole turns are the existing unit of storage and matching. **Rejected because** a chapter or audio
window in the middle of a lecture could return the entire monologue, and a hit position could be
minutes before the quoted words.

### Assign chapters by heading paragraph (chosen)

`paragraphsOf` returns the paragraph each topic heads. Chapter membership runs from that heading
to the next, covering exactly the paragraphs displayed below it in the dashboard.

### Assign chapters by time overlap (declined)

Times are already available on each topic and turn. **Rejected because** two chapters share a
boundary time, and a heading may snap to a nearby paragraph. Even a half-open window can disagree
with the heading a reader sees.

## Decision

Use access B for an opt-in summary outline and use dashboard paragraph membership for chapter
reads and hit positions. Revisit the access decision if chapter outlines gain verbatim excerpts.

## Key technical details

- Both read tools choose the caller's primary transcript with the same source preference and row
  order. Chapter numbers are one-based in stored order.
- `get_summary` selects the source, stored turns and encrypted topics in a query that checks
  recording visibility. Search decrypts topics after a match and lays out only matched turns.
- Both MCP readers require stored turns with duration and a non-empty decoded topic list.
  A damaged topics envelope yields no chapters and logs only row IDs.
- Paragraph layout groups headings in one pass through the turns. MCP rounds milliseconds
  at serialization, after layout and membership are computed.
- `piecesByParagraph` shares the dashboard's correction mapping with MCP. A correction that
  crosses a cut stays with the paragraph where it begins.
- The response and permissions apply in both deployment modes. The change needs no migration.
  Removing it rolls back the response shape without touching stored content.

## Verification

- `src/tests/mcp/transcripts.integration.test.ts` covers paging, chapter boundaries, corrected
  lecture text, fractional positions through the MCP server, and search across paragraphs.
  It also checks all three tools against zero-duration turns and damaged topics.
- `src/tests/mcp/summaries.integration.test.ts` covers opt-in, source preference, summary-only
  access and sharing withdrawal after resolution. `src/tests/topics/paragraph-pieces.test.ts`
  covers rendered offsets and cuts that cross corrections or review marks.
- `src/tests/topics/timeline.test.ts` checks paragraph and heading placement on 6,001 turns
  with 50 headings, including multiple headings in a turn and one before the first turn.
- The MCP, topics, confirmed-language and person-sharing run passed 738 tests against
  PostgreSQL 16 and Keycloak 26.6.4. One opt-in mail benchmark was skipped. The three
  dashboard transcript suites passed 22 tests.
- The change-graph run with two workers passed 8,651 tests across 481 files with 50 skips.
- A local Node 22 comparison with 12,000 short turns and 50 topics returned identical layouts
  in 6,153 ms before heading grouping and 22 ms with it.

## Consequences & open follow-ups

- `list_recordings` still serves discovery. Including outlines there would decrypt topics for
  every listed row and enlarge every page. An agent can request the outline once it picks a recording.
- Chapter labels on task and fact evidence are deferred. They would add topic lookups and
  decryption to evidence reads, including lists that may span many recordings.
- A dashboard link to an audio position is a separate web change. MCP returns positions that
  callers can cite.

## Related work

- [External MCP server](2026-10-07-external-mcp-server.md) establishes the role and row-access
  rules that the tools build on.
- [Timed turns, topics and paragraphs](2026-10-05-timed-turns-topics-and-paragraphs.md) establishes
  the stored outline and dashboard paragraph boundaries.

## Timeline

- **2026-12-12** Decision accepted and implemented for issue #529.
