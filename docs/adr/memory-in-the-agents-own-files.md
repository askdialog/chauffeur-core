# Memory and global instructions stay in the agents' own files

- **Date:** 2026-11-27 (also 2026-11-29, 2026-11-30)
- **Status:** accepted

## Context

[claude-memory-per-repo](claude-memory-per-repo.md) lets a Claude chat read the memory Claude Code keeps for a repo's clone, and write only to its workspace's own memory. Looked at on Justin's machine on 2026-11-27, a month after Chauffeur became where the work happens:

- None of the clones of the workspace looked at had a Claude Code memory: it only fills from a terminal or VS Code session in the clone, which no longer happens. The chats were given nothing.
- 38 workspaces had a memory of their own, 36 of them archived. Nothing reads a workspace's memory once it is archived: a new workspace has another folder, so another memory. The same instruction about a review tool had been learned again in five workspaces, and the language to answer in in two.
- Codex and Mistral Vibe chats get no memory at all. Codex's own memories are off by default (`features.memories`), built in the background from its past sessions into `~/.codex/memories*`, files its documentation says not to edit; it has no setting for an external folder.
- The user's global instructions differ per agent (`~/.claude/CLAUDE.md`, `~/.codex/AGENTS.md`) and drift: Codex's held one rule, written for another tool, that made it refuse pull requests against `main`.

Justin asked for a better memory across chats and across agents, on two conditions: nobody is locked into Chauffeur, and a chat run by Codex both feeds that memory and gains from it.

## Decision

Decided with Justin 2026-11-27:

- **No lock-in.** What Chauffeur remembers lives in the files the agents already read on their own, as Markdown. Claude Code used beside Chauffeur, in a terminal or VS Code, keeps reading and writing the same memory, and a user who stops using Chauffeur loses none of it. Chauffeur keeps no memory store of its own.
- **Agents write their memory as they do today.** A chat's agent decides what is worth remembering and writes it, with no rule from Chauffeur on what or when. Chauffeur does not make a chat ask before it saves a memory.
- **Every agent gains from it, and feeds it.** The memory given to a Claude chat is given to a Codex chat and a Mistral Vibe chat too, and what a Codex or Vibe chat learned counts as a Claude chat's does.
- **An agent's own settings are the user's.** Chauffeur does not turn Codex's memories on or off, nor change any default of Codex or Claude Code: each user sets their agent as they like.
- **On by default, turned off in the settings.** Sharing memory is on for everyone and can be turned off in the app's settings, globally or for one repo, as `clone_claude_memory` already does for reading.
- **Global instructions are the native files.** What must hold in every chat whatever the repo ("answer in French") is an instruction, not a repo's memory: it lives in `~/.claude/CLAUDE.md` and `~/.codex/AGENTS.md`. Chauffeur edits those files and keeps no copy of its own, so the same rules hold in the terminal.
- **Every repo of the workspace, to every agent, with its size watched.** A new chat is given the memory index of each of its workspace's repos, one after the other and named by repo, whatever its agent; no longer the first repo's alone. The indexes share one size budget, and the rest is read when needed. What this adds to a chat is measured: the daemon records the size given at each session start, so that the cost in tokens can be followed and the budget changed (decided with Justin 2026-11-29). A merged file would have no place outside Chauffeur, and would give a workspace the notes of repos it does not hold.

Proposed to Justin 2026-11-27, accepted 2026-11-29 when he asked for it to be built:

- **Chauffeur writes the repo's memory.** It writes into the memory folder Claude Code keeps for the repo's clone (`~/.claude/projects/<clone key>/memory/`), in Claude Code's own format: one file per note, and `MEMORY.md` as their index. Chats still never write there: the daemon is the only writer Chauffeur has. This is the write [claude-memory-per-repo](claude-memory-per-repo.md) left for a later ADR, opened to one writer rather than to every chat.
- **Two speeds** (decided with Justin 2026-11-29: a night was too long to wait for what an agent had already written down).
  - *Within minutes.* A note an agent saves in its workspace's memory is copied to the memory of the repo it is about, once it is not already there, and marked as not checked yet. The agent already judged it worth keeping, so no conversation is read again.
  - *Each night, and when a workspace is archived.* A pass reads the conversations of every agent from the event log, since the last pass and only when there is something new. It checks the notes not checked yet against the conversations they came from, confirms, corrects or removes them, merges what repeats, and adds what nobody wrote down. A conversation is read once it is over: a conclusion drawn in the middle of a chat is often undone ten messages later.
