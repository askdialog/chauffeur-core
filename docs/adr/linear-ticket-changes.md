# A ticket remembers when Linear last changed it as its agents know it

- **Date:** 2026-12-17
- **Status:** proposed (asked by Benjamin 2026-12-17; awaiting Justin)

## Context

A ticket can change in Linear while its agent works: a description rewritten, a criterion added. The agent keeps working from the briefing it read, and nothing tells the user. The Linear Map ([linear-map-extension](linear-map-extension.md)) and its Agent context tab want to say "changed since the agent read it" and offer to brief the agent again; they cannot without knowing which version the agent read.

## Decision

Proposed by Benjamin 2026-12-17, to be settled with Justin:

- A workspace's ticket (`TicketRef`) keeps `updated_at`: Linear's `updatedAt` for the ticket when Chauffeur read it into the briefing (at creation, attach or refresh).
- Chauffeur's own write, the move to In Progress, records the `updatedAt` Linear answers to it, so that the move never reads as a change the agents have not seen.
- The issues the Linear Map reads (`linear.project`, `linear.issues`) carry their current `updated_at`. A later one than the ticket's means the briefing is behind; the map then offers to refresh the briefing and tell the agent, through the existing `workspace.set_tickets` and `chat.send`.

## Consequences

- `TicketRef.updated_at` is optional: tickets stored before it, attached while Linear did not answer, or imported from Conductor have none, and show no change until refreshed.
- Linear's `updatedAt` also moves for changes the agent does not care about (a label, an assignee): the map says the ticket changed, not what changed; the refresh rewrites `tickets.md` whole.
- No new Linear write; no new method.
