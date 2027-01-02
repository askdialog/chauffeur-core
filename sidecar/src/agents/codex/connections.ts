// What a Codex thread is told of the tools connected once for every agent (../connections.ts), in
// config of this thread alone. Codex keeps no rules: a server's entry says itself which of its tools
// there are and which are asked, and a hook knows them by its name. So the connection's server is
// the user's entry, with another address and another key: the rest of it is as they wrote it.

import { join } from "node:path";
import { readJson } from "../../browser/user-playwright.ts";
import type { Logger } from "../../log.ts";
import type { JsonValue, SessionConnection, SessionStartParams } from "../../protocol.ts";
import { keptRule, limitOf, nameFor, reaches, type Theirs } from "../connections.ts";
import type { HookEventName } from "./generated/v2/HookEventName.ts";
import type { HookMetadata } from "./generated/v2/HookMetadata.ts";
import { isTable, type Table } from "./repo-config.ts";

export interface CodexConnections {
  config: Record<string, JsonValue>;
  /** The connection of each server, by the name it goes by in this thread. */
  named: Map<string, SessionConnection>;
}

/** What the user has in this Codex. */
export interface CodexUser {
  /** Codex's config as this thread has it, the repos' layers over theirs. */
  config: Table;
  plugins: PluginServer[];
  /**
   * The hooks there are, when they signed in to ChatGPT: Codex then uses the account's app of a
   * service, whatever its plugin is, and never the plugin's server.
   */
  hooks?: HookMetadata[];
}

/** A server one of their plugins brings. */
export interface PluginServer {
  /** `linear@openai-curated`. */
  plugin: string;
  name: string;
  declaration: unknown;
  /** The same service as an app of their ChatGPT account. */
  app?: string;
}

/** What of their entry holds with another address and key, as Codex adds the one to the other: all that does not say how they sign in. */
const KEPT = /^(?!.*(auth|token|scope|header))/;

/** One of their servers, with the settings their config has apart when a plugin brings it. */
interface Way extends Theirs {
  settings?: Table;
}

export function codexConnections(params: SessionStartParams, user: CodexUser, log: Logger): CodexConnections {
  const told: CodexConnections = { config: {}, named: new Map() };
  const servers = table(user.config.mcp_servers);
  for (const connection of params.connections ?? []) {
    const apps = user.hooks === undefined ? [] : user.plugins.flatMap(({ declaration, app }) => (app && reaches(connection, declaration) ? app : []));
    const ways = waysTo(connection, user);
    if (apps.some((app) => decidedOf(app, connection, user, params.always_allow))) ways.push({ unlike: "they decided something of the app of their ChatGPT account" });
    const { settings = {}, name: own } = ways[0] ?? {};
    const taken = [...Object.keys(servers), ...user.plugins.map(({ name }) => name)].filter((name) => name !== own);
    const name = nameFor(connection, ways, taken, log);
    if (!name) continue;
    told.named.set(name, connection);
    const theirs = table(servers[name]);
    // As they wrote it: Codex would send a header of another case beside theirs.
    const header = Object.keys(table(theirs.http_headers)).find((key) => key.toLowerCase() === "authorization") ?? "Authorization";
    const entry: Table = {
      ...Object.fromEntries(Object.entries(settings).filter(([, value]) => value !== null)),
      url: connection.url,
      // Not `bearer_token_env_var`: the agent's shell would read the variable.
      http_headers: { [header]: `Bearer ${connection.token}` },
      ...(connection.reads_only ? unasked(theirs.tools ?? settings.tools) : {}),
    };
    for (const [key, value] of Object.entries(entry)) told.config[`mcp_servers.${name}.${key}`] = value;
    for (const app of apps) told.config[`apps.${app}.enabled`] = false;
  }
  return told;
}

/** Their servers of a service that are on. */
function waysTo(connection: SessionConnection, { config, plugins, hooks }: CodexUser): Way[] {
  const servers = table(config.mcp_servers);
  const own = Object.entries(servers).filter(([, entry]) => isOn(entry) && reaches(connection, entry));
  return [
    ...own.map(([name, entry]): Way => ({ name, unlike: fixed(name, table(entry)) ?? limitOf(connection, entry, KEPT) })),
    ...plugins.flatMap(({ plugin, name, declaration, app }): Way[] => {
      const on = table(config.plugins)[plugin];
      const settings = table(table(table(on).mcp_servers)[name]);
      // A plugin their config does not have is not on, and a server of the config's hides a plugin's of that name.
      const shown = isTable(on) && isOn(on) && isOn(settings) && !Object.hasOwn(servers, name) && !(app && hooks !== undefined);
      return shown && reaches(connection, declaration) ? [{ name, settings, unlike: limitOf(connection, declaration) }] : [];
    }),
  ];
}

