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
  /**
   * Every name there is: of all these, even off or refused, and those they turned off or refused.
   * Another server that took one would be held back by it, or be allowed what theirs was.
   */
  names: string[];
  /** The addresses they refuse a server at, as they wrote them. */
  refused: string[];
  /** Whether a list says which servers alone Claude Code may use: theirs, or a file of their organization's. */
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
  const on = ([name, declaration]: NamedServer) => !off.includes(name) && !refusals.some((refusal) => Bun.deepEquals(field(refusal, "serverCommand"), commandOf(declaration) ?? null));

  // Of two by one name Claude Code starts the last of these, where one they said no to in the folder's file is none.
  const unwanted = strings([field(folder, "disabledMcpjsonServers"), set("disabledMcpjsonServers")]);
  const shared = entries(field(read(cwd, ".mcp.json"), "mcpServers"));
  const own = new Map([...entries(field(state, "mcpServers")), ...shared.filter(([name]) => !unwanted.includes(name)), ...entries(field(folder, "mcpServers"))]);

  const plugins: Record<string, unknown> = Object.assign({}, ...set("enabledPlugins"));
  const installed = entries(field(read(home, "plugins", "installed_plugins.json"), "plugins")).filter(([id]) => plugins[id] === true);
  const brought = installed.flatMap(([id, installs]) => {
    const folders = strings([installs].flat().map((install) => field(install, "installPath")));
    const servers = folders.flatMap((path) => serversOf(read(path, ".mcp.json"), read(path, ".claude-plugin", "plugin.json")));
    return servers.map(([name, declaration]): NamedServer => [`plugin:${id.split("@")[0]}:${name}`, declaration]);
  });

  const connectors = strings(field(state, "claudeAiMcpEverConnected"));
  const connected = !set("disableClaudeAiConnectors").includes(true) && env.ENABLE_CLAUDEAI_MCP_SERVERS !== "false";
  return {
    own: [...own].filter(on),
    plugins: [...new Map(brought)].filter(on),
    connectors: connected ? connectors.filter((name) => !off.includes(name)) : [],
    names: [...[...own, ...shared, ...brought].map(([name]) => name), ...connectors, ...off],
    refused: strings(refusals.map((refusal) => field(refusal, "serverUrl"))),
    listed: set("allowedMcpServers").length > 0 || read(MANAGED, "managed-mcp.json") !== undefined,
  };
}

/** A plugin's servers: in its `.mcp.json`, with a table of them or not, and in its manifest. */
const serversOf = (file: unknown, manifest: unknown): NamedServer[] => [...entries(field(file, "mcpServers") ?? file), ...entries(field(manifest, "mcpServers"))];

/**
 * Whether a refusal by address may be of this one: of its scheme and host, where `*` and a variable
 * are any text, and of no other port (https's, where the address says none). What the rest of it
 * covers, Claude Code alone can tell.
 */
export function mayRefuse(refusal: string, address: string): boolean {
  const { protocol, hostname, port } = new URL(address);
  const [, scheme = "*", host = ""] = /^(?:([^/]*):\/\/)?([^/?#]*)/.exec(refusal.replace(/\$\{[^}]*\}/g, "*")) ?? [];
  const pattern = `${scheme}://${host}`.replace(/[^\w*]/g, "\\$&").replaceAll("*", ".*");
  return new RegExp(`^${pattern}(:\\d+)?$`, "i").test(`${protocol}//${hostname}:${port || 443}`);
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
