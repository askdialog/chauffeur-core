# Connect a tool once for every agent

- **Date:** 2027-01-02
- **Status:** accepted, supersedes [Add connectors from the composer](add-connectors-from-the-composer.md)

## Context

A person switching agents had to register the same remote server and authorize it again. Each agent enforced its own permissions and reported expired access separately.

## Decision

Decided with Justin on 2027-01-02. Connect once in Settings, with a shortcut from the composer. The daemon owns authorization and offers each hosted agent a local Streamable HTTP endpoint per tool. The sidecar hides duplicate native connections within that session and treats it like any other user MCP server. The user's terminal configuration stays intact.

In Claude Code a tool goes by its server's name (`mcp__linear__create_issue`), and so do the user's rules, hooks, skills and subagents. The server there takes the name of the one it replaces, as Claude Code writes it in a tool: a hook that forbids a deletion still does. Of several, the first in use gives it: declared by the user or a folder, then a plugin's, then the claude.ai account's. It stays `chauffeur-<id>` when there is none, when another server has that name, or when the user turned theirs off. Codex and Mistral Vibe always get `chauffeur-<id>`: an entry of the same name would merge with the user's. Where a server of theirs already has that name, the tool takes the next free one (`chauffeur-linear-2`).

In auto mode above all, a connected tool never brings one more question than the user's own did. What they decided for that server, allowed always, asked or refused, holds for the one in its place. Only the servers they use count: one that is off, or that a plugin that is off brings, says nothing. Of several, a tool refused by one is refused, else asked by one it is asked, and one that any of them shows is there. Always allow on a connected tool holds in the agent's next chats. The daemon keeps it by the connection (`connection:linear:create_issue`), whatever the name in the session, so that it never allows a server of the user's. Disconnecting forgets it, in the chat that gave it too. A session that only reads asks nothing.

The gateway checks each call. Read allows only operations the server marks read-only. Write is the default. Each agent applies its own mode, rules and remembered decisions. Chauffeur neither pre-approves tools nor asks a second question. It forwards tool annotations unchanged. Explorations, design chats, reviews and unattended fixes are limited to read. Workers and local models receive nothing.

## Consequences

The daemon holds refresh credentials in Secrets, access tokens in memory and separate short-lived agent credentials. No provider credentials cross the sidecar boundary. A disconnect erases them first, and the tool stays connected while it cannot, which the user is told: it would otherwise be back at the next start. It then withdraws access at once. What agents may do in a tool outlives its sign-in: one that expired is connected again at the level it had. A service that says nothing keeps an agent waiting 30 seconds at most. Only a tool's call may last, until the agent hangs up. A busy agent finishes with its existing session under the new policy. The next session picks up the changed server list.

Codex and Mistral Vibe know a tool by another name than in the terminal (`chauffeur-linear`): the decisions in their settings are carried over, but a hook, a skill or an instruction that names the user's own server does not reach it. The same goes for Claude Code where the tool keeps Chauffeur's name. Codex uses the app of the user's ChatGPT account rather than a plugin's server when they are signed in: the decisions carried over are that app's. One that hides tools by what they do (`destructive_enabled`, `open_world_enabled`) asks for them instead, as a server's entry hides tools by name alone. What Claude Code makes of two servers of one name, of a refusal and of a plugin's server is its own: `sidecar/test/claude-names.test.ts` asks the real one, without a model. Rules an organization manages are not carried over, and its list of allowed servers may keep the tool out of Claude Code; the user's own list lets it in. Two services on one origin would be taken for one.

The preview starts with Linear and Sentry. Existing provider logins cannot be imported. The gateway relies on accurate server annotations and the desktop user's secret store.
