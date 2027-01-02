// What a Vibe session is told of the tools connected once for every agent (../connections.ts):
// their servers, and variables of this session's environment alone that turn the user's own server of
// the same service off and carry over what they decided for it. Vibe names a tool by its server
// (`linear_create_issue`), and keeps its permission under that name.

import type { SessionStartParams } from "../../protocol.ts";
import type { McpServerSpec } from "../acp/protocol.ts";
import { type Decisions, decidedFor, inPlaceOf, leftOf } from "../connections.ts";
import { environment, named, table, type VibeConfigContext, vibeSetting, withoutServers } from "./user-config.ts";

export interface VibeConnections {
  servers: McpServerSpec[];
  env: Record<string, string>;
  /** The chat's earlier Always allow answers about the user's servers, for the ones in their place. */
  always: string[];
}

/** A way the user already had to a service: how the names of its tools begin, and those its own entry hides. */
interface Way {
  prefix: string;
  hidden: string[];
}

export function vibeConnections(params: SessionStartParams, context: VibeConfigContext): VibeConnections {
  const connections = params.connections ?? [];
  const told: VibeConnections = { servers: [], env: {}, always: [] };
  if (connections.length === 0) return told;
  const tools: Record<string, { permission: string }> = {};
  const refused: string[] = [];
  const shown: string[] = [];
  const off: Array<{ name: string; disabled: true }> = [];
  // The only tools Vibe shows, when the user listed them: the last place to give the list replaces the others'.
  const only = strings(vibeSetting(context, "enabled_tools").at(-1));
  for (const connection of connections) {
    const { id, name, url, token } = connection;
    told.servers.push({ type: "http", name, url, headers: [{ name: "Authorization", value: `Bearer ${token}` }] });
    const own = vibeSetting(context, "mcp_servers").flatMap(named).filter((server) => inPlaceOf([connection], server));
    // The service in the user's Mistral account, which Vibe lists by name alone.
    const account = vibeSetting(context, "connectors").flatMap(named).filter((connector) => connector.name.toLowerCase() === id);
    off.push(...account.map((connector) => ({ name: connector.name, disabled: true as const })));
    const ways: Way[] = [
      ...own.map((server) => ({ prefix: `${alias(server.name)}_`, hidden: strings(server.disabled_tools) })),
      ...account.map((connector) => ({ prefix: `connector_${connector.name}_`, hidden: strings(connector.disabled_tools) })),
    ];
    const { allow, ask, deny } = decidedFor(ways.map((way) => decisions(context, way)));
    for (const tool of allow) tools[`${name}_${tool}`] = { permission: "always" };
    for (const tool of ask) tools[`${name}_${tool}`] = { permission: "ask" };
    refused.push(...deny.map((tool) => `${name}_${tool}`));
    shown.push(...ways.flatMap(({ prefix }) => only.flatMap((filter) => leftOf(filter, prefix))).map((tool) => `${name}_${tool}`));
    for (const rule of params.always_allow ?? []) {
      const server = own.find((each) => rule.startsWith(`mcp__${identifier(each.name)}__`));
      if (server) told.always.push(rule.replace(identifier(server.name), identifier(name)));
    }
  }
  const give = (key: string, value: unknown) => (told.env[`VIBE_${key.toUpperCase()}`] = JSON.stringify(value));
  Object.assign(told.env, withoutServers(context, (server) => inPlaceOf(connections, server) !== undefined));
  if (off.length > 0) give("connectors", [...named(environment(context, "connectors")).filter(({ name }) => !off.some((each) => each.name === name)), ...off]);
  if (Object.keys(tools).length > 0) give("tools", { ...table(environment(context, "tools")), ...tools });
  if (refused.length > 0) give("disabled_tools", [...strings(environment(context, "disabled_tools")), ...refused]);
  if (shown.length > 0) give("enabled_tools", [...only, ...shown]);
  return told;
}

function decisions(context: VibeConfigContext, { prefix, hidden }: Way): Decisions {
  const set = new Map<string, unknown>();
  for (const [tool, config] of vibeSetting(context, "tools").flatMap((tools) => Object.entries(table(tools)))) {
    const { permission } = table(config);
    if (tool.startsWith(prefix) && permission !== undefined) set.set(tool.slice(prefix.length), permission);
  }
  const having = (permission: string) => [...set].filter(([, value]) => value === permission).map(([tool]) => tool);
  const filters = vibeSetting(context, "disabled_tools").flatMap(strings);
  return { allow: having("always"), ask: having("ask"), deny: [...having("never"), ...hidden, ...filters.flatMap((filter) => leftOf(filter, prefix))] };
}

/** A name as Vibe writes it in a tool call: `mcp_chauffeur_linear.create_issue`. */
export const identifier = (name: string): string => name.replace(/[^A-Za-z0-9_]/g, "_");

/** A server's name as Vibe reads it from its settings. */
const alias = (name: string): string => name.replace(/[^A-Za-z0-9_-]/g, "_").replace(/^[_-]+|[_-]+$/g, "");

const strings = (list: unknown): string[] => (Array.isArray(list) ? list.filter((item) => typeof item === "string") : []);
