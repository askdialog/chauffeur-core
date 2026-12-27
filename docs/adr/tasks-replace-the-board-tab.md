# A Tasks view that fills itself replaces the Board tab

- **Date:** 2026-12-27
- **Status:** accepted

## Context

An agent splits its work between child workspaces, delegated chats, subagents and background commands, and nothing shows them together: coming back, the user opens each one to answer it or to see where it stands. The board was meant to say where the work stands ([workspace-board](workspace-board.md)), but its agent has to keep it by hand, and only 6 of 79 workspaces had one.

## Decision

Decided with Justin 2026-12-27, on a mockup: a Tasks pane, which fills itself, replaces the Board tab. It takes the tab's place, beside Chat and movable to the side as the other views. The tasks come in groups, each absent when empty:

1. **Waiting for you**: each open request (question, permission, MCP confirmation, login) of a child workspace, of a delegated chat, or of another chat of the workspace than the one on screen. A card names the task, says what it is, its agent and since when, and is answered there. A permission shows the exact command before its buttons. After an answer, nothing the user has not read can be allowed by a second press.
2. **To review**: the open pull requests of the workspace and of its children, not drafts, with green checks.
3. **Working**: the children and delegated chats at work, and the subagents and commands of the workspace's chats, each with its last step, how long it has run, and Stop where it could already be stopped.
4. **Next**, folded: the board's steps not done, with everything the Board tab allowed on them.
5. **Done**, folded, with its count: children finished or archived, delegated chats finished, pull requests merged, steps done.
6. **Note**, folded: the board's note, read and edited as before.

Beside the chat, the view is where a child's requests show, and the chat keeps its composer, as on the mockup. The view closed, or hidden by a small window, they show in the parent's chats as before ([child-questions-reach-the-parent](child-questions-reach-the-parent.md)).

The tab counts what waits for the user when something does, else what is open. The board's `done/total` leaves the sidebar's row, which already says when a workspace works or waits.

The view opens by itself, on the right, the first time a child workspace or a delegated chat has a task in the first three groups: once per workspace, only when the split is closed and the window is wide enough. Closed, it never comes back by itself for that workspace. A subagent or a command alone does not open it.

What [workspace-board](workspace-board.md) decided of the board itself stands: its file, its steps and note, `read_board` and `update_board`, `chauffeur board`, what the agents are told, when it is read-only.

## Consequences

- The grouping is a pure module, `app/src/lib/workspaceTasks.ts`, given plain protocol objects, so that the phone can take it. It reads nothing itself: no new method, no polling of GitHub; a pull request shows as last read.
- The panel above the composer (a chat's own running tasks) stays. A child's requests are followed once for the chats and the view that show them.
- What the view lists, and a child's request or a question at the foot of a chat, moves as tasks come and go, so the second press of a double click would allow, stop or tick the next one. A control there that just moved on the screen, or a request's that just came, takes no press of the pointer for 0.7 s, but one that only unfolds; the composer always takes its own. The thread comes down as a request at its foot leaves, and is too long to be watched: the chat only remembers its last press, and for 0.7 s an open request takes none at the same place. A line that leaves gives the focus to its group's heading.
- A question that comes up in place of the composer took the keyboard, and the next digit typed answered a question nobody had read. It leaves the keyboard to a user who is in another view or types in a field; one that interrupts a message being written, or gets a key within 0.7 s, waits for a click, Tab or an arrow. With several questions, Tab leaves after the last step and ⇧Tab before the first: the only way out was Escape, which declines.
- A step being edited keeps its place and what is typed whatever becomes of it: finished, reopened, rewritten or removed by an agent.
- Layouts are still kept under the name `board`, so that an older version finds its pane again. The shortcut keeps its id, `view.board`, which `settings.toml` and the protocol hold.
- A turn that fails leaves its chat idle. A delegated chat's conversation is followed, so it is said to have stopped on an error; a child's is not, so it reads as done. Telling them apart needs the daemon to say how a chat's last turn ended.
- `WorkspaceInfo.board_progress` is still given, and no longer shown.
- Left out: the mockup's group of the pull requests that merge by themselves, which waits for a decision of its own.
