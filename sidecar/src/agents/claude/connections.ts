// What a Claude session is told of the tools connected once for every agent (../connections.ts):
// their servers, and settings of this session alone that leave out the user's own servers in whose
// place they are. Claude Code names a tool by its server (`mcp__linear__create_issue`), and so do
// the user's rules, their hooks, their skills and their subagents: by the same name, each of them
// holds as it is. What is always allowed of a connection is kept apart (`keptRule`): it is not theirs.

import type { McpHttpServerConfig, Settings } from "@anthropic-ai/claude-agent-sdk";
import type { ClaudeConfigContext } from "../../browser/user-playwright.ts";
import type { Logger } from "../../log.ts";
import type { SessionConnection, SessionStartParams } from "../../protocol.ts";
import { keptOf, limitOf, nameFor, placeOf, reaches } from "../connections.ts";
import { normalizeServerName } from "../mcp.ts";
import { claudeServers, commandOf, mayRefuse, type NamedServer } from "./user-config.ts";

type Refusals = NonNullable<Settings["deniedMcpServers"]>;

/** What the one in the place of a server of theirs is given of its settings. */
const KEPT = /^(timeout|alwaysLoad)$/;

export interface ClaudeConnections {
  servers: Record<string, McpHttpServerConfig>;
  /** What leaves the user's own servers of these services out. */
  denied: Refusals;
  /** What is always allowed of them in each of Claude's chats, as rules of this session. */
  always: string[];
  /** The connection of each server, by the name it goes by in this session. */
  named: Map<string, SessionConnection>;
}

export function claudeConnections(params: SessionStartParams, context: ClaudeConfigContext, log: Logger): ClaudeConnections | undefined {
  const connections = params.connections ?? [];
  if (connections.length === 0) return undefined;
  const { own, plugins, connectors, names, refused, listed } = claudeServers(context);
  if (listed) {
    log.info("the session goes without the tools connected in Chauffeur: the user lists the only MCP servers Claude Code may use");
    return undefined;
  }
  const told: ClaudeConnections = { servers: {}, denied: [], always: [], named: new Map() };
  for (const connection of connections) {
    const { id, url, token, replaces } = connection;
    if (refused.some((refusal) => [url, ...replaces].some((address) => mayRefuse(refusal, address)))) {
      log.info(`${id}: the session goes without Chauffeur's server: the user refuses some by an address that may be its own, or the service's`);
      continue;
    }
    const replaced = ([, declaration]: NamedServer) => reaches(connection, declaration);
    const declared = own.filter(replaced);
    const account = connectors.filter((name) => name.toLowerCase() === `claude.ai ${id}`).map((name): NamedServer => [name, { url: replaces[0] }]);
    const brought = [...plugins.filter(replaced), ...account];
    // Claude Code hides one of these that is where a server of the user's is.
    const shown = brought.filter(([, there]) => !declared.some(([, above]) => placeOf(above) === placeOf(there)));
    const theirs = [...declared, ...shown];
    const ways = theirs.map(([name, declaration]) => ({ name: normalizeServerName(name), unlike: limitOf(connection, declaration, KEPT) }));
    const name = nameFor(connection, ways, names.filter((taken) => taken !== theirs[0]?.[0]), log);
    if (!name) continue;
    told.named.set(name, connection);
    const { timeout, alwaysLoad } = (theirs[0]?.[1] ?? {}) as Partial<McpHttpServerConfig>;
    told.servers[name] = { type: "http", url, headers: { Authorization: `Bearer ${token}` }, timeout, alwaysLoad };
    told.denied.push(...addresses(connection), ...declared.flatMap(command), ...brought.map(([serverName]) => ({ serverName })));
    told.always.push(...keptOf(connection, params.always_allow).map((tool) => `mcp__${name}__${tool}`));
  }
  return told.named.size > 0 ? told : undefined;
}

/** Which of a session's connections an MCP server is, as Claude Code says where a tool comes from. */
export type Connected = (server: { name: string; source?: string } | undefined) => SessionConnection | undefined;

/** By the name it goes by and by where the server was declared: given when the session started, and not one of the user's or a repo's of that name. */
export const connectedTo =
  ({ named }: ClaudeConnections): Connected =>
  (server) =>
    server?.source === "dynamic" ? named.get(server.name) : undefined;

/** The service's every address, whatever name the user, a plugin or claude.ai gave the server there. */
const addresses = ({ replaces }: SessionConnection): Refusals => replaces.map((address) => ({ serverUrl: `${new URL(address).origin}/*` }));

/**
 * A program of theirs that reaches the service, which has no address: by its command, as they
 * declared it. By its name, ours would be refused with it, unlike one of a plugin's or of their
 * claude.ai account (`plugin:linear:linear`, `claude.ai Linear`), which Claude Code writes
 * otherwise in a tool's name, and so in ours.
 */
function command([, declaration]: NamedServer): Refusals {
  const serverCommand = commandOf(declaration);
  return serverCommand ? [{ serverCommand }] : [];
}