- **What goes where.** A lasting fact about a repo goes to that repo's memory. What holds whatever the repo is an instruction, and is proposed for the native instruction files, never written to a repo's memory. The state of a task in progress is left out. A secret is never written.
- **The files are the memory; there is no screen of its changes.** Chauffeur shows no list of what a pass added or removed and keeps no history to undo from: Claude Code has none either (`/memory` opens the files), a list more would go unread, and it would miss what a terminal session wrote. The settings open a repo's memory folder. Correcting a note is editing its file; undoing one is deleting it.
- **A note says where it comes from.** A note Chauffeur writes carries, in its own file, that Chauffeur wrote it, the conversation it came from, the date, and whether it was checked, so that it can be judged from the file alone. Chauffeur edits and removes only the notes that say so: one written from a terminal is never touched.
- **A note the user deleted does not come back.** It is the one thing Chauffeur remembers about a memory: the notes it wrote that are no longer there, so that the next pass does not write them again.
- **The pass checks, not the user.**
- **What was learned before is taken up once.** The memories of the workspaces already on disk, archived ones included, go through the first pass, and the conversations of the last 60 days are read in the background, the newest first. Their notes start as not checked: what was true a month ago may no longer be.
- **Settings › Global instructions**, beside Prompts ([saved-prompts](saved-prompts.md)): one screen that reads and writes both native files, showing what they share and what is one agent's own.

## Consequences

- It ships in steps: reading for every agent and every repo, with its size recorded, first; then the writes (the notes within minutes, the night's pass, the setting, what was learned before); then Settings › Global instructions.
- The daemon writes outside `~/.chauffeur` for the first time, into Claude Code's and Codex's folders. It writes only what a setting allows, in files the user can read, edit and delete, and never a file of Codex's generated memories.
- Two settings, both on by default, globally and per repo: `clone_claude_memory`, which already turns the reading off, and one for the writes. Reading can stay on with the writes off.
- The daemon keeps no version of a memory. Its only state is the list of the notes it wrote: for each, a hash of the bytes it last wrote, and whether the user deleted it or made it theirs. Losing that list costs one pass writing deleted notes again, and leaves every note Chauffeur wrote the user's.
- A note Chauffeur wrote that the user edits by hand is the user's from then on: Chauffeur never touches it again (decided with Justin 2026-11-30). It still says Chauffeur wrote it, so the daemon tells by content, not by that marker: it keeps a hash of the bytes it last wrote of each note, and a note is Chauffeur's to change only while it holds exactly those bytes.
- A note not checked yet is given to new chats as such. A wrong one is therefore read for a day at most before the night's pass, which is the price of not waiting a night for the right ones.
- A chat already running does not see a new note: the memory is given when a session starts.
- Claude Code loads the first 200 lines or 25 KB of a `MEMORY.md`. Chauffeur being the index's only writer on its side is what keeps it within that; a terminal session may still write to it, and Chauffeur must merge with what it finds rather than replace it.
- The size budget shared by a workspace's repos starts at Claude Code's own limit for one index, 25 KB in all, about 6,000 tokens a chat at most. The size given at each session start is recorded per repo and per agent.
- A Codex chat gets the indexes through its session instructions, as a Claude chat does. Codex run outside Chauffeur does not see them unless the user points their own `AGENTS.md` at the folder; Chauffeur does not add that line for them.
- Mistral Vibe has no global instruction file Chauffeur found; it reads the `AGENTS.md` of the folder it runs in, which Chauffeur already writes for a workspace. Global instructions reach it through that file.
- The night's pass spends the user's plan in the background. It runs on the daily review's agent and model, one repo at a time, and not at all when nothing is new.
- The two native instruction files do not hold the same text today. The screen must show a rule that is in one only, and never overwrite one file with the other.
- Chauffeur's own Codex chats run without the user's `CODEX_HOME` (the environment they get drops every `CODEX_` variable), so they read `~/.codex`. Settings › Global instructions takes `CODEX_HOME` from the daemon's environment, else the login shell's (which drops it too): a daemon started from a terminal where `CODEX_HOME` is set shows and changes the file the terminal's Codex reads, not the one Chauffeur's Codex chats read. Left as it is while nobody sets it; to settle if someone does.
- [claude-memory-per-repo](claude-memory-per-repo.md) is superseded for "Why not writing at once" and "Later: opening writes"; its reading rules stand, extended to every repo and every agent.
- Left for later: a command for agents to search past conversations (the index of [local-hybrid-search](local-hybrid-search.md) exists, `chauffeur search` reads files only), and conversations older than 60 days.
