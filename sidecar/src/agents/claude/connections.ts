// What a Claude session is told of the tools connected once for every agent (../connections.ts):
// their servers, and settings of this session alone that leave the user's own server of the same
// service out. Claude Code names a tool by its server (`mcp__linear__create_issue`), and so do the
// user's rules, their hooks, their skills and their subagents: the server in the place of theirs
// takes its name, and each of them holds as it is. What is always allowed of it is kept apart
// (`keptRule`): it is not theirs.

import type { McpHttpServerConfig, Settings } from "@anthropic-ai/claude-agent-sdk";
import type { SessionConnection, SessionStartParams } from "../../protocol.ts";
import { type Decisions, freeName, inPlaceOf, inUse, keptOf, leftOf, together } from "../connections.ts";
import { DESIGN_BROWSER } from "../design-browser.ts";
import { normalizeServerName } from "../mcp.ts";
import { CHAUFFEUR_TOOLS } from "../repo-tools.ts";
import { type ClaudeConfigContext, claudePluginServers, claudeRules, claudeServers, claudeServersAllowed, claudeServersOff, claudeState, field, type NamedServer } from "./user-config.ts";

type Refusals = NonNullable<Settings["deniedMcpServers"]>;

export interface ClaudeConnections {
  servers: Record<string, McpHttpServerConfig>;
  /** What leaves the user's own servers of these services out. */
  denied: Refusals;
  /** What lets these in where the user lists the only servers Claude Code may use. Given without such a list, it would be one, and shut their others out. */
  allowed: NonNullable<Settings["allowedMcpServers"]>;
  /** What was decided for these tools under another name than the one they go by in this session. */
  rules: Decisions;
  /** What was always allowed of them, in this chat or for each of Claude's, as rules of this session. */
  always: string[];
  /** The connection of each server, by the name it goes by in this session. */
  named: Map<string, SessionConnection>;
}

export function claudeConnections(params: SessionStartParams, context: ClaudeConfigContext): ClaudeConnections | undefined {
  const connections = params.connections ?? [];
  if (connections.length === 0) return undefined;
  const told: ClaudeConnections = { servers: {}, denied: [], allowed: [], rules: { allow: [], ask: [], deny: [] }, always: [], named: new Map() };
  const own = claudeServers(context);
  const plugins = claudePluginServers(context);
  const off = claudeServersOff(context);
  const only = claudeServersAllowed(context);
  const rules = claudeRules(context);
  rules.allow.push(...(params.local_allow ?? []));
  const always = params.always_allow ?? [];
  for (const connection of connections) {
    const { url, token } = connection;
    const replaced = ([, declaration]: NamedServer) => inPlaceOf([connection], declaration) !== undefined;
    const declared = own.filter(replaced);
    const brought = [...plugins.filter(replaced), ...accountConnectors(connection, context)];
    told.denied.push(...addresses(connection), ...declared.flatMap(command), ...brought.map(([serverName]) => ({ serverName })));
    const used = inUse([...declared, ...brought].map(([name]) => ({ ...decidedOf(rules, normalizeServerName(name)), on: !off.includes(name) })));
    const others = [...own.filter((server) => !replaced(server)).map(([name]) => name), ...off].map(normalizeServerName);
    const taken = [CHAUFFEUR_TOOLS, DESIGN_BROWSER, ...told.named.keys(), ...others];
    const name = used.find(({ server }) => !taken.includes(server))?.server ?? freeName(connection.name, taken);
    told.named.set(name, connection);
    told.servers[name] = { type: "http", url, headers: { Authorization: `Bearer ${token}` } };
    // Claude Code reads a list by address, for a server that has one, once it holds an address; else by name.
    if (only) told.allowed.push(only.some((server) => field(server, "serverUrl") !== undefined) ? { serverUrl: url } : { serverName: name });

    // Claude Code applies what goes by that name itself: the rest is written for it, with what the
    // user decided by Chauffeur's own name for the server, unless it is another's.
    const rule = (tools: string) => `mcp__${name}__${tools}`;
    const decided = [...used, ...(taken.includes(connection.name) ? [] : [decidedOf(rules, connection.name)])];
    const { allow, ask, deny } = together(decided.filter(({ server }) => server !== name));
    const given = [...keptOf(connection, always), ...used.flatMap(({ server }) => always.flatMap((text) => toolsIn(text, server, "allow")))];
    told.always.push(...given.map(rule));
    told.rules.deny.push(...deny.map(rule));
    // Where only reads get through nothing is asked: what the user refuses alone still counts.
    if (connection.reads_only) continue;
    // What the chat allowed always is a rule of the session's too: auto mode's check would not ask it.
    told.rules.allow.push(...new Set([...allow, ...given].map(rule)));
    told.rules.ask.push(...ask.map(rule));
  }
  return told;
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
  const program = field(declaration, "command");
  const args = field(declaration, "args");
  return typeof program === "string" ? [{ serverCommand: [program, ...(Array.isArray(args) ? args.map(String) : [])] }] : [];
}

/** The service's connector in the user's claude.ai account (`claude.ai Linear`), which Claude Code lists by name alone. */
function accountConnectors({ id }: SessionConnection, context: ClaudeConfigContext): NamedServer[] {
  const known = field(claudeState(context), "claudeAiMcpEverConnected");
  return (Array.isArray(known) ? known : [])
    .filter((name) => typeof name === "string" && name.toLowerCase() === `claude.ai ${id}`)
    .map((name) => [name, undefined]);
}

/** What the user's rules decide for a server's tools. */
function decidedOf(rules: Decisions, server: string): Decisions & { server: string } {
  const tools = (kind: keyof Decisions) => rules[kind].flatMap((rule) => toolsIn(rule, server, kind));
  return { server, allow: tools("allow"), ask: tools("ask"), deny: tools("deny") };
}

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
