# What an agent asks of Chauffeur stays within its own rights, its messages included

- **Date:** 2026-12-31
- **Status:** accepted

## Context

[agents-never-raise-their-rights](agents-never-raise-their-rights.md) keeps an agent from giving a chat more rights than its own has. A chat takes a message for its user's, and a routine's runs do what its file says: words reach further than the mode of the chat that wrote them. The security audit before 1.0.0 left those for after it; Justin asked for its medium and low points to be done.

## Decision

Asked by Justin 2026-12-31, for what comes from an agent. The user's own clients do not change.

- **An agent writes to no chat that has more rights than its own**: a message, a queued one, a queue sent out of turn. A design chat is written to whatever its mode, since it keeps to its folder.
- **An agent changes the file of a routine only when its runs have at most its own rights.** Before, any agent could, as long as the mode was not raised.
- **An agent whose sandbox asks the user before a command leaves it** (a Codex chat below auto) has nothing go out with the user's accounts either: it merges no pull request, shares nothing, makes and deletes no machine in their cloud.
- **Writing a file through Chauffeur and turning the phone's access on or off** are the user's: the app's editor and its settings.
- **The guards of a routine's run and of a review's fix** also refuse what leads to a push or a merge by another name: a git alias or setting that reroutes a push, `HEAD:heads/main`, `git send-pack`, a program named by a variable, a GraphQL query the command line does not show, a `gh` alias or extension. A routine's run starts no workflow, publishes no release and changes no repository's settings; on a forge's own MCP server, a tool that neither reads nor talks waits for the user's yes.

## Consequences

- Chats that send messages to others run in auto on the machines looked at: a lead and its children are not concerned.
- A chat that runs on another machine is taken for one with every right, unless it is one the agent leads.
- The guards stay a rail on what an agent writes, not a sandbox: a script that pushes by itself is not seen.
- Not done: a token of a run's own, limited to its branch.
