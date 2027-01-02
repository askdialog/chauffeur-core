// The user's own Claude Code configuration as it holds for a session, for what Chauffeur leaves out
// of it or carries over (browser/user-playwright.ts, connections.ts). Read when the session starts,
// never written.

import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { Decisions } from "../connections.ts";

export interface ClaudeConfigContext {
  env: Record<string, string | undefined>;
  /** The session's folder. */
  cwd: string;
  /** The workspace's repos, whose `.mcp.json` Claude Code reads. */
  directories: string[];
  /** Overridable in tests; undefined when the file is missing or unreadable. */
  readJson?: (path: string) => unknown;
}

/** A server by the name Claude Code gives it, and its declaration. */
export type NamedServer = [name: string, declaration: unknown];

/** `~/.claude.json`: the user's servers, and what Claude Code remembers of each folder. */
export function claudeState(context: ClaudeConfigContext): unknown {
  const folder = context.env.CLAUDE_CONFIG_DIR ?? context.env.HOME;
  return folder ? read(context, join(folder, ".claude.json")) : undefined;
}

/** What Claude Code remembers of the session's folder: its local servers, what the user answered of it. */
function folderState(context: ClaudeConfigContext): unknown {
  return field(field(claudeState(context), "projects"), context.cwd);
}

/** The user's own `settings.json`. */
export function userSettings(context: ClaudeConfigContext): unknown {
  const folder = configFolder(context);
  return folder ? read(context, join(folder, "settings.json")) : undefined;
}

/**
 * The servers Claude Code would start in this session: the user's, the local ones of the session's
 * folder, those of the `.mcp.json` of the folder and of each repo, but the ones the user refused.
 */
export function claudeServers(context: ClaudeConfigContext): NamedServer[] {
  const own = [claudeState(context), folderState(context)];
  const shared = [context.cwd, ...context.directories].map((dir) => read(context, join(dir, ".mcp.json")));
  const refused = [folderState(context), ...folderSettings(context)].flatMap((each) => strings(field(each, "disabledMcpjsonServers")));
  const declared = (files: unknown[]) => files.flatMap((file) => entries(field(file, "mcpServers")));
  return [...declared(own), ...declared(shared).filter(([name]) => !refused.includes(name))];
}

/** The servers of the plugins the user installed (`plugin:linear:linear`), on in this folder or not: those of the plugins `which` picks. */
export function claudePluginServers(context: ClaudeConfigContext, which: (id: string) => boolean = () => true): NamedServer[] {
  const folder = configFolder(context);
  const installed = folder && field(read(context, join(folder, "plugins", "installed_plugins.json")), "plugins");
  return entries(installed).filter(([id]) => which(id)).flatMap(([id, installs]) =>
    [installs].flat().flatMap((install) => {
      const path = field(install, "installPath");
      if (typeof path !== "string") return [];
      const file = read(context, join(path, ".mcp.json"));
      const manifest = read(context, join(path, ".claude-plugin", "plugin.json"));
      return [field(file, "mcpServers") ?? file, field(manifest, "mcpServers")]
        .flatMap(entries)
        .map(([name, declaration]): NamedServer => [`plugin:${id.split("@")[0]}:${name}`, declaration]);
    }),
  );
}

/**
 * The servers the user turned off, by the name of each: in this folder, in their settings, or with
 * the plugin that brings it. Claude Code holds any server of such a name back, whoever gives it.
 */
export function claudeServersOff(context: ClaudeConfigContext): string[] {
  const settings = folderSettings(context);
  const refused = settings.flatMap((each) => [field(each, "deniedMcpServers")].flat().map((server) => field(server, "serverName")));
  const plugins: Record<string, unknown> = Object.assign({}, ...settings.map((each) => field(each, "enabledPlugins")));
  return [
    ...strings(field(folderState(context), "disabledMcpServers")),
    ...strings(refused),
    ...claudePluginServers(context, (id) => plugins[id] !== true).map(([name]) => name),
  ];
}

/** The only servers Claude Code may use, as the user's settings or the folder's list them; undefined when none does. */
export function claudeServersAllowed(context: ClaudeConfigContext): unknown[] | undefined {
  const lists = folderSettings(context).map((settings) => field(settings, "allowedMcpServers")).filter(Array.isArray);
  return lists.length > 0 ? lists.flat() : undefined;
}

/**
 * The permission rules of the user's settings that hold in this session: their own, the folder's and
 * the folder's local ones, where Always allow adds its own. As in Claude Code, a folder's shared
 * settings only allow once the user trusted the folder; what they ask or refuse holds at once.
 */
export function claudeRules(context: ClaudeConfigContext): Decisions {
  const all = folderSettings(context);
  const trusted = field(folderState(context), "hasTrustDialogAccepted") === true;
  const rules = (kind: keyof Decisions, files: unknown[]) => files.flatMap((settings) => strings(field(field(settings, "permissions"), kind)));
  return { allow: rules("allow", trusted ? all : [all[0], all[2]]), ask: rules("ask", all), deny: rules("deny", all) };
}

/** The settings that hold in the session's folder, the last ranking highest: the user's own, the folder's shared ones, its local ones. */
function folderSettings(context: ClaudeConfigContext): [user: unknown, shared: unknown, local: unknown] {
  const folder = join(context.cwd, ".claude");
  return [userSettings(context), read(context, join(folder, "settings.json")), read(context, join(folder, "settings.local.json"))];
}

function configFolder({ env }: ClaudeConfigContext): string | undefined {
  return env.CLAUDE_CONFIG_DIR ?? (env.HOME ? join(env.HOME, ".claude") : undefined);
}

export function field(node: unknown, key: string): unknown {
  return node && typeof node === "object" && Object.hasOwn(node, key) ? (node as Record<string, unknown>)[key] : undefined;
}

export function entries(table: unknown): Array<[string, unknown]> {
  return table && typeof table === "object" && !Array.isArray(table) ? Object.entries(table) : [];
}

const strings = (list: unknown): string[] => (Array.isArray(list) ? list.filter((item) => typeof item === "string") : []);

function read(context: ClaudeConfigContext, path: string): unknown {
  if (context.readJson) return context.readJson(path);
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return undefined;
  }
}
