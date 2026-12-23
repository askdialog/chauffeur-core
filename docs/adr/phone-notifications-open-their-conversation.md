# A phone notification opens the conversation it is about

- **Date:** 2026-12-23
- **Status:** accepted

## Context

Tapping a push opened the workspace list ([0023](0023-mobile-companion.md), 2026-10-18). To answer
an agent, the user then opened its workspace, its conversation, and only there its request. A push
also replaced the previous one of its kind: of two agents waiting, the phone showed the second only.

## Decision

Decided with Justin 2026-12-23: a notification opens the agent's request directly.

Answering from the notification itself, on the lock screen, is left for later. As before, a
notification cannot authorize or execute an agent's action, and carries no command, message or
agent output.

## Consequences

- A push carries the identifiers of its conversation and workspace beside its kind, whatever the
  phone chose for workspace names. The relay takes only UUIDs there. The relay's operator, Apple
  and Google see them: they name nothing outside the paired Mac, but tell which notifications are
  about the same conversation.
- A push about no conversation opens what it is about: its workspace, for a routine that could
  not start or a reminder about one idle workspace; the workspace list for a reminder about
  several; the weekly review's own list.
- A conversation's notification replaces its previous one, whatever the kind, so that "an answer is
  needed" gives way to "finished". It never replaces another conversation's. Google may still merge
  those it keeps for a phone without network.
- The phone reads the titles, the request and the history from the Mac once connected, never from
  the push. With a Mac, a relay or a phone that predates this, a tap opens the workspace list. The
  relay must be redeployed to pass the identifiers on.
- This replaces only the part of [0023](0023-mobile-companion.md) where a tap opens the workspace
  list; the rest stands.
