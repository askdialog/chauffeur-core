# Open the main chat on the phone

- **Date:** 2026-12-28
- **Status:** accepted

## Context

Most workspaces have one conversation the user returns to. Designs and delegated
chats make that conversation harder to find on the phone.

## Decision

At the user's request, opening a workspace on the phone opens the first open tab
in desktop order that is neither a design nor a delegated chat. Moving a tab to
the front changes that choice. A notification or Inbox item naming a chat opens
that chat. A failed setup or the absence of a main chat opens the workspace page.

## Consequences

This replaces the opening rule in [focused mobile navigation](mobile-focused-navigation.md).
The workspace page remains available from the chat. The phone remembers the choice
in memory per computer and checks it against the open tabs. No setting or protocol
change is needed.
