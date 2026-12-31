# An agent's own folder is its own to set up

- **Date:** 2026-12-31
- **Status:** accepted

## Context

An agent that needs a second checkout opens a folder with `chauffeur worktree add`, where Chauffeur runs the repo's setup script, as in any new folder. The command returned at once and said nothing of it, so agents installed by themselves, in the same folder at the same time, and one of the two failed. On one machine in December, 15 of the 156 setups of such folders failed; in 14 of them the agent had run the install itself, during it or after. Each put a line in the Inbox, "Waiting for you", that stayed once the agent had long gone on, as only a setup that Chauffeur runs takes it away. Justin, reading one on his phone (2026-12-31): there was an error, it is gone, and I still see this.

## Decision

- **`chauffeur worktree add` waits for the setup scripts it starts**, 90 seconds at most (`--no-wait` to go on at once), and says on each folder's line how its setup ended: set up, failed and with which last lines, or still running, and then not to run it too. Nine setups in ten take less than 70 seconds, and an agent's shell gives a command two minutes.
- **`chauffeur worktree setup [<name>]`** waits for the setups of such a folder, or of the workspace's own, says how they ended and exits with 1 when one failed. With `--again`, it runs those that failed again first: Chauffeur knows then that they pass.
- **The instructions of each workspace say that Chauffeur runs the setups**, and never to install at the same time.
- **A setup that fails in a folder an agent opened for itself is told to that agent, not to the user**: no line in the Inbox, nothing in the workspace's header nor in the sidebar. It is in the workspace's log. What it changes in [run-button-replaces-processes](run-button-replaces-processes.md): there, any setup that fails comes to the Inbox.

- **From the phone**, the user can run a setup that failed again, or mark it as seen, as on the Mac: until then, its line there only opened the workspace.

## Consequences

- A setup that fails for everyone still reaches the user: it fails in each workspace's own folders as well.
- The rule is read where the workspace says its failed setups (`WorkspaceInfo::failed_setups`), so that the app, the phone and the command line agree, and what was kept before it applies as well.
- The daemon says which setup is the last of each folder there now (`worktree.setups`), on the machine that runs the workspace: one of a folder removed since, or of another that had its name, is none of them.
- An agent's folder that is removed takes its failed setup along: until now, it stayed until the workspace was archived.
- An agent whose commands leave their sandbox with the user's approval (Codex in Ask) is refused `--again`, as any call that has the workspace's own commands run: its instructions send it to the user.
- Claude Code's own worktrees (its `WorktreeCreate` hook) are given at once, their setup still running: the agent reads the instructions above.

Not done: knowing that a setup of the workspace's own folders passes when an agent ran its command by hand rather than with `--again`.
