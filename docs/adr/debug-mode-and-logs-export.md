# Debug mode for 24 hours, and a scrubbed export of the logs

- **Date:** 2026-12-02
- **Status:** accepted

## Context

Colleagues report that Chauffeur makes their Mac hot, and once it took 49 GB of memory, counted with everything it launched (agents, their MCP servers such as playwright-mcp, builds, dev servers). We cannot see what happened on their machine: the logs are at `info` level only, nothing records what the processes use, and there is no way to hand the logs over.

## Decision

Decided with Justin 2026-12-02:

- **Debug mode**, a setting in Settings › General, off by default. While it is on:
  - the daemon logs at `debug` level instead of `info`, switched at runtime without a restart;
  - the sidecar logs at `debug` level too;
  - every 5 minutes the daemon writes a resource snapshot to `~/.chauffeur/logs/resources.log`: the total memory (RSS) and CPU of the whole process tree under the daemon, the swap used, and for each agent process (Claude, Codex, Vibe) its chat and workspace, its age, and the memory and CPU of its own subtree (the MCP servers, background tasks and builds it launched, grouped by process name), and for each live session whether it is idle and, if it is kept open, why.
  - The raw messages exchanged with the agents (chat text, tool output) are not recorded.
- **It turns itself off after 24 hours.** What is stored is when it ends (`debug_until`, an RFC 3339 time in `settings.toml`), not a boolean; the app shows "On until <time>". It can be turned off earlier. Logs written meanwhile are kept until exported.
- **Export: a scrubbed zip.** An "Export logs" button in Settings › General, there whether or not debug mode is on, writes a `.zip` to the user's Downloads folder with the files of `~/.chauffeur/logs/` (`chauffeurd.log`, `sidecar.log`, `ollama.log`, `controller.log`, `resources.log`, whatever is there) and a small `about.txt` (Chauffeur's version, the OS, the settings that matter: debug mode, `keep_awake`, `idle_session_minutes`; never a token). Every line goes through the error reports' scrubbing (the home folder as `~`, credentials masked). No chat text. The app then reveals the zip in Finder. Only the last 3 days of each log go in (decided with Justin 2026-12-03, after a first export carried 7 weeks of `chauffeurd.log` and 50 MB of `ollama.log`): in a log whose lines start with an RFC 3339 time (`chauffeurd.log`, `sidecar.log`), the lines from 3 days before the export on, a line without a time (a stack trace, a child's stderr) staying with the dated line before it; of a log whose lines carry no date (`ollama.log`, where llama-server writes some 8 lines per embedding), its last 5 MB. Never more than the last 50 MB of a file, so that an export never balloons. `about.txt` says what was left out of each file.

## Consequences

- The daemon checks the mode every 5 seconds against `settings.toml` and the clock, and at once when the settings window changes it: a change by hand applies within seconds, and the end of the 24 hours applies across a daemon restart, since only the time is stored.
- The daemon's `debug` filter is `info,chauffeur=debug`: Chauffeur's own crates at `debug`, their dependencies (HTTP, TLS, WebSocket) left at `info`, which would otherwise bury them. `CHAUFFEUR_LOG`, when set, keeps its filter whatever the mode; so does `CHAUFFEUR_SIDECAR_LOG` of the daemon's environment for the sidecar, which the daemon now passes to it (its child environment drops every `CHAUFFEUR_*` variable).
- The sidecar's level changes through a call (`sidecar.set_log_level`), not a restart, which would end the live agent sessions; a sidecar started later gets the level at its spawn.
- The snapshots come from one `ps` (no system-wide `lsof`), taken only while the mode is on. Agents are matched to their chat through the process ids the sidecar registers at each session start; a process is named by its program, and for an interpreter (`node`, `python`…) by its script's file name, never by the rest of its arguments. A live session reports its status, how long it has been quiet, its running background tasks and, once closing it idle was tried in its current quiet spell, what kept it open (the `kept_by` the sidecar answers to `session.close_idle`).
- The export runs in the daemon (`logs.export`), which owns the files; the Downloads folder is `~/Downloads`, or `CHAUFFEUR_DOWNLOADS_DIR` (the tests).
- A log counts as dated when one of its first 200 lines (of what could go in) starts with an RFC 3339 time, past the terminal colours of the daemon's log. The logs are appended in time order, so the export keeps everything from the first line recent enough. `resources.log` (JSON lines, a time inside each) counts as undated: it gets its last 5 MB, days of snapshots.
- The scrubbing of `key = value` credentials keeps a count of tokens: a key where "token" is only part of a longer word (`n_tokens`, `max_tokens`, `tokens_used`) and that names no other credential, with a number for value. `token=…`, `GITHUB_TOKEN=…`, `access_token: "…"` and `api_key=…` stay masked, whatever their value.
- The daemon's debug logs are what Chauffeur logs at that level: a debug line that carried a message's text would be exported too, scrubbed of paths and credentials only. Debug lines must keep naming ids and sizes, not content.