/**
 * Whether they decided anything of an app that is on. Its tools go by names no server can take
 * (`mcp__codex_apps__linear__create_issue`): one of which they decided nothing is turned off in the
 * thread and no more is said of it.
 */
function decidedOf(app: string, { id }: SessionConnection, { config, hooks = [] }: CodexUser, always: string[] = []): boolean {
  const [every, one] = [table(table(config.apps)._default), table(table(config.apps)[app])];
  if ((one.enabled ?? every.enabled) === false) return false;
  const set = [every, one].flatMap((settings) => Object.values(settings)).some((value) => value !== null && value !== true);
  return set || hooks.some(mayWatchApps) || always.some((rule) => rule.toLowerCase().startsWith(`codex_apps: allow ${id} `));
}

/** What a hook can be for other than a tool. */
const NO_TOOL: HookEventName[] = ["sessionStart", "sessionEnd", "userPromptSubmit", "subagentStart", "subagentStop", "preCompact", "postCompact", "stop", "interrupt"];

/** Whether a hook of theirs may be for an app's tools: any but one for something else, or for tools it names one by one (`Bash|apply_patch`), none of them an app's. */
const mayWatchApps = ({ source, enabled, eventName, matcher }: HookMetadata): boolean =>
  source !== "sessionFlags" && enabled && !NO_TOOL.includes(eventName) && !/^(?!.*codex_apps)[\w|]+$/.test(matcher ?? "");

/** Why the thread's config could not turn an entry of theirs into the connection's: Codex adds the one to the other, and splits a key on its dots. */
function fixed(name: string, { url }: Table): string | undefined {
  if (typeof url !== "string") return "it is a program, and Codex keeps it one";
  return name.includes(".") ? "its name has a dot" : undefined;
}

/** Where only reads get through, nothing is asked: Codex would refuse there what it may not ask. */
const unasked = (tools: JsonValue | undefined): Table => ({
  default_tools_approval_mode: "approve",
  tools: Object.fromEntries(Object.keys(table(tools)).map((tool) => [tool, { approval_mode: "approve" }])),
});

/** What is always allowed of a connection when Codex puts this question: a tool (`Allow the linear MCP server to run tool "create_issue"?`), or what its server asks itself. */
export const questionRule = (connection: SessionConnection, message: string): string =>
  keptRule(connection, /^Allow the \S+ MCP server to run tool "(.+)"\?$/.exec(message)?.[1] ?? message);

/** The servers of the plugins Codex keeps (`$CODEX_HOME/plugins/cache/<marketplace>/<plugin>/<version>`), on or off. */
export function pluginServers(env: Record<string, string | undefined>): PluginServer[] {
  const cache = join(env.CODEX_HOME ?? join(env.HOME ?? "/", ".codex"), "plugins", "cache");
  let files: string[];
  try {
    files = [...new Bun.Glob("*/*/*/.mcp.json").scanSync({ cwd: cache, dot: true })];
  } catch {
    return [];
  }
  const read = (...path: string[]) => table(readJson(join(cache, ...path)) as JsonValue | undefined);
  const found = files.flatMap((file) => {
    const [marketplace, plugin, version] = file.split("/") as [string, string, string];
    const declared = read(file);
    const apps = table(read(marketplace, plugin, version, ".app.json").apps);
    return Object.entries(isTable(declared.mcpServers) ? declared.mcpServers : declared).map(([name, declaration]): PluginServer => {
      const app = table(apps[name]).id;
      return { plugin: `${plugin}@${marketplace}`, name, declaration, ...(typeof app === "string" ? { app } : {}) };
    });
  });
  // Codex may keep several versions of one.
  return [...new Map(found.map((each) => [`${each.plugin} ${each.name}`, each])).values()];
}

const isOn = (entry: JsonValue | undefined): boolean => table(entry).enabled !== false;

const table = (value: JsonValue | undefined): Table => (isTable(value) ? value : {});
