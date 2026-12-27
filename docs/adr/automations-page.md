# Automations: what Chauffeur does by itself, on a page of its own

- **Date:** 2026-12-27
- **Status:** accepted

## Context

What Chauffeur does by itself was filed as workspaces, in a "Routines" and a "Daily reviews" section of the sidebar, which a new user met before their own work. Opening a routine opened a developer's workspace, with its ports and its pull requests. Its real page was the seventh tab there, with a TOML file at its centre; the question one of its runs waited on was a line cut short at the bottom. Nowhere could the user see what runs by itself, what came of it, and what had stopped running.

## Decision

Justin validated mockups A2 and A3-2, 2026-12-27:

- **A page, Automations**, under the Inbox in the sidebar. A line for each routine and for the weekly review, which comes first: what it does, when, what its last run gave, when the next one is, and a switch. One that could not run says why above them, in red. A field starts a new one from what the user writes; Find routines is beside it.
- **Each has its own page.** On one side its instructions, as text, its settings, and its file, folded. On the other its runs, the one that waits for an answer first and answered on the spot, then what it follows from one run to the next. At the bottom, a field tells its agent what was wrong.
- **The workspaces of the routines and of the reviews leave the sidebar's list**, unless the user pinned one.
- **The app says "automation".** The code, the protocol, the CLI and the files keep `routine`.

## Consequences

- This replaces where earlier decisions put things. What they do stands.

  | Decision | What this replaces | What takes its place |
  |---|---|---|
  | [routines](routines.md) | the "Routines" section, and the routine's view, a tab of its workspace (which [routine-run-notifications](routine-run-notifications.md) edits) | the list, and the automation's page |
  | [routines-by-hand](routines-by-hand.md) | the "+" of the section's heading | the page's field, which opens the same dialog on what was written |
  | [find-routines](find-routines.md) | the button of the section's heading, and the "Suggestions (n)" entry | "Find some in my recent work", with how many suggestions wait |
  | [reviews-without-sidebar-conversations](reviews-without-sidebar-conversations.md) | the section's Reviews entry, its spinner and its dot | the weekly review's line, which opens Reviews and says when a review works or asks |
  | [daily-reviews-in-their-own-section](daily-reviews-in-their-own-section.md) | the section in the sidebar | nothing: the daemon still files the reviews there |

  [inbox](inbox.md) stands; an automation that could not start now opens on its page from there.
- Which workspaces are rows is worked out in one place (`inAutomations` in `app/src/lib/workspaceOrder.ts`), for the list, for ⌘1–9 and for where archiving leads. The daemon files them as it did: `chauffeur ls` is unchanged, and a client that does not say which workspaces are automations' lists them as before.
- The two sections it made are hidden only while they are surely its own: one that holds a workspace of the user's, was renamed or was given default repos shows as any other. The daemon tells which one is the reviews'; the automations' is known by its name, "Routines", and by the automations it holds. A workspace being made is told of as an automation's only once ready: until then, its name and its place in that section say so. A workspace's menu tells the section it is in, shown or not.
- While it is being created, any workspace named `routine-…` in that section has no row, the user's own included: the daemon does not say yet whose it is.
- An automation's workspace is two clicks away, from its page, and its header leads back. Pinned from that page it is a row again, whose menu shares, copies or transfers it.
- What an automation follows is the open steps of its workspace's board ([workspace-board](workspace-board.md)). Its agents are told to read the board as they start, so what one run writes there the next one knows. A cross marks a step done; the Board tab edits the rest.
- A run is answered with the chat's own cards. They do not take the keyboard by themselves: the page shows other things to do.
- One that could not start is tried again every minute: its next run is "as soon as it can".
- An automation leaves the list with its archived workspace, unless it is still on: it then keeps failing to start, and this is where it is switched off.
- The weekly review's switch is the daily review's setting, the only one there is for both.
- Under 860 px beside the sidebar, an automation's page has one column, its runs first.
- A change a run proposes ([automations-propose](automations-propose.md)) is what its automation says first, on its line and on its page, where it is answered as in the Inbox. Its next run is "after your answer".
- Left out, not decided yet: automations the team shares or proposes, and this page on the phone.
