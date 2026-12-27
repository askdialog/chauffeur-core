# Each workspace has a board its agent keeps: steps and a note

- **Date:** 2026-11-28 (accepted 2026-11-29)
- **Status:** accepted; the Board tab and the count on the sidebar row superseded by [tasks-replace-the-board-tab](tasks-replace-the-board-tab.md)

## Context

An agent often lays out work that spans several turns, chats and days: "ticket 1, then ticket 2, test on staging, then ticket 3". It says so once, in the conversation, and that plan scrolls out of sight: coming back to a workspace, the user cannot see where the work stands without reading the chat back. The plans Chauffeur already reads (Claude's `update_plan`, Codex's plan, Vibe's plan (ACP `plan`), `TodoWrite`) do not answer it: they are one chat's checklist for its current turn, rewritten all the time, and only their count is kept (`plan_progress.rs`, shown in the Office). Asked by a user 2026-11-28.

## Decision

Proposed by a user 2026-11-28, accepted by Justin 2026-11-29 with Vibe at parity with Codex, as [mistral-vibe-third-agent](mistral-vibe-third-agent.md) requires.

**What a board is.** Every workspace has one board, shared by all its chats, explorations included; a child workspace has its own. A design chat's agent does not keep it (below). A board holds two things:

- **Steps**, in order. Each step has a text (one line), a status (`pending`, `in_progress`, `done`, `blocked`), the times the daemon records as the status changes (created, started, done), and an optional planned day, given by the agent or the user. Several steps may be in progress at once.
- **A note**, free markdown, for what is not a step: context, decisions, links, what to watch. No HTML for now.

**Where it is kept.** The daemon writes it, as every write: `.chauffeur/board.json` in the workspace's notes folder, as `comments.json` is, so that it is kept on archive and carried by transfers as the notes are (a workspace share carries only the notes' markdown files, not the board). An agent's own Write or Edit of that file is refused with a pointer to the tools, as its own `chauffeur add-repo` is: for Claude and Codex in their `PreToolUse` guard; for Vibe, which has no hooks and no OS sandbox, in the sidecar's answer to `session/request_permission`, which cancels the step and prompts Vibe again with why, as the other Vibe guards do.

**The agent's tools.** Two tools in the `chauffeur` namespace, served by the sidecar, which asks the daemon (`tool.read_board`, `tool.update_board`, scoped to the chat's workspace): for Claude from the in-process MCP server, always loaded; for Codex as dynamic tools; for Vibe from the session's MCP server, served by the sidecar over streamable HTTP on 127.0.0.1 with the session's token; each as `add_repo` is. A design chat gets neither: it has no Chauffeur tools on any agent, and the board is not worth adding them. Never put to the user, in any permission mode. Board operations are quick local writes, well within Vibe's 60 s cap on a tool call.

- `read_board`: the board, each step with its id.
- `update_board`: one or several operations, each on one step by its id (add with its text, position and planned day; edit its text or planned day; set its status; move; remove), or the note replaced whole. It answers with the board as it now is.

Each operation touches one step, so that two chats of a workspace, or the agent and the user, never overwrite each other's steps. The note is replaced whole: a replacement made over a version the caller has not read is refused, with the current note.

**When the agent keeps it.** The instructions of every chat of a workspace, but a design chat's, say: when the work spans several turns (several tickets, a deployment to test, a step waiting on someone), put its steps on the board, mark each one as it starts and ends, add the steps that appear on the way; read the board when starting or taking up work. Not for a task of one turn: `update_plan`, Codex's plan, Vibe's plan (ACP `plan`) and `TodoWrite` stay the turn's checklist, unchanged.

**What the user sees and does.** A Board tab in the workspace view, beside Chat, Diff and Files and movable to the side as they are: the steps with their status and dates, the note rendered. The user ticks, adds, edits, reorders and removes steps and edits the note; each chat's agent is told what the user changed at its next turn, as it is told of a deck's slides changed by hand. The tab's badge and the workspace's row in the sidebar show `done/total` while the board has steps. An archived workspace's board is read-only. `chauffeur board` prints the board.

**Kept in mind, not built now.** A view of every workspace's board in time order, possibly with routines' next runs and Linear milestones' target dates. Whether it would be a log (by done time), an agenda (by planned day) or a queue the user orders is not decided. The times the daemon records and the planned day are kept so that such a view can be built without changing boards.

## Consequences

- New protocol methods: `board.get` and `board.update` for the app and the CLI, `tool.read_board` and `tool.update_board` for the sidecar, and a `board_updated` event of the workspace. New: the Board tab and its badge, the count on the sidebar row, the guard on `.chauffeur/board.json`, a paragraph in every workspace chat's instructions.
- An exploration's chats write nothing but their plan; the board is written by the daemon through the tools, so they keep one.
- Bounded: 200 steps, 500 characters a step, 100 KB of note; beyond, the tool refuses and names the limit.
- A Codex chat started before has no board tools, since a thread keeps the dynamic tools it started with, and its instructions do not mention the board.
- A Vibe chat started before gets the board tools when its session is next opened: each opening (`session/load` included) serves a new MCP server, with the tools of the sidecar of the time, and names it to Vibe, as for `add_repo`. Its instructions, given with its first message only, do not mention the board; the tools' descriptions say when to keep it.
- Not for now: the board in ⌘K's search, on the phone, in the Office. `ChatProgress` and the Office's progress stay as they are.
- What ships first: the board in the daemon (`board.get`, `board.update`, `board_updated`) and `chauffeur board`; then Claude's tools, guard and instructions; then Codex's, then Vibe's. Then the Board tab, read-only, with `done/total` on its tab; then the count on the sidebar row (`WorkspaceInfo.board_progress`). Then the note's editing in the tab, then the steps'. Then each chat's agent told what the user changed through `board.update` (every open chat of the workspace but a design chat, after the next message its agent reads, once; kept in memory, so a restart forgets the changes not told yet).
- The guard reads the file tools' path (Claude's Write, Edit and MultiEdit; the files the headers of Codex's `apply_patch` name, also of a patch a shell command carries, which Codex applies itself; the paths of an edit Vibe asks permission for), through links and, on macOS, whatever its case; a shell command that writes the file is not checked. Codex's hook is registered on `apply_patch` as well as Bash for it, and a change of the file Codex would put to the user is declined. In Auto, an edit Vibe's native Smart Approve approves runs without asking Chauffeur ([vibe-smart-approve](vibe-smart-approve.md)), as for the clone guard.
- Codex's instructions mention the board only to a thread that has its tools: the sidecar reads which tools a resumed thread has from its rollout.
- `SPEC.md` describes the board as it is built (story 61).
