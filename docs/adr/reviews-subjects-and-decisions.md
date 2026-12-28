# Reviews are subjects to decide, each arriving with its fix prepared

- **Date:** 2026-11-27 (also 2026-11-29, 2026-12-01 and 2026-12-02)
- **Status:** Mac interface and answers in part superseded by [review-proposals-in-the-inbox](review-proposals-in-the-inbox.md)

## Context

[reviews-interface](reviews-interface.md) and [reviews-fix-with-an-agent](reviews-fix-with-an-agent.md) made Reviews a place to read patterns and experiments and to record follow-up by hand. Looked at on 2026-11-27, after a month: 8 patterns and 6 experiments were shown, one follow-up had been recorded, and the last five reports had not been read. A list to read is not acted on.

## Decision

Decided with Justin:

- **Agentic, not a list nobody reads** (2026-11-27). The review arrives with the work prepared.
- **No cap on the number of subjects** (2026-11-27). Every subject of the week is shown, sorted by weight. This replaces "one to three experiments" of [reviews-learn-across-days](reviews-learn-across-days.md) as what the screen shows.
- **Evidence, a measure and a prepared fix** (2026-11-27). Each subject carries its evidence, a measure, and a prepared fix. The user applies, declines or postpones it, and an answer of one line is a decision, recorded as the follow-up.
- **Four kinds of fix** (2026-11-29).
  - *A personal instruction*: a line for the user's own instruction files (`~/.claude/CLAUDE.md`, `~/.codex/AGENTS.md`, see [memory-in-the-agents-own-files](memory-in-the-agents-own-files.md)), applied in one click and undone; several can be applied together.
  - *A permission*: a right granted to an agent (an allow rule), never grouped with instructions, applied by a click of its own, undone.
  - *Code*: a change to a repo.
  - *External*: a change in a system Chauffeur does not write (a tracker, a chat tool): proposed only, never done by Chauffeur; the user says when they did it.
- **A code subject is prepared by an agent the review starts** (2026-11-29, option A). For a code subject the review starts an agent on its own, in a workspace, and the user finds a draft pull request; nothing is ever merged by a review. This replaces "Reviews remain analysis only: no code changes, … or agent delegation" of [reviews-learn-across-days](reviews-learn-across-days.md).
- **The weekly review stays on Sunday at 18:00 local** (2026-11-29).
- **The daemon measures, and withdraws what does not work** (2026-11-27, in principle). The daemon counts the measures again by itself each week, and an experiment with no effect after two weeks is withdrawn without the user.
- **A code subject's agent opens a draft, at every weekly review, with no cap** (2026-11-27, confirmed 2026-12-01). The weekly review starts an agent by itself for each code subject, in a workspace of its own; it opens a **draft** pull request. Nothing is ever merged without Justin.
- **Apply marks the draft ready for review** (2026-12-01). Justin merges himself.
- **Decline closes the draft** (2026-12-01). Declining a code subject closes its draft pull request, archives its workspace, and stops its agent if it is still working.
- **The first review after the update prepares code fixes too** (2026-12-01). No special first run: it starts an agent for each code subject like any later review.
- **A postponed subject comes back at the next weekly review** (2026-12-01, the designer's proposal: the following Monday's list), its counts brought up to date. Later leaves a code subject's workspace and draft as they are.
- **The phone gets the notification and the list with its decisions** (2026-12-02), not the notification alone. A push of its own kind tells the paired phone the weekly review is ready, once per weekly review, never for a manual refresh; its switch sits with the other push preferences. The relay carries a fixed sentence and nothing of the subjects. The phone lists the subjects, opens each card, and applies, declines, postpones, marks done, undoes and prepares a fix through the mobile host, as the Mac does.

### Awaiting Justin

A cautious default of the implementation, not a decision of this record:

- **A permission is allowed on the Mac only.** The daemon refuses to apply a permission subject for a call from the phone (the mobile host's connection), saying "Allow this on your Mac"; the phone reads, declines and postpones it. One rule in the daemon (`reviews::PERMISSIONS_STAY_ON_THE_MAC`) lifts it.

## Consequences

- It ships in pieces. The first is the daemon's data and methods: subjects with a stable id, their measures counted from the event log, decisions and their undo, withdrawal. It changes nothing the user sees. Then the screen; then applying an instruction and a permission (the daemon's first writes for Reviews to the user's own instruction files and agent settings); then the agent a code subject starts.
- Apply is refused, with why, on a code subject whose draft is not open yet (preparing, failed, not started), rather than record a fix that was not made.
- The agent a review starts works without the user: what it must never do (merge, mark ready, push to a base branch, touch another system) is refused to it where Chauffeur sees it (its shell commands, its MCP tools, `chauffeur merge`), and asked of it in its brief for the rest. Reading another system is not touching it: an MCP tool its server marks read-only (`readOnlyHint`, as Claude Code reports it) is allowed, so the agent, or the user who comes back to its chat, can read a Slack thread or a ticket; any other MCP tool but Chauffeur's stays refused (decided with Justin 2026-12-09). Vibe's permissions see no such mark: there, every other MCP tool stays refused.
- A code fix is never withdrawn by the daemon: once merged, it is the user's code, which the daemon does not take back.
- The model proposes, the daemon checks and counts. A subject's evidence names only source events the daemon supplied, as for patterns; a measure is counted by the daemon, never taken from the model; a measure it cannot count is unknown, never zero.
- The phone shows the daemon's order with no cap, a refusal on the card with the daemon's reason, and never sends a decision twice (its idempotency key is kept until the daemon records it). It cannot refresh the review: a refresh stays the Mac's.
- Patterns, experiments and `reviews.follow_up` stay, and what they recorded stays readable, while the present screen shows them. Subjects sit beside them.
- How a subject is weighed, what "worse" means for a declined subject and "no effect" for an applied one, are the implementation's (`docs/SPEC.md`, Reviews across days), not decisions of this record.
