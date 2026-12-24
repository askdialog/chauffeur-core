# A workspace whose agent left a task running shows working

- **Date:** 2026-12-24
- **Status:** accepted

## Context

An agent often ends its turn while a subagent or a command it started goes on, and wakes up once it ends. [0013](0013-background-tasks-and-subagents.md) left the workspace idle then, in the sidebar too, while the chat's own tab showed it working. Justin read such a workspace as one at rest while its subagent worked. On one machine, 29% of the turns of 30 days ended this way, and the longest wait that followed was about two hours.

## Decision

Asked by Justin 2026-12-24: a subagent at work means the workspace is at work. A workspace shows working until the tasks its agents left running end (subagents, commands, workflows), as the chat's tab does: its dot and spinner in the sidebar and in ⌘K, its header, what a folded section or a folded parent tells, and the phone. A request that waits for the user comes first. The banner at the end of such a turn says "Claude is still working in the background", not "Claude finished".

Archiving is refused while a background subagent works, as during a turn, and the dialog offers to archive anyway. A command left running does not hold it back: archiving stops every process.

## Consequences

- The chat itself still rests, as in 0013: it takes a message, `chauffeur wait` returns, and the notification goes when the turn ends. The daemon's `activity` keeps telling of the turns alone; the clients add `running_tasks` to it (`shownActivity` in `app/src/lib/workspaceActivity.ts`).
- A command that does not end by itself, such as a dev server the agent started, shows its workspace working as long as it runs.
- A transfer and "Continue as workspace" still wait for the turns alone, not for a background subagent.
