// What a Claude session is told of the tools connected once for every agent (../connections.ts):
// their servers, and settings of this session alone that leave the user's own server of the same
// service out and carry over the rules they gave it. Claude Code names a tool by its server
// (`mcp__linear__create_issue`), so a rule of the user's says nothing of `mcp__chauffeur-linear__…`
// until it is written for it too.

import type { McpHttpServerConfig, Settings } from "@anthropic-ai/claude-agent-sdk";
import type { SessionConnection, SessionStartParams } from "../../protocol.ts";
import { type Decisions, decidedFor, inPlaceOf, leftOf } from "../connections.ts";
import { normalizeServerName } from "../mcp.ts";
import { type ClaudeConfigContext, claudePluginServers, claudeRules, claudeServers, claudeState, field, type NamedServer } from "./user-config.ts";

export interface ClaudeConnections {
  servers: Record<string, McpHttpServerConfig>;
  /** What leaves the user's own servers of these services out. */
  denied: NonNullable<Settings["deniedMcpServers"]>;
  rules: Decisions;
  /** The chat's earlier Always allow answers about those servers, for the ones in their place. */
  always: string[];
}

export function claudeConnections(params: SessionStartParams, context: ClaudeConfigContext): ClaudeConnections | undefined {
  const connections = params.connections ?? [];
  if (connections.length === 0) return undefined;
  const told: ClaudeConnections = { servers: {}, denied: [], rules: { allow: [], ask: [], deny: [] }, always: [] };
  const own = [...claudeServers(context), ...claudePluginServers(context)];
  const always = params.always_allow ?? [];
  const rules = claudeRules(context);
  rules.allow.push(...(params.local_allow ?? []), ...always);
  for (const connection of connections) {
    const { name, url, token } = connection;
    told.servers[name] = { type: "http", url, headers: { Authorization: `Bearer ${token}` } };
    const account = accountConnectors(connection, context);
    const replaced = own.filter(([, declaration]) => inPlaceOf([connection], declaration));
    told.denied.push(...addresses(connection), ...[...account, ...replaced.filter(bridged)].map(([serverName]) => ({ serverName })));
    const servers = [...replaced, ...account].map(([server]) => normalizeServerName(server));
    const rule = (tools: string) => `mcp__${name}__${tools}`;
    const { allow, ask, deny } = decided(rules, servers);
    told.rules.deny.push(...deny.map(rule));
    told.always.push(...decided({ allow: always, ask: [], deny: [] }, servers).allow.map(rule));
    // Where only reads get through nothing is asked: what the user refuses alone still counts.
    if (connection.reads_only) continue;
    // What they allowed always for the connection itself, in this chat or an earlier one, is a rule
    // of the session's: auto mode's check would not ask the chat.
    const kept = decided({ allow: always, ask: [], deny: [] }, [name]).allow;
    told.rules.allow.push(...new Set([...allow, ...kept].map(rule)));
    told.rules.ask.push(...ask.map(rule));
  }
  return told;
}

/** Which of a session's connections an MCP server is, as Claude Code says where a tool comes from. */
export type Connected = (server: { name: string; source?: string } | undefined) => SessionConnection | undefined;

/** By the name and by where the server was declared: given when the session started, and not a repo's that took the name. */
export const connectedTo =
  (connections: SessionConnection[]): Connected =>
  (server) =>
    server?.source === "dynamic" ? connections.find(({ name }) => name === server.name) : undefined;

/** The service's every address, whatever name the user, a plugin or claude.ai gave the server there. */
const addresses = ({ replaces }: SessionConnection) => replaces.map((address) => ({ serverUrl: `${new URL(address).origin}/*` }));

/** Reached through a program of this machine: no address of its own to be refused by. */
const bridged = ([, declaration]: NamedServer) => typeof field(declaration, "url") !== "string";

/** The service's connector in the user's claude.ai account (`claude.ai Linear`), which Claude Code lists by name alone. */
function accountConnectors({ id }: SessionConnection, context: ClaudeConfigContext): NamedServer[] {
  const known = field(claudeState(context), "claudeAiMcpEverConnected");
  return (Array.isArray(known) ? known : [])
    .filter((name) => typeof name === "string" && name.toLowerCase() === `claude.ai ${id}`)
    .map((name) => [name, undefined]);
}

/** What the user's rules decide for `servers`, for the one in their place. */
const decided = (rules: Decisions, servers: string[]): Decisions =>
  decidedFor(
    servers.map((server) => {
      const tools = (kind: keyof Decisions) => rules[kind].flatMap((rule) => toolsIn(rule, server, kind));
      return { allow: tools("allow"), ask: tools("ask"), deny: tools("deny") };
    }),
  );

/**
 * What a rule says of a server's tools: their name (`create_issue`, `create_issue(team:acme)`) or a
 * pattern of it (`get_*`, `*` for all of them), none when it is about others. To ask or refuse, one
 * rule may name several servers (`mcp__claude_ai_*`).
 */
function toolsIn(rule: string, server: string, kind: keyof Decisions): string[] {
  const [, name = "", detail = ""] = /^([^(]*)(\(.*\))?$/s.exec(rule) ?? [];
  const whole = `mcp__${server}`;
  const tools =
    name === whole ? ["*"] : name.startsWith(`${whole}__`) ? [name.slice(whole.length + 2)] : kind === "allow" ? [] : leftOf(name, `${whole}__`);
  // With a detail, Claude Code reads a rule only when it asks or refuses, and names one tool.
  return detail ? tools.filter((tool) => kind !== "allow" && !tool.includes("*")).map((tool) => tool + detail) : tools;
}
