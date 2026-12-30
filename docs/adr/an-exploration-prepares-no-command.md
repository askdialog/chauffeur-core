# An exploration prepares no command that runs outside its sandbox

- **Date:** 2026-12-30
- **Status:** accepted

## Context

An exploration's shell commands may write its checkouts, which are thrown away ([0002](0002-explorations.md)). Chauffeur, the agents and git read settings there that name programs to run. Such a program has to be the repo's or the user's, never one an exploration left behind. [session-ensure-tool-in-explorations](session-ensure-tool-in-explorations.md) rests on that for a session's commands.

## Decision

For 1.0.0 (2026-12-30), in two layers:

- **The sandbox refuses to write what names programs to run**: `.chauffeur`, `.codex`, `.claude`, `.vibe`, `.mcp.json` and any `.git`, there or not yet, in the workspace's folder and its repos; on macOS at any depth, and under any name a Mac opens as one of them. Plans still come through the Write tool and the plan guard.
- **What Chauffeur runs for an exploration never trusts its checkouts.** A repo's sessions are those its commit declares, and their commands run from the repo's clone; the user's own run from their home folder. The variables naming the repos name the clones there.
- **`chauffeur git-context` reads the repos the daemon names**, and no other folder.
- **An exploration sets nothing up where it moves**, as where it was made: no toolchain is installed and no setup script runs on the machine it is sent to, nor back here.
- **Git run by Chauffeur on its own initiative starts no program**: file system monitor, hooks, external diff, text converter and pager are off, in every workspace (`Git::command`, `crates/chauffeurd/src/git.rs`). The user's hooks still run on a checkout or a fetch made for them.

Codex's explorations write nothing, their sandbox being read-only. Vibe has no sandbox: each of its shell commands is put to the user, as before.

## Consequences

- A session's `check` or `login` that names a file of the repo (`./scripts/login.sh`) finds the clone's, on whatever branch it is. A session no commit declares yet is unknown to an exploration.
- A command that makes a repo or an agent's settings in an exploration is refused in the workspace, and works in the exploration's temporary folder.
- Chauffeur's diffs show a file with a text converter as git does without one.
- A program Chauffeur starts for an exploration, or a file an agent it supports takes programs from, follows these two layers: `sidecar/src/guard/launch-files.ts` names the files.
