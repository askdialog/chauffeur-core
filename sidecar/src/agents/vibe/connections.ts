// What a Vibe session is told of the tools connected once for every agent (../connections.ts): their
// servers, each in the place of the user's own by taking its name. Vibe ranks what it is given for a
// session above its files and merges servers by their name, so theirs is not started, and their
// permissions, their lists of tools, their expressions and their hooks name the one there now.

import { join } from "node:path";
import { readToml } from "../../browser/user-playwright.ts";
import type { Logger } from "../../log.ts";
import type { SessionConnection, SessionStartParams } from "../../protocol.ts";
import type { McpServerSpec } from "../acp/protocol.ts";
import { limitOf, nameFor, reaches, type Theirs } from "../connections.ts";

export interface VibeConnections {
  servers: McpServerSpec[];
  env: Record<string, string>;
  /** The connection of each server, by the name it goes by in this session. */
  named: Map<string, SessionConnection>;
}

interface VibeConfigContext {
  env: Record<string, string | undefined>;
  /** The session's folder: of a repo it is given beside, Vibe reads no settings. */
  cwd: string;
}

/** What of their entry the one in its place has as well, or was for their sign-in. */
const KEPT = /^(disabled|disabled_tools|startup_timeout_sec|api_key_\w+|client_\w+|redirect_port)$/;

/** An entry of Vibe's `mcp_servers` or `connectors`. */
type Entry = Record<string, unknown> & { name: string };

export function vibeConnections(params: SessionStartParams, context: VibeConfigContext, log: Logger): VibeConnections {
  const told: VibeConnections = { servers: [], env: {}, named: new Map() };
  const connections = params.connections ?? [];
  if (connections.length === 0) return told;
  const servers = entriesOf(context, "mcp_servers");
  const connectors = entriesOf(context, "connectors");
  const hidden: string[] = [];
  for (const connection of connections) {
    const own = servers.filter((server) => server.disabled !== true && reaches(connection, server));
    const account = connectors.filter(({ name, disabled }) => disabled !== true && name.toLowerCase() === connection.id);
    const theirs: Theirs[] = [
      ...own.map((server) => ({ name: server.name, unlike: unlike(connection, server) })),
      ...account.map(() => ({ unlike: "it is a connector of their Mistral account, whose tools go by names no server has" })),
    ];
    const others = servers.filter((server) => !own.includes(server)).map((server) => server.name);
    const name = nameFor(connection, theirs, others, log);
    if (!name) continue;
    told.named.set(name, connection);
    told.servers.push({ type: "http", name, url: connection.url, headers: [{ name: "Authorization", value: `Bearer ${connection.token}` }] });
    // What their entry hides goes with it, unlike the lists, which read a name as an identifier.
    hidden.push(...own.flatMap((server) => strings(server.disabled_tools)).map((tool) => identifier(`${name}_${tool}`)));
  }
  if (hidden.length > 0) told.env.VIBE_DISABLED_TOOLS = JSON.stringify([...strings(environment(context, "disabled_tools")), ...hidden]);
  return told;
}

/** Why Chauffeur's would not be this server of theirs to the letter. */
function unlike(connection: SessionConnection, { auth, ...server }: Entry): string | undefined {
  // Vibe merges by the name as written, then writes it its way: it would refuse to start on two that became one.
  if (!/^[A-Za-z0-9]([\w-]*[A-Za-z0-9])?$/.test(server.name)) return "Vibe writes its name in another way";
  // How they sign in is in a table of its own, or beside the rest.
  return limitOf(connection, { ...server, ...Object(auth) }, KEPT);
}

/** The connection a call is for and its tool, by the title Vibe gives that (`mcp_my_linear.create_issue`): where a dot parts the two, no name can be the start of another. */
export function connectedTool({ named }: VibeConnections, title: string | null): { connection: SessionConnection; tool: string } | undefined {
  const [, server, tool] = /^mcp_(\w+)\.(.+)$/.exec(title ?? "") ?? [];
  const connection = [...named].find(([name]) => identifier(name) === server)?.[1];
  return connection && tool ? { connection, tool } : undefined;
}

/** A name as Vibe writes it in a call. */
const identifier = (name: string): string => name.replace(/\W/g, "_");

/** The servers or connectors Vibe has: the user's file, the folder's, their environment's. Of two by one name, the last place's replaces the other. */
function entriesOf(context: VibeConfigContext, key: "mcp_servers" | "connectors"): Entry[] {
  const home = context.env.VIBE_HOME ?? join(context.env.HOME ?? "/", ".vibe");
  const files = [join(home, "config.toml"), join(context.cwd, ".vibe", "config.toml")];
  const lists = [...files.map((file) => (readToml(file) as Record<string, unknown> | undefined)?.[key]), environment(context, key)];
  const named = lists.flat().filter((entry): entry is Entry => typeof (entry as Entry | undefined)?.name === "string");
  return [...new Map(named.map((entry) => [entry.name, entry])).values()];
}

/** A setting as the session's environment already gives it, in JSON. */
function environment(context: VibeConfigContext, key: string): unknown {
  try {
    return JSON.parse(context.env[`VIBE_${key.toUpperCase()}`] ?? "");
  } catch {
    return undefined;
  }
}

const strings = (list: unknown): string[] => (Array.isArray(list) ? list.filter((item) => typeof item === "string") : []);
