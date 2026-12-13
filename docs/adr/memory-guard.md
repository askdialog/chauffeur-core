# A memory guard frees idle agents and names who uses the memory

- **Date:** 2026-12-12
- **Status:** measurement and late connections superseded by [memory-guard-footprint-and-standing-warning](memory-guard-footprint-and-standing-warning.md)

## Context

Users saw 32 to 56 GB attributed to Chauffeur, Macs restarting and other apps killed by macOS for lack of memory. Debug mode's `resources.log` ([debug-mode-and-logs-export](debug-mode-and-logs-export.md)) showed that the cost is the process tree Chauffeur launches: each agent about 0.5 GB plus about 0.5 GB of its MCP servers, browsers for QA (2 to 4 GB per agent before [the shared browser](shared-browser-for-agents.md)), builds and lints the agents start (a `rustc` up to 5 GB, a type-aware lint 3.7 GB), with 6 to 13 agents open at once. Idle sessions close only after `idle_session_minutes` (30 by default), or later while a background task keeps them.

## Decision

Decided with Justin 2026-12-12:

Above a threshold (by default 60 % of the machine's physical memory) of memory used by Chauffeur's process tree, Chauffeur:

1. closes at once the sessions that are idle (the same sessions the idle sweep may close, without waiting for `idle_session_minutes`), and with them those chats' contexts of the shared browser;
2. if still above, tells the user in the app, naming the culprits: the workspaces, chats and processes using the most ("rustc in workspace X: 4.9 GB", "3 agents in workspace Y: 3 GB"), with a way to open them; and a macOS notification too when the window is not in front, through the app's existing notifications.

It never kills a working agent, a turn in progress, a run script or a terminal: those are only named.

The guard is on by default; its threshold is a setting (a percent of the memory), and it can be turned off. It acts once when the use crosses the threshold, and warns again only after the use went back under a lower mark or after a long delay: never a storm of notifications. Every action is logged.

## Consequences

- The daemon measures once a minute, always (not only in debug mode), with one `ps` of every process, the same measurement as debug mode's snapshots: the daemon's whole subtree, split by agent as they are. No `lsof`, no scan of working directories.
- `memory_guard_percent` in `settings.toml` (Settings › Agents › "Memory guard"), 60 by default, 0 off, at most 95. The memory is the machine's physical memory (`sysconf`).
- Hysteresis: past the limit, the guard acts; it acts again only once the use fell under 90 % of the limit (the warning is then withdrawn from the app), or after an hour still past it.
- The sessions closed are those `session.close_idle` closes: an idle chat whose agent no background task holds. The guard closes nothing else; Nx daemons and Ollama keep their own idle rules.
- Culprits, the heaviest five: a program an agent launched that uses 1 GB or more on its own (named by process name, in its workspace and chat), each workspace's agents with the rest of what they launched, Chauffeur's browser, each run, setup or archive script and terminal of a workspace, and a program of 1 GB or more outside all of them. Memory is the processes' resident memory summed, as `resources.log` counts it.
- The warning is an ephemeral registry event (`memory_pressure`): the app shows it in a card at the foot of the sidebar until memory comes back under the lower mark or the user closes it. An app that connects later does not see a warning given before.
- `chauffeurd.log` gets each action (the closed chats, the memory before and after, the culprits); `resources.log` gets each check while debug mode is on.
