# Connect a tool once for every agent

- **Date:** 2027-01-02
- **Status:** accepted, supersedes [Add connectors from the composer](add-connectors-from-the-composer.md)

## Context

A person switching agents had to register the same remote server and authorize it again. Each agent enforced its own permissions and reported expired access separately.

## Decision

Decided with Justin on 2027-01-02. Connect once in Settings, with a shortcut from the composer. The daemon owns authorization and offers each hosted agent a local Streamable HTTP endpoint per tool. The sidecar hides duplicate native connections within that session and treats it like any other user MCP server. The user's terminal configuration stays intact.

In a session, a connected tool takes the place of the user's own server of that service, and its name. The three agents know a tool by its server's name: in permission rules, lists of tools, hooks, skills, subagents and what a chat always allows. All of it then holds as the user wrote it, with nothing to translate: a hook that forbids a deletion still does. In auto mode above all, a connected tool never brings one more question than theirs did. When they have no server of the service on, it goes by `chauffeur-<id>`, or the next free name (`chauffeur-linear-2`) where one of theirs has that. A name they gave a server is never free, even of one that is off or refused: what they allowed of that one would be allowed of the other. Nor is one that another starts with (`linear` beside `linear__archive`), as nothing would tell their tools apart.

What could not be carried over to the letter is not replaced, and in doubt it is not. The agent then keeps the user's server as it is, the session goes without Chauffeur's, and a line of the log says why: nothing is lost, and nothing added. A server of the service is any whose declaration names its host. It is replaced only when it is known to come to the same: the whole service, at its own address or through `mcp-remote` told that address alone (`npx -y mcp-remote https://…`), with no setting but how they sign in and those that hold for the one in its place. So a part of the service (`/mcp/my-project`), another program, an option, a header or a narrower sign-in (`scopes`) keeps theirs. So do several servers of the service on, not counting one the agent hides as a duplicate, another server with its name, and an agent that would not let it be replaced.

A server that is off says nothing, be it turned off, refused by its name or its command, or brought by a plugin that is off. Neither the decisions that name it nor what a chat always allowed of it count for the connected tool. A refusal by address is another matter: it is of the service, whoever brings it, and the session goes without.

Always allow on a connected tool holds in the agent's next chats. The daemon keeps it by the connection (`connection:linear:create_issue`), whatever the name in the session, so that it never allows a server of the user's. Disconnecting forgets it, in the chat that gave it too. A session that only reads asks nothing.

The gateway checks each call. Read allows only operations the server marks read-only. Write is the default. Each agent applies its own mode, rules and remembered decisions. Chauffeur neither pre-approves tools nor asks a second question. It forwards tool annotations unchanged. Explorations, design chats, reviews and unattended fixes are limited to read. Workers and local models receive nothing.

## Consequences

The daemon holds refresh credentials in Secrets, access tokens in memory and separate short-lived agent credentials. No provider credentials cross the sidecar boundary. A disconnect erases them first, and the tool stays connected while it cannot, which the user is told: it would otherwise be back at the next start. It then withdraws access at once. What agents may do in a tool outlives its sign-in: one that expired is connected again at the level it had. A service that says nothing keeps an agent waiting 30 seconds at most. Only a tool's call may last, until the agent hangs up. A busy agent finishes with its existing session under the new policy. The next session picks up the changed server list.

Where the user's server stays, the agent keeps its own sign-in to it, and the tool connected in Chauffeur is not used there. Each agent has cases of its own:

- Claude Code: a list of the only servers allowed, theirs or their organization's, keeps Chauffeur's out. So does a refusal by address (`deniedMcpServers`) that may be of the service's host, or of Chauffeur's own on this machine (`http://127.0.0.1:*`), which would leave them without either. Claude Code alone can tell what the rest of such a refusal covers.
- Codex: a server that is a program stays one, and a key read from the environment goes before any other. When the user is signed in to ChatGPT, Codex uses their account's app of a service rather than a plugin's server, and no server can take an app's name. An app of which they decided nothing is turned off in the session, beside a server of theirs or alone. It stays, and so does that server, as soon as they decided anything of it: a tool turned off, tools hidden by what they do (`destructive_enabled`, `open_world_enabled`), a way to ask, a hook that may run on its tools (any but one for other tools by their names), an Always allow in the chat. An app that no plugin on this machine names is not known, and stays beside.
- Mistral Vibe: a connector of their Mistral account stays, as no server can take its name either. So does a server with a prompt, sampling or a time limit of its own, which one given to a session cannot have, or with a name that Vibe writes in another way.

The connection replaces how they signed in: what agents may do through it is the level chosen in Chauffeur. Some of what holds in the terminal is in no file of this machine, or is not looked for: what the user or their organization set for the tools of a claude.ai connector, the policies an organization sends to an agent, the servers that a Vibe plugin brings, or a plugin synced from a claude.ai account. Two services on one host would be taken for one.

Which of two servers an agent starts, what it makes of a refusal and how it writes a name is its own, and changes with it. `sidecar/test/claude-names.test.ts` asks the real Claude Code, without a model.

The preview starts with Linear and Sentry. Existing provider logins cannot be imported. The gateway relies on accurate server annotations and the desktop user's secret store.
