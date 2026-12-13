# The memory guard counts the physical footprint, and an app connecting later finds its warning

- **Date:** 2026-12-13
- **Status:** accepted

## Context

The first memory guard ([memory-guard](memory-guard.md)) counted the processes' resident memory (`ps` RSS), as debug mode's `resources.log` did, and sent its warning as an ephemeral event. In a check of the app, a run script that kept 1.5 GB saw its resident memory fall to about 50 MB a minute later, its pages compressed or swapped out by macOS: the guard withdrew its warning while the memory was still held. An app that connected after the warning was sent did not see it.

## Decision

Approved by Justin 2026-12-13, both follow-ups of [memory-guard](memory-guard.md):

1. **The guard and `resources.log` measure each process's physical footprint** (`ri_phys_footprint` of `proc_pid_rusage`, the figure Activity Monitor shows), compressed and swapped-out pages included, instead of its resident memory, so that a process whose resident memory drops while it keeps its memory no longer clears the warning.
2. **An app that connects after the warning was sent finds it**: a call reads the guard's current state, and the app reads it at each connection.

## Consequences

- One `ps` per check still lists the processes; on macOS each one's footprint is then read with `proc_pid_rusage`, a system call per process, no subprocess. A process the system does not give it for (another user's) keeps its resident memory; on Linux, where there is no footprint, the resident memory stays.
- The figures are named `memory_kb` / `memory_mb` (`ProcessUsage`, `resources.log`'s totals and groups, `MemoryCulprit`), no longer `rss_*`: `resources.log` lines written before keep their `rss_mb` keys.
- `memory_guard.state` (the app's token and the local socket; not relayed to the phone) returns the standing warning, none once the use fell under the lower mark or the guard was turned off. The app reads it at each connection; a warning the user closed is not shown again by a reconnection, only by a newer warning.
