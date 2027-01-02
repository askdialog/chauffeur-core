// "Always allow" on a Claude permission request: the rules a chat keeps allowing from then on.
//
// Claude Code's own suggestions are not enough: it gives none in plan mode (an exploration's
// chats), where it asks for every tool that is not read-only (`decisionReasonType: "mode"`)
// whatever the session's allow rules say. So the chat keeps the rules itself, answers a call they
// cover without asking, and still hands them to Claude Code (its suggestions when it made some, a
// session rule otherwise) so that its own checks agree where they apply.

import type { PermissionUpdate } from "@anthropic-ai/claude-agent-sdk";
import { isAbsolute, resolve, sep } from "node:path";
import type { AlwaysRule, SessionConnection } from "../../protocol.ts";
import { toolRule } from "../always-rule.ts";

export interface Rule {
  toolName: string;
  ruleContent?: string;
}

/** What Always allow remembers for a call, and what it hands Claude Code. */
export interface AlwaysAllow {
  /** As this session reads them. */
  rules: Rule[];
  updatedPermissions: PermissionUpdate[];
  /** Each of them in the same order, as the chat keeps it: what it lets through, and where, for the card that asks. */
  offered: AlwaysRule[];
}

/**
 * Claude's suggested allow rules when it suggested any, handed back as they are (they may write to the
 * workspace's `.claude/settings.local.json`, as Claude Code's terminal does). Otherwise a
 * session-only rule built here: the tool (an MCP tool by its full name), or for Bash the exact
 * command, never Bash as a whole.
 *
 * Two of Claude's suggestions are dropped, as they grant more than the call allowed always:
 * - `setMode` (in default mode, `acceptEdits` for a command that writes, an edit): it would switch
 *   the whole chat to accepting every edit;
 * - `addDirectories` (a folder outside the working directories the call touches): it would make
 *   the folder a working directory, readable by every tool without asking and open to every
 *   command's path checks. The rule does not need it: Claude Code asks again for a command that
 *   touches a folder outside them whatever its rules, and the chat answers the calls its rules
 *   cover itself.
 *
 * Undefined for a command that ends with `:*`: its rule would read as a prefix.
 */
export function alwaysAllow(toolName: string, input: Record<string, unknown>, suggestions: PermissionUpdate[] | undefined): AlwaysAllow | undefined {
  const kept = (suggestions ?? []).filter((update) => update.type !== "setMode" && update.type !== "addDirectories");
  const suggested = kept.flatMap((update) =>
    update.type === "addRules" && update.behavior === "allow" ? update.rules.map((rule) => ({ ...reachOf(ofTheChat(rule)), ...keptIn(update.destination) })) : [],
  );
  if (suggested.length > 0) {
    // A chain of commands may have the same rule suggested for several: once, for the widest place.
    const widest = [...suggested].sort((a, b) => PLACES.indexOf(a.kept_in) - PLACES.indexOf(b.kept_in));
    const places = new Map(widest.map((each) => [each.rule, each]));
    const offered = [...new Set(suggested.map((each) => each.rule))].flatMap((rule) => places.get(rule) ?? []);
    return { rules: offered.map(({ rule }) => parseRule(rule)), updatedPermissions: kept, offered };
  }
  const command = typeof input.command === "string" ? input.command.trim() : "";
  const session = (rule: Rule): PermissionUpdate[] => [...kept, { type: "addRules", rules: [rule], behavior: "allow", destination: "session" }];
  if (toolName !== "Bash" || !command) return { rules: [{ toolName }], updatedPermissions: session({ toolName }), offered: [toolRule(toolName)] };
  if (command.endsWith(":*")) return undefined;
  const rule = { toolName, ruleContent: command };
  // Claude Code reads a bare `*` as anything: escaped, the rule it is given lets this command alone through.
  const escaped = { toolName, ruleContent: command.includes("*") ? command.replace(/[\\*]/g, "\\$&") : command };
  return { rules: [rule], updatedPermissions: session(escaped), offered: [{ rule: ruleText(rule), reach: "command", of: command }] };
}

/**
 * The same on a tool Chauffeur connected, whose server goes by the name of the user's own in this
 * session (connections.ts). The daemon keeps the rule for each of Claude's chats, by Chauffeur's
 * name for the tool, and forgets it once the tool is disconnected; Claude Code is given it for the
 * session only. Under their server's name, or in the workspace's settings, it would then allow theirs.
 */
export function alwaysConnected(toolName: string, server: string, connection: SessionConnection): AlwaysAllow {
  const tool = toolName.slice(`mcp__${server}__`.length);
  const rule = { toolName };
  return {
    rules: [rule],
    updatedPermissions: [{ type: "addRules", rules: [rule], behavior: "allow", destination: "session" }],
    offered: [{ rule: `mcp__${connection.name}__${tool}`, reach: "tool", of: `${tool} (${server})`, kept_in: "everywhere" }],
  };
}

/**
 * A suggested rule as the chat keeps it. A prefix is kept as `git push:*`, which Claude Code now
 * writes `git push *`: that is one command's for the chat, whose own rule it was in older chats.
 */
function ofTheChat(rule: Rule): Rule {
  const prefix = rule.toolName === "Bash" && /^([^*]*[^*\s]) \*$/.exec(rule.ruleContent ?? "")?.[1];
  return prefix ? { ...rule, ruleContent: `${prefix}:*` } : rule;
}

