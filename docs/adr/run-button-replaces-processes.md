# A Run button takes the place of the Processes tab

- **Date:** 2026-12-28
- **Status:** accepted; a setup that fails in a folder an agent opened for itself is told to that agent, not in the Inbox, by [an-agents-folder-is-its-own-to-set-up](an-agents-folder-is-its-own-to-set-up.md)

## Context

The Processes tab held three subjects at once: the program a developer runs to look at their change, the setups and clean-ups Chauffeur runs by itself, and the logins a repo declares. [0019](0019-workspace-view-terminals-and-run-scripts.md) and [declared-sessions](declared-sessions.md) put them there. In use, a repo with nothing configured met a form to fill and a draft to send; the address of what ran was to be found in its output; and a setup that failed said so in that tab alone: one cause made it fail in 46 workspaces in a row, on one machine, before anyone looked.

## Decision

Mockups L1-1, L1-2, L2 and L3 validated by Justin 2026-12-28, which goes back on what 0019 says of the Processes view:

- **A Run button in the workspace's header.** With one command known, it runs it. With several, a menu beside it lists them; the button runs the first, then the last one used.
- **While it runs, the button is the address to open** ("localhost:41300 Open"), with Stop. "Starting…" as long as nothing answers. When the program ends by itself, "Stopped", with its last line, and its output a click away. The address is one the workspace listens on; without one there is no Open.
- **Nothing configured**, a small panel: one sentence, "Let the agent find how to run it", and "Write the command myself". The agent reads the repo and proposes a command with a tool, starting nothing; a card in the conversation shows the exact command, whom it is kept for ("Me" or "The team"), "Save and run", "Edit" and "Not now".
- **The output is read in Terminal**, in a read-only tab beside the others.
- **The menu** keeps what was of use in Processes: the other commands, the declared logins with how each holds and "Log in", "Add a command".
- **A setup that fails comes to the Inbox**, with the command, its exit code, its last three lines, "Ask the agent to fix it", "Try again" and "Open the log". One line per repo, not per workspace, which says how many and shows the last. Only of active workspaces, and not while an agent works in that one. It leaves as soon as a setup of that repo passes, or once the user puts it off or marks it as seen.
- What setups and clean-ups say is read in the workspace's log, and nowhere else.
- Where the header is short of room, Repo and Archive go in a "…" menu.

The Processes tab goes, with its shortcut. `chauffeur ps`, `run` and `stop` do not change, but that `run` refuses a script that runs already.

## Consequences

Chosen while building:

- **Where a command answers.** While a run script runs, the daemon looks at the ports of its workspace, on `127.0.0.1` and on `::1`, where Node's servers listen alone on macOS. It asks each port that opens once, with one HTTP request, for a dev server logs every request and may build a page. What answers is the script's when a process of its session listens there; else, as Docker listens for a container, when nothing Chauffeur started does and no other script runs. Once it has answered, another program that takes the port its server left is not opened in its place. A script that answers nowhere is said to start for 30 seconds, then to run. The protocol gives the place in the port block (`ProcessInfo::port_offset`), so that the address is right for a workspace moved to another machine; there, Open is offered only for a port that this one really passes on (`WorkspaceInfo::relayed_ports`), since another program may hold it here.
- **What runs is what the user read, and once.** The app says which command it showed (`RunScriptParams::command`): when another conversation changed the script since, the daemon refuses and says what it runs now. What the user changed on a proposal's card is what goes, the Inbox's A key included, and stays while the card is away. A script that runs is not started twice, `chauffeur run` included; a proposal approved for one that runs takes its place, unless it is the same command.
- **A stop asked for is told from an end** (`ProcessInfo::stopped`): an exit code does not tell them apart, a server stopped by hand often ends with an error.
- **A daemon that stops takes the run scripts along.** They outlived it, with nobody reading what they say, which most programs do not survive, and nobody able to stop them: the next Run failed on a port still taken. So an update of Chauffeur stops what runs, and Run starts it again.
- **The last line is the program's**, not what npm, pnpm, Yarn or Bun add once a script failed; a setup's last three lines leave it out too.
- **Me** writes `[repos.<name>.scripts.run.<command>]` in the user's settings. Such a command now joins the repo's own, in place of the one of its name; until then it hid them all, so that one command of one's own would have taken the team's away. `run = "…"`, which the [import from Conductor](conductor-import.md) writes, is still the only one. **The team** writes the repo's `.chauffeur/settings.toml` in the workspace, keeping its comments and layout, for the user to commit with the rest; run scripts the repo had elsewhere come along, since that file then says them all. A symlink there is not followed. The first command kept for a repo stays the one it starts with (`default = true`), whatever the next are called. What the user types is for them.
- **Only the user keeps a command**: `process.save_command`, like `setup.seen`, is never an agent's. The agent proposes one with `propose_run_command`, asked by the tool itself in every permission mode and never Always allow, as [`add_repo`](0024-repos-the-agent-proposes.md) is. Its card says "approved", then whom it is kept for once it is. A yes from the phone or from `chauffeur respond` keeps the command as proposed, for the user. An exploration, which runs nothing, and an automation's run do not have the tool.
- "Let the agent find how to run it" and "Ask the agent to fix it" each start a conversation. The one under way keeps its subject, may be busy, and a Codex conversation started before has no such tool. From the Inbox, the user stays there: the answer comes to it.
- The last command used is read from the workspace's own history: nothing more is kept.
- **The daemon keeps each worktree's last failed setup**, with its output, across its restarts; it is part of the workspace (`WorkspaceInfo::failed_setups`), so that every client says the same. Seen or put off, a repo's setup is said no more while it fails the same way: the same command with the same exit code. Each way it was seen to fail is kept until it passes, for two workspaces may fail their own way at once. One stopped by hand is no failure.
- **The log does what Processes did for the scripts Chauffeur runs by itself**: it stops a setup or a clean-up that runs, which its button in the header says, runs a repo's last setup again, though it passed, and keeps what the run commands said that ended, those the user stopped included.
- A workspace whose setup failed says so in its header, which opens the log on it, with a red dot in the sidebar, as long as nothing else goes on there.
- An exploration has no Run button, for it runs nothing, nor has a design without repos: a login their work needs is asked for in the conversation, as before.
- ⌥⌘5 (Alt+5 on Linux) showed Processes. It does nothing now: the other views keep the keys people know. A layout kept with Processes on the side shows Terminal there.
- Repo and Archive are in the "…" menu when the header is narrower than 960 px. Below 760 px, the editor's name and the word "Open" give way too: the workspace's title keeps some room.
- The output is captured without a terminal, as before: a program that colours its output for a terminal only shows it plain.

Gone with the tab: opening the repo's settings file from there, with an example (Files opens it), a draft to review before the agent is asked, "Refresh scripts" (the commands are read again after each turn and when the window comes back), and the count of what runs.

Not done: taking a command away from the app (it is a line of the settings file), saying in the workspace itself, rather than in the Inbox, what to do about a setup that failed, and knowing that it passes when the agent ran its command by itself: "Try again" says so. The phone shows a proposed command as any permission; it will say a setup that failed once it takes these rules.
