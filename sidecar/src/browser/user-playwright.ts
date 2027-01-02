// The user's own Playwright MCP servers, which a chat given Chauffeur's browser does not start
// (docs/adr/shared-browser-for-agents.md): an agent never pays for two browsers, nor sees two sets
// of browser tools. Their files are only read, never written: the servers are left out of the
// session itself (Claude Code's `deniedMcpServers` and `enabledPlugins` as flag settings, Codex's
// `mcp_servers.<name>.enabled = false` as the thread's config, Vibe's `VIBE_MCP_SERVERS` in the
// session's environment), so the user's configuration stays whole outside Chauffeur.

import { type ClaudeConfigContext, claudeServers, entries, field, userSettings } from "../agents/claude/user-config.ts";
import { type VibeConfigContext, withoutServers } from "../agents/vibe/user-config.ts";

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

/**
 * The user's Playwright servers as Claude Code would start them in this session, and the enabled
 * plugins of the user's settings that bring one.
 */
export function claudePlaywright(context: ClaudeConfigContext): ClaudePlaywright {
  const servers = claudeServers(context).filter(([name, declaration]) => isPlaywrightServer(name, declaration));
  const plugins = entries(field(userSettings(context), "enabledPlugins")).filter(([id, on]) => on === true && /^playwright@/i.test(id));
  return { servers: [...new Set(servers.map(([name]) => name))], plugins: plugins.map(([id]) => id) };
}

/** Vibe's environment for a session given Chauffeur's browser: the user's Playwright servers turned off. */
export function vibePlaywrightEnv(context: VibeConfigContext): Record<string, string> {
  return withoutServers(context, (server) => isPlaywrightServer(server.name, server));
}