/** What a suggested rule lets through, as Claude Code reads it. */
function reachOf(rule: Rule): AlwaysRule {
  const { toolName, ruleContent: content } = rule;
  if (content === undefined) return toolRule(toolName);
  const text = ruleText(rule);
  if (toolName === "Bash") {
    if (content.endsWith(":*")) return { rule: text, reach: "commands", of: content.slice(0, -2) };
    return { rule: text, reach: content.replace(/\\[\\*]/g, "").includes("*") ? "pattern" : "command", of: content };
  }
  if (toolName !== "Read" || !content.startsWith("//")) return { rule: text, reach: "other", of: text };
  return content.endsWith("/**") ? { rule: text, reach: "folder", of: content.slice(1, -3) || "/" } : { rule: text, reach: "read", of: content.slice(1) };
}

/** From the chat alone to everywhere. */
const PLACES: Array<AlwaysRule["kept_in"]> = [undefined, "workspace", "everywhere"];

/** Where a rule given to these settings holds beyond the chat: Claude Code reads the workspace's in each of its chats, the user's everywhere. */
function keptIn(destination: PermissionUpdate["destination"]): Pick<AlwaysRule, "kept_in"> {
  if (destination === "userSettings") return { kept_in: "everywhere" };
  return destination === "localSettings" || destination === "projectSettings" ? { kept_in: "workspace" } : {};
}

/** A rule as Claude Code writes it in its settings: `Tool` or `Tool(content)`. */
export function ruleText(rule: Rule): string {
  return rule.ruleContent === undefined ? rule.toolName : `${rule.toolName}(${rule.ruleContent})`;
}

/**
 * Whether `rule` allows this call. Kept narrow, anything unsure is asked: a whole tool (or a whole
 * MCP server, `mcp__server`), a Bash command by its exact text or `prefix:*`, the latter never for
 * one that chains, pipes, redirects or substitutes, and reads of an absolute folder
 * (`Read(//abs/**)`, as Claude Code suggests for a file outside the working directories). Other rule
 * contents (relative paths, globs, domains, a pattern) are left to Claude Code's own matching.
 */
export function ruleCovers(rule: Rule, toolName: string, input: Record<string, unknown>): boolean {
  if (rule.ruleContent === undefined) {
    if (rule.toolName === toolName) return true;
    return isMcpServer(rule.toolName) && toolName.startsWith(`${rule.toolName}__`);
  }
  if (rule.toolName === "Read") return readCovers(rule.ruleContent, toolName, input);
  if (rule.toolName !== "Bash" || toolName !== "Bash" || typeof input.command !== "string") return false;
  const command = input.command.trim();
  const content = rule.ruleContent.trim();
  if (!content.endsWith(":*")) return command === content;
  const prefix = content.slice(0, -2).trim();
  return prefix !== "" && !SHELL_OPERATORS.test(command) && (command === prefix || command.startsWith(`${prefix} `));
}

/** A rule written as `ruleText` writes it, read back (the daemon keeps them as text). */
export function parseRule(text: string): Rule {
  const open = text.indexOf("(");
  return open > 0 && text.endsWith(")")
    ? { toolName: text.slice(0, open), ruleContent: text.slice(open + 1, -1) }
    : { toolName: text };
}

/**
 * A `Read(//abs/dir/**)` rule (or `Read(//abs/file)`) and a call of a tool that reads files
 * (Read's `file_path`, Glob's and Grep's `path`), by its absolute path once normalized, so that
 * `..` cannot leave the folder. A pattern with other wildcards is not matched here.
 */
function readCovers(content: string, toolName: string, input: Record<string, unknown>): boolean {
  if (!content.startsWith("//")) return false;
  const key = toolName === "Read" ? "file_path" : toolName === "Glob" || toolName === "Grep" ? "path" : undefined;
  const value = key ? input[key] : undefined;
  if (typeof value !== "string" || !isAbsolute(value)) return false;
  const path = resolve(value);
  const folder = content.endsWith("/**");
  const target = content.slice(1, folder ? -3 : undefined);
  if (target === "" || /[*?[\]{}]/.test(target)) return false;
  const base = resolve(target);
  if (!folder) return path === base;
  return path === base || path.startsWith(base.endsWith(sep) ? base : `${base}${sep}`);
}

/** `mcp__server` (all of a server's tools), not `mcp__server__tool`. */
function isMcpServer(name: string): boolean {
  return name.startsWith("mcp__") && !name.slice("mcp__".length).includes("__");
}

const SHELL_OPERATORS = /[;&|<>`\n\r]|\$\(/;

/** The rules a chat's Always allow answers gave, for the life of its session. */
export class AlwaysAllowed {
  private readonly rules: Rule[] = [];

  /** `earlier`: the rules allowed always in the chat's previous agent sessions. */
  constructor(earlier: string[] = []) {
    this.add(earlier.map(parseRule));
  }

  add(rules: Rule[]): void {
    for (const rule of rules) {
      if (!this.rules.some((r) => r.toolName === rule.toolName && r.ruleContent === rule.ruleContent)) this.rules.push(rule);
    }
  }

  /** The remembered rule that allows this call, if any. */
  covering(toolName: string, input: Record<string, unknown>): Rule | undefined {
    return this.rules.find((rule) => ruleCovers(rule, toolName, input));
  }
}
