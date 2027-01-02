// What a Codex thread is told of the tools connected once for every agent (../connections.ts), in
// config of this thread alone: their servers, the user's own of the same service turned off, and
// what they decided for that one. Codex keeps no rules: a server's entry says itself which of its
// tools exist (`disabled_tools`) and which are asked (`approval_mode`, where its Always allow goes).

import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { JsonValue, SessionConnection, SessionStartParams } from "../../protocol.ts";
import { freeName, inPlaceOf, inUse, keptRule } from "../connections.ts";
import { isTable, type Table } from "./repo-config.ts";

export interface CodexConnections {
  config: Record<string, JsonValue>;
  /** The chat's earlier Always allow answers about the user's servers, for the ones in their place. */
  always: string[];
  /** The connection of each server, by the name it goes by in this thread. */
  named: Map<string, SessionConnection>;
}

/** A server one of the user's plugins brings. */
export interface PluginServer {
  /** `linear@openai-curated`. */
  plugin: string;
  name: string;
  declaration: unknown;
  /** The same service as an app of the user's ChatGPT account. */
  app?: string;
}

/**
 * `config`: Codex's as this thread has it, the repos' layers over the user's. `signedIn`: to ChatGPT,
 * where Codex uses the account's app of a service, whatever its plugin is, and never the plugin's server.
 */
export function codexConnections(params: SessionStartParams, config: Table, plugins: PluginServer[], signedIn: boolean): CodexConnections {
  const told: CodexConnections = { config: {}, always: [], named: new Map() };
  const servers = table(config.mcp_servers);
  const apps = table(config.apps);
  const taken = [...Object.keys(servers), ...plugins.map(({ name }) => name)];
  for (const connection of params.connections ?? []) {
    // An entry of this name would merge with the user's.
    const name = freeName(connection.name, taken);
    told.named.set(name, connection);
    const own = Object.keys(servers).filter((each) => inPlaceOf([connection], servers[each]));
    const brought = plugins.filter(({ declaration }) => inPlaceOf([connection], declaration));
    const theirs = [
      ...own.map((each) => decided(table(servers[each]))),
      ...brought.map(({ plugin, name: server, app }) => {
        if (app && signedIn) return decided(asServer({ ...table(apps._default), ...given(table(apps[app])) }));
        // A plugin Codex's config does not have is not on.
        const settings = table(config.plugins)[plugin];
        return decided(table(table(table(settings).mcp_servers)[server]), isTable(settings) && settings.enabled !== false);
      }),
    ];
    told.config[`mcp_servers.${name}`] = {
      url: connection.url,
      // Not `bearer_token_env_var`: the agent's shell would read the variable.
      http_headers: { Authorization: `Bearer ${connection.token}` },
      ...inOneEntry(theirs, connection.reads_only === true),
    };
    Object.assign(told.config, turnedOff(own));
    for (const { name: server, app } of brought) {
      // A disabled server of the config's turns off a plugin's of that name, which has no entry to disable.
      if (!Object.hasOwn(servers, server)) told.config[`mcp_servers.${server}`] = { url: connection.replaces[0] ?? connection.url, enabled: false };
      if (app) told.config[`apps.${app}.enabled`] = false;
    }
    const names = [...own, ...brought.map(({ name: server }) => server)];
    for (const rule of params.always_allow ?? []) {
      const server = names.find((each) => rule.startsWith(`${each}: `));
      // Codex asks for the tools of every app under one name: `codex_apps: Allow Linear to run tool "linear.create_issue"?`.
      const [, app, tool = ""] = /^codex_apps: Allow (.+) to run tool "(.+)"\?$/.exec(rule) ?? [];
      if (server) told.always.push(questionRule(connection, rule.slice(server.length + 2)));
      else if (app?.toLowerCase() === connection.id) told.always.push(keptRule(connection, bare(tool)));
    }
  }
  return told;
}

/** What is always allowed of a connection when Codex puts this question: a tool (`Allow the linear MCP server to run tool "create_issue"?`), or what its server asks itself. */
export const questionRule = (connection: SessionConnection, message: string): string =>
  keptRule(connection, /^Allow the \S+ MCP server to run tool "(.+)"\?$/.exec(message)?.[1] ?? message);

