// The user's own Vibe configuration as it holds for a session, for what Chauffeur leaves out of it
// or carries over (browser/user-playwright.ts, connections.ts). Their files are only read: what
// changes goes in the session's environment (`VIBE_MCP_SERVERS`…), which Vibe ranks above them.

import { readFileSync } from "node:fs";
import { join } from "node:path";

export interface VibeConfigContext {
  env: Record<string, string | undefined>;
  /** The session's folder: of a repo it is given beside, Vibe reads no settings. */
  cwd: string;
  /** Overridable in tests; undefined when the file is missing or unreadable. */
  readToml?: (path: string) => unknown;
}

type Table = Record<string, unknown>;

/** What Vibe reads one of its settings from, the last to give it ranking highest: the user's file, the folder's, its environment. */
export function vibeSetting(context: VibeConfigContext, key: string): unknown[] {
  const home = context.env.VIBE_HOME ?? (context.env.HOME ? join(context.env.HOME, ".vibe") : undefined);
  const files = [home && join(home, "config.toml"), join(context.cwd, ".vibe", "config.toml")];
  return [...files.map((file) => file && table(read(context, file))[key]), environment(context, key)].filter((value) => value !== undefined);
}

/** Its servers, or the connectors of the user's Mistral account it has settings for: of two by one name, the last place's replaces the other. */
export function byName(context: VibeConfigContext, key: "mcp_servers" | "connectors"): Array<Table & { name: string }> {
  return [...new Map(vibeSetting(context, key).flatMap(named).map((entry) => [entry.name, entry])).values()];
}

/**
 * `VIBE_MCP_SERVERS` with the servers `leftOut` picks turned off: a disabled copy of each, without
 * its credentials. Vibe never starts a disabled one. Nothing when there is none to turn off.
 */
export function withoutServers(context: VibeConfigContext, leftOut: (server: Table & { name: string }) => boolean): Record<string, string> {
  const servers = byName(context, "mcp_servers").filter(leftOut);
  if (servers.length === 0) return {};
  const off = new Map(
    servers.map(({ name, transport, url, command, args }) => [name, { name, transport, url, command, args, disabled: true }]),
  );
  const kept = named(environment(context, "mcp_servers")).filter(({ name }) => !off.has(name));
  return { VIBE_MCP_SERVERS: JSON.stringify([...kept, ...off.values()]) };
}

/** The entries of a list of Vibe's that have a name, as its servers and connectors do. */
export function named(list: unknown): Array<Table & { name: string }> {
  return (Array.isArray(list) ? list : []).filter((entry): entry is Table & { name: string } => typeof table(entry).name === "string");
}

export const table = (value: unknown): Table => (value && typeof value === "object" && !Array.isArray(value) ? (value as Table) : {});

/** The setting as the session's environment already gives it, in JSON. */
export function environment(context: VibeConfigContext, key: string): unknown {
  try {
    return JSON.parse(context.env[`VIBE_${key.toUpperCase()}`] ?? "");
  } catch {
    return undefined;
  }
}

function read(context: VibeConfigContext, path: string): unknown {
  if (context.readToml) return context.readToml(path);
  try {
    return Bun.TOML.parse(readFileSync(path, "utf8"));
  } catch {
    return undefined;
  }
}
