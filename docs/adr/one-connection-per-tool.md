# Connect a tool once for every agent

- **Date:** 2027-01-02
- **Status:** accepted, supersedes [Add connectors from the composer](add-connectors-from-the-composer.md)

## Context

A person switching agents had to register the same remote server and authorize it again. Each agent enforced its own permissions and reported expired access separately.

## Decision

Decided with Justin on 2027-01-02. Connect once in Settings, with a shortcut from the composer. The daemon owns authorization and offers each hosted agent a local Streamable HTTP endpoint per tool. The sidecar names it `chauffeur-<id>`, hides duplicate native connections within that session and treats it like any other user MCP server. The user's terminal configuration stays intact.

In auto mode above all, a connected tool never brings one more question than the user's own did. What they decided for that server, allowed always, asked or refused, holds for the one in its place, and Always allow on it holds in the agent's next chats. A session that only reads asks nothing.

The gateway checks each call. Read allows only operations the server marks read-only. Write is the default. Each agent applies its own mode, rules and remembered decisions. Chauffeur neither pre-approves tools nor asks a second question. It forwards tool annotations unchanged. Explorations, design chats, reviews and unattended fixes are limited to read. Workers and local models receive nothing.

## Consequences

The daemon holds refresh credentials in Secrets, access tokens in memory and separate short-lived agent credentials. No provider credentials cross the sidecar boundary. A disconnect withdraws access for that service immediately. A busy agent finishes with its existing session under the new policy. The next session picks up the changed server list.

A tool goes by another name than in the agent's terminal (`mcp__chauffeur-linear__…`): a skill or a subagent that names the user's own server does not find it in Chauffeur. Rules an organization manages are not carried over. Two services on one origin would be taken for one.

The preview starts with Linear and Sentry. Existing provider logins cannot be imported. The gateway relies on accurate server annotations and the desktop user's secret store.