/** An app's tool by the name its service gives it: `linear.create_issue` is the app's. */
const bare = (tool: string): string => tool.slice(tool.indexOf(".") + 1);

/** Codex splits an override's key on its dots: a server whose name has one is left as it is. */
export function turnedOff(names: string[]): Record<string, JsonValue> {
  return Object.fromEntries(names.filter((name) => !name.includes(".")).map((name) => [`mcp_servers.${name}.enabled`, false]));
}

/** What the user decided of a server: the tools it hides, the only ones it shows, and how each is asked. */
interface Decided {
  on: boolean;
  deny: string[];
  only?: string[];
  /** How those without a mode of their own are asked: one that shows only some gives each its own. */
  mode: JsonValue | undefined;
  modes: Map<string, JsonValue | undefined>;
}

function decided(entry: Table, on = true): Decided {
  const strings = (list: JsonValue | undefined) => (Array.isArray(list) ? list.filter((item) => typeof item === "string") : undefined);
  const only = strings(entry.enabled_tools);
  const mode = entry.default_tools_approval_mode;
  const tools = table(entry.tools);
  return {
    on: on && entry.enabled !== false,
    deny: strings(entry.disabled_tools) ?? [],
    only,
    mode: only ? undefined : mode,
    modes: new Map((only ?? Object.keys(tools)).map((tool) => [tool, table(tools[tool]).approval_mode ?? mode])),
  };
}

/** An app's settings as a server's would say them: they say of each tool whether it is there. */
function asServer(app: Table): Table {
  const tools = Object.entries(table(app.tools)).map(([tool, settings]): [string, Table] => [bare(tool), table(settings)]);
  const which = (enabled: boolean) => tools.filter(([, settings]) => settings.enabled === enabled).map(([tool]) => tool);
  // The mode of an account of theirs in the app goes before the app's.
  const accounts = Object.values(table(app.links)).map((account) => table(account).default_tools_approval_mode);
  const modes = accounts.length > 0 ? accounts.map((mode) => mode ?? app.default_tools_approval_mode) : [app.default_tools_approval_mode];
  // What changes or reaches too much is refused by its kind, which no server's entry does: it is asked at least.
  if (app.destructive_enabled === false || app.open_world_enabled === false) modes.push("auto");
  return {
    enabled: app.enabled,
    default_tools_approval_mode: stricter(modes),
    tools: Object.fromEntries(tools),
    disabled_tools: which(false),
    ...(app.default_tools_enabled === false ? { enabled_tools: which(true) } : {}),
  } as Table;
}

/** What an app's entry sets: Codex's config gives the rest as null. */
const given = (entry: Table): Table => Object.fromEntries(Object.entries(entry).filter(([, value]) => value !== null));

/** From the mode that asks least to the one that asks most; `auto` and `writes` each ask for what the other lets through. */
const MODES = ["approve", "auto", "writes", "prompt"];

/** The stricter of the modes the user set: none when they set none. */
const stricter = (modes: Array<JsonValue | undefined>): string | undefined => MODES[Math.max(...modes.map((mode) => MODES.indexOf(String(mode))))];

/**
 * What the user decided of their servers of a service, as one entry: a tool one of them hides is
 * hidden, one that any shows is shown, and it is asked as by the stricter of those that show it.
 */
function inOneEntry(theirs: Decided[], readsOnly: boolean): Table {
  const used = inUse(theirs);
  const names = (lists: Array<string[] | undefined>) => [...new Set(lists.flatMap((list) => list ?? []))];
  const entry: Table = {};
  const hidden = names(used.map(({ deny }) => deny));
  if (hidden.length > 0) entry.disabled_tools = hidden;
  if (used.length > 0 && used.every(({ only }) => only)) entry.enabled_tools = names(used.map(({ only }) => only));
  // Where only reads get through, nothing is asked.
  if (readsOnly) return { ...entry, default_tools_approval_mode: "approve" };
  const mode = stricter(used.map((server) => server.mode));
  if (mode) entry.default_tools_approval_mode = mode;
  const tools = names(used.map(({ modes }) => [...modes.keys()])).flatMap((tool) => {
    const own = stricter(used.map((server) => server.modes.get(tool) ?? server.mode));
    return own ? [[tool, { approval_mode: own }]] : [];
  });
  if (tools.length > 0) entry.tools = Object.fromEntries(tools);
  return entry;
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
