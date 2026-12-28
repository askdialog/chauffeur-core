# Each weekly review proposal gets an answer in the Inbox

- **Date:** 2026-12-28
- **Status:** accepted

## Context

The five tabs of Reviews went unused. What matters each week is spending less time
repeating the same requests to agents. An item for the whole week left every decision
behind another page.

## Decision

Decided with Justin on 2026-12-28. On the Mac, every open proposal has its own line
under To decide in the Inbox. There is no cap, as decided on 2026-11-27 and confirmed
on 2026-12-01 and again on 2026-12-28. Those costing the most time come first.
When all recorded pull requests are merged or closed, an unanswered proposal moves
to Your answers at the time the last one was seen to finish. It says "Merged on GitHub"
if any merged, otherwise "Closed on GitHub". Reopening one brings the proposal back.
This is a display rule shared by the Inbox and phone notifications. Only the user makes
a decision. Reading GitHub never archives a workspace or stops work.

This replaces [reviews-interface](reviews-interface.md), starting a fix from an
experiment in [reviews-fix-with-an-agent](reviews-fix-with-an-agent.md), the single
weekly line in [inbox](inbox.md) and the Mac's list, bulk actions and Later decision
in [reviews-subjects-and-decisions](reviews-subjects-and-decisions.md).

## Consequences

- Beside the list, read what keeps coming back, the moments in their conversations,
  the time it costs and what would change. Answer yes or no, optionally with a note.
  An instruction is added, a right granted, a draft marked ready for the user to merge,
  or an outside change recorded as done by the user. An answer can be undone where possible.
- An open draft or one in preparation stays visible across analyses. Keep a completed
  fix for at least 28 days after its last pull request finishes. A GitHub status has no Undo.
- A single answer carries the fix the user saw. If that changed, ask them to read it again.
- Later asks when. A line carries the date its proposal first came, so another weekly count
  does not bring it back early. An earlier review deferral still returns at the next weekly review.
- Automations opens Weekly review with settings, answers and past reports on one page.
  Its link leads to waiting proposals. Opening a page never starts an analysis.
  The user can retry a failed one. The protocol and existing records stay readable.
- Turning reviews off cancels pending analysis retries. On restart a saved analysis clears
  a leftover error for that week.
