# An extension has its page, asks the user's agent, and hands results to a chat

- **Date:** 2026-12-28
- **Status:** accepted

## Context

The Database extension could only be a tab of each workspace, though a database belongs to none. That tab was hardly ever opened, while databases were queried every day through agents: the need is real, its place was wrong, and nobody wants to write SQL in a form. An extension had no other place to be than a workspace's tab or a view over the whole window, no way to ask an agent anything, and could give a chat nothing but text.

## Decision

Asked by Justin 2026-12-28, who approved the direction and its screens:

- **A page.** An extension may have a page in the main area, as the Inbox and Automations do, with its entry in the sidebar under Automations, open or folded. In a version of the extension that has a page, its workspace tab is gone.
- **Production connections stay read-only.** The Database extension refuses SQL writes and grid edits in production, even for an existing connection saved with read-only turned off. This replaces the production opt-out in [ADR 0042](0042-postgresql-client.md).
- **A question to the user's agent.** An extension may have the user's default agent answer one question, in one turn and without tools. What the extension writes in it is all the agent reads.
- **A result in a chat.** "Add to chat" attaches a result to a chat the user picks, as a card with the query it comes from. That chat's agent reads it, because the user wanted it to; no agent does before that.

Chosen while building:

- `EXTENSION_VIEWS` says from which version of an extension each view exists, and up to which: the page and the tab never show together, and an app that updates before its extension keeps the tab. Until the first install, the page shows, saying what is happening.
- `extensions.ask` is a method of the user's own clients, not of the engine's host: an engine cannot ask anything while no one looks, and packages built for an older Core keep running. Which extension may ask is written in Core (`may_ask`), never in a package, and shown among its abilities in the Extensions window. The two texts are bounded together, and the agent has two minutes. When the default agent is Vibe, which answers nothing without its tools, Claude is asked, as for titles.
- A database is read from its page without a workspace. Nothing is admitted then, since no workspace can be fenced or transferred under it; a call that names a workspace is admitted as before.
- A result travels as an attachment of a type of its own (`application/vnd.chauffeur.result+json`, a `.result` file): nothing changes in `chat.send`, the transcript, transfers or the phone, which names it as any file. An agent reads it as JSON. The guests of a workspace share do not get it, as they get no attachment.
- It waits in the chat's composer: nothing is sent for the user. The last five results are offered by the composer's "+", from memory only, since they hold rows of the user's databases.
- ⌥⌘6 (Alt+6 on Linux) opens the page from anywhere; the shortcut keeps its id in `settings.toml`.

## Consequences

- The daemon passes an extension's question on; it does not check what is in it. Leaving rows, credentials and the like out of a question is the extension's duty, and its tests' (the Databases page sends the names of tables and columns only).
- A question costs the user's plan one turn of their default agent. It cannot be cancelled once sent: its answer is dropped.
- A file that is no valid result shows as the file it is, and so does one an older app receives.
- A result added to a chat is a file in its workspace's notes folder, as any attachment: it is on the disk, and archived with the workspace.
- When the JSON exceeds 1 MiB, the app removes rows from the end and marks the result as truncated until it fits or no rows remain. Even the first row can be dropped. Other fields can still exceed 1 MiB on their own. An initially empty result keeps its original truncation flag.
- Third-party extensions stay out of scope: these are abilities of the official ones.
