// What a Codex thread is told of the tools connected once for every agent (../connections.ts), in
// config of this thread alone: their servers, the user's own of the same service turned off, and
// what they decided for that one. Codex keeps no rules: a server's entry says itself which of its
// tools exist (`disabled_tools`) and which are asked (`approval_mode`, where its Always allow goes).

import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { JsonValue, SessionConnection, SessionStartParams } from "../../protocol.ts";
import { inPlaceOf } from "../connections.ts";
import { isTable, type Table } from "./repo-config.ts";

export interface CodexConnections {
  config: Record<string, JsonValue>;
  /** The chat's earlier Always allow answers about the user's servers, for the ones in their place. */
  always: string[];
}

/** A server one of the user's plugins brings. */
export interface PluginServer {
  /** `linear@openai-curated`. */
  plugin: string;
  name: string;
  declaration: unknown;
  /** The same service as an app of the user's ChatGPT account, which Codex then prefers to the server. */
  app?: string;
}

/** `config`: Codex's as this thread has it, the repos' layers over the user's. */
export function codexConnections(params: SessionStartParams, config: Table, plugins: PluginServer[]): CodexConnections {
  const told: CodexConnections = { config: {}, always: [] };
  const servers = table(config.mcp_servers);
  for (const connection of params.connections ?? []) {
    const own = Object.keys(servers).filter((name) => inPlaceOf([connection], servers[name]));
    const brought = plugins.filter(({ declaration }) => inPlaceOf([connection], declaration));
    const entries = [
      ...own.map((name) => table(servers[name])),
      ...brought.map(({ plugin, name }) => table(table(table(table(config.plugins)[plugin]).mcp_servers)[name])),
    ];
    told.config[`mcp_servers.${connection.name}`] = {
      url: connection.url,
      // Not `bearer_token_env_var`: the agent's shell would read the variable.
      http_headers: { Authorization: `Bearer ${connection.token}` },
      ...decisions(entries, connection.reads_only === true),
    };
    for (const name of own) Object.assign(told.config, turnedOff([name]));
    for (const { name, app } of brought) {
      // A disabled server of the config's turns off a plugin's of that name, which has no entry to disable.
      if (!Object.hasOwn(servers, name)) told.config[`mcp_servers.${name}`] = { url: connection.replaces[0] ?? connection.url, enabled: false };
      if (app) told.config[`apps.${app}.enabled`] = false;
    }
    for (const rule of params.always_allow ?? []) {
      const server = [...own, ...brought.map(({ name }) => name)].find((name) => rule.startsWith(`${name}: `));
      if (server) told.always.push(rule.replace(server, connection.name).replace(`the ${server} MCP server`, `the ${connection.name} MCP server`));
    }
  }
  return told;
}

/** Whether Codex's server of this name is one of `connections`. */
export const isConnection = (connections: SessionConnection[], name: string): boolean => connections.some((connection) => connection.name === name);

/** Codex splits an override's key on its dots: a server whose name has one is left as it is. */
export function turnedOff(names: string[]): Record<string, JsonValue> {
  return Object.fromEntries(names.filter((name) => !name.includes(".")).map((name) => [`mcp_servers.${name}.enabled`, false]));
}

/** From the mode that asks least to the one that asks most; `auto` and `writes` each ask for what the other lets through. */
const MODES = ["approve", "auto", "writes", "prompt"];

/** The stricter of the modes the user set: none when they set none. */
const stricter = (modes: unknown[]): string | undefined => MODES[Math.max(...modes.map((mode) => MODES.indexOf(String(mode))))];

/**
 * What the user's entries for a service decide, as one entry: a tool refused in one is refused, and
 * the stricter of two modes wins. An entry they turned off counts only when none is on.
 */
function decisions(entries: Table[], readsOnly: boolean): Table {
  const on = entries.filter((entry) => entry.enabled !== false);
  const used = on.length > 0 ? on : entries;
  const names = (key: string) => [...new Set(used.flatMap((entry) => (Array.isArray(entry[key]) ? entry[key] : [])))];
  const decided: Table = {};
  if (names("disabled_tools").length > 0) decided.disabled_tools = names("disabled_tools");
  if (used.length > 0 && used.every((entry) => Array.isArray(entry.enabled_tools))) decided.enabled_tools = names("enabled_tools");
  // Where only reads get through, nothing is asked.
  if (readsOnly) return { ...decided, default_tools_approval_mode: "approve" };
  const mode = stricter(used.map((entry) => entry.default_tools_approval_mode));
  if (mode) decided.default_tools_approval_mode = mode;
  const tools: Table = {};
  for (const tool of new Set(used.flatMap((entry) => Object.keys(table(entry.tools))))) {
    const own = stricter(used.map((entry) => table(table(entry.tools)[tool]).approval_mode));
    if (own) tools[tool] = { approval_mode: own };
  }
  if (Object.keys(tools).length > 0) decided.tools = tools;
  return decided;
}

/** The servers of the plugins Codex keeps (`$CODEX_HOME/plugins/cache/<marketplace>/<plugin>/<version>`), on or off. */
export function pluginServers(env: Record<string, string | undefined>): PluginServer[] {
  const home = env.CODEX_HOME ?? (env.HOME ? join(env.HOME, ".codex") : undefined);
  if (!home) return [];
  const cache = join(home, "plugins", "cache");
  let files: string[];
  try {
    files = [...new Bun.Glob("*/*/*/.mcp.json").scanSync({ cwd: cache, dot: true })];
  } catch {
    return [];
  }
  return files.flatMap((file) => {
    const [marketplace, plugin, version] = file.split("/") as [string, string, string];
    const declared = table(readJson(join(cache, file)));
    const apps = table(table(readJson(join(cache, marketplace, plugin, version, ".app.json"))).apps);
    return Object.entries(isTable(declared.mcpServers) ? declared.mcpServers : declared).map(([name, declaration]) => {
      const app = table(apps[name]).id;
      return { plugin: `${plugin}@${marketplace}`, name, declaration, ...(typeof app === "string" ? { app } : {}) };
    });
  });
}

const table = (value: JsonValue | undefined): Table => (isTable(value) ? value : {});

function readJson(path: string): JsonValue | undefined {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return undefined;
  }
}
