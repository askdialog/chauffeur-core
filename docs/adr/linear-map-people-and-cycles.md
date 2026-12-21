# Core reads Linear's people, cycles and loose issues for the Linear Map's Bubbles mode

- **Date:** 2026-12-17
- **Status:** proposed (asked by Benjamin 2026-12-17; awaiting Justin)

## Context

The Linear Map ([linear-map-extension](linear-map-extension.md)) gets a third Live mode, "Bubbles": people linked to the projects they lead or work on, each project a bubble holding its tasks, a task without a project hanging from the person who carries it, over a time window (now, this cycle, the last 7 days). Core's Linear reads gave a name for the assignee and the lead, no cycle, no completion date, and only pinned tasks without a project; and an extension could prefill "New workspace" with a prompt but not with repos.

## Decision

Proposed by Benjamin 2026-12-17, to be settled with Justin:

- `linear.project` and `linear.issues` give each issue its assignee's Linear id and avatar, its completion date and its cycle (number, start, end); `linear.projects` gives each project its lead's id and avatar.
- `linear.lone_issues` lists the issues of the user's teams in no project, open or completed since a given moment, a hundred at most.
- `linear.projects` takes `mine`: only the projects the user leads, is a member of, or has an issue assigned in, so that the map shows the user's own projects without pinning them (added 2026-12-18, asked by Benjamin after trying it on his Linear).
- `linear.viewer` says who the user is in Linear (id, name, avatar), so that the map never guesses "you".
- `DraftComposer`, the "New workspace" dialog's composer for a chat that does not exist yet (attach, model, permission mode or read-only, `/` skills, Enter sends), is shared with extensions, so that the map's chat for a task or project without an agent is Core's own composer; its first message creates the workspace or exploration, then Core's chat takes over (added 2026-12-18, asked by Benjamin).
- `prefillCreate(prompt, { repos })` opens "New workspace" with those repos chosen instead of the default ones, when it was closed; the dialog itself is unchanged (⌘N still opens it with the defaults).

## Consequences

- Client protocol 32 (unreleased on this branch) gets the new fields and method.
- Still no Linear write; a colleague's task shows only what Linear says of it, since Chauffeur knows nothing of the colleague's agents.
- Avatars are Linear's URLs, loaded by the app like any image.
