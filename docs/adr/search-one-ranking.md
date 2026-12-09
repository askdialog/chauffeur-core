# ⌘K ranks a search in one list

- **Date:** 2026-12-09
- **Status:** accepted

## Context

Once something was typed, ⌘K listed first the workspaces whose name held the query's letters in order, then the daemon's hits. That loose match kept unrelated workspaces above the hits, up to 50 of them; with the archived scope, both lists followed the archive date ([0041](0041-archive-search-order.md)) rather than relevance. The messages that named what was looked for came last, under a scroll.

## Decision

Asked by Justin 2026-12-09: a search is one list, the daemon's ranking of titles, messages, notes and pull requests, by keywords and by meaning merged by Reciprocal Rank Fusion. ⌘K no longer lists workspaces by name above it, and the archived scope ranks a search by relevance too.

## Consequences

- A workspace is found by its title, slug, branch or tickets through the daemon's index (titles weigh twice), each word a prefix; the letters-in-order match is gone.
- With nothing typed, ⌘K and Archived (n) still list the workspaces, the archives newest first (0041).
- `workspace.search_archived` of older clients answers by relevance as well.
- Results come after the daemon answers (180 ms of typing pause, then the search), where names used to show at once.
