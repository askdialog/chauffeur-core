// The user's own Playwright MCP servers, which a chat given Chauffeur's browser does not start
// (docs/adr/shared-browser-for-agents.md): an agent never pays for two browsers, nor sees two sets
// of browser tools. Their files are only read, never written: the servers are left out of the
// session itself (Claude Code's `deniedMcpServers` and `enabledPlugins` as flag settings, Codex's
// `mcp_servers.<name>.enabled = false` as the thread's config, Vibe's `VIBE_MCP_SERVERS` in the
// session's environment), so the user's configuration stays whole outside Chauffeur.

import { readFileSync } from "node:fs";
import { join } from "node:path";

/** A server that runs Playwright MCP: named so, or whose command or URL names its package. */
export function isPlaywrightServer(name: string, declaration?: unknown): boolean {
  if (/playwright/i.test(name)) return true;
  if (declaration === undefined) return false;
  return /@playwright\/mcp|mcp-server-playwright|playwright-mcp/i.test(JSON.stringify(declaration) ?? "");
}

/** The Playwright servers among a `mcpServers` (or Codex `mcp_servers`) table. */
export function playwrightServers(table: unknown): string[] {
  if (!table || typeof table !== "object" || Array.isArray(table)) return [];
  return Object.entries(table as Record<string, unknown>)
    .filter(([name, declaration]) => isPlaywrightServer(name, declaration))
    .map(([name]) => name);
}

export interface ClaudePlaywright {
  /** Server names, as Claude Code's `deniedMcpServers` takes them. */
  servers: string[];
  /** Enabled plugins that bring Playwright MCP (`playwright@claude-plugins-official`). */
  plugins: string[];
}

export interface ClaudeConfigContext {
  env: Record<string, string | undefined>;
  /** The session's folder. */
  cwd: string;
  /** The workspace's repos, whose `.mcp.json` Claude Code reads. */
  directories: string[];
  /** Overridable in tests; undefined when the file is missing or unreadable. */
  readJson?: (path: string) => unknown;
}

/**
 * The user's Playwright servers as Claude Code would start them in this session: from
 * `~/.claude.json` (or `$CLAUDE_CONFIG_DIR`'s), its user servers and the local ones of the
 * session's folder; from the `.mcp.json` of the folder and of each repo; and the enabled plugins
 * of the user's settings that bring one.
 */
export function claudePlaywright(context: ClaudeConfigContext): ClaudePlaywright {
  const read = context.readJson ?? readJson;
  const servers = new Set<string>();
  const add = (table: unknown) => playwrightServers(table).forEach((name) => servers.add(name));
  const configDir = context.env.CLAUDE_CONFIG_DIR;
  const home = context.env.HOME;
  const state = configDir ?? home ? read(join(configDir ?? home ?? "", ".claude.json")) : undefined;
  add(field(state, "mcpServers"));
  add(field(field(field(state, "projects"), context.cwd), "mcpServers"));
  for (const dir of [context.cwd, ...context.directories]) add(field(read(join(dir, ".mcp.json")), "mcpServers"));
  const settingsDir = configDir ?? (home ? join(home, ".claude") : undefined);
  const enabled = settingsDir ? field(read(join(settingsDir, "settings.json")), "enabledPlugins") : undefined;
  const plugins =
    enabled && typeof enabled === "object"
      ? Object.entries(enabled as Record<string, unknown>)
          .filter(([id, on]) => on === true && /^playwright@/i.test(id))
          .map(([id]) => id)
      : [];
  return { servers: [...servers], plugins };
}

export function field(node: unknown, key: string): unknown {
  return node && typeof node === "object" && Object.hasOwn(node, key) ? (node as Record<string, unknown>)[key] : undefined;
}

export function readJson(path: string): unknown {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return undefined;
  }
}

/**
 * Vibe's environment for a session given Chauffeur's browser: `VIBE_MCP_SERVERS` holding a disabled
 * copy of each Playwright server of the user's config (`$VIBE_HOME/config.toml`, else
 * `~/.vibe/config.toml`) and of the folder's and repos' `.vibe/config.toml`. Vibe's environment
 * ranks above those files and merges servers by name, and never starts a disabled one. A
 * `VIBE_MCP_SERVERS` the user set already is kept, its Playwright servers disabled too. None when
 * there is nothing to turn off.
 */
export function vibePlaywrightEnv(context: ClaudeConfigContext & { readToml?: (path: string) => unknown }): Record<string, string> {
  const read = context.readToml ?? readToml;
  const servers = new Map<string, Record<string, unknown>>();
  const add = (list: unknown) => {
    if (!Array.isArray(list)) return;
    for (const entry of list) {
      if (!entry || typeof entry !== "object") continue;
      const server = entry as Record<string, unknown>;
      if (typeof server.name === "string" && isPlaywrightServer(server.name, server)) servers.set(server.name, { ...server, disabled: true });
    }
  };
  const home = context.env.VIBE_HOME ?? (context.env.HOME ? join(context.env.HOME, ".vibe") : undefined);
  if (home) add(field(read(join(home, "config.toml")), "mcp_servers"));
  for (const dir of [context.cwd, ...context.directories]) add(field(read(join(dir, ".vibe", "config.toml")), "mcp_servers"));
  let own: unknown[] = [];
  try {
    own = context.env.VIBE_MCP_SERVERS ? (JSON.parse(context.env.VIBE_MCP_SERVERS) as unknown[]) : [];
  } catch {
    own = [];
  }
  add(own);
  if (servers.size === 0) return {};
  const kept = (Array.isArray(own) ? own : []).filter(
    (entry) => !(entry && typeof entry === "object" && servers.has(String((entry as Record<string, unknown>).name))),
  );
  return { VIBE_MCP_SERVERS: JSON.stringify([...kept, ...servers.values()]) };
}

export function readToml(path: string): unknown {
  try {
    return Bun.TOML.parse(readFileSync(path, "utf8"));
  } catch {
    return undefined;
  }
}
