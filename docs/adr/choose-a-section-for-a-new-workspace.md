# Choose the sidebar section of a new workspace when creating it

- **Date:** 2026-12-27
- **Status:** accepted

## Context

A workspace created with ⌘N went to the first repository section with exactly its repos, else to Workspaces ([exact-repository-section-matches](exact-repository-section-matches.md)), and the dialog did not say which. Any other section meant creating the workspace, then moving it. A repository section's own plus creates there in one click, but without a first prompt or any other choice.

## Decision

Asked by Justin 2026-12-23, mockups approved 2026-12-27:

- **A Section row above Repos**, for a workspace, an exploration or a design. A sub-workspace has none: it follows its parent.
- **Nothing chosen**, the row says where the workspace goes otherwise: Workspaces, or the repository section that matches its repos.
- **The menu** holds None (in Workspaces), the sections in the sidebar's order with the icons of "Move to section" and their number of workspaces, then "New section…". The sections where the daemon files its own workspaces are left out: the daily reviews', the routines' and the review fixes'.
- **A section with default repos** adds them to the user's own, and the row says which ones came from it. Another section takes back only what the previous one had added. A repository section takes exactly its repos: when the selection does not fit, the row says why at once and Create waits.
- **A new section** is named in place and made only with the workspace: closing the dialog leaves nothing behind. A name the daemon would refuse is said beside the field.
- The choice is kept with the rest of the form when a creation fails, and cleared for the next one.

## Consequences

- The daemon files the workspace as it creates it: `workspace.create` takes the choice (`section_choice`), a section, a new one or none, and the workspace is in its section from its first event. Without a choice nothing changes. The app does not file it afterwards: two creations, a reconnection or a move by hand could then undo one another.
- A section deleted since it was chosen counts as no choice. A section that has the new one's name already takes the workspace: two creations at once can ask for the same new section.
- A creation that fails takes away the section it made, unless a workspace is in it, archived ones included, or it was renamed or given other repos since: the store keeps the workspace each new section was made with. When two creations share a new section and both fail, it stays, empty, if the one that made it fails first.
- The default repos that nobody touched give way to a section's own repos when it does not take them, so that choosing it shows no warning. They come back once it is left, unless the user changed the repos by hand meanwhile. The mismatch is only about what the user or a ticket chose, and one click makes the selection fit.
- A repo that a linked ticket names stays when the section changes, whether the section or the defaults had put it there. Named by several tickets, or by a ticket and the section, it goes with the last of them. Removed by hand, it stays out whatever ticket or section names it next, until it is picked again or the section's one click adds it.
- A folded section chosen for a new workspace unfolds once the workspace exists, as with the section's own plus. The automatic match still leaves it folded.
- The protocol does not mark the review fixes' section: the app knows it by its name, "Review fixes". Renamed, it is offered like any other.
- The app mirrors the daemon's rules on names and repos (`newWorkspaceSection.ts` and `repoIdentity` in `repoPicker.ts`, in `app/src/lib/`), what makes two names one repo included: a change to one changes the other.
