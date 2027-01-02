// The servers Claude Code starts in a session besides those Chauffeur gives it, as the user's files
// say: for the tools Chauffeur connected, which take the place of one of them (connections.ts). Read
// when the session starts, never written.

import { join } from "node:path";
import { type ClaudeConfigContext, field, readJson } from "../../browser/user-playwright.ts";

/** A server by the name Claude Code gives it, and its declaration. */
export type NamedServer = [name: string, declaration: unknown];

export interface ClaudeServers {
  /** The user's and the folder's that are on. */
  own: NamedServer[];
  /** Those of the plugins that are on (`plugin:linear:linear`). */
  plugins: NamedServer[];
  /** The connectors of their claude.ai account that are on (`claude.ai Linear`), of which their files have the name alone. */
  connectors: string[];
  /** The names they turned off or refused: Claude Code holds back any server by one of them, whoever gives it. */
  off: string[];
  /** Whether a list says which servers alone Claude Code may use. */
  listed: boolean;
}

/** Where an organization's settings are, which hold over the user's. */
const MANAGED = process.platform === "darwin" ? "/Library/Application Support/ClaudeCode" : "/etc/claude-code";

export function claudeServers(context: ClaudeConfigContext): ClaudeServers {
  const { env, cwd } = context;
  const read = (...path: string[]) => (context.readJson ?? readJson)(join(...path));
  const home = env.CLAUDE_CONFIG_DIR ?? join(env.HOME ?? "/", ".claude");
  const state = read(env.CLAUDE_CONFIG_DIR ?? env.HOME ?? "/", ".claude.json");
  const folder = field(field(state, "projects"), cwd);
  const settings = [read(home, "settings.json"), read(cwd, ".claude", "settings.json"), read(cwd, ".claude", "settings.local.json"), read(MANAGED, "managed-settings.json")];
  const set = (key: string) => settings.map((each) => field(each, key)).filter((value) => value !== undefined);

  const refusals = set("deniedMcpServers").flat();
  const off = strings([field(folder, "disabledMcpServers"), refusals.map((refusal) => field(refusal, "serverName"))]);
  const on = ([name, declaration]: NamedServer) => !off.includes(name) && !refusals.some((refusal) => refuses(refusal, declaration));

  // Of two by one name Claude Code starts the last of these, where one they refused of the folder's file is none.
  const refused = strings([field(folder, "disabledMcpjsonServers"), set("disabledMcpjsonServers")]);
  const shared = entries(field(read(cwd, ".mcp.json"), "mcpServers")).filter(([name]) => !refused.includes(name));
  const own = new Map([...entries(field(state, "mcpServers")), ...shared, ...entries(field(folder, "mcpServers"))]);

  const plugins: Record<string, unknown> = Object.assign({}, ...set("enabledPlugins"));
  const installed = entries(field(read(home, "plugins", "installed_plugins.json"), "plugins")).filter(([id]) => plugins[id] === true);
  const brought = installed.flatMap(([id, installs]) => {
    const folders = strings([installs].flat().map((install) => field(install, "installPath")));
    const servers = folders.flatMap((path) => serversOf(read(path, ".mcp.json"), read(path, ".claude-plugin", "plugin.json")));
    return servers.map(([name, declaration]): NamedServer => [`plugin:${id.split("@")[0]}:${name}`, declaration]);
  });

  const connected = !set("disableClaudeAiConnectors").includes(true) && env.ENABLE_CLAUDEAI_MCP_SERVERS !== "false";
  return {
    own: [...own].filter(on),
    plugins: [...new Map(brought)].filter(on),
    connectors: connected ? strings(field(state, "claudeAiMcpEverConnected")).filter((name) => !off.includes(name)) : [],
    off,
    listed: set("allowedMcpServers").length > 0,
  };
}

/** A plugin's servers: in its `.mcp.json`, with a table of them or not, and in its manifest. */
const serversOf = (file: unknown, manifest: unknown): NamedServer[] => [...entries(field(file, "mcpServers") ?? file), ...entries(field(manifest, "mcpServers"))];

/** Whether a refusal of theirs is of this server by its address, where `*` is any text, or by its exact command. Its name is read apart. */
function refuses(refusal: unknown, declaration: unknown): boolean {
  const [address, url] = [field(refusal, "serverUrl"), field(declaration, "url")];
  if (typeof address === "string" && typeof url === "string") {
    return new RegExp(`^${address.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replaceAll("*", ".*")}$`, "i").test(url);
  }
  return Bun.deepEquals(field(refusal, "serverCommand"), commandOf(declaration) ?? null);
}

/** The command and arguments that start a server, for one that is a program. */
export function commandOf(declaration: unknown): [string, ...string[]] | undefined {
  const [program, args] = [field(declaration, "command"), field(declaration, "args")];
  return typeof program === "string" ? [program, ...(Array.isArray(args) ? args.map(String) : [])] : undefined;
}

/** Reads each file once, for all that looks into them while a session starts. */
export function readOnce(read = readJson): (path: string) => unknown {
  const files = new Map<string, unknown>();
  return (path) => {
    if (!files.has(path)) files.set(path, read(path));
    return files.get(path);
  };
}

const entries = (table: unknown): NamedServer[] => Object.entries(Object(table));

/** The strings of a list, and of the lists in it. */
const strings = (list: unknown): string[] => [list].flat(3).filter((item) => typeof item === "string");
