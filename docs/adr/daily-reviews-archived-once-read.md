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
- One the user still has a use for stays, and goes with a later week's: continued as a workspace, pinned, with a child workspace, a terminal, a running process or a share of its own; a chat that works, waits for the user, holds a queued message or was written in during the last hour; or anything in its folder that Chauffeur did not put there (a file, a local commit, a command still running), since an exploration's archive keeps no snapshot. This is asked again for each one right before it goes, and the daemon archives without force, as the user would.
- It runs apart from the schedule of the reviews, and stops when daily reviews are turned off.
- Report history lists archived reports as before and opens their conversations. A daily review can be restored like any workspace.
- The app says nothing for each one, and a review being read when it is archived stays shown. One the user archives themselves says so, as any workspace does.
- The weekly reviews stay: they are few, and the latest one holds the open subjects.
