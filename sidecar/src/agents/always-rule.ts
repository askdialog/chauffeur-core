// What Always allow on a permission request would let through, for the card that asks. Said by the
// agent's adapter that keeps the rule: only it knows how the rule reads (`Bash(ls *)` is every `ls`
// for Claude Code, that very command for Vibe).

import type { AlwaysRule } from "../protocol.ts";

/** Every use of a tool, or every tool of an MCP server (`mcp__server`). */
export function toolRule(name: string): AlwaysRule {
  const [, server, tool] = /^mcp__(.+?)(?:__(.+))?$/.exec(name) ?? [];
  if (!server) return { rule: name, reach: "tool", of: name };
  return tool ? { rule: name, reach: "tool", of: `${tool} (${server})` } : { rule: name, reach: "server", of: server };
}
