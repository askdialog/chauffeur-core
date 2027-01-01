# An agent gives no chat more rights than its own has

- **Date:** 2026-12-30
- **Status:** accepted; messages, the words of a routine and what goes out with the user's accounts held to the same rights by [agents-write-within-their-own-rights](agents-write-within-their-own-rights.md)

## Context

An agent of a workspace runs the `chauffeur` command: it starts chats and workspaces, sets their permission mode, answers the chats it leads, runs the repos' scripts. The mode of its own chat says what it may do without the user, and Codex's sandbox lets that command through in every mode, so what it asks of Chauffeur has to stay within its own rights too. From the security audit before 1.0.0.

## Decision

Decided 2026-12-30, for what comes from an agent. The user's own clients (the app, the command line, the phone) do not change.

- **A chat that an agent starts, or whose mode it sets, has at most the rights of its own**, in the order plan, ask, accept edits, auto, bypass. Asked for more, Chauffeur refuses and says what to do. Asked for no mode, it gives the usual one, or the agent's own when that gives fewer rights.
- **An agent never raises the mode of its own chat.**
- **An agent answers for the chats it leads**, those it started in its workspace and those of its child workspaces, as [before](child-questions-reach-the-parent.md). Never in its own chat, nor in any other.
- **An agent whose sandbox asks the user before a command leaves it** (a Codex chat below auto) has nothing done outside it: neither the workspace's own commands (a run or setup script, what an archive, a restoration or a transfer runs, the check of a login, the tasks an editor starts with a folder), nor what another chat asks to do. The user presses Run, or answers the request.
- **An agent whose chat is not known** is taken for the most careful one.

## Consequences

- The mode that counts is the one the chat runs in, which its composer shows: once a plan is approved, the one that follows; ask, where auto is unavailable.
- An agent's chat is the one whose session its process runs under. What its command says of itself counts only when no session is found.
- A call that would start a chat above the agent's rights without choosing its mode is refused as well: an exploration continued as a workspace, a fork, a routine, a shared workspace, the chat that replaces the last one closed. So is a routine's file that raises the mode of its runs.
- A Claude or Vibe chat that asks keeps all of these: the user approves the command itself.
- A design chat keeps its own rules, whoever starts it: it writes in its folder only.
- The check comes before a call goes to the machine a workspace moved to, whose daemon takes it for the user's.
- A new permission mode does not compile until it has its place in the order.
