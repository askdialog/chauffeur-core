# Personal workspace colors in the sidebar

- **Date:** 2026-12-13
- **Status:** accepted

## Context

Several workspaces can concern the same subject while living in different sections.
The dot already shows agent activity and the row background shows selection.

## Decision

Decided with Justin on 2026-12-13. A thin colored line in the left margin marks a workspace.
Its context menu offers six colors under Pin and a way to remove the mark. On a picked
row the choice applies to the whole selection. Workspaces start without a mark.

## Consequences

The desktop app stores these personal marks by workspace ID on this machine.
Renaming or moving a workspace preserves its mark. Colors have no assigned meaning
and do not change sorting, activity or unread state.
