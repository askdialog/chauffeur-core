// What a Vibe session is told of the tools connected once for every agent (../connections.ts):
// their servers, and variables of this session's environment alone that turn the user's own server of
// the same service off and carry over what they decided for it. Vibe names a tool by its server, in
// two ways: its permission is kept under `my-linear_create_issue`, while the lists of the tools it
// hides or shows read `my_linear_create_issue`, whatever is no identifier's character being `_`.

import type { SessionConnection, SessionStartParams } from "../../protocol.ts";
import type { McpServerSpec } from "../acp/protocol.ts";
import { type Decisions, freeName, inPlaceOf, inUse, keptRule, leftOf, together } from "../connections.ts";
import { byName, environment, named, table, type VibeConfigContext, vibeSetting, withoutServers } from "./user-config.ts";

export interface VibeConnections {
  servers: McpServerSpec[];
  env: Record<string, string>;
  /** The chat's earlier Always allow answers about the user's servers, for the ones in their place. */
  always: string[];
  /** The connection of each server, by the name it goes by in this session. */
  named: Map<string, SessionConnection>;
}

/** A way the user already had to a service: how the names of its tools begin, those its own entry hides, and whether it is on. */
interface Way {
  prefix: string;
  hidden: string[];
  on: boolean;
}

export function vibeConnections(params: SessionStartParams, context: VibeConfigContext): VibeConnections {
  const connections = params.connections ?? [];
  const told: VibeConnections = { servers: [], env: {}, always: [], named: new Map() };
  if (connections.length === 0) return told;
  const tools: Record<string, { permission: string }> = {};
  const refused: string[] = [];
  const shown: string[] = [];
  const off: Array<{ name: string; disabled: true }> = [];
  const hiding = vibeSetting(context, "disabled_tools").flatMap(strings);
  // The only tools Vibe shows, when the user listed them: the last place to give the list replaces the others'.
  const only = strings(vibeSetting(context, "enabled_tools").at(-1));
  const servers = byName(context, "mcp_servers");
  for (const connection of connections) {
    const { id, url, token } = connection;
    const name = freeName(connection.name, servers.map((server) => alias(server.name)));
    told.named.set(name, connection);
    told.servers.push({ type: "http", name, url, headers: [{ name: "Authorization", value: `Bearer ${token}` }] });
    const own = servers.filter((server) => inPlaceOf([connection], server));
    // The service in the user's Mistral account, which Vibe lists by name alone.
    const account = byName(context, "connectors").filter((connector) => connector.name.toLowerCase() === id);
    off.push(...account.map((connector) => ({ name: connector.name, disabled: true as const })));
    const way = (start: string, entry: Record<string, unknown>): Way => ({ prefix: `${start}_`, hidden: strings(entry.disabled_tools), on: entry.disabled !== true });
    const ways = [...own.map((server) => way(alias(server.name), server)), ...account.map((connector) => way(`connector_${connector.name}`, connector))];
    const used = inUse(ways.map((each) => ({ ...each, ...decisions(context, each, hiding) })));
    const { allow, ask, deny } = together(used);
    for (const tool of allow) tools[`${name}_${tool}`] = { permission: "always" };
    for (const tool of ask) tools[`${name}_${tool}`] = { permission: "ask" };
    for (const tool of deny) if (isName(tool)) tools[`${name}_${tool}`] = { permission: "never" };
    const listed = identifier(`${name}_`);
    refused.push(...deny.map((tool) => listed + (isName(tool) ? identifier(tool) : tool)), ...expressions(hiding, used, listed));
    shown.push(...used.flatMap((each) => toolsIn(only, each)).map((tool) => listed + tool), ...expressions(only, used, listed));
    for (const server of own) told.always.push(...(params.always_allow ?? []).flatMap((rule) => toolOf(rule, server.name) ?? []).map((tool) => keptRule(connection, tool)));
  }
  const give = (key: string, value: unknown) => (told.env[`VIBE_${key.toUpperCase()}`] = JSON.stringify(value));
  Object.assign(told.env, withoutServers(context, (server) => inPlaceOf(connections, server) !== undefined));
  if (off.length > 0) give("connectors", [...named(environment(context, "connectors")).filter(({ name }) => !off.some((each) => each.name === name)), ...off]);
  if (Object.keys(tools).length > 0) give("tools", { ...table(environment(context, "tools")), ...tools });
  if (refused.length > 0) give("disabled_tools", [...strings(environment(context, "disabled_tools")), ...refused]);
  if (shown.length > 0) give("enabled_tools", [...only, ...shown]);
  return told;
}

/** The connection a call is for and its tool, by the name Vibe gives that. */
export function connectedTool({ named }: VibeConnections, call: string): { connection: SessionConnection; tool: string } | undefined {
  for (const [name, connection] of named) {
    const tool = toolOf(call, name);
    if (tool) return { connection, tool };
  }
  return undefined;
}

/** The tool of a server a call is for (`mcp__chauffeur_linear__create_issue`), if it is for that server. */
function toolOf(call: string, server: string): string | undefined {
  const start = `mcp__${identifier(server)}__`;
  return call.startsWith(start) ? call.slice(start.length) : undefined;
}

function decisions(context: VibeConfigContext, way: Way, hiding: string[]): Decisions {
  const { prefix, hidden } = way;
  const set = new Map<string, unknown>();
  for (const [tool, config] of vibeSetting(context, "tools").flatMap((tools) => Object.entries(table(tools)))) {
    const { permission } = table(config);
    if (tool.startsWith(prefix) && permission !== undefined) set.set(tool.slice(prefix.length), permission);
  }
  const having = (permission: string) => [...set].filter(([, value]) => value === permission).map(([tool]) => tool);
  return { allow: having("always"), ask: having("ask"), deny: [...having("never"), ...hidden, ...toolsIn(hiding, way)] };
}

/** The tools of a server that the patterns of a list cover (`issues_delete_*`: `delete_*`). Vibe compares without case. */
const toolsIn = (filters: string[], { prefix }: Way): string[] =>
  filters.flatMap((filter) => leftOf(filter.trim().toLowerCase(), identifier(prefix).toLowerCase()));

/** Whether it is one tool's name, rather than a pattern of several. */
const isName = (tool: string): boolean => !/[*?[]/.test(tool);

/** The expressions of a list that name a server of the user's (`re:^issues_delete_.*`), said of the connected one's tools. */
function expressions(filters: string[], ways: Way[], listed: string): string[] {
  const asked = filters.map((filter) => filter.trim()).filter((filter) => filter.startsWith("re:"));
  const said = ways.flatMap(({ prefix }) => asked.map((filter) => filter.replace(new RegExp(identifier(prefix), "gi"), listed)));
  return said.filter((filter) => !asked.includes(filter));
}

/** A name as Vibe writes it in a tool call: `mcp_chauffeur_linear.create_issue`. */
export const identifier = (name: string): string => name.replace(/[^A-Za-z0-9_]/g, "_");

/** A server's name as Vibe reads it from its settings. */
const alias = (name: string): string => name.replace(/[^A-Za-z0-9_-]/g, "_").replace(/^[_-]+|[_-]+$/g, "");

const strings = (list: unknown): string[] => (Array.isArray(list) ? list.filter((item) => typeof item === "string") : []);
