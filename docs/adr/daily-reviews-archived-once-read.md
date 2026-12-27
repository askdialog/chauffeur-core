# Daily reviews are archived once the weekly review has read them

- **Date:** 2026-12-27
- **Status:** accepted

## Context

Each active day adds a daily review: an exploration of its own, with its checkouts. Nothing ever closed them. After two months, one user had 47 review workspaces out of 81 active ones. The daily report is what the weekly review reads; once read, the user acts on the week's subjects, not on the seven reports.

## Decision

Decided with Justin 2026-12-27: a daily review is archived by itself once the weekly review is done.

## Consequences

- "Done" means the weekly review gave its report: its turn ended well, with text. A weekly review that failed, or a week without one, archives nothing.
- Every daily review up to that Sunday goes, earlier weeks included: the first weekly review after the update clears the backlog, one workspace after the other.
- One that works, waits for the user, is pinned or has a child workspace stays, and goes with a later week's. The daemon archives without force, as the user would.
- Report history lists archived reports as before and opens their conversations. A daily review can be restored like any workspace.
- The app says nothing for each one, and a review being read when it is archived stays shown.
- The weekly reviews stay: they are few, and the latest one holds the open subjects.
